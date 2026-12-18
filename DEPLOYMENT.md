# Deploying AgriXpert to AWS

Region ap-south-1 (Mumbai). There are two ways to deploy:

- **Dev** (testing, about $0–25/month): one EC2 instance, deployed from a PC with `scripts/dev.sh`.
  No GitHub setup needed. See [Dev environment](#dev-environment-low-cost-testing).
- **Staging / prod** (real users): the full setup below, deployed by GitHub Actions.

## Dev environment (low-cost testing)

Stack `AgriXpert-dev` (`-c env=dev`, `lib/dev-stack.ts`). One instance runs Docker Compose with
Postgres, the API and Caddy. Caddy serves HTTPS on `api.<ip-with-dashes>.sslip.io` and
`admin.<ip>.sslip.io` (Let's Encrypt, no domain needed) and the static admin portal. Photos and
expert documents go to real S3 buckets. There is no NAT gateway, load balancer, Fargate, RDS, KMS
key or Secrets Manager. Secrets are generated on the instance at first boot. Port 22 is closed;
`dev.sh` reaches the instance through SSM Run Command.

**Cost.** On a new AWS account (Free plan, $100–200 credits for 6 months), the default `t3.small`
(about $16), the public IPv4 address (about $4) and 20 GB of disk (about $2) are all paid from the
credits. On an older account still inside its 12-month free tier, `-c instanceType=t3.micro` is
free (1 GB RAM plus 2 GB swap: slower start-up). S3, ECR (3 images kept) and SSM stay within the
free tier. `dev.sh stop` stops instance-hour charges; the IP and disk are still charged while it
is stopped.

**Data lives on the instance disk** (Postgres volume). `dev.sh down`, or replacing the instance
(changing the instance type or the AMI), deletes it. It is not for real users.

From Git Bash in agrixpert-infra, with credentials for the account (`aws configure sso`, then
`aws sso login`):

```sh
pnpm install
./scripts/dev.sh bootstrap                          # once per account
ALARM_EMAIL=you@example.com ./scripts/dev.sh up     # budget alert email (default $10/month: -c budgetUsd=10)
./scripts/dev.sh api                                # build image locally (Docker Desktop), push, roll out
./scripts/dev.sh admin                              # build portal against the dev API, upload
./scripts/dev.sh info                               # URLs + admin email/password
./scripts/dev.sh otp 246810 +919999900001           # optional: fixed OTP for test numbers
```

- **Sign-in codes:** OTP codes are printed to the API log (`dev.sh logs`, look for `DEV SMS`)
  unless a number has a fixed code.
- **Admin portal:** the profile is `dev`, so the authenticator (TOTP) code is required. The admin
  enrols an authenticator app at first sign-in.
- **Mobile:** use Expo Go with
  `EXPO_PUBLIC_API_URL=https://api.<ip>.sslip.io pnpm expo start` (`dev.sh info` prints the full
  command).
- **Debugging:** to look around on the server, open the instance in the EC2 console →
  Connect → Session Manager. The project is in `/opt/agrixpert` and the first-boot log is
  `/var/log/agrixpert-setup.log`.

## Staging and prod

Staging and prod are separate AWS accounts. Four repositories take part:

| Repo | Deploys | How |
|---|---|---|
| agrixpert-infra | All AWS resources | `deploy.yml` on push to `main` (staging) or tag `v*` (prod) |
| agrixpert-api | API image | pushes to ECR, then triggers this repo's `deploy-api.yml` |
| agrixpert-admin | Admin portal files | `aws s3 sync` + CloudFront invalidation |
| agrixpert-mobile | App builds | EAS Build → Play Store (not AWS) |

Each repo has its own AWS role (GitHub OIDC, no stored keys). A role only trusts jobs of its own repo
that run in the matching GitHub environment (`staging` or `prod`), so required reviewers on the
`prod` environment gate every prod deploy.

## Values shared through SSM Parameter Store

| Parameter | Written by | Read by |
|---|---|---|
| `/agrixpert/<env>/api-image-tag` | `deploy-api.yml` | Api stack (deploy time) |
| `/agrixpert/<env>/api-url` | Api stack | admin deploy, EAS profiles |
| `/agrixpert/<env>/admin-bucket` | AdminWeb stack | admin deploy |
| `/agrixpert/<env>/admin-distribution-id` | AdminWeb stack | admin deploy |

## One-time setup (per AWS account; staging shown)

1. **Accounts.** AWS Organizations with management, `staging` and `prod` accounts. Sign in through
   IAM Identity Center. Turn on MFA and a billing alarm.
2. **GitHub.** Create the repos under one organization. In each of agrixpert-infra, agrixpert-api
   and agrixpert-admin: Settings → Environments → `staging` and `prod` (add required reviewers on
   `prod`).
3. **Bootstrap and Ci stack** (run locally with admin credentials for the account):
   ```sh
   pnpm install
   pnpm cdk bootstrap aws://<ACCOUNT_ID>/ap-south-1
   GITHUB_OWNER=<github-org> STAGING_ACCOUNT_ID=<id> pnpm cdk deploy AgriXpert-staging-Ci -c env=staging
   ```
   Outputs: `ApiDeployRoleArn`, `AdminDeployRoleArn`, `InfraDeployRoleArn`.
4. **Environment variables** (`staging` environment in each repo):

   | Repo | Variables / secrets |
   |---|---|
   | agrixpert-infra | `AWS_DEPLOY_ROLE_ARN` = InfraDeployRoleArn, `STAGING_ACCOUNT_ID` (`PROD_ACCOUNT_ID` on prod); optional `DOMAIN_NAME`, `HOSTED_ZONE_ID`, `ALARM_EMAIL`, `OTP_FIXED_CODE_NUMBERS`, `ADMIN_CERT_ARN_US_EAST_1` |
   | agrixpert-api | `AWS_DEPLOY_ROLE_ARN` = ApiDeployRoleArn; secret `INFRA_DISPATCH_TOKEN` (fine-grained token, Actions: write on agrixpert-infra only) |
   | agrixpert-admin | `AWS_DEPLOY_ROLE_ARN` = AdminDeployRoleArn |

5. **Infrastructure.** Push agrixpert-infra to `main`. The first run deploys everything except the
   Api stack, because no API image exists yet.
6. **App secret.** Fill the JWT key pair (and optionally a fixed OTP code for testers):
   ```sh
   ./scripts/init-app-secret.sh staging 246810
   ```
7. **API.** Push agrixpert-api to `main`. It pushes the image and triggers `deploy-api.yml`, which
   records the tag and creates the Api stack.
8. **Admin.** Push agrixpert-admin to `main`. It builds with the API URL from SSM and uploads.

Repeat for prod: tag `v*` here, `api-v*` in agrixpert-api, `admin-v*` in agrixpert-admin.

## Rolling back the API

Actions → Deploy API → Run workflow, with an earlier image tag (any commit SHA still in ECR; the
repository keeps the last 30 images).

## Staging OTP without SMS

Until DLT registration is approved, staging runs with `SMS_PROVIDER=log`: codes appear in the API's
CloudWatch log group (stream prefix `api`; search for `DEV SMS`). For testers' phones, set
`OTP_FIXED_CODE_NUMBERS` (comma-separated E.164 numbers, e.g. `+919999900001`) and the fixed code in
the app secret. Prod refuses to start with `SMS_PROVIDER=log` because no `aws` SMS sender exists yet;
that is intentional and is added once DLT is approved.

## Database

Flyway runs at API start-up. In M6, move prod migrations to a one-off ECS task before the service
update, and give the app a least-privilege database user instead of the RDS admin user.

## Not yet covered

- Admin portal custom domain needs an ACM certificate in **us-east-1** (CloudFront requirement).
- Restore test of an RDS snapshot (required before launch, spec section 6).
