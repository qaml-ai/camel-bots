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

test("rollout waits for predecessor execution exit, retries pending, and rejects late reports", () => {
  for (const outcome of ["ok", "dropped", "late", "unreachable", "describe-failed"]) {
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
if (action === 'describe-images' || action === 'update-service') process.exit(0);
if (action === 'describe-task-definition') console.log(JSON.stringify({taskDefinition: {family: arg('--task-definition'), containerDefinitions: [{name: 'camel-bots'}]}}));
else if (action === 'register-task-definition') console.log('arn:aws:ecs:region:account:task-definition/' + JSON.parse(arg('--cli-input-json')).family + ':2');
else if (action === 'list-tasks') console.log(a.includes('--service-name') ? 'old-' + arg('--service-name') : 'new-task');
else if (action === 'describe-services') console.log('1 ecs-svc/new arn:aws:ecs:region:account:task-definition/' + arg('--services') + ':2 COMPLETED');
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
      assert.equal(run.status, outcome === "ok" ? 0 : 1, run.stdout + run.stderr);
      const calls = readFileSync(logfile, "utf8").trim().split("\n");
      if (outcome === "describe-failed") {
        assert.deepEqual(calls, ["describe-failed"], "a failed task lookup cannot reach the message check");
        continue;
      }
      assert.deepEqual(calls.slice(0, 4), ["still-running", "still-running", "exited", "report"], "report waits for the last predecessor, even after ECS reports one deployment");
      assert.equal(calls.filter(call => call === "report").length, outcome === "ok" ? 2 : 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
