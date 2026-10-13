# Adding an optional hand-set secret

For operators. How `OPS_READ_TOKEN` and the triage GitHub App's credentials (`GITHUB_APP_ID`,
`GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`) reach production without leaving a task unable to start.

ECS reads a task's secrets only when the task starts, and a task cannot start while a secret it gets has no value
(Secrets Manager has no `AWSCURRENT` version to give). Running tasks are never affected by a secret changing. So an
optional secret goes in three separate steps, each safe on its own:

1. Terraform creates the empty secret, and no task definition references it (`aws_secretsmanager_secret.optional`,
   infra/terraform/secrets.tf).
2. `infra/secrets.sh set` stores its value.
3. A flag wires it into the task definitions (`inject_ops_read_token`, saved in prod.tfvars), and a deploy rolls the
   tasks onto them. `infra/apply.sh` refuses the flag while the value is missing.

The three `GITHUB_APP_*` have one flag of their own, `inject_github_app`, which wires the three together for the
triage tool server: its step 3 is in [triage-agent.md](triage-agent.md), "Turning it on". `ALARM_WEBHOOK_TOKEN` (the
alarm channel's token) is never wired into a task: `infra/alarm-connection.sh` makes it and hands it to camelRun's
channel and EventBridge's connection ([triage-agent.md](triage-agent.md), "AWS alarms").

## Runbook

Needs AWS credentials for 904534089871 and `CLOUDFLARE_API_TOKEN` (infra/terraform/README.md). Run from a main checkout.

1. **Merge** the PR that adds the secrets. It changes no task definition, so the Deploy workflow it triggers ships the
   same settings as before.

2. **Create the four secrets.** `infra/apply.sh`. The plan must list exactly:

   ```text
   create  aws_secretsmanager_secret.optional["GITHUB_APP_ID"]
   create  aws_secretsmanager_secret.optional["GITHUB_APP_INSTALLATION_ID"]
   create  aws_secretsmanager_secret.optional["GITHUB_APP_PRIVATE_KEY"]
   create  aws_secretsmanager_secret.optional["OPS_READ_TOKEN"]
   Plan: 4 to add, 0 to change, 0 to destroy.
   ```

   Nothing else: no `aws_ecs_task_definition`, `aws_iam_role_policy.task_execution_secrets` or `aws_ecs_service`. If
   anything else shows up (another merged change not yet applied), type anything but `apply` and sort that out first.
   Rollback: none needed, an unreferenced secret is inert. To remove them anyway, revert the PR and apply; Secrets
   Manager keeps a deleted secret 30 days, and its name can't be reused until then.

3. **Set OPS_READ_TOKEN.** `openssl rand -hex 32 | infra/secrets.sh set OPS_READ_TOKEN`, then
   `infra/secrets.sh status` shows `set      OPS_READ_TOKEN`. Nothing reads it yet. Rollback: set it again (the new
   value becomes current).

4. **Set the GitHub App's credentials.** The App is installed on qaml-ai/camel-bots only, with Issues: read and write.
   Its id is on the App's settings page; the installation id is the number at the end of the installation's settings
   URL (`.../settings/installations/<id>`). Generate a private key there (it downloads a .pem), then:

   ```sh
   echo <app id> | infra/secrets.sh set GITHUB_APP_ID
   echo <installation id> | infra/secrets.sh set GITHUB_APP_INSTALLATION_ID
   infra/secrets.sh set GITHUB_APP_PRIVATE_KEY < /path/to/downloaded-key.pem
   rm /path/to/downloaded-key.pem
   ```

   The ids must be digits; the key must run from a `-----BEGIN ... PRIVATE KEY-----` line to the matching `END` line
   (it is stored with its newlines, and `set` refuses it from a terminal). Rollback: set them again; for a leaked key,
   delete it on the App's settings page, generate another and set that.

5. **Wire OPS_READ_TOKEN into the tasks.**

   ```sh
   ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' \
     infra/apply.sh inject_ops_read_token=true
   ```

   It shows `prod.tfvars change: > inject_ops_read_token = true`, and the plan must list exactly:

   ```text
   delete+create  aws_ecs_task_definition.app["gateway"]
   delete+create  aws_ecs_task_definition.app["nodes"]
   update         aws_iam_role_policy.task_execution_secrets
   Plan: 2 to add, 1 to change, 2 to destroy.
   ```

   The task definitions get `OPS_READ_TOKEN` in `secrets` (replacing one only registers a new revision), and the task
   execution role may read `camel-bots/OPS_READ_TOKEN`. No service changes: the running tasks keep their revision.
   The next deploy (step 6, or any merge to main) starts tasks with it. Rollback:
   `ALLOW_DESTROY='…same…' infra/apply.sh inject_ops_read_token=false`, then step 6 if a deploy already ran.

6. **Roll.** Production's running tag, then a redeploy of it:

   ```sh
   tag=$(aws ecs describe-task-definition --region us-west-2 --task-definition "$(aws ecs describe-services --region us-west-2 \
     --cluster camel-bots --services camel-bots --query 'services[0].taskDefinition' --output text)" \
     --query 'taskDefinition.containerDefinitions[0].image' --output text); tag=${tag##*:}
   infra/ecs-deploy.sh "$tag"
   ```

   The tag must include PR #112 (`git merge-base --is-ancestor <#112's merge commit> "$tag"`); an older image ignores
   the variable. If a new task cannot start, the circuit breaker rolls the service back and the script exits non-zero.
   Rollback: step 5's rollback, then this step again.

7. **Verify**, without printing the token:

   ```sh
   aws ecs describe-task-definition --region us-west-2 --task-definition camel-bots \
     --query 'taskDefinition.containerDefinitions[0].secrets[].name'          # includes OPS_READ_TOKEN (names only)
   curl -sS -o /dev/null -w '%{http_code}\n' https://bots.camelai.com/api/ops/health        # 401
   aws secretsmanager get-secret-value --region us-west-2 --secret-id camel-bots/OPS_READ_TOKEN \
     --query SecretString --output text | cut -d, -f1 | sed 's/^/Authorization: Bearer /' \
     | curl -sS -o /dev/null -w '%{http_code}\n' -H @- https://bots.camelai.com/api/ops/health   # 200
   ```

   The header goes through stdin (`-H @-`), so the token is in neither the shell history nor the process list. The
   logs then have one `{"type":"ops_read_token","token":"<id>",...,"status":200}` line for it. The GitHub App's are checked when
   the triage tool server is turned on ([triage-agent.md](triage-agent.md)).

Rotating `OPS_READ_TOKEN` later is steps 3 and 6 (with the old and new token comma separated first:
docs/operations/observability.md). While it is wired, never leave it without a value: tasks could not start.
