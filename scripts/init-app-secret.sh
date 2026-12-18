#!/usr/bin/env bash
# Fills agrixpert/<env>/app in Secrets Manager with a fresh JWT RSA key pair, keeping the generated
# OTP_HASH_SECRET. Run once per environment after the Data stack is deployed, with credentials for
# that account:   ./infra/scripts/init-app-secret.sh staging [fixed-otp-code]
# Rotating the JWT keys logs every user out (their access tokens stop verifying).
set -euo pipefail

ENV_NAME="${1:?usage: init-app-secret.sh staging|prod [fixed-otp-code]}"
FIXED_CODE="${2:-}"
SECRET_ID="agrixpert/${ENV_NAME}/app"
REGION="ap-south-1"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$WORK/private.pem" 2>/dev/null
openssl pkey -in "$WORK/private.pem" -pubout -out "$WORK/public.pem"

CURRENT="$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$SECRET_ID" --query SecretString --output text)"
NEW="$(CURRENT="$CURRENT" PRIV="$(cat "$WORK/private.pem")" PUB="$(cat "$WORK/public.pem")" FIXED="$FIXED_CODE" node -e '
const s = JSON.parse(process.env.CURRENT);
s.JWT_PRIVATE_KEY = process.env.PRIV;
s.JWT_PUBLIC_KEY = process.env.PUB;
s.OTP_FIXED_CODE = process.env.FIXED;
process.stdout.write(JSON.stringify(s));')"

aws secretsmanager put-secret-value --region "$REGION" --secret-id "$SECRET_ID" --secret-string "$NEW" >/dev/null
echo "Updated $SECRET_ID (JWT keys${FIXED_CODE:+, fixed OTP code}). Restart the ECS service to pick it up."
