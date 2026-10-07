import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
// Plain JS helpers run without installation or AWS credentials in Actions.
import { validateProvenance, pollCommand } from "../scripts/cicd/dispatch.mjs";
import {
  compatibility,
  securityBoundary,
  releaseSourcePaths,
} from "../scripts/cicd/release.mjs";

const sha = "a".repeat(40);
const common = {
  repository: { full_name: "qaml-ai/camel-bots" },
  head_repository: { full_name: "qaml-ai/camel-bots" },
  head_branch: "main",
  status: "completed",
  conclusion: "success",
  head_sha: sha,
};
const run = {
  ...common,
  path: ".github/workflows/release-artifact.yml",
  event: "workflow_run",
};
const check = { ...common, path: ".github/workflows/check.yml", event: "push" };

test("deployment rejects forks, PRs, stale or failed runs and wrong workflows", () => {
  assert.equal(validateProvenance(run, check, sha), sha);
  for (const change of [
    { head_sha: "b".repeat(40) },
    { head_branch: "feature" },
    { conclusion: "failure" },
    { status: "in_progress" },
    { head_repository: { full_name: "attacker/camel-bots" } },
    { path: "other.yml" },
    { event: "pull_request" },
  ])
    assert.throws(() => validateProvenance({ ...run, ...change }, check, sha));
  assert.throws(() =>
    validateProvenance(run, { ...check, event: "pull_request" }, sha),
  );
});

test("bounded polling handles propagation, terminal failure and uncertainty", async () => {
  const states = ["InvocationDoesNotExist", "InProgress", "Success"];
  await pollCommand(
    () => {
      const s = states.shift();
      if (s === "InvocationDoesNotExist") throw Error(s);
      return s;
    },
    { attempts: 3, pause: async () => {} },
  );
  for (const status of ["Failed", "TimedOut", "Cancelled", "unknown"])
    await assert.rejects(pollCommand(() => status, { attempts: 1 }));
  let n = 0;
  await assert.rejects(
    pollCommand(
      () => {
        n++;
        return "InProgress";
      },
      { attempts: 2, pause: async () => {} },
    ),
    /may still be running/,
  );
  assert.equal(n, 2);
  await assert.rejects(
    pollCommand(
      () => {
        throw Error("AccessDenied");
      },
      { attempts: 2 },
    ),
    /AccessDenied/,
  );
});

test("schema and security fingerprints change independently of ordinary code", () => {
  const files = [
    "server/store.ts",
    "deploy/unit.service",
    "server/display-copy.ts",
  ];
  const source: Record<string, string> = {
    "server/store.ts": "CREATE TABLE bots(id);",
    "deploy/unit.service": "User=camel-web",
    "server/display-copy.ts": "ordinary code",
  };
  const fingerprint = () =>
    compatibility(files, (p: string) => Buffer.from(source[p]));
  const before = fingerprint();
  source["server/display-copy.ts"] = "ordinary update";
  assert.deepEqual(fingerprint(), before);
  source["server/store.ts"] += " ALTER TABLE bots ADD value;";
  assert.notEqual(fingerprint().schema, before.schema);
  source["deploy/unit.service"] = "User=root";
  assert.notEqual(fingerprint().security, before.security);
});

test("authentication, authorization, orchestration and sandbox changes require review", () => {
  for (const path of [
    "server/auth-discord.ts",
    "server/auth-oidc.ts",
    "server/app.ts",
    "server/builder-mcp.ts",
    "server/byob-vault.ts",
    "server/discord-guild-authorization.ts",
    "runner/ownership.ts",
    "runner/gvisor.ts",
    "runner/workerd/safe.mjs",
    "runner/workerd/capability.mjs",
    "runner/storage.ts",
    "scripts/cicd/host.py",
    ".github/workflows/deploy-ec2.yml",
  ]) {
    assert.equal(securityBoundary(path), true, path);
    const before = compatibility([path], () => Buffer.from("before"));
    const after = compatibility([path], () => Buffer.from("after"));
    assert.notEqual(before.security, after.security, path);
  }
  assert.deepEqual(
    releaseSourcePaths([
      "scripts/cicd/host.py",
      "scripts/cicd/__pycache__/host.pyc",
      "server/cache.pyo",
      "docs/private.md",
    ]),
    ["scripts/cicd/host.py"],
  );
});

test("complete artifact fixture matches every committed source root selected by packager", () => {
  const paths: string[] = JSON.parse(
    readFileSync("scripts/cicd/artifact-shape.fixture.json", "utf8"),
  );
  const selected = releaseSourcePaths(paths);
  assert.deepEqual(
    selected,
    paths.filter(
      (p) =>
        !/^(dist|node_modules|\.runner-build)\//.test(p) &&
        p !== "release.json",
    ),
  );
  assert(selected.some((p) => p.startsWith(".github/")));
});

test("main auto-deploy proposal remains literal-disabled before approval", () => {
  const workflow = readFileSync(".github/workflows/deploy-ec2.yml", "utf8");
  assert.match(workflow, /if: \$\{\{ false \}\}/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /workflows: \[Release artifact\]/);
  assert.match(workflow, /cancel-in-progress: false/);
  const document = JSON.parse(
    readFileSync("scripts/cicd/ssm-document.proposal.json", "utf8"),
  );
  assert.equal(document.mainSteps[0].inputs.timeoutSeconds, "900");
  assert.doesNotMatch(document.mainSteps[0].inputs.runCommand[0], /\{\{/);
});

test("exact one-time approval proposal binds immutable trust and independently reviewed control bytes", () => {
  const permissions = JSON.parse(
    readFileSync("scripts/cicd/permissions.proposal.json", "utf8"),
  );
  const activation = JSON.parse(
    readFileSync("scripts/cicd/activation.proposal.json", "utf8"),
  );
  assert.equal(activation.approved, false);
  const trust = permissions.trust.Statement[0];
  assert.equal(
    trust.Principal.Federated,
    "arn:aws:iam::904534089871:oidc-provider/token.actions.githubusercontent.com",
  );
  assert.deepEqual(trust.Condition.StringEquals, {
    "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
    "token.actions.githubusercontent.com:sub":
      "repo:qaml-ai@151090534/camel-bots@1407593551:environment:camel-bots-production",
  });
  assert.equal(
    permissions.resources.github.actualOidcCustomizationVerified,
    false,
  );
  assert.equal(
    permissions.resources.githubDeployRole.arn,
    "arn:aws:iam::904534089871:role/camel-bots-github-deploy",
  );
  assert.equal(
    permissions.resources.historicalHostRole.arn,
    "arn:aws:iam::904534089871:role/camel-bots-production-role",
  );
  assert.match(permissions.resources.historicalHostRole.state, /historical/);
  assert.equal(
    activation.artifactBucketConfiguration.name,
    "camel-bots-cicd-904534089871-production",
  );
  assert.equal(
    activation.githubEnvironmentPolicy.perReleaseReviewerRequired,
    false,
  );
  assert.doesNotMatch(JSON.stringify(permissions), /REPLACE_WITH/);
  for (const [path, expected] of [
    [
      activation.reviewedControlFiles.updater.sourcePath,
      activation.reviewedControlFiles.updater.sha256,
    ],
    [
      activation.reviewedControlFiles.ssmDocument.sourcePath,
      activation.reviewedControlFiles.ssmDocument.sourceBytesSha256,
    ],
    [
      activation.reviewedControlFiles.retention.sourcePath,
      activation.reviewedControlFiles.retention.sha256,
    ],
  ])
    assert.equal(
      createHash("sha256").update(readFileSync(path)).digest("hex"),
      expected,
    );
  assert.equal(permissions.hostApprovalExample.retentionApproved, false);
  assert.equal(
    activation.hostApprovalAfterApproval.content.retentionApproved,
    true,
  );
  assert.equal(
    activation.retentionAndCostProposal.localCapacityMonitoring
      .hardAdmissionFreeBytes,
    4 * 1024 ** 3,
  );
  assert.equal(
    activation.retentionAndCostProposal.localCapacityMonitoring
      .warningFreeBytes,
    8 * 1024 ** 3,
  );
  assert.equal(
    activation.retentionAndCostProposal.localCapacityMonitoring
      .automaticCleanupActivated,
    false,
  );
  assert.deepEqual(
    permissions.instanceProfileAdditivePolicy.Statement.map(
      (s: { Action: string }) => s.Action,
    ),
    ["s3:GetObject"],
  );
  assert.deepEqual(
    permissions.githubDeployRolePolicy.Statement.map(
      (s: { Action: string }) => s.Action,
    ),
    ["s3:PutObject", "ssm:SendCommand", "ssm:GetCommandInvocation"],
  );
});

test("offline Python updater and retention fault injection passes", () => {
  execFileSync(
    "python3",
    ["-m", "unittest", "discover", "-s", "scripts/cicd", "-p", "test_*.py"],
    {
      timeout: 30000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdio: "pipe",
    },
  );
});
