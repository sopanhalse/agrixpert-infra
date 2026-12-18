import { CfnOutput, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { params, type EnvConfig } from './config.ts';

interface Props extends StackProps {
  config: EnvConfig;
  /** GitHub deploy role of agrixpert-admin (from CiStack); granted upload + invalidation here. */
  deployRole?: iam.IRole;
}

/**
 * Admin portal: Next.js static export in a private S3 bucket behind CloudFront (origin access
 * control). agrixpert-admin's deploy workflow uploads `out/` with `aws s3 sync` and invalidates the
 * distribution, reading the bucket and distribution from SSM.
 *
 * CloudFront certificates must live in us-east-1: with a custom domain, create the certificate there
 * and pass its ARN as ADMIN_CERT_ARN_US_EAST_1.
 */
export class AdminWebStack extends Stack {
  /** Origin the API must allow for CORS. */
  readonly adminUrl: string;

  constructor(scope: Construct, id: string, props: Props) {
    super(scope, id, props);
    const { config } = props;

    const bucket = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const certArn = process.env.ADMIN_CERT_ARN_US_EAST_1;
    const domain = config.domainName && certArn ? `${config.adminSubdomain}.${config.domainName}` : undefined;

    // Static export uses trailing slashes: /experts/ → /experts/index.html
    const rewrite = new cloudfront.Function(this, 'IndexRewrite', {
      code: cloudfront.FunctionCode.fromInline(`
function handler(event) {
  var request = event.request;
  if (request.uri.endsWith('/')) request.uri += 'index.html';
  else if (!request.uri.includes('.')) request.uri += '/index.html';
  return request;
}`),
    });

    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        functionAssociations: [{ function: rewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200, // includes India edge locations
      ...(domain && certArn
        ? { domainNames: [domain], certificate: acm.Certificate.fromCertificateArn(this, 'Cert', certArn) }
        : {}),
    });

    if (domain && config.hostedZoneId && config.domainName) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
        hostedZoneId: config.hostedZoneId,
        zoneName: config.domainName,
      });
      new route53.ARecord(this, 'Alias', {
        zone,
        recordName: config.adminSubdomain,
        target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
      });
    }

    this.adminUrl = domain ? `https://${domain}` : `https://${distribution.domainName}`;

    // The policy lives in this stack, so this stack depends on CiStack (not the other way round).
    if (props.deployRole) {
      new iam.Policy(this, 'AdminDeployPolicy', {
        roles: [props.deployRole],
        statements: [
          new iam.PolicyStatement({ actions: ['s3:ListBucket'], resources: [bucket.bucketArn] }),
          new iam.PolicyStatement({
            actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
            resources: [bucket.arnForObjects('*')],
          }),
          new iam.PolicyStatement({
            actions: ['cloudfront:CreateInvalidation'],
            resources: [`arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`],
          }),
        ],
      });
    }

    const p = params(config.name);
    new ssm.StringParameter(this, 'BucketParam', { parameterName: p.adminBucket, stringValue: bucket.bucketName });
    new ssm.StringParameter(this, 'DistributionParam', {
      parameterName: p.adminDistributionId,
      stringValue: distribution.distributionId,
    });

    new CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new CfnOutput(this, 'AdminUrl', { value: this.adminUrl });
  }
}
