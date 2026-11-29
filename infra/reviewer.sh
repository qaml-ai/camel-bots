#!/usr/bin/env bash
# DEPRECATED: assumes ECS Exec into a running app task. See docs/operations/workers-migration-cleanup.md
# on chore/workers-migration-cleanup.
#
#   infra/reviewer.sh <email>          # set its password: the one in PASSWORD_FILE, else a new one generated into it
#   infra/reviewer.sh list             # the password accounts
#
# The password stays in PASSWORD_FILE (default ~/.config/camel-bots/password-<email's local part>, mode 0600) and is
# never printed or sent anywhere: its scrypt hash is made here, and only the hash goes to a nodes task (ECS Exec),
# which writes it to the database. Setting a new password signs the account's password sessions out.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/config.sh"
aws() { command aws --region "$REGION" "$@"; }
[[ $# -eq 1 ]] || { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

task=$(aws ecs list-tasks --cluster "$CLUSTER" --service-name "${SERVICES[0]}" --query 'taskArns[0]' --output text)
[[ "$task" == arn:* ]] || { echo "No running ${SERVICES[0]} task" >&2; exit 1; }
script="node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/reviewer-account.ts"
run() { aws ecs execute-command --cluster "$CLUSTER" --task "$task" --container "$CONTAINER" --interactive --command "$1"; }

if [[ "$1" == list ]]; then run "$script list"; exit 0; fi
email=$1
[[ "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || { echo "Not an email address: $email" >&2; exit 2; }
umask 077
file=${PASSWORD_FILE:-$HOME/.config/camel-bots/password-${email%%@*}}
mkdir -p "$(dirname "$file")"
if [[ ! -s "$file" ]]; then
  # 24 random bytes, base64url: 32 characters.
  openssl rand -base64 24 | tr '+/' '-_' | tr -d '=\n' > "$file"
  echo "Generated a password into $file"
fi
hash=$(cd "$here/.." && node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/reviewer-account.ts hash < "$file")
run "$script set $email $hash"
echo "The password is in $file (not shown). Put it in the password manager and in the app's review details."
