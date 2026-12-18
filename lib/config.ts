/**
 * Per-environment settings. Staging and prod live in separate AWS accounts (AWS Organizations).
 * Values that differ per installation come from environment variables (GitHub environment
 * variables in CI), so `cdk synth` works before they exist.
 */
export interface EnvConfig {
  name: 'staging' | 'prod';
  account?: string;
  region: 'ap-south-1';
  /** e.g. agrixpert.in. When unset, the API is served over the ALB's HTTP DNS name (bootstrap only). */
  domainName?: string;
  /** Route 53 hosted zone ID for domainName. */
  hostedZoneId?: string;
  apiSubdomain: string;
  adminSubdomain: string;
  natGateways: number;
  db: {
    instanceClass: string; // e.g. t4g.micro
    multiAz: boolean;
    allocatedStorageGb: number;
    backupRetentionDays: number;
    deletionProtection: boolean;
  };
  api: {
    cpu: number;
    memoryMiB: number;
    /** Keep at 1 until the STOMP broker relay (Amazon MQ) is added; see RealtimeConfig.java in agrixpert-api. */
    desiredCount: number;
  };
  /** GitHub organization or user that owns the agrixpert-* repositories. */
  githubOwner?: string;
  alarmEmail?: string;
}

/** Repositories that deploy to AWS, each with its own least-privilege role. */
export const DEPLOYING_REPOS = {
  api: 'agrixpert-api',
  admin: 'agrixpert-admin',
  infra: 'agrixpert-infra',
} as const;

/** SSM Parameter Store names shared between repositories. */
export const params = (env: string) => ({
  apiImageTag: `/agrixpert/${env}/api-image-tag`, // written by deploy-api.yml
  apiUrl: `/agrixpert/${env}/api-url`,
  adminBucket: `/agrixpert/${env}/admin-bucket`,
  adminDistributionId: `/agrixpert/${env}/admin-distribution-id`,
});

const base = {
  region: 'ap-south-1' as const,
  githubOwner: process.env.GITHUB_OWNER,
  alarmEmail: process.env.ALARM_EMAIL,
  domainName: process.env.DOMAIN_NAME,
  hostedZoneId: process.env.HOSTED_ZONE_ID,
};

export const environments: Record<EnvConfig['name'], EnvConfig> = {
  staging: {
    ...base,
    name: 'staging',
    account: process.env.STAGING_ACCOUNT_ID,
    apiSubdomain: 'api.staging',
    adminSubdomain: 'admin.staging',
    natGateways: 1,
    db: { instanceClass: 't4g.micro', multiAz: false, allocatedStorageGb: 20, backupRetentionDays: 7, deletionProtection: false },
    api: { cpu: 512, memoryMiB: 1024, desiredCount: 1 },
  },
  prod: {
    ...base,
    name: 'prod',
    account: process.env.PROD_ACCOUNT_ID,
    apiSubdomain: 'api',
    adminSubdomain: 'admin',
    natGateways: 2,
    db: { instanceClass: 't4g.medium', multiAz: true, allocatedStorageGb: 50, backupRetentionDays: 14, deletionProtection: true },
    api: { cpu: 1024, memoryMiB: 2048, desiredCount: 1 },
  },
};
