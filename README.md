# agrixpert-infra

AWS infrastructure for AgriXpert, as AWS CDK (TypeScript), in ap-south-1.

| Stack | Contents |
|---|---|
| `AgriXpert-<env>-Ci` | ECR repository, GitHub OIDC provider, one deploy role per repository |
| `AgriXpert-<env>-Network` | VPC over 2 AZs, NAT, S3 and Secrets Manager endpoints |
| `AgriXpert-<env>-Data` | RDS PostgreSQL 16, S3 buckets (problem media; expert documents with KMS), app secret |
| `AgriXpert-<env>-AdminWeb` | S3 + CloudFront for the admin portal |
| `AgriXpert-<env>-Api` | ECS Fargate + ALB (WebSockets), WAF, alarms |

How to deploy, and how the other repositories plug in: [DEPLOYMENT.md](DEPLOYMENT.md).

```sh
pnpm install
pnpm typecheck
pnpm test            # synth staging and prod
pnpm cdk diff -c env=staging
```
