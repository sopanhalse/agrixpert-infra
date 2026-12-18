import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import type { EnvConfig } from './config.ts';

interface Props extends StackProps {
  config: EnvConfig;
  vpc: ec2.IVpc;
}

/** Stateful resources: RDS PostgreSQL, S3 buckets, KMS key, application secrets. */
export class DataStack extends Stack {
  readonly database: rds.DatabaseInstance;
  readonly appSecret: secretsmanager.Secret;
  readonly problemMediaBucket: s3.Bucket;
  readonly expertDocsBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: Props) {
    super(scope, id, props);
    const { config } = props;
    const isProd = config.name === 'prod';
    const removalPolicy = isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    this.database = new rds.DatabaseInstance(this, 'Postgres', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: new ec2.InstanceType(config.db.instanceClass),
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      databaseName: 'agrixpert',
      credentials: rds.Credentials.fromGeneratedSecret('agrixpert_admin'),
      multiAz: config.db.multiAz,
      allocatedStorage: config.db.allocatedStorageGb,
      maxAllocatedStorage: config.db.allocatedStorageGb * 4,
      storageEncrypted: true,
      backupRetention: Duration.days(config.db.backupRetentionDays),
      deletionProtection: config.db.deletionProtection,
      removalPolicy: isProd ? RemovalPolicy.SNAPSHOT : RemovalPolicy.DESTROY,
      enablePerformanceInsights: isProd,
      cloudwatchLogsExports: ['postgresql'],
      parameterGroup: new rds.ParameterGroup(this, 'Params', {
        engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
        parameters: { 'rds.force_ssl': '1', timezone: 'UTC' },
      }),
    });

    /**
     * Values the API needs that CDK cannot generate. Fill once per environment with
     * scripts/init-app-secret.sh (JWT RSA key pair, OTP hash secret, SMS provider keys).
     */
    this.appSecret = new secretsmanager.Secret(this, 'AppSecret', {
      secretName: `agrixpert/${config.name}/app`,
      description: 'JWT_PRIVATE_KEY, JWT_PUBLIC_KEY, OTP_HASH_SECRET, OTP_FIXED_CODE',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ JWT_PRIVATE_KEY: '', JWT_PUBLIC_KEY: '', OTP_FIXED_CODE: '' }),
        generateStringKey: 'OTP_HASH_SECRET',
        passwordLength: 48,
        excludePunctuation: true,
      },
      removalPolicy,
    });

    const common: s3.BucketProps = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
      autoDeleteObjects: !isProd,
    };

    // Crop photos, chat images and PDFs. Uploaded and read through short-lived presigned URLs.
    this.problemMediaBucket = new s3.Bucket(this, 'ProblemMedia', {
      ...common,
      encryption: s3.BucketEncryption.S3_MANAGED,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET],
          allowedOrigins: ['*'],
          allowedHeaders: ['*'],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [{ abortIncompleteMultipartUploadAfter: Duration.days(2) }],
    });

    // Expert ID and qualification documents: customer-managed KMS key, versioning (spec section 6).
    const docsKey = new kms.Key(this, 'ExpertDocsKey', {
      alias: `alias/agrixpert-${config.name}-expert-docs`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.expertDocsBucket = new s3.Bucket(this, 'ExpertDocs', {
      ...common,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: docsKey,
      bucketKeyEnabled: true,
      versioned: true,
    });
  }
}
