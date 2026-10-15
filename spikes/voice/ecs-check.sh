#!/usr/bin/env bash
# Runs check.ts once as a one-off Fargate task in camel-bots' own network: the private subnets, the task security group
# and the NAT gateway the nodes use, so a PASS proves Discord voice (UDP) works from there. It touches no service:
#
# - image: its own ECR repository, camel-bots-voice-spike (not camel-bots, whose 30-image lifecycle a push would eat into);
# - task definition: its own family, camel-bots-voice-spike, with the nodes' execution role (ECR pull, and the
#   CAMELRUN_API_KEY secret, which it names by ARN: the key never leaves AWS and this script never reads it);
# - logs: their own group, /ecs/camel-bots-voice-spike (1-day retention), out of the nodes' (the watcher reads those).
#
#   VOICE_BOT_TOKEN=… SPEAKER_TOKEN=… GUILD=… CHANNEL=… spikes/voice/ecs-check.sh          # build, push, run, print logs
#   spikes/voice/ecs-check.sh cleanup                                                     # delete all three
#
# The two test bots' tokens go in as environment overrides, which anyone who can describe the task sees: use the test
# apps only, and reset their tokens after if that matters. Needs: aws (camel-bots' account), docker with buildx.
set -euo pipefail

REGION=us-west-2
CLUSTER=camel-bots
SERVICE=camel-bots
NAME=camel-bots-voice-spike
LOG_GROUP=/ecs/$NAME
here=$(cd "$(dirname "$0")" && pwd)
account=$(aws sts get-caller-identity --query Account --output text)
registry=$account.dkr.ecr.$REGION.amazonaws.com

if [[ ${1:-} == cleanup ]]; then
  for arn in $(aws ecs list-task-definitions --region $REGION --family-prefix $NAME --query 'taskDefinitionArns[]' --output text); do
    aws ecs deregister-task-definition --region $REGION --task-definition "$arn" >/dev/null
    aws ecs delete-task-definitions --region $REGION --task-definitions "$arn" >/dev/null || true
  done
  aws ecr delete-repository --region $REGION --repository-name $NAME --force >/dev/null 2>&1 || true
  aws logs delete-log-group --region $REGION --log-group-name $LOG_GROUP 2>/dev/null || true
  echo "deleted $NAME's task definitions, repository and log group"
  exit 0
fi

for var in VOICE_BOT_TOKEN SPEAKER_TOKEN GUILD CHANNEL; do
  [[ -n ${!var:-} ]] || { echo "$var is not set" >&2; exit 2; }
done

# The nodes' network and roles, read from the running service (nothing is changed there).
read -r task_definition subnets security_groups < <(aws ecs describe-services --region $REGION --cluster $CLUSTER --services $SERVICE \
  --query 'services[0].[taskDefinition, join(`,`, networkConfiguration.awsvpcConfiguration.subnets), join(`,`, networkConfiguration.awsvpcConfiguration.securityGroups)]' --output text)
execution_role=$(aws ecs describe-task-definition --region $REGION --task-definition "$task_definition" --query 'taskDefinition.executionRoleArn' --output text)
camelrun_secret=$(aws ecs describe-task-definition --region $REGION --task-definition "$task_definition" \
  --query 'taskDefinition.containerDefinitions[0].secrets[?name==`CAMELRUN_API_KEY`].valueFrom | [0]' --output text)
echo "network: subnets $subnets, security groups $security_groups; execution role $execution_role"

aws ecr describe-repositories --region $REGION --repository-names $NAME >/dev/null 2>&1 \
  || aws ecr create-repository --region $REGION --repository-name $NAME >/dev/null
aws logs create-log-group --region $REGION --log-group-name $LOG_GROUP 2>/dev/null || true
aws logs put-retention-policy --region $REGION --log-group-name $LOG_GROUP --retention-in-days 1
aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin "$registry" >/dev/null
tag=$(date +%s)
docker buildx build --platform linux/arm64 -t "$registry/$NAME:$tag" --push "$here"

container=$(jq -n --arg image "$registry/$NAME:$tag" --arg secret "$camelrun_secret" --arg group $LOG_GROUP --arg region $REGION '[{
  name: "voice-spike", image: $image, essential: true,
  secrets: [{ name: "CAMELRUN_API_KEY", valueFrom: $secret }],
  logConfiguration: { logDriver: "awslogs", options: { "awslogs-group": $group, "awslogs-region": $region, "awslogs-stream-prefix": "voice-spike" } }
}]')
revision=$(aws ecs register-task-definition --region $REGION --family $NAME --requires-compatibilities FARGATE --network-mode awsvpc \
  --cpu 512 --memory 1024 --runtime-platform cpuArchitecture=ARM64,operatingSystemFamily=LINUX --execution-role-arn "$execution_role" \
  --container-definitions "$container" --query 'taskDefinition.taskDefinitionArn' --output text)

overrides=$(jq -n --arg a "$VOICE_BOT_TOKEN" --arg b "$SPEAKER_TOKEN" --arg g "$GUILD" --arg c "$CHANNEL" --arg r "${CHECK_ROUNDS:-2}" --arg f "${VOICE_FORMAT:-ogg}" \
  '{ containerOverrides: [{ name: "voice-spike", environment: [
    { name: "VOICE_BOT_TOKEN", value: $a }, { name: "SPEAKER_TOKEN", value: $b }, { name: "GUILD", value: $g }, { name: "CHANNEL", value: $c },
    { name: "CHECK_ROUNDS", value: $r }, { name: "VOICE_FORMAT", value: $f } ] }] }')
task=$(aws ecs run-task --region $REGION --cluster $CLUSTER --launch-type FARGATE --task-definition "$revision" \
  --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$security_groups],assignPublicIp=DISABLED}" \
  --overrides "$overrides" --query 'tasks[0].taskArn' --output text)
echo "started $task; waiting for it to stop (a run takes about a minute)"
aws ecs wait tasks-stopped --region $REGION --cluster $CLUSTER --tasks "$task"
aws ecs describe-tasks --region $REGION --cluster $CLUSTER --tasks "$task" \
  --query 'tasks[0].{stopped: stoppedReason, exitCode: containers[0].exitCode, reason: containers[0].reason}' --output json
aws logs get-log-events --region $REGION --log-group-name $LOG_GROUP --log-stream-name "voice-spike/voice-spike/${task##*/}" \
  --start-from-head --query 'events[].message' --output text | tr '\t' '\n'
echo "Done. 'spikes/voice/ecs-check.sh cleanup' removes the task definition, image repository and log group."
