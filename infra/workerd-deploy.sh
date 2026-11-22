#!/usr/bin/env bash
# Deploy the self-hosted workerd service (infra/terraform/workerd.tf): build and push workerd/Dockerfile
# (linux/arm64, via the ECR pull-through cache), register a new camel-bots-workerd task definition revision,
# roll the ECS service, and wait until the new tasks are healthy and ECS completes the rollout.
#
# Usage: infra/workerd-deploy.sh           build and push this checkout, then deploy it
#        infra/workerd-deploy.sh <tag>     deploy an image already in ECR (no build)
#
# Each new revision copies camel-bots-workerd's latest task definition and swaps only the image, so settings
# Terraform changed (environment, secrets, cpu/memory) ship with the next deploy. A service at 0 tasks gets
# the new revision with nothing to wait for.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
source "$here/config.sh"
aws() { command aws --region "$REGION" "$@"; }

registry="$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com"
WORKERD_ECR_REPOSITORY="${NAME}-workerd"
WORKERD_SERVICE="${NAME}-workerd"
WORKERD_CONTAINER="workerd"

if [[ $# -gt 0 ]]; then
  tag=$1
  aws ecr describe-images --repository-name "$WORKERD_ECR_REPOSITORY" --image-ids imageTag="$tag" >/dev/null \
    || { echo "No image $WORKERD_ECR_REPOSITORY:$tag in ECR" >&2; exit 1; }
else
  tag=$(git -C "$repo" rev-parse --short=12 HEAD)
  if [[ -n "$(git -C "$repo" status --porcelain -- workerd)" ]]; then
    tag="$tag-dirty-$(date +%Y%m%d%H%M%S)"
  fi
fi
image="$registry/$WORKERD_ECR_REPOSITORY:$tag"

if [[ $# -eq 0 ]]; then
  echo "==> Building $image"
  aws ecr get-login-password | docker login --username AWS --password-stdin "$registry" >/dev/null
  if aws ecr describe-images --repository-name "$WORKERD_ECR_REPOSITORY" --image-ids imageTag="$tag" >/dev/null 2>&1; then
    echo "image already pushed"
  else
    docker buildx build --platform linux/arm64 --provenance=false \
      --build-arg BASE_REGISTRY="$registry/ecr-public/docker/library" \
      -f "$repo/workerd/Dockerfile" \
      -t "$image" --push "$repo/workerd"
  fi
fi

echo "==> Registering a $WORKERD_SERVICE revision with $image"
current=$(aws ecs describe-task-definition --task-definition "$WORKERD_SERVICE" --include TAGS --output json)
input=$(CURRENT="$current" python3 - "$image" "$WORKERD_CONTAINER" <<'PY'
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
arn=$(aws ecs register-task-definition --cli-input-json "$input" --query taskDefinition.taskDefinitionArn --output text)
echo "$arn"
aws ecs update-service --cluster "$CLUSTER" --service "$WORKERD_SERVICE" --task-definition "$arn" >/dev/null

# Read-only after update-service: never retry a failed revision or undo ECS's rollback.
check_deployment() {
  local status
  status=$(aws ecs describe-services --cluster "$CLUSTER" --services "$WORKERD_SERVICE" \
    --query 'services[0].[desiredCount, deployments[?status==`PRIMARY`] | [0].[id,taskDefinition,rolloutState]][]' --output text | tr '\n' ' ') \
    || { echo "$WORKERD_SERVICE: could not read deployment status" >&2; exit 1; }
  read -r desired deployment primary rollout <<<"$status"
  if [[ ! "$desired" =~ ^[0-9]+$ || "$deployment" != ecs-svc/* || ! "$primary" =~ :[0-9]+$ ]]; then
    echo "$WORKERD_SERVICE: invalid deployment status; refusing to report success" >&2
    exit 1
  fi
  if [[ "$primary" != "$arn" ]]; then
    if ((${primary##*:} > ${arn##*:})); then
      echo "$WORKERD_SERVICE: superseded by a newer deployment ($primary), whose deploy waits for it; not waiting for ${arn##*/}" >&2
      superseded=1
      return
    fi
    echo "::error::$WORKERD_SERVICE rolled back to $primary (circuit breaker): ${arn##*/} did not become healthy" >&2
    exit 1
  fi
  [[ "$rollout" != FAILED ]] || { echo "::error::$WORKERD_SERVICE rollout failed" >&2; exit 1; }
}

tg=$(aws ecs describe-services --cluster "$CLUSTER" --services "$WORKERD_SERVICE" \
  --query 'services[0].loadBalancers[0].targetGroupArn' --output text)
[[ "$tg" == arn:aws:elasticloadbalancing:* ]] || { echo "::error::$WORKERD_SERVICE registers in no target group ('$tg')" >&2; exit 1; }

deadline=$((SECONDS + 1800))
while :; do
  check_deployment
  [[ -z "${superseded:-}" ]] || break
  if ((desired == 0)); then
    echo "$WORKERD_SERVICE: 0 tasks, nothing to wait for"
    break
  fi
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
  echo "$WORKERD_SERVICE new tasks healthy: $ready/$desired (rollout $rollout)"
  ((ready >= desired)) && break
  ((SECONDS < deadline)) || { echo "$WORKERD_SERVICE new tasks not healthy after 30 minutes" >&2; exit 1; }
  sleep 5
done

if [[ -z "${superseded:-}" ]] && ((desired > 0)); then
  unhealthy=$(aws elbv2 describe-target-health --target-group-arn "$tg" \
    --query 'TargetHealthDescriptions[?TargetHealth.State!=`healthy` && TargetHealth.State!=`draining`].[Target.Id,TargetHealth.State]' --output text)
  [[ -z "$unhealthy" ]] || { echo "targets not healthy:"; echo "$unhealthy"; exit 1; } >&2

  deadline=$((SECONDS + 1800))
  while :; do
    check_deployment
    [[ -z "${superseded:-}" ]] || break
    if ((desired == 0)) || [[ "$rollout" == COMPLETED ]]; then break; fi
    ((SECONDS < deadline)) || { echo "$WORKERD_SERVICE rollout not completed after 30 minutes" >&2; exit 1; }
    echo "$WORKERD_SERVICE: waiting for ECS rollout completion ($rollout)"
    sleep 5
  done
fi

if [[ -n "${superseded:-}" ]]; then
  echo "superseded: a newer deployment took over before $image was waited for"
else
  echo "deployed: $image"
fi
