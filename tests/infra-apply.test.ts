// infra/apply.sh's roll after applying, offline: the real apply.sh and ecs-deploy.sh, with aws, tofu and curl stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ARN = "arn:aws:ecs:us-west-2:904534089871:task-definition/";
const REPO = "904534089871.dkr.ecr.us-west-2.amazonaws.com/camel-bots:";

// One stub for every tool, by its name. It answers as the AWS CLI does with --output text (None for a missing value),
// records each call that matters in $APPLY_TEST_DIR/calls, and fails on anything unexpected.
const stub = String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const a = process.argv.slice(2);
const arg = name => a[a.indexOf(name) + 1];
const root = process.env.APPLY_TEST_DIR;
const mode = process.env.APPLY_TEST_MODE;
const applied = () => fs.existsSync(path.join(root, 'applied'));
const log = line => fs.appendFileSync(path.join(root, 'calls'), line + '\n');
const tool = path.basename(process.argv[1]);
const fail = () => { console.error('unexpected stub call', tool, a); process.exit(90); };
// The services' running definitions: revision 40, 41 after a deploy that ran while applying ("moved").
const running = service => '${ARN}' + service + ':' + (mode === 'moved' && applied() ? 41 : 40);
if (tool === 'column') process.stdout.write(fs.readFileSync(a.at(-1)));
else if (tool === 'sleep') fail(); // Never wait for a real rollout.
else if (tool === 'curl') {
  const url = a.at(-1);
  if (url.includes('/healthz/smoke')) { log('smoke'); console.log('{"state":"ok"}'); }
  else if (url.includes('/healthz/deploy')) { log('drain'); console.log('{"state":"ok","dropped":0,"pending":0,"late":0}'); }
  else console.log('200');
} else if (tool === 'tofu') {
  if (a[0] === 'init') process.exit(0);
  if (a[0] === 'plan') { console.log('Plan: 1 to add, 0 to change, 1 to destroy.'); process.exit(0); }
  if (a[0] === 'show') process.stdout.write(fs.readFileSync(path.join(root, 'plan.json')));
  else if (a[0] === 'apply') {
    log('apply');
    if (mode === 'apply-failed') { console.error('Error: creating ECS Task Definition'); process.exit(1); }
    fs.writeFileSync(path.join(root, 'applied'), 'yes');
  } else fail();
} else if (tool === 'aws') {
  if (a[0] === '--region') a.splice(0, 2);
  const action = a.slice(0, 2).join(' ');
  if (action === 'sts get-caller-identity') console.log('904534089871');
  else if (action === 's3 cp') {
    if (a[2].startsWith('--')) a.splice(2, 1);
    if (a[2].startsWith('s3://')) fs.writeFileSync(a[3], 'node_count = 1\ngateway_count = 1\n');
    else log('saved');
  } else if (action === 'secretsmanager list-secret-version-ids') console.log('fake-version');
  else if (action === 'ecs describe-services') {
    const service = arg('--services');
    if (arg('--query') === 'services[0].taskDefinition') {
      log('read-service ' + service + (applied() ? ' after' : ' before'));
      if (mode === 'lookup-failed') { console.error('An error occurred (AccessDeniedException)'); process.exit(254); }
      console.log(mode === 'missing-service' ? 'None' : running(service));
    } else if (arg('--query').includes('loadBalancers')) {
      // ecs-deploy.sh reads the target group its tasks register in from the service.
      console.log('arn:aws:elasticloadbalancing:us-west-2:904534089871:targetgroup/mtls-test/1');
    } else {
      // ecs-deploy.sh's deployment check: desired, PRIMARY id, its definition, rollout state. It registers revision 42.
      const revision = mode === 'superseded' ? 43 : mode === 'rollback' ? 40 : 42;
      console.log('1\necs-svc/123\n${ARN}' + service + ':' + revision + '\nCOMPLETED');
    }
  } else if (action === 'ecs describe-task-definition') {
    const definition = arg('--task-definition');
    if (a.includes('--query')) {
      log('read-image ' + definition.split('/').pop() + (applied() ? ' after' : ' before'));
      const gateway = definition.includes('/camel-bots-gateway:');
      const image = mode === 'missing-image' ? 'None'
        : mode === 'digest-image' ? '${REPO.slice(0, -1)}@sha256:' + 'a'.repeat(64)
        : '${REPO}' + (mode === 'different-images' && gateway ? '0123456789ab' : 'fedcba987654');
      console.log(image);
    } else console.log(JSON.stringify({taskDefinition: {family: definition, revision: 41, containerDefinitions: [{name: 'camel-bots', image: '${REPO}terraform'}]}}));
  } else if (action === 'ecr describe-images') {
    log((applied() ? 'deploy ' : 'ecr-check ') + arg('--image-ids'));
    if (mode === 'not-in-ecr') { console.error('An error occurred (ImageNotFoundException)'); process.exit(254); }
    console.log('{}');
  } else if (action === 'ecs register-task-definition') {
    const task = JSON.parse(arg('--cli-input-json'));
    log('register ' + task.family + ' ' + task.containerDefinitions[0].image);
    console.log('${ARN}' + task.family + ':42');
  } else if (action === 'ecs update-service') log('update ' + arg('--service'));
  else if (action === 'ecs list-tasks') console.log(a.includes('--service-name') ? 'None' : 'arn:aws:ecs:us-west-2:904534089871:task/camel-bots/new');
  else if (action === 'ecs describe-tasks') console.log('10.0.0.1');
  else if (action === 'elbv2 describe-target-groups') console.log('arn:aws:elasticloadbalancing:us-west-2:904534089871:targetgroup/camel-bots/1');
  else if (action === 'elbv2 describe-target-health') console.log(arg('--query').includes('State!=') ? '' : '10.0.0.1');
  else fail();
} else fail();
`;

type Change = { address: string; previous_address?: string; change: { actions: string[] } };
const replaced = (key: string): Change => ({ address: `aws_ecs_task_definition.app["${key}"]`, change: { actions: ["delete", "create"] } });
const created = (address: string): Change => ({ address, change: { actions: ["create"] } });
const moved = (address: string, previous: string): Change => ({ address, previous_address: previous, change: { actions: ["no-op"] } });

function apply({ nodes = 1, gateway = 1, changes = [replaced("nodes"), replaced("gateway")], mode = "", env = {} }: {
  nodes?: number; gateway?: number; changes?: Change[]; mode?: string; env?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "infra-apply-test-"));
  try {
    mkdirSync(join(dir, "infra", "terraform"), { recursive: true });
    for (const file of ["apply.sh", "ecs-deploy.sh", "config.sh", "secrets.sh", "deploy-report.py"]) {
      copyFileSync(join("infra", file), join(dir, "infra", file));
    }
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const tool of ["aws", "tofu", "curl", "sleep", "column"]) writeFileSync(join(bin, tool), stub, { mode: 0o755 });
    writeFileSync(join(dir, "plan.json"), JSON.stringify({
      variables: { node_count: { value: nodes }, gateway_count: { value: gateway }, name: { value: "camel-bots" } },
      resource_changes: changes,
    }));
    const run = spawnSync("bash", ["infra/apply.sh"], {
      cwd: dir, encoding: "utf8", timeout: 60_000,
      env: {
        ...process.env, BASH_ENV: "", PATH: `${bin}:${process.env.PATH}`, APPLY_TEST_DIR: dir, APPLY_TEST_MODE: mode,
        CLOUDFLARE_API_TOKEN: "offline-test-placeholder-only", CONFIRM: "apply", NO_ROLL: "",
        ALLOW_DESTROY: 'aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]', ...env,
      },
    });
    const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
    return { status: run.status, out: run.stdout + run.stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
type Result = ReturnType<typeof apply>;

function assertRolled({ status, calls, out }: Result) {
  assert.equal(status, 0, out);
  // The image is read before applying, from both running services, and checked in ECR.
  const applied = calls.indexOf("apply");
  assert.ok(applied > 0, out);
  assert.deepEqual(calls.slice(0, applied), [
    "read-service camel-bots before", "read-image camel-bots:40 before",
    "read-service camel-bots-gateway before", "read-image camel-bots-gateway:40 before",
    "ecr-check imageTag=fedcba987654",
  ]);
  // Then rolled out to both services after applying, through ecs-deploy.sh.
  assert.ok(calls.indexOf("deploy imageTag=fedcba987654") > applied, out);
  assert.deepEqual(calls.filter(call => call.startsWith("register ")), [
    `register camel-bots ${REPO}fedcba987654`, `register camel-bots-gateway ${REPO}fedcba987654`,
  ]);
  assert.deepEqual(calls.filter(call => call.startsWith("update ")), ["update camel-bots", "update camel-bots-gateway"]);
}

function assertNotApplied({ status, calls, out }: Result, message: RegExp) {
  assert.equal(status, 1, out);
  assert.match(out, message);
  assert.ok(!calls.includes("apply"), out);
}

function assertNoRoll({ status, calls, out }: Result) {
  assert.equal(status, 0, out);
  assert.ok(calls.includes("apply"), out);
  assert.ok(!calls.some(call => /^(read-|ecr-check |deploy )/.test(call)), out);
}

test("replaced task definitions roll out with the image read before applying, through the deploy's checks", () => {
  const result = apply({});
  assertRolled(result);
  assert.ok(result.calls.includes("smoke") && result.calls.includes("drain"), result.out);
  assert.match(result.out, /^deployed: .*camel-bots:fedcba987654$/m);
});

test("one replaced definition, or one created before its old one is deleted, rolls out both services", () => {
  assertRolled(apply({ changes: [replaced("gateway")] }));
  assertRolled(apply({ changes: [{ address: 'aws_ecs_task_definition.app["nodes"]', change: { actions: ["create", "delete"] } }] }));
});

test("only services with tasks are read", () => {
  const result = apply({ gateway: 0 });
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(result.calls.filter(call => call.startsWith("read-")), ["read-service camel-bots before", "read-image camel-bots:40 before", "read-service camel-bots after"]);
  assert.ok(result.calls.includes("deploy imageTag=fedcba987654"), result.out);
});

test("no roll without a replaced definition of a service with tasks", () => {
  assertNoRoll(apply({ changes: [{ address: "aws_iam_role_policy.task", change: { actions: ["update"] } }] }));
  assertNoRoll(apply({ gateway: 0, changes: [replaced("gateway")] }));
  assertNoRoll(apply({ nodes: 0, gateway: 0 }));
});

test("no roll of services the plan creates: they start on Terraform's definitions", () => {
  assertNoRoll(apply({ changes: [
    created('aws_ecs_task_definition.app["nodes"]'), created('aws_ecs_task_definition.app["gateway"]'),
    created('aws_ecs_service.app["nodes"]'), created('aws_ecs_service.app["gateway"]'),
  ] }));
});

test("a plan whose only work is a moved block applies it, and rolls nothing", () => {
  // Its actions are a no-op, so it used to read as "Nothing to do" and the state kept the old address.
  const result = apply({ changes: [moved("aws_lb.main", "aws_lb.main[0]")] });
  assertNoRoll(result);
  assert.match(result.out, /moved\s+aws_lb\.main\[0\] -> aws_lb\.main/, result.out);
});

test("NO_ROLL=1 applies without reading or rolling", () => {
  const result = apply({ env: { NO_ROLL: "1" } });
  assertNoRoll(result);
  assert.match(result.out, /NO_ROLL=1/);
});

test("refuses before applying when the running image can't be determined", () => {
  assertNotApplied(apply({ mode: "lookup-failed" }), /Cannot read camel-bots's task definition\. Not applying/);
  assertNotApplied(apply({ mode: "missing-service" }), /camel-bots has no task definition \('None'\)\. Not applying/);
  assertNotApplied(apply({ mode: "missing-image" }), /camel-bots runs 'None', not a tag in camel-bots\. Not applying/);
  assertNotApplied(apply({ mode: "digest-image" }), /runs '.*@sha256:a+', not a tag in camel-bots\. Not applying/);
  assertNotApplied(apply({ mode: "different-images" }), /different images \(fedcba987654, 0123456789ab\).*Not applying/);
  assertNotApplied(apply({ mode: "not-in-ecr" }), /fedcba987654 is not in ECR\. Not applying/);
});

test("not confirming applies and rolls nothing", () => {
  const result = apply({ env: { CONFIRM: "" } });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Not applied; prod\.tfvars unchanged\./);
  assert.ok(!result.calls.includes("apply") && !result.calls.some(call => call.startsWith("deploy ")), result.out);
});

test("a failed apply rolls nothing", () => {
  const result = apply({ mode: "apply-failed" });
  assert.equal(result.status, 1, result.out);
  assert.ok(!result.calls.some(call => call.startsWith("deploy ")), result.out);
});

test("a deploy while applying stops the roll, which would undo it", () => {
  const result = apply({ mode: "moved" });
  assert.equal(result.status, 1, result.out);
  assert.ok(result.calls.includes("apply"), result.out);
  assert.ok(!result.calls.some(call => call.startsWith("deploy ")), result.out);
  assert.match(result.out, /Applied, but .* camel-bots:40 to camel-bots:41 while applying/);
});

test("a superseded roll succeeds", () => {
  const result = apply({ mode: "superseded" });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /superseded by a newer deployment/);
});

test("a failed roll fails the apply, saying it applied and how to roll again", () => {
  const result = apply({ mode: "rollback" });
  assert.equal(result.status, 1, result.out);
  assert.ok(result.calls.includes("apply"), result.out);
  assert.match(result.out, /rolled back to .*camel-bots:40 \(circuit breaker\)/);
  assert.match(result.out, /Applied, but the new task definitions are not rolled out/);
  assert.match(result.out, /^ {3}infra\/ecs-deploy\.sh fedcba987654$/m);
});
