import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import { params, type EnvConfig } from './config.ts';

interface Props extends StackProps {
  config: EnvConfig;
  vpc: ec2.IVpc;
  database: rds.DatabaseInstance;
  appSecret: secretsmanager.ISecret;
  problemMediaBucket: s3.IBucket;
  expertDocsBucket: s3.IBucket;
  repository: ecr.IRepository;
  /** Explicit tag (deploy-api.yml). When omitted, the tag last stored in SSM is used. */
  imageTag?: string;
  /** Admin portal origin allowed by CORS, e.g. https://admin.example.in or the CloudFront URL. */
  adminOrigin: string;
}

/** Spring Boot API on ECS Fargate behind an ALB (WebSockets supported), with WAF and alarms. */
export class ApiStack extends Stack {
  constructor(scope: Construct, id: string, props: Props) {
    super(scope, id, props);
    const { config } = props;

    const zone =
      config.domainName && config.hostedZoneId
        ? route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
            hostedZoneId: config.hostedZoneId,
            zoneName: config.domainName,
          })
        : undefined;
    const apiDomain = zone ? `${config.apiSubdomain}.${config.domainName}` : undefined;
    const adminOrigin = props.adminOrigin;
    const imageTag =
      props.imageTag ?? ssm.StringParameter.valueForStringParameter(this, params(config.name).apiImageTag);

    const cluster = new ecs.Cluster(this, 'Cluster', { vpc: props.vpc, containerInsightsV2: ecs.ContainerInsights.ENABLED });
    const dbSecret = props.database.secret!;

    const service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'Api', {
      cluster,
      cpu: config.api.cpu,
      memoryLimitMiB: config.api.memoryMiB,
      desiredCount: config.api.desiredCount,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      healthCheckGracePeriod: Duration.seconds(120), // JVM start-up
      publicLoadBalancer: true,
      taskSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      ...(zone && apiDomain
        ? {
            domainName: apiDomain,
            domainZone: zone,
            certificate: new acm.Certificate(this, 'Cert', {
              domainName: apiDomain,
              validation: acm.CertificateValidation.fromDns(zone),
            }),
            protocol: elbv2.ApplicationProtocol.HTTPS,
            redirectHTTP: true,
            sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
          }
        : {}),
      taskImageOptions: {
        image: ecs.ContainerImage.fromEcrRepository(props.repository, imageTag),
        containerPort: 8080,
        logDriver: ecs.LogDrivers.awsLogs({
          streamPrefix: 'api',
          logRetention: config.name === 'prod' ? logs.RetentionDays.SIX_MONTHS : logs.RetentionDays.ONE_MONTH,
        }),
        environment: {
          SPRING_PROFILES_ACTIVE: config.name,
          DB_URL: `jdbc:postgresql://${props.database.dbInstanceEndpointAddress}:${props.database.dbInstanceEndpointPort}/agrixpert?sslmode=require`,
          FLYWAY_ENABLED: 'true',
          JWT_ALLOW_EPHEMERAL_KEYS: 'false',
          // Staging: 'log' until DLT registration is approved; testers use fixed-code numbers.
          // Prod refuses to start until a real SmsSender exists for this provider name.
          SMS_PROVIDER: config.name === 'prod' ? 'aws' : 'log',
          OTP_FIXED_CODE_NUMBERS: process.env.OTP_FIXED_CODE_NUMBERS ?? '',
          CORS_ALLOWED_ORIGINS: adminOrigin,
          PROBLEM_MEDIA_BUCKET: props.problemMediaBucket.bucketName,
          EXPERT_DOCS_BUCKET: props.expertDocsBucket.bucketName,
          AWS_REGION: config.region,
          SPRINGDOC_API_DOCS_ENABLED: String(config.name !== 'prod'),
          SPRINGDOC_SWAGGER_UI_ENABLED: String(config.name !== 'prod'),
          JAVA_TOOL_OPTIONS: '-XX:MaxRAMPercentage=75 -XX:+ExitOnOutOfMemoryError',
        },
        secrets: {
          DB_USERNAME: ecs.Secret.fromSecretsManager(dbSecret, 'username'),
          DB_PASSWORD: ecs.Secret.fromSecretsManager(dbSecret, 'password'),
          JWT_PRIVATE_KEY: ecs.Secret.fromSecretsManager(props.appSecret, 'JWT_PRIVATE_KEY'),
          JWT_PUBLIC_KEY: ecs.Secret.fromSecretsManager(props.appSecret, 'JWT_PUBLIC_KEY'),
          OTP_HASH_SECRET: ecs.Secret.fromSecretsManager(props.appSecret, 'OTP_HASH_SECRET'),
          OTP_FIXED_CODE: ecs.Secret.fromSecretsManager(props.appSecret, 'OTP_FIXED_CODE'),
        },
      },
    });

    // Chat uses long-lived WebSocket connections.
    service.loadBalancer.setAttribute('idle_timeout.timeout_seconds', '120');
    service.targetGroup.enableCookieStickiness(Duration.hours(1));
    service.targetGroup.setAttribute('deregistration_delay.timeout_seconds', '30');
    service.targetGroup.configureHealthCheck({
      path: '/actuator/health/readiness',
      healthyHttpCodes: '200',
      interval: Duration.seconds(15),
    });

    service.service.connections.allowToDefaultPort(props.database, 'API to Postgres');
    props.problemMediaBucket.grantReadWrite(service.taskDefinition.taskRole);
    props.expertDocsBucket.grantReadWrite(service.taskDefinition.taskRole);

    // WAF: managed common rules plus a strict rate limit on OTP endpoints (spec 3.1).
    const waf = new wafv2.CfnWebACL(this, 'Waf', {
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: 'agrixpert-api', sampledRequestsEnabled: true },
      rules: [
        {
          name: 'OtpRateLimit',
          priority: 0,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: 100, // requests per 5 minutes per IP
              aggregateKeyType: 'IP',
              scopeDownStatement: {
                byteMatchStatement: {
                  fieldToMatch: { uriPath: {} },
                  positionalConstraint: 'STARTS_WITH',
                  searchString: '/api/v1/auth/otp',
                  textTransformations: [{ priority: 0, type: 'NONE' }],
                },
              },
            },
          },
          visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: 'otp-rate-limit', sampledRequestsEnabled: true },
        },
        {
          name: 'AWSManagedCommon',
          priority: 1,
          overrideAction: { none: {} },
          statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesCommonRuleSet' } },
          visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: 'common-rules', sampledRequestsEnabled: true },
        },
      ],
    });
    new wafv2.CfnWebACLAssociation(this, 'WafAssociation', {
      resourceArn: service.loadBalancer.loadBalancerArn,
      webAclArn: waf.attrArn,
    });

    // Alarms → email.
    const topic = new sns.Topic(this, 'Alarms');
    if (config.alarmEmail) topic.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));
    const alarm = (name: string, metric: cloudwatch.IMetric, threshold: number) =>
      new cloudwatch.Alarm(this, name, {
        metric,
        threshold,
        evaluationPeriods: 3,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new actions.SnsAction(topic));

    alarm('Api5xx', service.loadBalancer.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: Duration.minutes(5) }), 10);
    alarm('ApiP95Latency', service.targetGroup.metrics.targetResponseTime({ statistic: 'p95', period: Duration.minutes(5) }), 0.5);
    alarm('ApiUnhealthy', service.targetGroup.metrics.unhealthyHostCount({ period: Duration.minutes(1) }), 1);
    alarm('DbCpu', props.database.metricCPUUtilization({ period: Duration.minutes(5) }), 80);
    // Free storage alarm fires when the metric drops below 2 GiB.
    new cloudwatch.Alarm(this, 'DbFreeStorage', {
      metric: props.database.metricFreeStorageSpace({ period: Duration.minutes(15), statistic: 'Minimum' }),
      threshold: 2 * 1024 ** 3,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
    }).addAlarmAction(new actions.SnsAction(topic));

    const apiUrl = apiDomain ? `https://${apiDomain}` : `http://${service.loadBalancer.loadBalancerDnsName}`;
    // Read by agrixpert-admin's deploy workflow and for EAS build profiles.
    new ssm.StringParameter(this, 'ApiUrlParam', { parameterName: params(config.name).apiUrl, stringValue: apiUrl });
    new CfnOutput(this, 'ApiUrl', { value: apiUrl });
  }
}
