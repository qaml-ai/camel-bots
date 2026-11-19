#!/usr/bin/env bash
# Guarded Terraform apply for camel-bots (infra/terraform). Every run:
#   1. fetches production's settings (prod.tfvars, in the state bucket) and applies any <variable>=<value> arguments
#      to them, showing the change;
#   2. plans against them and lists every resource change;
#   3. refuses a plan that deletes or replaces anything, unless ALLOW_DESTROY names every such address (space
#      separated), refuses to start tasks (node_count or gateway_count above 0) while a secret has no value, and
#      refuses to wire an optional secret into the tasks (inject_ops_read_token, inject_github_app, inject_roblox_oauth, inject_twitch) before it has one,
#      and refuses mail_feedback_enabled before mail_feedback_email has confirmed its SNS subscription;
#   4. applies the saved plan only after you type "apply" (or CONFIRM=apply when not at a terminal), and only then
#      uploads the changed prod.tfvars;
#   5. when the plan replaces the task definition of a service with tasks, rolls both services out with ecs-deploy.sh
#      and the image they run (read before applying; NO_ROLL=1: no roll), and fails if that roll does.
# Usage: infra/apply.sh                                 plan and apply main's configuration as it is
#        infra/apply.sh node_count=2 gateway_count=2    change settings (README.md, "Scaling up")
# Needs AWS credentials for 904534089871 and CLOUDFLARE_API_TOKEN (DNS edit on camelai.com).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source "$here/config.sh"
export AWS_REGION=$REGION
cd "$here/terraform"

[[ "$(aws sts get-caller-identity --query Account --output text)" == "$ACCOUNT_ID" ]] || { echo "AWS credentials are not for $ACCOUNT_ID." >&2; exit 1; }
# Cloudflare's tokens are 40 characters; reject an empty or pasted placeholder before planning.
[[ -n "${CLOUDFLARE_API_TOKEN:-}" && ${#CLOUDFLARE_API_TOKEN} -ge 20 && $CLOUDFLARE_API_TOKEN =~ ^[A-Za-z0-9_-]+$ ]] \
  || { echo "Set CLOUDFLARE_API_TOKEN to a Cloudflare API token with DNS edit on camelai.com (not a placeholder)." >&2; exit 1; }

work=$(mktemp -d -t camel-bots-apply.XXXXXX)
trap 'rm -rf "$work"' EXIT
tfvars=$work/prod.tfvars
echo "==> Fetching prod.tfvars"
aws s3 cp --only-show-errors "$TFVARS_S3" "$tfvars"
cp "$tfvars" "$tfvars.orig"
for setting in "$@"; do
  [[ $setting =~ ^([a-z_][a-z0-9_]*)=(.*)$ ]] || { echo "Arguments are <variable>=<value>, not '$setting'." >&2; exit 2; }
  key=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]}
  [[ $value =~ ^[0-9]+$|^true$|^false$|^\".*\"$ ]] || value="\"$value\""
  grep -Ev "^[[:space:]]*${key}[[:space:]]*=" "$tfvars" > "$tfvars.new" || true
  mv "$tfvars.new" "$tfvars"
  echo "$key = $value" >> "$tfvars"
done
if ! diff -q "$tfvars.orig" "$tfvars" >/dev/null; then echo "    prod.tfvars change:"; diff "$tfvars.orig" "$tfvars" | sed 's/^/      /' || true; fi

echo "==> tofu init"; tofu init -input=false >/dev/null
plan=$work/plan
echo "==> tofu plan"
tofu plan -input=false -lock-timeout=60s -var-file="$tfvars" -out="$plan" >"$work/plan.log" 2>&1 || { cat "$work/plan.log"; exit 1; }
tofu show -json "$plan" > "$plan.json"
jq -r '.resource_changes[] | select(.change.actions != ["no-op"] and .change.actions != ["read"]) | "\(.change.actions | join("+"))\t\(.address)"' "$plan.json" > "$plan.changes"
# A moved block re-addresses state without touching the resource, so its actions are a no-op and it would look like
# nothing to do. It is work all the same: while the plan is skipped, the state keeps the old address and every later
# plan offers the move again (2026-11-01: the retirement's fourteen moves were reported as "Nothing to do").
jq -r '.resource_changes[] | select(.previous_address != null) | "moved\t\(.previous_address) -> \(.address)"' "$plan.json" >> "$plan.changes"
LC_ALL=C sort -o "$plan.changes" "$plan.changes"
echo; echo "==> Changes"
if [[ -s "$plan.changes" ]]; then column -t -s $'\t' "$plan.changes"; else echo "    none"; fi
grep -E '^Plan:|No changes' "$work/plan.log" || true

# Deletes and replacements only by name.
destroying=$(awk -F'\t' '$1 ~ /delete/ {print $2}' "$plan.changes")
for address in $destroying; do
  [[ " ${ALLOW_DESTROY:-} " == *" $address "* ]] || { echo "!! The plan deletes or replaces $address. Not applying (name it in ALLOW_DESTROY if that is intended)." >&2; exit 1; }
done

# No tasks before every secret has a value: a task cannot start without them, and would be retried forever.
counts=$(jq -r '[.variables.node_count.value, .variables.gateway_count.value] | add' "$plan.json")
if (( counts > 0 )); then
  "$here/secrets.sh" status >/dev/null || { "$here/secrets.sh" status || true; echo "!! node_count/gateway_count above 0 while a secret is missing. Not applying." >&2; exit 1; }
fi

# Each optional secret is wired into the tasks only once it has a value (infra/terraform/secrets.tf).
if [[ "$(jq -r '.variables.inject_ops_read_token.value' "$plan.json")" == true ]]; then
  "$here/secrets.sh" status OPS_READ_TOKEN >/dev/null || { echo "!! inject_ops_read_token=true while OPS_READ_TOKEN has no value (infra/secrets.sh set OPS_READ_TOKEN first). Not applying." >&2; exit 1; }
fi
if [[ "$(jq -r '.variables.inject_camelrun_webhook_secret.value' "$plan.json")" == true ]]; then
  "$here/secrets.sh" status CAMELRUN_WEBHOOK_SECRET >/dev/null || { echo "!! inject_camelrun_webhook_secret=true while CAMELRUN_WEBHOOK_SECRET has no value (infra/secrets.sh set CAMELRUN_WEBHOOK_SECRET first). Not applying." >&2; exit 1; }
fi
if [[ "$(jq -r '.variables.inject_erlc_api_key.value' "$plan.json")" == true ]]; then
  "$here/secrets.sh" status ERLC_API_KEY >/dev/null || { echo "!! inject_erlc_api_key=true while ERLC_API_KEY has no value (infra/secrets.sh set ERLC_API_KEY first). Not applying." >&2; exit 1; }
fi
if [[ "$(jq -r '.variables.inject_roblox_oauth.value' "$plan.json")" == true ]]; then
  for name in ROBLOX_CLIENT_ID ROBLOX_CLIENT_SECRET; do
    "$here/secrets.sh" status "$name" >/dev/null || { echo "!! inject_roblox_oauth=true while $name has no value (infra/secrets.sh set $name first). Not applying." >&2; exit 1; }
  done
fi
if [[ "$(jq -r '.variables.inject_github_app.value' "$plan.json")" == true ]]; then
  for name in GITHUB_APP_ID GITHUB_APP_INSTALLATION_ID GITHUB_APP_PRIVATE_KEY; do
    "$here/secrets.sh" status "$name" >/dev/null || { echo "!! inject_github_app=true while $name has no value (infra/secrets.sh set $name first). Not applying." >&2; exit 1; }
  done
fi
if [[ "$(jq -r '.variables.inject_discord_signin.value' "$plan.json")" == true ]]; then
  for name in DISCORD_SIGNIN_CLIENT_ID DISCORD_SIGNIN_CLIENT_SECRET; do
    "$here/secrets.sh" status "$name" >/dev/null || { echo "!! inject_discord_signin=true while $name has no value (infra/secrets.sh set $name first). Not applying." >&2; exit 1; }
  done
fi
if [[ "$(jq -r '.variables.inject_twitch.value' "$plan.json")" == true ]]; then
  for name in TWITCH_CLIENT_ID TWITCH_CLIENT_SECRET TWITCH_EVENTSUB_SECRET; do
    "$here/secrets.sh" status "$name" >/dev/null || { echo "!! inject_twitch=true while $name has no value (infra/secrets.sh set $name first). Not applying." >&2; exit 1; }
  done
fi
if [[ "$(jq -r '.variables.triage.value' "$plan.json")" == true && "$(jq -r '.variables.inject_github_app.value' "$plan.json")" != true ]]; then
  echo "!! triage=true without inject_github_app=true: the triage tool server would stay off. Not applying." >&2; exit 1
fi
if [[ "$(jq -r '.variables.bot_journey_enabled.value' "$plan.json")" == true ]]; then
  for name in BOT_JOURNEY_SALES_SECRET BOT_JOURNEY_EXPORT_SECRET; do
    "$here/secrets.sh" status "$name" >/dev/null || { echo "!! bot_journey_enabled=true while $name has no value. Not applying." >&2; exit 1; }
  done
fi
# Real issues only from a server that is on, with the App's credentials (triage=true needs inject_github_app=true, above).
if [[ "$(jq -r '.variables.triage_writes.value' "$plan.json")" == on && "$(jq -r '.variables.triage.value' "$plan.json")" != true ]]; then
  echo "!! triage_writes=on without triage=true: nothing would be written. Not applying." >&2; exit 1
fi
if [[ "$(jq -r '.variables.triage_alarms.value' "$plan.json")" == true && "$(jq -r '.variables.triage.value' "$plan.json")" != true ]]; then
  echo "!! triage_alarms=true without triage=true: no alarm would be read. Not applying." >&2; exit 1
fi
# The nodes start sending in the feedback configuration set only once its bounces and complaints reach someone: the
# address's subscription to the topic confirmed (terraform/mail.tf; terraform/README.md, "Bounces and complaints").
# Once it is on, an unconfirmed subscription only warns, so that an apply can subscribe the address again.
if [[ "$(jq -r '.variables.mail_feedback_enabled.value' "$plan.json")" == true ]]; then
  feedback_email=$(jq -r '.variables.mail_feedback_email.value' "$plan.json")
  feedback_topic="arn:aws:sns:$REGION:$ACCOUNT_ID:$(jq -r '.variables.name.value' "$plan.json")-mail-feedback"
  subscription=$(aws sns list-subscriptions-by-topic --topic-arn "$feedback_topic" --output json 2>/dev/null | jq -r --arg email "$feedback_email" \
    '[.Subscriptions[] | select(.Protocol == "email" and (.Endpoint | ascii_downcase) == ($email | ascii_downcase)) | .SubscriptionArn | select(startswith("arn:"))][0] // empty' || true)
  pending=$([[ -n "$subscription" ]] && aws sns get-subscription-attributes --subscription-arn "$subscription" --query Attributes.PendingConfirmation --output text 2>/dev/null || echo true)
  if [[ "$pending" != false ]]; then
    unconfirmed="$feedback_email has not confirmed its subscription to $feedback_topic (Confirm subscription, in its first email)"
    grep -Eq '^[[:space:]]*mail_feedback_enabled[[:space:]]*=[[:space:]]*true' "$tfvars.orig" \
      || { echo "!! mail_feedback_enabled=true while $unconfirmed. Not applying." >&2; exit 1; }
    echo "!! Warning: $unconfirmed: bounces and complaints reach no one until it does." >&2
  fi
fi

if [[ ! -s "$plan.changes" ]] && diff -q "$tfvars.orig" "$tfvars" >/dev/null; then echo "Nothing to do."; exit 0; fi

# The services ignore task_definition (terraform/ecs.tf), so a definition this plan creates or replaces reaches the
# running tasks only through a deploy: after applying, ecs-deploy.sh rolls both services with the image they run now,
# read here, before applying. It deploys one tag to both, so the services that run tasks must agree on it. A service
# this plan creates starts on Terraform's definition, and one planned at 0 tasks has nothing to roll.
roll_tag=
roll_services=() roll_definitions=()
read -r -a active <<<"$(jq -r '. as $plan | {nodes: "node_count", gateway: "gateway_count"} | to_entries[]
  | select($plan.variables[.value].value > 0) | .key
  | select(. as $key | all($plan.resource_changes[]; .address != "aws_ecs_service.app[\"\($key)\"]" or (.change.actions | index("create") | not)))' "$plan.json" | tr '\n' ' ')"
changed=$(jq -r --arg active "${active[*]}" '. as $plan | [$active | splits(" ") | select(. as $key | any($plan.resource_changes[];
  .address == "aws_ecs_task_definition.app[\"\($key)\"]" and (.change.actions | index("create"))))] | join(" ")' "$plan.json")
if [[ -n $changed && ${NO_ROLL:-0} == 1 ]]; then
  echo "==> Not rolling the new task definitions (NO_ROLL=1)"
elif [[ -n $changed ]]; then
  prefix="$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com/$ECR_REPOSITORY:"
  for key in "${active[@]}"; do
    service=${SERVICES[0]}; [[ $key == nodes ]] || service=${SERVICES[1]}
    definition=$(aws ecs describe-services --cluster "$CLUSTER" --services "$service" --query 'services[0].taskDefinition' --output text) \
      || { echo "!! Cannot read $service's task definition. Not applying (NO_ROLL=1 applies without rolling)." >&2; exit 1; }
    [[ $definition =~ ^arn:aws:ecs:.*:[0-9]+$ ]] \
      || { echo "!! $service has no task definition ('$definition'). Not applying (NO_ROLL=1 applies without rolling)." >&2; exit 1; }
    image=$(aws ecs describe-task-definition --task-definition "$definition" \
      --query "taskDefinition.containerDefinitions[?name=='$CONTAINER'].image | [0]" --output text) \
      || { echo "!! Cannot read $service's image. Not applying (NO_ROLL=1 applies without rolling)." >&2; exit 1; }
    tag=${image#"$prefix"}
    [[ $image == "$prefix"* && $tag =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] \
      || { echo "!! $service runs '$image', not a tag in $ECR_REPOSITORY. Not applying (NO_ROLL=1 applies without rolling)." >&2; exit 1; }
    [[ -z $roll_tag || $roll_tag == "$tag" ]] \
      || { echo "!! The services run different images ($roll_tag, $tag): a deploy may be under way. Not applying; try again once it has finished, or NO_ROLL=1." >&2; exit 1; }
    roll_tag=$tag roll_services+=("$service") roll_definitions+=("$definition")
  done
  aws ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids imageTag="$roll_tag" >/dev/null \
    || { echo "!! The running image $roll_tag is not in ECR. Not applying (NO_ROLL=1 applies without rolling)." >&2; exit 1; }
  echo "==> After applying, rolls both services with their running image, $roll_tag (infra/ecs-deploy.sh $roll_tag)"
fi

if [[ -t 0 ]]; then read -r -p "Type apply to apply this plan and save prod.tfvars: " answer; else answer=${CONFIRM:-}; fi
[[ $answer == apply ]] || { echo "Not applied; prod.tfvars unchanged."; exit 0; }
tofu apply -input=false "$plan"
if ! diff -q "$tfvars.orig" "$tfvars" >/dev/null; then
  aws s3 cp --only-show-errors "$tfvars" "$TFVARS_S3"; echo "    prod.tfvars saved"
fi
[[ -n $roll_tag ]] || exit 0
roll_failed="!! Applied, but the new task definitions are not rolled out"
# A deploy while applying moved a service: rolling the image read before would undo it.
for index in "${!roll_services[@]}"; do
  now=$(aws ecs describe-services --cluster "$CLUSTER" --services "${roll_services[$index]}" --query 'services[0].taskDefinition' --output text || echo unreadable)
  [[ $now == "${roll_definitions[$index]}" ]] || {
    echo "$roll_failed by this script: ${roll_services[$index]} moved from ${roll_definitions[$index]##*/} to ${now##*/} while applying" >&2
    echo "   (a deploy?). If its running definition lacks this apply's change, once no deploy is running: infra/ecs-deploy.sh <its tag>" >&2
    exit 1
  }
done
echo "==> Rolling both services with $roll_tag (infra/ecs-deploy.sh $roll_tag)"
"$here/ecs-deploy.sh" "$roll_tag" || {
  echo "$roll_failed, or not healthy: see ecs-deploy.sh's output above. After fixing, roll again (only):" >&2
  echo "   infra/ecs-deploy.sh $roll_tag" >&2
  exit 1
}
