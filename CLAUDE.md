# agrixpert-infra — working rules

AWS CDK (TypeScript) for AgriXpert. Spec and decisions: agrixpert-docs. Deployment flow across repos:
[DEPLOYMENT.md](DEPLOYMENT.md).

- Region is always ap-south-1. Staging and prod are separate accounts; `-c env=staging|prod`.
- `-c env=dev` is a separate single-instance stack (`lib/dev-stack.ts`, `scripts/dev.sh`) for
  low-cost testing. Keep it free-tier friendly: no NAT, ALB, RDS, KMS keys or Secrets Manager.
- Values other repositories need go into SSM Parameter Store under `/agrixpert/<env>/` (see
  `params()` in `lib/config.ts`). Never ask another repo to parse CloudFormation outputs.
- Each deploying repository has its own least-privilege role in `lib/ci-stack.ts`. Grant a new
  permission to the one role that needs it, scoped to specific resources.
- Stateful resources (RDS, expert documents bucket, KMS key) keep `RETAIN`/`SNAPSHOT` removal
  policies in prod. Do not rename their construct IDs: that replaces the resource and loses data.
- Run `pnpm typecheck && pnpm test` (synth both environments) before calling a change done, and
  review `pnpm cdk diff -c env=staging` for replacements.
- Update DEPLOYMENT.md in the same change when the flow, roles or parameters change.
