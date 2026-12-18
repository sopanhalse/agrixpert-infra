#!/usr/bin/env node
import { App, Tags } from 'aws-cdk-lib';
import { environments } from '../lib/config.ts';
import { NetworkStack } from '../lib/network-stack.ts';
import { DataStack } from '../lib/data-stack.ts';
import { ApiStack } from '../lib/api-stack.ts';
import { AdminWebStack } from '../lib/admin-web-stack.ts';
import { CiStack } from '../lib/ci-stack.ts';
import { DevStack } from '../lib/dev-stack.ts';

/**
 * Usage: cdk deploy --all -c env=staging [-c imageTag=<git sha>]
 * Without -c imageTag, the Api stack uses the tag stored in SSM by deploy-api.yml.
 * Order: Ci (once per account) → Network → Data → AdminWeb → Api.
 *
 * -c env=dev is different: one low-cost stack (single EC2 instance) for testing, deployed from a PC
 * with scripts/dev.sh. See "Dev environment" in DEPLOYMENT.md.
 */
const app = new App();
const requestedEnv: string = app.node.tryGetContext('env') ?? 'staging';

if (requestedEnv === 'dev') {
  new DevStack(app, 'AgriXpert-dev', {
    env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-south-1' },
    instanceType: app.node.tryGetContext('instanceType') ?? 't3.small',
    budgetEmail: process.env.ALARM_EMAIL,
    budgetUsd: Number(app.node.tryGetContext('budgetUsd') ?? 10),
    adminEmail: app.node.tryGetContext('adminEmail') ?? 'admin@agrixpert.dev',
  });
  Tags.of(app).add('project', 'agrixpert');
  Tags.of(app).add('environment', 'dev');
} else {
  addStagingOrProd(app, requestedEnv);
}

function addStagingOrProd(app: App, requested: string) {
  const config = environments[requested as keyof typeof environments];
  if (!config) throw new Error(`Unknown env "${requested}". Use -c env=dev|staging|prod`);

  const env = { account: config.account, region: config.region };
  const prefix = `AgriXpert-${config.name}`;

  const ci = new CiStack(app, `${prefix}-Ci`, { env, config });
  const network = new NetworkStack(app, `${prefix}-Network`, { env, config });
  const data = new DataStack(app, `${prefix}-Data`, { env, config, vpc: network.vpc });
  const adminWeb = new AdminWebStack(app, `${prefix}-AdminWeb`, { env, config, deployRole: ci.adminDeployRole });
  new ApiStack(app, `${prefix}-Api`, {
    env,
    config,
    vpc: network.vpc,
    database: data.database,
    appSecret: data.appSecret,
    problemMediaBucket: data.problemMediaBucket,
    expertDocsBucket: data.expertDocsBucket,
    repository: ci.apiRepository,
    imageTag: app.node.tryGetContext('imageTag'),
    adminOrigin: adminWeb.adminUrl,
  });

  Tags.of(app).add('project', 'agrixpert');
  Tags.of(app).add('environment', config.name);
}
