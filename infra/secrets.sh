#!/usr/bin/env bash
# The secrets set by hand (infra/terraform/secrets.sh). Never prints a value.
# Usage: infra/secrets.sh status          which secrets have a value (from their versions, not their values)
#        infra/secrets.sh set <VARIABLE>  reads the value from stdin (hidden at a terminal) and stores it
# Tasks read secrets only when they start: after changing one, redeploy (infra/ecs-deploy.sh <running tag>).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/config.sh"
aws() { command aws --region "$REGION" "$@"; }

has_value() {
  [[ -n "$(aws secretsmanager list-secret-version-ids --secret-id "$SECRET_PREFIX/$1" \
    --query 'Versions[?contains(VersionStages, `AWSCURRENT`)].VersionId' --output text 2>/dev/null)" ]]
}

case "${1:-}" in
status)
  missing=0
  for name in "${MANUAL_SECRETS[@]}" SESSION_SECRET INTERNAL_SECRET DATABASE_URL; do
    if has_value "$name"; then echo "set      $name"; else echo "missing  $name"; missing=1; fi
  done
  exit $missing
  ;;
set)
  name=${2:-}
  [[ " ${MANUAL_SECRETS[*]} " == *" $name "* ]] || { echo "usage: $0 set <${MANUAL_SECRETS[*]// /|}>" >&2; exit 2; }
  if [[ -t 0 ]]; then read -rs -p "$name (input hidden): " value; echo; else value=$(cat); fi
  value=${value%$'\n'}
  [[ -n "$value" ]] || { echo "Empty value; nothing stored." >&2; exit 1; }
  if [[ $name == DISCORD_PUBLIC_KEY && ! $value =~ ^[0-9a-fA-F]{64}$ ]]; then echo "DISCORD_PUBLIC_KEY must be 64 hex characters." >&2; exit 1; fi
  if [[ $name == DISCORD_APPLICATION_ID && ! $value =~ ^[0-9]+$ ]]; then echo "DISCORD_APPLICATION_ID must be digits." >&2; exit 1; fi
  file=$(mktemp); trap 'rm -f "$file"' EXIT; chmod 600 "$file"
  printf %s "$value" > "$file"
  aws secretsmanager put-secret-value --secret-id "$SECRET_PREFIX/$name" --secret-string "file://$file" --query VersionId --output text >/dev/null
  echo "stored $name"
  ;;
*) echo "usage: $0 status | set <VARIABLE>" >&2; exit 2 ;;
esac
