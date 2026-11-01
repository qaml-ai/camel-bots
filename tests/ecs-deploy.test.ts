// The release gate fails closed; pending work may finish, dropped/late work cannot be hidden by state=ok.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const classify = (report: unknown) => execFileSync("python3", ["infra/deploy-report.py", JSON.stringify(report)], { encoding: "utf8" }).trim();
test("deploy report requires zero dropped, pending and late messages", () => {
  const clean = { state: "ok", dropped: 0, pending: 0, late: 0 };
  assert.equal(classify(clean), "ok");
  assert.equal(classify({ ...clean, state: "none" }), "ok");
  assert.equal(classify({ ...clean, pending: 1 }), "pending");
  assert.equal(classify({ ...clean, state: "lost", pending: 1 }), "pending");
  for (const report of [null, {}, { state: "ok" }, { ...clean, dropped: 1 }, { ...clean, late: 1 }, { ...clean, pending: "0" }, { ...clean, pending: -1 }, { ...clean, state: "unreachable" }, { ...clean, state: "lost" }]) {
    assert.equal(classify(report), "failed", JSON.stringify(report));
  }
});

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("rollout gates drain and messages, fails on early or late rollback, and waits for ECS completion", () => {
  for (const outcome of ["ok", "dropped", "late", "unreachable", "describe-failed", "rollback-nodes", "rollback-gateway", "late-rollback-nodes", "late-rollback-gateway", "rollout-failed", "late-rollout-failed", "completion", "zero", "superseded", "status-failed", "missing-service"]) {
    const dir = mkdtempSync(join(tmpdir(), "ecs-deploy-test-"));
    const fixture = `#!${process.execPath}
const fs = require('fs');
const a = process.argv.slice(2);
const arg = name => a[a.indexOf(name) + 1];
const log = line => fs.appendFileSync(process.env.DEPLOY_TEST_LOG, line + '\\n');
const tool = require('path').basename(process.argv[1]);
if (tool === 'sleep') process.exit(0);
if (tool === 'curl') {
  const url = a.at(-1);
  if (url.includes('/healthz/deploy')) {
    log('report');
    if (process.env.DEPLOY_TEST_OUTCOME === 'unreachable') process.exit(22);
    const file = process.env.DEPLOY_TEST_LOG + '.reports';
    const n = fs.existsSync(file) ? Number(fs.readFileSync(file)) : 0;
    fs.writeFileSync(file, String(n+1));
    console.log(JSON.stringify({state: 'ok', dropped: process.env.DEPLOY_TEST_OUTCOME === 'dropped' ? 1 : 0, pending: n === 0 ? 1 : 0, late: process.env.DEPLOY_TEST_OUTCOME === 'late' ? 1 : 0}));
  } else if (url.includes('/healthz/smoke')) console.log('{"state":"off"}');
  else console.log('200');
  process.exit(0);
}
const action = a[a.indexOf('--region') + 3];
fs.appendFileSync(process.env.DEPLOY_TEST_LOG + '.aws', action + '\\n');
if (action === 'describe-images' || action === 'update-service') process.exit(0);
if (action === 'describe-task-definition') console.log(JSON.stringify({taskDefinition: {family: arg('--task-definition'), containerDefinitions: [{name: 'camel-bots'}]}}));
else if (action === 'register-task-definition') console.log('arn:aws:ecs:region:account:task-definition/' + JSON.parse(arg('--cli-input-json')).family + ':2');
else if (action === 'list-tasks') console.log(a.includes('--service-name') ? 'old-' + arg('--service-name') : 'new-task');
else if (action === 'describe-services' && String(arg('--query') ?? '').includes('loadBalancers')) console.log('arn:aws:elasticloadbalancing:us-west-2:904534089871:targetgroup/mtls-test/1');
else if (action === 'describe-services') {
  const outcome = process.env.DEPLOY_TEST_OUTCOME;
  const service = arg('--services');
  const file = process.env.DEPLOY_TEST_LOG + '.' + service;
  const n = fs.existsSync(file) ? Number(fs.readFileSync(file)) : 0;
  fs.writeFileSync(file, String(n+1));
  if (outcome === 'status-failed') process.exit(1);
  if (outcome === 'missing-service') { console.log('None'); process.exit(0); }
  const selected = outcome.endsWith('gateway') ? service.endsWith('gateway') : service === 'camel-bots';
  const rollback = outcome.includes('rollback') && selected && (!outcome.startsWith('late-') || n > 0);
  const failed = outcome.includes('rollout-failed') && (!outcome.startsWith('late-') || n > 0);
  const revision = rollback ? 1 : outcome === 'superseded' ? 3 : 2;
  const state = failed ? 'FAILED' : outcome === 'completion' && n < 2 ? 'IN_PROGRESS' : 'COMPLETED';
  console.log((outcome === 'zero' ? 0 : 1) + ' ecs-svc/new arn:aws:ecs:region:account:task-definition/' + service + ':' + revision + ' ' + state);
}
else if (action === 'describe-target-groups') console.log('target-group');
else if (action === 'describe-target-health') console.log(arg('--query').includes('State!=') ? '' : '10.0.0.1');
else if (action === 'describe-tasks') {
  if (arg('--query').includes('executionStoppedAt')) {
    if (process.env.DEPLOY_TEST_OUTCOME === 'describe-failed') { log('describe-failed'); process.exit(1); }
    const file = process.env.DEPLOY_TEST_LOG + '.exit';
    const n = fs.existsSync(file) ? Number(fs.readFileSync(file)) : 0;
    fs.writeFileSync(file, String(n+1));
    log(n < 2 ? 'still-running' : 'exited');
    console.log(Math.min(n, 2));
  } else console.log('10.0.0.1');
} else { console.error('unexpected fixture call', a); process.exit(1); }
`;
    try {
      for (const tool of ["aws", "curl", "sleep"]) writeFileSync(join(dir, tool), fixture, { mode: 0o755 });
      const logfile = join(dir, "calls");
      const run = spawnSync("bash", ["infra/ecs-deploy.sh", "test-image"], {
        encoding: "utf8", timeout: 15_000,
        env: { ...process.env, BASH_ENV: "", PATH: `${dir}:${process.env.PATH}`, DEPLOY_TEST_LOG: logfile, DEPLOY_TEST_OUTCOME: outcome },
      });
      const success = ["ok", "completion", "zero", "superseded"].includes(outcome);
      assert.equal(run.status, success ? 0 : 1, run.stdout + run.stderr);
      const actions = readFileSync(logfile + ".aws", "utf8").trim().split("\n");
      assert.equal(actions.filter(action => action === "update-service").length, 2, "each service is updated once; rollback is never retried");
      const afterUpdate = actions.slice(actions.lastIndexOf("update-service") + 1);
      assert.ok(afterUpdate.every(action => action.startsWith("describe-") || action === "list-tasks"), "only reads after rollout starts");
      if (outcome.includes("rollback")) assert.match(run.stderr, /::error::.*rolled back to .*:1 \(circuit breaker\)/);
      if (outcome.includes("rollout-failed")) assert.match(run.stderr, /rollout failed/);
      if (!success) assert.doesNotMatch(run.stdout, /^deployed:/m);
      if (["rollback-nodes", "rollback-gateway", "rollout-failed", "status-failed", "missing-service", "superseded"].includes(outcome)) continue;
      if (outcome === "completion") {
        assert.match(run.stdout, /waiting for ECS rollout completion/);
        assert.match(run.stdout, /^deployed:/m);
      }
      const calls = readFileSync(logfile, "utf8").trim().split("\n");
      if (outcome === "describe-failed") {
        assert.deepEqual(calls, ["describe-failed"], "a failed task lookup cannot reach the message check");
        continue;
      }
      assert.deepEqual(calls.slice(0, 4), ["still-running", "still-running", "exited", "report"], "report waits for the last predecessor, even after ECS reports one deployment");
      assert.equal(calls.filter(call => call === "report").length, success || outcome.startsWith("late-") ? 2 : 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
