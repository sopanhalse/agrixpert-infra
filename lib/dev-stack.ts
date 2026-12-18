import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { params } from './config.ts';

export interface DevStackProps extends StackProps {
  /** Free-tier / free-plan eligible: t3.micro, t3.small (default), t4g.micro, t4g.small. */
  instanceType: string;
  /** Email for the AWS Budgets alert. No budget is created when unset. */
  budgetEmail?: string;
  /** Monthly budget in USD that triggers the email alert. */
  budgetUsd: number;
  /** Admin portal sign-in email created on first start. The password is generated on the server. */
  adminEmail: string;
}

/**
 * Low-cost "dev" environment for testing: everything on one EC2 instance.
 *
 * No NAT gateway, load balancer, Fargate or RDS. Docker Compose on the instance runs Postgres, the
 * API and Caddy (automatic HTTPS through an sslip.io host name on the Elastic IP, and the static
 * admin portal). Photos and expert documents go to real S3 buckets. Deploys run from a PC with
 * scripts/dev.sh (ECR for the API image, an artifacts bucket for the admin files, SSM Run Command
 * to roll out). Data lives on the instance's disk: dev only, never for real users.
 */
export class DevStack extends Stack {
  constructor(scope: Construct, id: string, props: DevStackProps) {
    super(scope, id, props);

    const instanceType = new ec2.InstanceType(props.instanceType);
    const arm = instanceType.architecture === ec2.InstanceArchitecture.ARM_64;

    // Public subnet only: no NAT gateway charge.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });

    const sg = new ec2.SecurityGroup(this, 'ServerSg', { vpc, description: 'AgriXpert dev: HTTP/HTTPS only (no SSH; use SSM)' });
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP (ACME challenge, redirect)');
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');

    const bucketDefaults: s3.BucketProps = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    };
    const presignedCors: s3.CorsRule[] = [
      { allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET], allowedOrigins: ['*'], allowedHeaders: ['*'], maxAge: 3600 },
    ];
    const media = new s3.Bucket(this, 'ProblemMedia', {
      ...bucketDefaults,
      cors: presignedCors,
      lifecycleRules: [{ abortIncompleteMultipartUploadAfter: Duration.days(2) }],
    });
    // S3-managed encryption instead of a customer KMS key ($1/month) in dev.
    const docs = new s3.Bucket(this, 'ExpertDocs', { ...bucketDefaults, cors: presignedCors });
    const artifacts = new s3.Bucket(this, 'Artifacts', {
      ...bucketDefaults,
      lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(1) }],
    });

    const repository = new ecr.Repository(this, 'ApiRepo', {
      repositoryName: 'agrixpert-dev-api',
      removalPolicy: RemovalPolicy.DESTROY,
      emptyOnDelete: true,
      lifecycleRules: [{ maxImageCount: 3, description: 'Stay inside the 500 MB free tier' }],
    });

    const role = new iam.Role(this, 'ServerRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    repository.grantPull(role);
    artifacts.grantRead(role);
    media.grantReadWrite(role);
    docs.grantReadWrite(role);
    const adminPasswordParam = '/agrixpert/dev/admin-password';
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter'],
        resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: adminPasswordParam.slice(1) })],
      }),
    );

    // Stable public address; host names come from it through sslip.io (no domain needed).
    const eip = new ec2.CfnEIP(this, 'Ip', { domain: 'vpc' });
    const ipDashed = Fn.join('-', Fn.split('.', eip.ref));
    const apiHost = `api.${ipDashed}.sslip.io`;
    const adminHost = `admin.${ipDashed}.sslip.io`;

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      setupScript({
        region: this.region,
        ecrUri: repository.repositoryUri,
        artifactsBucket: artifacts.bucketName,
        mediaBucket: media.bucketName,
        docsBucket: docs.bucketName,
        apiHost,
        adminHost,
        adminEmail: props.adminEmail,
        adminPasswordParam,
      }),
    );

    const instance = new ec2.Instance(this, 'Server', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType,
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: arm ? ec2.AmazonLinuxCpuType.ARM_64 : ec2.AmazonLinuxCpuType.X86_64,
      }),
      securityGroup: sg,
      role,
      userData,
      // 20 GB of the 30 GB EBS free tier.
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(20, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) }],
      // IMDSv2, with hop limit 2 so the API container can get the instance role's credentials.
      httpTokens: ec2.HttpTokens.REQUIRED,
      httpPutResponseHopLimit: 2,
    });
    new ec2.CfnEIPAssociation(this, 'IpAssociation', { allocationId: eip.attrAllocationId, instanceId: instance.instanceId });

    if (props.budgetEmail) {
      new budgets.CfnBudget(this, 'Budget', {
        budget: {
          budgetName: 'agrixpert-dev-monthly',
          budgetType: 'COST',
          timeUnit: 'MONTHLY',
          budgetLimit: { amount: props.budgetUsd, unit: 'USD' },
        },
        notificationsWithSubscribers: [
          { threshold: 50, type: 'ACTUAL' },
          { threshold: 100, type: 'FORECASTED' },
        ].map((n) => ({
          notification: { comparisonOperator: 'GREATER_THAN', threshold: n.threshold, thresholdType: 'PERCENTAGE', notificationType: n.type },
          subscribers: [{ subscriptionType: 'EMAIL', address: props.budgetEmail! }],
        })),
      });
    }

    const apiUrl = `https://${apiHost}`;
    new ssm.StringParameter(this, 'ApiUrlParam', { parameterName: params('dev').apiUrl, stringValue: apiUrl });

    new CfnOutput(this, 'ApiUrl', { value: apiUrl });
    new CfnOutput(this, 'AdminUrl', { value: `https://${adminHost}` });
    new CfnOutput(this, 'InstanceId', { value: instance.instanceId });
    new CfnOutput(this, 'EcrUri', { value: repository.repositoryUri });
    new CfnOutput(this, 'ArtifactsBucket', { value: artifacts.bucketName });
    new CfnOutput(this, 'Arch', { value: arm ? 'arm64' : 'amd64' });
    new CfnOutput(this, 'AdminEmail', { value: props.adminEmail });
  }
}

interface SetupValues {
  region: string;
  ecrUri: string;
  artifactsBucket: string;
  mediaBucket: string;
  docsBucket: string;
  apiHost: string;
  adminHost: string;
  adminEmail: string;
  adminPasswordParam: string;
}

/** First-boot script: Docker + Compose, swap, secrets, compose project, Caddy. Safe to re-run. */
function setupScript(v: SetupValues): string {
  return `
set -euxo pipefail
exec > >(tee -a /var/log/agrixpert-setup.log) 2>&1

dnf install -y docker
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL "https://github.com/docker/compose/releases/download/v2.29.7/docker-compose-linux-$(uname -m)" \\
  -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

# Swap: the JVM and Postgres share a small instance.
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

mkdir -p /opt/agrixpert/secrets /opt/agrixpert/admin
cd /opt/agrixpert

cat > stack.env <<'EOF'
REGION=${v.region}
ECR_URI=${v.ecrUri}
ARTIFACTS_BUCKET=${v.artifactsBucket}
EOF

# Secrets stay on the instance; the API reads them as a Spring config tree (/run/secrets/<NAME>).
gen() { [ -s "secrets/$1" ] || openssl rand -base64 36 | tr -d '\\n/+=' > "secrets/$1"; }
gen DB_PASSWORD
gen OTP_HASH_SECRET
gen ADMIN_BOOTSTRAP_PASSWORD
if [ ! -s secrets/JWT_PRIVATE_KEY ]; then
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out secrets/JWT_PRIVATE_KEY
  openssl pkey -in secrets/JWT_PRIVATE_KEY -pubout -out secrets/JWT_PUBLIC_KEY
fi
touch secrets/OTP_FIXED_CODE
chown -R 1000:1000 secrets && chmod 700 secrets && chmod 600 secrets/*

for i in $(seq 1 30); do
  aws ssm put-parameter --region "${v.region}" --name "${v.adminPasswordParam}" --type SecureString \\
    --value "$(cat secrets/ADMIN_BOOTSTRAP_PASSWORD)" --overwrite && break || sleep 5
done

[ -f api.env ] || cat > api.env <<'EOF'
SPRING_PROFILES_ACTIVE=dev
SPRING_CONFIG_IMPORT=optional:configtree:/run/secrets/
DB_URL=jdbc:postgresql://postgres:5432/agrixpert
DB_USERNAME=agrixpert
JWT_ALLOW_EPHEMERAL_KEYS=false
SMS_PROVIDER=log
OTP_FIXED_CODE_NUMBERS=
CORS_ALLOWED_ORIGINS=https://${v.adminHost}
PROBLEM_MEDIA_BUCKET=${v.mediaBucket}
EXPERT_DOCS_BUCKET=${v.docsBucket}
AWS_REGION=${v.region}
ADMIN_BOOTSTRAP_EMAIL=${v.adminEmail}
ADMIN_BOOTSTRAP_MOBILE=9000000001
JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=70 -XX:+ExitOnOutOfMemoryError
EOF

# About 45% of RAM for the API container.
[ -f .env ] || echo "API_MEM=$(( $(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo) * 45 / 100 ))m" > .env

cat > docker-compose.yml <<'EOF'
name: agrixpert
services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: agrixpert
      POSTGRES_USER: agrixpert
      POSTGRES_PASSWORD_FILE: /run/secrets/DB_PASSWORD
    command: ["postgres", "-c", "shared_buffers=96MB", "-c", "max_connections=40"]
    volumes:
      - pgdata:/var/lib/postgresql/data
      - ./secrets/DB_PASSWORD:/run/secrets/DB_PASSWORD:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U agrixpert"]
      interval: 5s
      retries: 20
  api:
    profiles: [api]
    image: \${API_IMAGE:-none}
    restart: unless-stopped
    depends_on:
      postgres:
        condition: service_healthy
    env_file: api.env
    mem_limit: \${API_MEM:-900m}
    volumes:
      - ./secrets:/run/secrets:ro
  caddy:
    image: caddy:2.8.4-alpine
    restart: unless-stopped
    ports: ["80:80", "443:443"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - ./admin:/srv/admin:ro
      - caddy_data:/data
      - caddy_config:/config
volumes:
  pgdata: {}
  caddy_data: {}
  caddy_config: {}
EOF

cat > Caddyfile <<'EOF'
${v.apiHost} {
	encode zstd gzip
	reverse_proxy api:8080
}
${v.adminHost} {
	root * /srv/admin
	encode zstd gzip
	try_files {path} {path}/index.html {path}.html
	file_server
}
EOF

cat > update.sh <<'EOF'
#!/bin/bash
# Run by scripts/dev.sh (agrixpert-infra) through SSM Run Command, as root.
set -euo pipefail
export HOME=/root
cd /opt/agrixpert
. ./stack.env
setenv() { grep -v "^$1=" .env > .env.tmp || true; echo "$1=$2" >> .env.tmp; mv .env.tmp .env; }
case "\${1:-status}" in
  api)
    aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "\${ECR_URI%%/*}"
    setenv API_IMAGE "$ECR_URI:$2"
    setenv COMPOSE_PROFILES api
    docker compose pull -q api
    docker compose up -d
    docker image prune -af >/dev/null
    ;;
  admin)
    aws s3 sync "s3://$ARTIFACTS_BUCKET/admin/" admin/ --delete --only-show-errors
    ;;
  otp)
    printf '%s' "$2" > secrets/OTP_FIXED_CODE
    chown 1000:1000 secrets/OTP_FIXED_CODE && chmod 600 secrets/OTP_FIXED_CODE
    sed -i "s|^OTP_FIXED_CODE_NUMBERS=.*|OTP_FIXED_CODE_NUMBERS=$3|" api.env
    docker compose up -d --force-recreate api
    ;;
  logs)
    docker compose logs --no-color --tail "\${2:-150}" "\${3:-api}"
    ;;
  restart)
    docker compose restart "\${2:-api}"
    ;;
  status)
    docker compose ps
    free -m
    df -h /
    ;;
esac
EOF
chmod +x update.sh

docker compose up -d
`;
}
