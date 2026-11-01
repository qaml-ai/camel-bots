#!/usr/bin/env bash
# Deploy camel-bots to its ECS services (infra/terraform/ecs.tf): build and push the image from this checkout,
# register a new task definition revision for each service with it, roll the services, and wait until the new tasks
# are healthy.
# Usage: infra/ecs-deploy.sh           build and push this checkout, then deploy it
#        infra/ecs-deploy.sh <tag>     deploy an image already in ECR (no build)
#
# Each new revision copies its family's latest and swaps only the image, so settings Terraform changed (environment,
# secrets, cpu/memory) ship with the next deploy. To ship a settings change alone, redeploy the running tag.
# A service at 0 tasks gets the revision but nothing to wait for. Both services start the new task before stopping the
# old one (the gateway's overlap is safe: gateway messages are claimed once in Postgres).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
source "$here/config.sh"
aws() { command aws --region "$REGION" "$@"; }
registry="$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com"

if [[ $# -gt 0 ]]; then
  tag=$1
  aws ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids imageTag="$tag" >/dev/null \
    || { echo "No image $ECR_REPOSITORY:$tag in ECR" >&2; exit 1; }
else
  tag=$(git -C "$repo" rev-parse --short=12 HEAD)
  if [[ -n "$(git -C "$repo" status --porcelain -- src web migrations docs sandbox native package.json package-lock.json Dockerfile)" ]]; then
    tag="$tag-dirty-$(date +%Y%m%d%H%M%S)"
  fi
fi
image="$registry/$ECR_REPOSITORY:$tag"

if [[ $# -eq 0 ]]; then
  echo "==> Building $image"
  aws ecr get-login-password | docker login --username AWS --password-stdin "$registry" >/dev/null
  if aws ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids imageTag="$tag" >/dev/null 2>&1; then
    echo "image already pushed"
  else
    docker buildx build --platform linux/arm64 --provenance=false --build-arg BASE_REGISTRY="$registry/ecr-public/docker/library" \
      -t "$image" --push "$repo"
  fi
fi

declare -A revision
old_tasks=()
# When the rollout starts, for the deploy check at the end.
rolled_ms=$(($(date +%s) * 1000))
for service in "${SERVICES[@]}"; do
  # Snapshot predecessors before replacing PRIMARY. Deployment metadata can disappear before containers exit.
  predecessor_arns=$(aws ecs list-tasks --cluster "$CLUSTER" --service-name "$service" --desired-status RUNNING --query taskArns --output text)
  read -r -a predecessors <<<"$predecessor_arns"
  for task in "${predecessors[@]}"; do [[ "$task" == None ]] || old_tasks+=("$task"); done
  echo "==> Registering a $service revision with $image"
  current=$(aws ecs describe-task-definition --task-definition "$service" --include TAGS --output json)
  input=$(CURRENT="$current" python3 - "$image" "$CONTAINER" <<'PY'
import json, os, sys
image, container = sys.argv[1], sys.argv[2]
described = json.loads(os.environ["CURRENT"])
task = described["taskDefinition"]
for field in ("taskDefinitionArn", "revision", "status", "requiresAttributes", "compatibilities",
              "registeredAt", "registeredBy", "deregisteredAt"):
    task.pop(field, None)
matches = [c for c in task["containerDefinitions"] if c["name"] == container]
if len(matches) != 1:
    sys.exit(f"task definition has no container named {container}")
matches[0]["image"] = image
if described.get("tags"):
    task["tags"] = described["tags"]
print(json.dumps(task))
PY
)
  revision[$service]=$(aws ecs register-task-definition --cli-input-json "$input" --query taskDefinition.taskDefinitionArn --output text)
  echo "${revision[$service]}"
  aws ecs update-service --cluster "$CLUSTER" --service "$service" --task-definition "${revision[$service]}" >/dev/null
done

# Read-only after update-service: never retry a failed revision or undo ECS's rollback.
# Used again after the smoke and drain checks: healthy targets alone do not mean ECS completed the rollout.
check_deployment() {
  # The service's desired count, not the new deployment's: ECS starts a deployment at 0 and raises it.
  local status
  status=$(aws ecs describe-services --cluster "$CLUSTER" --services "$service" \
    --query 'services[0].[desiredCount, deployments[?status==`PRIMARY`] | [0].[id,taskDefinition,rolloutState]][]' --output text | tr '\n' ' ') || { echo "$service: could not read deployment status" >&2; exit 1; }
  read -r desired deployment primary rollout <<<"$status"
  if [[ ! "$desired" =~ ^[0-9]+$ || "$deployment" != ecs-svc/* || ! "$primary" =~ :[0-9]+$ ]]; then
    echo "$service: invalid deployment status; refusing to report success" >&2
    exit 1
  fi
  if [[ "$primary" != "$arn" ]]; then
    # Same family: a higher revision is a newer deploy that replaced this one (another run of this script, or the
    # Deploy workflow), which its own run waits for; a lower one is the circuit breaker rolling back.
    if ((${primary##*:} > ${arn##*:})); then
      echo "$service: superseded by a newer deployment ($primary), whose deploy waits for it; not waiting for ${arn##*/}" >&2
      superseded=1
      return
    fi
    echo "::error::$service rolled back to $primary (circuit breaker): ${arn##*/} did not become healthy" >&2
    exit 1
  fi
  [[ "$rollout" != FAILED ]] || { echo "::error::$service rollout failed" >&2; exit 1; }
}

# Wait for each service's new deployment's tasks to be healthy in the target group, not for old ones to stop. The group
# is read from the service, not looked up by name: it is "${var.name}-mtls" since the retirement of the original load
# balancer and its name is generated (a name_prefix), and this also follows the group if a deploy changes it.
tg=$(aws ecs describe-services --cluster "$CLUSTER" --services "${SERVICES[0]}" \
  --query 'services[0].loadBalancers[0].targetGroupArn' --output text)
[[ "$tg" == arn:aws:elasticloadbalancing:* ]] || { echo "::error::${SERVICES[0]} registers in no target group ('$tg')" >&2; exit 1; }
deadline=$((SECONDS + 1800))
for service in "${SERVICES[@]}"; do
  arn=${revision[$service]}
  while :; do
    check_deployment
    [[ -z "${superseded:-}" ]] || break
    if ((desired == 0)); then echo "$service: 0 tasks, nothing to wait for"; break; fi
    tasks=$(aws ecs list-tasks --cluster "$CLUSTER" --started-by "$deployment" --desired-status RUNNING --query taskArns --output text)
    ips=()
    if [[ -n "$tasks" && "$tasks" != None ]]; then
      read -r -a ips <<<"$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks $tasks \
        --query 'tasks[?lastStatus==`RUNNING`].attachments[].details[?name==`privateIPv4Address`].value[]' --output text)"
    fi
    healthy=" $(aws elbv2 describe-target-health --target-group-arn "$tg" \
      --query 'TargetHealthDescriptions[?TargetHealth.State==`healthy`].Target.Id' --output text | tr '\t' ' ') "
    ready=0
    for ip in "${ips[@]}"; do [[ "$healthy" == *" $ip "* ]] && ready=$((ready + 1)); done
    echo "$service new tasks healthy: $ready/$desired (rollout $rollout)"
    ((ready >= desired)) && break
    ((SECONDS < deadline)) || { echo "$service new tasks not healthy after 30 minutes" >&2; exit 1; }
    sleep 5
  done
done

# Every target in the group healthy (the gate), then each public name through Cloudflare (informational: a name's DNS
# may point elsewhere, as bots.camelai.com did before the cutover).
unhealthy=$(aws elbv2 describe-target-health --target-group-arn "$tg" \
  --query 'TargetHealthDescriptions[?TargetHealth.State!=`healthy` && TargetHealth.State!=`draining`].[Target.Id,TargetHealth.State]' --output text)
[[ -z "$unhealthy" ]] || { echo "targets not healthy:"; echo "$unhealthy"; exit 1; } >&2
for host in "${HOSTNAMES[@]}"; do
  echo "https://$host/healthz: $(curl -sS -m 10 -o /dev/null -w '%{http_code}' "https://$host/healthz" || echo unreachable)"
done

# The post-deploy smoke (src/ops/smoke.ts): the release's first node runs one real agent turn and ctx.ai call of a team
# bot (SMOKE_BOT) on camelRun. Healthy targets don't show that bots' AI works (2026-10-15: every agent turn failed while
# /healthz was green), so its result is a release gate. "off": SMOKE_BOT unset. "skipped": SMOKE_BOT can't be smoked
# (deleted, unpublished, no agents): a setting to fix, said loudly (and the watcher's smoke_skipped), not a failed
# release. A dirty or superseded tag isn't waited for.
if [[ -z "${superseded:-}" && "$tag" != *-dirty-* ]]; then
  # The web service's revision: its nodes answer at the public name (src/app/main.ts, smokeRelease).
  web=${revision[${SERVICES[0]}]##*/}
  smoke_url="https://${HOSTNAMES[0]}/healthz/smoke?release=${tag:0:12}-${web%:*}-r${web##*:}"
  smoke_deadline=$((SECONDS + 600))
  while :; do
    body=$(curl -sS -m 10 "$smoke_url" 2>/dev/null || true)
    state=$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("state","none"))' <<<"$body" 2>/dev/null || echo unreachable)
    case "$state" in
      ok) echo "smoke: ok"; break ;;
      off) echo "smoke: off (SMOKE_BOT is unset)"; break ;;
      skipped)
        reason=$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("reason",""))' <<<"$body" 2>/dev/null || true)
        echo "smoke: SKIPPED (${reason:-SMOKE_BOT cannot be smoked}). Nothing checked bots' agent turns or ctx.ai on this release:" >&2
        echo "set SMOKE_BOT to a released team bot with an agent (docs/operations/staged-rollouts.md, \"The smoke bot\")." >&2
        # A warning on the Actions run's summary, where a passing deploy's log isn't read.
        [[ -z "${GITHUB_ACTIONS:-}" ]] || echo "::warning title=Post-deploy smoke skipped::${reason:-SMOKE_BOT cannot be smoked}"
        break ;;
      failed)
        echo "smoke FAILED for ${tag:0:12} (${web}): bots' agent turns or ctx.ai fail on camelRun. Logs: smoke_failed, agent_turn_ended (camelRunError)." >&2
        echo "Roll back: infra/ecs-deploy.sh <previous tag>, or undo the app_env change and apply." >&2
        exit 1 ;;
    esac
    ((SECONDS < smoke_deadline)) || { echo "smoke: no result after 10 minutes ($state): see the logs for smoke_ok/smoke_failed" >&2; exit 1; }
    sleep 10
  done
fi

# Check after predecessor containers exit, without waiting for ECS deployment bookkeeping or ENI teardown.
# executionStoppedAt is when the essential container exits; lastStatus=STOPPED also covers tasks stopped before boot.
# A missing task is not proof of exit. Fail closed on describe failures.
if [[ -z "${superseded:-}" ]]; then
  check_deadline=$((SECONDS + 600))
  if ((${#old_tasks[@]})); then
    while :; do
      exited=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "${old_tasks[@]}" \
        --query 'length(tasks[?executionStoppedAt!=`null` || lastStatus==`STOPPED`])' --output text)
      [[ "$exited" == "${#old_tasks[@]}" ]] && break
      ((SECONDS < check_deadline)) || { echo "deploy check: predecessor containers have not all exited after 10 minutes" >&2; exit 1; }
      sleep 5
    done
  fi
  while :; do
    report=$(curl -fsS -m 30 "https://${HOSTNAMES[0]}/healthz/deploy?since=$rolled_ms" || echo '{"state":"unreachable"}')
    echo "deploy check: $report"
    # Require every counter, even when an old release reports state=ok. Pending messages may still finish: poll them.
    result=$(python3 "$here/deploy-report.py" "$report")
    case "$result" in
      ok) break ;;
      pending) ;;
      *) echo "deploy check FAILED: dropped/late gateway messages or an invalid report" >&2; exit 1 ;;
    esac
    ((SECONDS < check_deadline)) || { echo "deploy check FAILED: gateway messages still pending after 10 minutes" >&2; exit 1; }
    sleep 5
  done
fi

# A rollback may happen after the first healthy-target check, even while smoke or draining succeeds.
# Require ECS completion for the requested revisions before reporting deployment success.
if [[ -z "${superseded:-}" ]]; then
  deadline=$((SECONDS + 1800))
  for service in "${SERVICES[@]}"; do
    arn=${revision[$service]}
    while :; do
      check_deployment
      [[ -z "${superseded:-}" ]] || break
      if ((desired == 0)) || [[ "$rollout" == COMPLETED ]]; then break; fi
      ((SECONDS < deadline)) || { echo "$service rollout not completed after 30 minutes" >&2; exit 1; }
      echo "$service: waiting for ECS rollout completion ($rollout)"
      sleep 5
    done
  done
fi
if [[ -n "${superseded:-}" ]]; then
  echo "superseded: a newer deployment took over before $image was waited for"
else
  echo "deployed: $image"
fi
