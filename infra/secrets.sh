#!/usr/bin/env bash
# The secrets set by hand (infra/terraform/secrets.sh). Never prints a value.
# Usage: infra/secrets.sh status                 which secrets have a value (from their versions, not their values);
#                                                fails if one every task gets has none (optional ones may be unset)
#        infra/secrets.sh status <VARIABLE>...   fails unless each of these has a value
#        infra/secrets.sh set <VARIABLE>         reads the value from stdin (hidden at a terminal) and stores it;
#                                                GITHUB_APP_PRIVATE_KEY only from a file: set ... < key.pem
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
  if [[ $# -gt 1 ]]; then required=("${@:2}") optional=(); else
    required=("${MANUAL_SECRETS[@]}" SESSION_SECRET INTERNAL_SECRET OPS_TOKEN DATABASE_URL) optional=("${OPTIONAL_SECRETS[@]}")
  fi
  for name in "${required[@]}"; do
    if has_value "$name"; then echo "set      $name"; else echo "missing  $name"; missing=1; fi
  done
  for name in "${optional[@]}"; do
    if has_value "$name"; then echo "set      $name"; else echo "unset    $name (optional)"; fi
  done
  exit $missing
  ;;
set)
  name=${2:-}
  settable=("${MANUAL_SECRETS[@]}" "${OPTIONAL_SECRETS[@]}")
  [[ " ${settable[*]} " == *" $name "* ]] || { echo "usage: $0 set <$(IFS='|'; echo "${settable[*]}")>" >&2; exit 2; }
  if [[ $name == GITHUB_APP_PRIVATE_KEY && -t 0 ]]; then echo "GITHUB_APP_PRIVATE_KEY is several lines: $0 set $name < key.pem" >&2; exit 2; fi
  if [[ -t 0 ]]; then read -rs -p "$name (input hidden): " value; echo; else value=$(cat); fi
  value=${value%$'\n'}
  [[ -n "$value" ]] || { echo "Empty value; nothing stored." >&2; exit 1; }
  if [[ $name == DISCORD_PUBLIC_KEY && ! $value =~ ^[0-9a-fA-F]{64}$ ]]; then echo "DISCORD_PUBLIC_KEY must be 64 hex characters." >&2; exit 1; fi
  if [[ $name == DISCORD_APPLICATION_ID && ! $value =~ ^[0-9]+$ ]]; then echo "DISCORD_APPLICATION_ID must be digits." >&2; exit 1; fi
  if [[ $name == OPS_READ_TOKEN && ! $value =~ ^[0-9A-Za-z_-]{32,}(,[0-9A-Za-z_-]{32,})*$ ]]; then
    echo "OPS_READ_TOKEN must be comma-separated tokens of at least 32 characters each (openssl rand -hex 32)." >&2; exit 1
  fi
  if [[ $name == ALARM_WEBHOOK_TOKEN && ! $value =~ ^[0-9A-Za-z_-]{32,512}$ ]]; then echo "ALARM_WEBHOOK_TOKEN must be 32 or more letters, digits, _ or - (openssl rand -hex 32)." >&2; exit 1; fi
  if [[ $name =~ ^GITHUB_APP_(INSTALLATION_)?ID$ && ! $value =~ ^[0-9]+$ ]]; then echo "$name must be digits." >&2; exit 1; fi
  # A PEM, newlines kept: a BEGIN line, base64 lines, the matching END line.
  pem=$'^-----BEGIN ([A-Z ]*)PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END ([A-Z ]*)PRIVATE KEY-----$'
  if [[ $name == GITHUB_APP_PRIVATE_KEY ]] && ! [[ $value =~ $pem && ${BASH_REMATCH[1]} == "${BASH_REMATCH[2]}" ]]; then
    echo "GITHUB_APP_PRIVATE_KEY must be a PEM private key (-----BEGIN ... PRIVATE KEY----- to -----END ... PRIVATE KEY-----)." >&2; exit 1
  fi
  file=$(mktemp); trap 'rm -f "$file"' EXIT; chmod 600 "$file"
  printf %s "$value" > "$file"
  aws secretsmanager put-secret-value --secret-id "$SECRET_PREFIX/$name" --secret-string "file://$file" --query VersionId --output text >/dev/null
  echo "stored $name"
  ;;
*) echo "usage: $0 status [VARIABLE...] | set <VARIABLE>" >&2; exit 2 ;;
esac
