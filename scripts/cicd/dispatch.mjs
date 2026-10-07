import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { digest } from "./release.mjs";

export function validateProvenance(
  run,
  check,
  main,
  repository = "qaml-ai/camel-bots",
) {
  for (const r of [run, check]) {
    if (
      r.repository?.full_name !== repository ||
      r.head_repository?.full_name !== repository ||
      r.head_branch !== "main" ||
      r.status !== "completed" ||
      r.conclusion !== "success" ||
      r.head_sha !== main
    )
      throw Error(
        "Only successful same-repository current main runs may deploy",
      );
  }
  if (
    run.path !== ".github/workflows/release-artifact.yml" ||
    run.event !== "workflow_run" ||
    check.path !== ".github/workflows/check.yml" ||
    check.event !== "push"
  )
    throw Error("Wrong CI workflow or trigger");
  if (!/^[a-f0-9]{40}$/.test(main)) throw Error("Invalid full commit SHA");
  return main;
}
export async function pollCommand(
  read,
  {
    attempts = 120,
    intervalMs = 5000,
    pause = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {},
) {
  for (let i = 0; i < attempts; i++) {
    let status;
    try {
      status = await read();
    } catch (e) {
      if (!String(e.message).includes("InvocationDoesNotExist")) throw e;
    }
    if (status === "Success") return;
    if (["Failed", "Cancelled", "TimedOut", "Cancelling"].includes(status))
      throw Error(
        `Deployment ${status}; inspect host receipt, do not retry blindly`,
      );
    if (status && !["Pending", "InProgress", "Delayed"].includes(status))
      throw Error("Unknown command state; reconciliation required");
    if (i + 1 < attempts) await pause(intervalMs);
  }
  throw Error(
    "Polling expired; command may still be running. Reconcile the command ID before retrying",
  );
}
const cli = (program, args) =>
  execFileSync(program, args, {
    encoding: "utf8",
    timeout: 60000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const api = (p) =>
  JSON.parse(cli("gh", ["api", `repos/qaml-ai/camel-bots/${p}`]));
const aws = (args) =>
  cli("aws", [
    "--region",
    "us-west-2",
    "--cli-connect-timeout",
    "10",
    "--cli-read-timeout",
    "30",
    ...args,
  ]);
async function prepare() {
  if (
    process.env.GITHUB_REPOSITORY !== "qaml-ai/camel-bots" ||
    process.env.GITHUB_REF !== "refs/heads/main"
  )
    throw Error("Deployment workflow must run on repository main");
  const id = process.env.ARTIFACT_RUN_ID;
  if (!/^\d+$/.test(id || "")) throw Error("Artifact run ID required");
  const run = api(`actions/runs/${id}`);
  const main = api("git/ref/heads/main").object.sha;
  const checks = api(
    `actions/workflows/check.yml/runs?head_sha=${main}&event=push&status=success&per_page=100`,
  ).workflow_runs;
  const check = checks.find(
    (r) => r.head_sha === main && r.head_branch === "main",
  );
  validateProvenance(run, check || {}, main);
  const artifacts = api(`actions/runs/${id}/artifacts?per_page=100`).artifacts;
  const matches = artifacts.filter(
    (a) => a.name === `release-${main}` && !a.expired,
  );
  if (matches.length !== 1)
    throw Error("Exactly one retained immutable artifact required");
  mkdirSync("release-download", { recursive: false });
  cli("gh", [
    "run",
    "download",
    id,
    "--repo",
    "qaml-ai/camel-bots",
    "--name",
    `release-${main}`,
    "--dir",
    "release-download",
  ]);
  const manifest = JSON.parse(
    readFileSync("release-download/release.json", "utf8"),
  );
  const checksum = readFileSync("release-download/release.sha256", "utf8")
    .trim()
    .split(/\s+/)[0];
  if (
    manifest.version !== 1 ||
    manifest.sha !== main ||
    manifest.platform !== "linux-x64" ||
    manifest.node !== "v22.21.1" ||
    digest(readFileSync("release-download/release.tar.gz")) !== checksum
  )
    throw Error("Artifact metadata/checksum mismatch");
  writeFileSync(
    "release-download/verified.json",
    JSON.stringify({ sha: main, checksum, runId: id }),
  );
}
async function apply() {
  if (process.env.CAMEL_BOTS_CICD_APPROVED !== "true")
    throw Error("Persistent CI/CD activation requires separate approval");
  const bucket = process.env.ARTIFACT_BUCKET,
    version = process.env.SSM_DOCUMENT_VERSION;
  if (
    !/^camel-bots-cicd-904534089871-[a-z0-9-]+$/.test(bucket || "") ||
    !/^[1-9]\d*$/.test(version || "")
  )
    throw Error("Invalid approved deployment configuration");
  const receipt = JSON.parse(
    readFileSync("release-download/verified.json", "utf8"),
  );
  if (
    !/^[a-f0-9]{40}$/.test(receipt.sha) ||
    !/^[a-f0-9]{64}$/.test(receipt.checksum)
  )
    throw Error("Invalid prepared receipt");
  if (
    digest(readFileSync("release-download/release.tar.gz")) !== receipt.checksum
  )
    throw Error("Prepared artifact bytes changed before transfer");
  // Content-addressed key, conditional write: never overwrite an existing object.
  const key = `releases/${receipt.sha}/${receipt.checksum}.tar.gz`;
  try {
    aws([
      "s3api",
      "put-object",
      "--bucket",
      bucket,
      "--key",
      key,
      "--body",
      "release-download/release.tar.gz",
      "--if-none-match",
      "*",
      "--server-side-encryption",
      "AES256",
    ]);
  } catch (e) {
    // An identical content-addressed object can be reused; never overwrite.
    if (!String(e.stderr).includes("PreconditionFailed")) throw e;
  }
  const send = (parameters) =>
    JSON.parse(
      aws([
        "ssm",
        "send-command",
        "--document-name",
        "CamelBotsCodeDeploy",
        "--document-version",
        version,
        "--instance-ids",
        "i-01bf07f861f4983e9",
        "--timeout-seconds",
        "60",
        "--parameters",
        JSON.stringify(parameters),
        "--output",
        "json",
      ]),
    );
  const read = (id, query) =>
    aws([
      "ssm",
      "get-command-invocation",
      "--command-id",
      id,
      "--instance-id",
      "i-01bf07f861f4983e9",
      "--query",
      query,
      "--output",
      "text",
    ]);
  const parameters = {
    operation: ["status"],
    sha: [receipt.sha],
    checksum: [receipt.checksum],
    expectedCurrent: ["0".repeat(40)],
  };
  const statusId = send(parameters).Command?.CommandId;
  if (!/^[a-f0-9-]{36}$/.test(statusId || ""))
    throw Error("Status dispatch uncertain; reconcile SSM");
  console.log(`SSM status command ${statusId}`);
  await pollCommand(() => read(statusId, "Status"));
  const expected = JSON.parse(read(statusId, "StandardOutputContent")).sha;
  if (
    !/^[a-f0-9]{40}$/.test(expected || "") ||
    (process.env.EXPECTED_CURRENT_SHA &&
      process.env.EXPECTED_CURRENT_SHA !== expected)
  )
    throw Error("Installed SHA disagrees with expected code");
  if (expected === receipt.sha) {
    console.log("Exact release already installed; no rollout");
    return;
  }
  parameters.operation = ["apply"];
  parameters.expectedCurrent = [expected];
  const sent = send(parameters);
  const id = sent.Command?.CommandId;
  if (!/^[a-f0-9-]{36}$/.test(id || ""))
    throw Error("Dispatch outcome uncertain; reconcile SSM before retrying");
  console.log(`SSM command ${id}; immutable artifact ${receipt.sha}`);
  await pollCommand(() => read(id, "Status"));
  console.log("Host updater confirmed healthy code rollout");
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "prepare") await prepare();
  else if (process.argv[2] === "apply") await apply();
  else throw Error("Use prepare or apply");
}
