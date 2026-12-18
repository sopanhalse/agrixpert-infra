import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { DEPLOYING_REPOS, params, type EnvConfig } from './config.ts';

interface Props extends StackProps {
  config: EnvConfig;
}

/**
 * ECR repository for the API image, and one GitHub Actions role per repository (OIDC, no stored
 * AWS keys). Each role trusts only its repository's jobs that run in the matching GitHub
 * environment ("staging" or "prod"), so approval rules on the "prod" environment gate prod access.
 *
 * | Role  | Can                                                              |
 * |-------|------------------------------------------------------------------|
 * | api   | push images to ECR                                               |
 * | admin | upload to the admin bucket, invalidate CloudFront (granted in AdminWebStack) |
 * | infra | run cdk deploy (assume CDK bootstrap roles), set the image tag   |
 */
export class CiStack extends Stack {
  readonly apiRepository: ecr.Repository;
  readonly adminDeployRole?: iam.Role;

  constructor(scope: Construct, id: string, props: Props) {
    super(scope, id, props);
    const { config } = props;

    this.apiRepository = new ecr.Repository(this, 'ApiRepository', {
      repositoryName: `agrixpert-api-${config.name}`,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      lifecycleRules: [{ maxImageCount: 30 }],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    if (!config.githubOwner) return; // synth without GitHub settings (local checks)

    const provider = new iam.OpenIdConnectProvider(this, 'GitHubOidc', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    });

    const roleFor = (key: keyof typeof DEPLOYING_REPOS) => {
      const repo = `${config.githubOwner}/${DEPLOYING_REPOS[key]}`;
      const role = new iam.Role(this, `${key}DeployRole`, {
        roleName: `agrixpert-${config.name}-${key}-deploy`,
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            // Jobs with `environment: <name>` get this subject claim.
            'token.actions.githubusercontent.com:sub': `repo:${repo}:environment:${config.name}`,
          },
        }),
      });
      new CfnOutput(this, `${key[0].toUpperCase()}${key.slice(1)}DeployRoleArn`, { value: role.roleArn });
      return role;
    };

    const apiRole = roleFor('api');
    this.apiRepository.grantPullPush(apiRole);
    apiRole.addToPolicy(new iam.PolicyStatement({ actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }));

    this.adminDeployRole = roleFor('admin');
    this.adminDeployRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter/agrixpert/${config.name}/*`],
      }),
    );

    const infraRole = roleFor('infra');
    infraRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [`arn:aws:iam::${this.account}:role/cdk-*`],
      }),
    );
    infraRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter', 'ssm:PutParameter'],
        resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${params(config.name).apiImageTag}`],
      }),
    );
    this.apiRepository.grant(infraRole, 'ecr:DescribeImages'); // check the image exists before rolling out
  }
}
