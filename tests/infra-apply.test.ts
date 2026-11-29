// The guarded Terraform apply, with aws and tofu stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Dispatch by tool name, record apply and save calls in $APPLY_TEST_DIR/calls, and reject unexpected commands.
const stub = String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const a = process.argv.slice(2);
const root = process.env.APPLY_TEST_DIR;
const mode = process.env.APPLY_TEST_MODE;
const log = line => fs.appendFileSync(path.join(root, 'calls'), line + '\n');
const tool = path.basename(process.argv[1]);
const fail = () => { console.error('unexpected stub call', tool, a); process.exit(90); };
if (tool === 'column') process.stdout.write(fs.readFileSync(a.at(-1)));
else if (tool === 'tofu') {
  if (a[0] === 'init') process.exit(0);
  if (a[0] === 'plan') { console.log('Plan: 1 to add, 0 to change, 1 to destroy.'); process.exit(0); }
  if (a[0] === 'show') process.stdout.write(fs.readFileSync(path.join(root, 'plan.json')));
  else if (a[0] === 'apply') {
    log('apply');
    if (mode === 'apply-failed') { console.error('Error: creating ECS Task Definition'); process.exit(1); }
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
  else fail();
} else fail();
`;

type Change = { address: string; previous_address?: string; change: { actions: string[] } };
const replaced = (key: string): Change => ({ address: `aws_ecs_task_definition.app["${key}"]`, change: { actions: ["delete", "create"] } });
const moved = (address: string, previous: string): Change => ({ address, previous_address: previous, change: { actions: ["no-op"] } });

function apply({ changes = [replaced("nodes"), replaced("gateway")], mode = "", env = {} }: {
  changes?: Change[]; mode?: string; env?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "infra-apply-test-"));
  try {
    mkdirSync(join(dir, "infra", "terraform"), { recursive: true });
    for (const file of ["apply.sh", "config.sh", "secrets.sh"]) {
      copyFileSync(join("infra", file), join(dir, "infra", file));
    }
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const tool of ["aws", "tofu", "column"]) writeFileSync(join(bin, tool), stub, { mode: 0o755 });
    writeFileSync(join(dir, "plan.json"), JSON.stringify({
      variables: { node_count: { value: 1 }, gateway_count: { value: 1 }, name: { value: "camel-bots" } },
      resource_changes: changes,
    }));
    const run = spawnSync("bash", ["infra/apply.sh"], {
      cwd: dir, encoding: "utf8", timeout: 60_000,
      env: {
        ...process.env, BASH_ENV: "", PATH: `${bin}:${process.env.PATH}`, APPLY_TEST_DIR: dir, APPLY_TEST_MODE: mode,
        CLOUDFLARE_API_TOKEN: "offline-test-placeholder-only", CONFIRM: "apply",
        ALLOW_DESTROY: 'aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]', ...env,
      },
    });
    const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
    return { status: run.status, out: run.stdout + run.stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("applies approved task definition replacements through Terraform", () => {
  const result = apply({});
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(result.calls, ["apply"], result.out);
});

test("a plan whose only work is a moved block applies it", () => {
  // Its actions are a no-op, so it used to read as "Nothing to do" and the state kept the old address.
  const result = apply({ changes: [moved("aws_lb.main", "aws_lb.main[0]")] });
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(result.calls, ["apply"], result.out);
  assert.match(result.out, /moved\s+aws_lb\.main\[0\] -> aws_lb\.main/, result.out);
});

test("without confirmation the saved plan is not applied", () => {
  const result = apply({ env: { CONFIRM: "" } });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Not applied; prod\.tfvars unchanged\./);
  assert.deepEqual(result.calls, [], result.out);
});

test("a failed Terraform apply returns an error", () => {
  const result = apply({ mode: "apply-failed" });
  assert.equal(result.status, 1, result.out);
  assert.match(result.out, /Error: creating ECS Task Definition/);
});
