#!/usr/bin/env bash
# The triage agent's alarm channel (docs/operations/triage-agent.md, "AWS alarms"): the steps that touch its token,
# so the token is never typed, printed or left in a shell's history. It lives in Secrets Manager
# (camel-bots/ALARM_WEBHOOK_TOKEN); camelRun's channel and EventBridge's connection each get a copy.
# Usage: infra/alarm-connection.sh token      make the token (64 hex characters) and store it; refuses if there is one
#        infra/alarm-connection.sh channel    make (or update) the relay's definition and webhook channel in camelRun,
#                                             with the nodes' CAMELRUN_API_KEY and the token, both read from Secrets
#                                             Manager into that one process's environment; prints the channel's id
#        infra/alarm-connection.sh connect    make (or update) the EventBridge connection <name>-alarm-webhook, which
#                                             sends the token in the x-alarm-token header (Terraform looks it up)
#        infra/alarm-connection.sh rotate     a new token: stored, then set on the channel and the connection
#        infra/alarm-connection.sh test <alarm name>   set that alarm to ALARM by hand (CloudWatch puts it back at its
#                                             next evaluation): its email goes out as usual, and the change should
#                                             show in scripts/ops.ts triage within a minute
#        infra/alarm-connection.sh remove     delete the connection (after triage_alarm_channel is emptied and applied)
# Needs AWS credentials for the account in infra/config.sh. PUBLIC_URL and CAMELRUN_URL change the app and the
# runtime the channel is for (production's by default).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/config.sh"
aws() { command aws --region "$REGION" "$@"; }
connection=$NAME-alarm-webhook
header=x-alarm-token
[[ "$(command aws sts get-caller-identity --query Account --output text)" == "$ACCOUNT_ID" ]] || { echo "AWS credentials are not for $ACCOUNT_ID." >&2; exit 1; }

secret() { aws secretsmanager get-secret-value --secret-id "$SECRET_PREFIX/$1" --query SecretString --output text; }

store_token() { openssl rand -hex 32 | "$here/secrets.sh" set ALARM_WEBHOOK_TOKEN; }

channel() {
  "$here/secrets.sh" status ALARM_WEBHOOK_TOKEN CAMELRUN_API_KEY >/dev/null || { echo "ALARM_WEBHOOK_TOKEN or CAMELRUN_API_KEY has no value ($0 token)." >&2; exit 1; }
  # In the child's environment only: neither on a command line nor echoed.
  CAMELRUN_API_KEY=$(secret CAMELRUN_API_KEY) ALARM_WEBHOOK_TOKEN=$(secret ALARM_WEBHOOK_TOKEN) \
    node --experimental-strip-types --disable-warning=ExperimentalWarning "$here/../scripts/triage-agent.ts" --alarms --apply \
    ${PUBLIC_URL:+--public-url "$PUBLIC_URL"} ${CAMELRUN_URL:+--camelrun-url "$CAMELRUN_URL"}
}

connect() {
  "$here/secrets.sh" status ALARM_WEBHOOK_TOKEN >/dev/null || { echo "ALARM_WEBHOOK_TOKEN has no value ($0 token)." >&2; exit 1; }
  file=$(mktemp); trap 'rm -f "$file"' EXIT; chmod 600 "$file"
  secret ALARM_WEBHOOK_TOKEN | jq -Rc --arg header "$header" '{ApiKeyAuthParameters: {ApiKeyName: $header, ApiKeyValue: .}}' > "$file"
  if aws events describe-connection --name "$connection" >/dev/null 2>&1; then
    aws events update-connection --name "$connection" --authorization-type API_KEY --auth-parameters "file://$file" --query ConnectionState --output text
    echo "updated $connection"
  else
    aws events create-connection --name "$connection" --description "The triage agent's alarm channel on camelRun: sends its token" \
      --authorization-type API_KEY --auth-parameters "file://$file" --query ConnectionState --output text
    echo "created $connection"
  fi
}

case "${1:-}" in
token)
  if "$here/secrets.sh" status ALARM_WEBHOOK_TOKEN >/dev/null 2>&1; then echo "ALARM_WEBHOOK_TOKEN has a value already ($0 rotate makes a new one)." >&2; exit 1; fi
  store_token ;;
channel) channel ;;
connect) connect ;;
rotate) store_token; channel; connect ;;
test)
  alarm=${2:-}
  [[ $alarm == "$NAME"-* ]] || { echo "usage: $0 test <alarm name> (one of this service's: $NAME-...)" >&2; exit 2; }
  aws cloudwatch set-alarm-state --alarm-name "$alarm" --state-value ALARM --state-reason "Set by hand to test the triage alarm channel (infra/alarm-connection.sh test)"
  echo "$alarm set to ALARM. Its email goes out as usual; CloudWatch sets it back at its next evaluation. Then: scripts/ops.ts triage --since 1h" ;;
remove)
  aws events delete-connection --name "$connection" --query ConnectionState --output text
  echo "deleted $connection" ;;
*) echo "usage: $0 token | channel | connect | rotate | test <alarm name> | remove" >&2; exit 2 ;;
esac
