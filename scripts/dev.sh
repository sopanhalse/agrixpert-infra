#!/usr/bin/env bash
# Low-cost "dev" environment on AWS (one EC2 instance). Run from Git Bash in agrixpert-infra, with
# AWS credentials for the account (aws sso login / aws configure). See DEPLOYMENT.md → Dev environment.
#
#   ./scripts/dev.sh bootstrap          once per account: CDK bootstrap for ap-south-1
#   ./scripts/dev.sh up                 create/update the AWS resources (ALARM_EMAIL=you@x for a budget alert)
#   ./scripts/dev.sh api                build the API image locally, push to ECR, roll out
#   ./scripts/dev.sh admin              build the admin portal against the dev API, upload, roll out
#   ./scripts/dev.sh info               URLs and admin sign-in
#   ./scripts/dev.sh logs [lines]       API logs (OTP codes appear as [DEV SMS])
#   ./scripts/dev.sh otp <code> <nums>  fixed OTP for test numbers, e.g. otp 246810 +919999900001,+919999900002
#   ./scripts/dev.sh status | restart
#   ./scripts/dev.sh stop | start       stop the server when not testing (saves instance hours)
#   ./scripts/dev.sh down               delete everything, including the database
set -euo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' # Git Bash: keep /agrixpert/... arguments as-is
export AWS_REGION=ap-south-1 AWS_DEFAULT_REGION=ap-south-1 AWS_PAGER=""

INFRA_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT_DIR="$(cd "$INFRA_DIR/.." && pwd)"
STACK=AgriXpert-dev

aws_() { aws "$@" | tr -d '\r'; }
output() {
  aws_ cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

# Runs a shell command on the server through SSM Run Command and prints its output.
remote() {
  local instance json id status
  instance="$(output InstanceId)"
  json=".ssm-cmd-$$.json"
  node -e 'process.stdout.write(JSON.stringify({commands: [process.argv[1]]}))' "$1" > "$INFRA_DIR/$json"
  id="$(cd "$INFRA_DIR" && aws_ ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
    --timeout-seconds 900 --parameters "file://$json" --query Command.CommandId --output text)"
  rm -f "$INFRA_DIR/$json"
  aws ssm wait command-executed --command-id "$id" --instance-id "$instance" 2>/dev/null || true
  status="$(aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query Status --output text)"
  aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query StandardOutputContent --output text
  if [ "$status" != Success ]; then
    aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query StandardErrorContent --output text >&2
    echo "Remote command $status" >&2
    return 1
  fi
}

wait_healthy() {
  local url="$1/actuator/health"
  echo "Waiting for $url ..."
  for _ in $(seq 1 60); do
    if curl -fsS --max-time 5 "$url" 2>/dev/null | grep -q '"UP"'; then echo "API is UP"; return 0; fi
    sleep 5
  done
  echo "API not healthy after 5 minutes. Check: ./scripts/dev.sh logs" >&2
  return 1
}

cmd="${1:-help}"
case "$cmd" in
  bootstrap)
    account="$(aws_ sts get-caller-identity --query Account --output text)"
    (cd "$INFRA_DIR" && pnpm cdk bootstrap "aws://$account/ap-south-1")
    ;;
  up)
    (cd "$INFRA_DIR" && pnpm cdk deploy "$STACK" -c env=dev --require-approval never "${@:2}")
    echo "Server is installing Docker and starting (2-4 minutes). Next: ./scripts/dev.sh api"
    ;;
  api)
    ecr="$(output EcrUri)"; arch="$(output Arch)"; tag="$(date +%Y%m%d-%H%M%S)"
    aws_ ecr get-login-password | docker login --username AWS --password-stdin "${ecr%%/*}"
    (cd "$ROOT_DIR/agrixpert-api" && docker build --platform "linux/$arch" -t "$ecr:$tag" . && docker push "$ecr:$tag")
    remote "/opt/agrixpert/update.sh api $tag"
    wait_healthy "$(output ApiUrl)"
    ;;
  admin)
    api_url="$(output ApiUrl)"; bucket="$(output ArtifactsBucket)"
    (cd "$ROOT_DIR/agrixpert-admin" && NEXT_PUBLIC_API_URL="$api_url" pnpm build \
      && aws s3 sync out "s3://$bucket/admin/" --delete --only-show-errors)
    remote "/opt/agrixpert/update.sh admin"
    echo "Admin portal: $(output AdminUrl)"
    echo "Note: agrixpert-admin/out now points at the dev API; run 'pnpm build' again for local use."
    ;;
  info)
    echo "API:          $(output ApiUrl)   (Swagger: $(output ApiUrl)/swagger-ui)"
    echo "Admin portal: $(output AdminUrl)"
    echo "Admin email:  $(output AdminEmail)"
    echo "Admin pass:   $(aws_ ssm get-parameter --name /agrixpert/dev/admin-password --with-decryption --query Parameter.Value --output text)"
    echo "Mobile:       cd ../agrixpert-mobile && EXPO_PUBLIC_API_URL=$(output ApiUrl) pnpm expo start"
    ;;
  logs)    remote "/opt/agrixpert/update.sh logs ${2:-150} ${3:-api}" ;;
  otp)     remote "/opt/agrixpert/update.sh otp '${2:?code}' '${3:?comma-separated +91 numbers}'" ;;
  status)  remote "/opt/agrixpert/update.sh status" ;;
  restart) remote "/opt/agrixpert/update.sh restart ${2:-api}" ;;
  stop)    aws_ ec2 stop-instances --instance-ids "$(output InstanceId)" --query 'StoppingInstances[0].CurrentState.Name' --output text ;;
  start)
    aws_ ec2 start-instances --instance-ids "$(output InstanceId)" --query 'StartingInstances[0].CurrentState.Name' --output text
    wait_healthy "$(output ApiUrl)"
    ;;
  down)
    read -r -p "Delete the dev environment and ALL its data? Type 'delete': " answer
    [ "$answer" = delete ] || { echo "Cancelled"; exit 1; }
    (cd "$INFRA_DIR" && pnpm cdk destroy "$STACK" -c env=dev --force)
    aws_ ssm delete-parameter --name /agrixpert/dev/admin-password 2>/dev/null || true
    ;;
  *) sed -n '2,16p' "$0" ;;
esac
