import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const loadSdk = (subpath = "") =>
  import("@camelai/run" + (subpath ? "/" + subpath : ""));
import {
  ImportService,
  importToolDefinition,
} from "../server/file-pipeline/import-service.mjs";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { MockVolume } from "./file-fixtures/mock-volume.mjs";
import { seed, PREFIX } from "./file-fixtures/fixtures.mjs";

test("SDK served-tool boundary verifies signatures and tenant then imports by reference (local testRuntime)", async (t) => {
  let sdk, server, testing;
  try {
    sdk = await loadSdk();
    server = await loadSdk("server");
    testing = await loadSdk("testing");
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND") {
      t.skip("Optional SDK not installed");
      return;
    }
    throw error;
  }
  const dir = await mkdtemp(join(tmpdir(), "synthetic-tool-test-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const runtime = await testing.testRuntime();
  const service = new ImportService(new LocalObjectStore(dir));
  const volume = new MockVolume();
  await seed(volume);
  const snapshot = await volume.snapshot();
  const fork = await volume.fork({ snapshot: snapshot.id });
  const identity = { tenant: "test", subject: "owner", agent: "client_test" };
  service.register("project", {
    ...identity,
    snapshotId: snapshot.id,
    prefix: PREFIX,
    volume: fork,
  });
  const handler = server.serveTools(
    { import_project: importToolDefinition(service, sdk) },
    runtime.options,
  );
  const url = "https://synthetic.test/mcp";
  const ref = { projectId: "project", snapshotId: snapshot.id };
  const result = await runtime.callTool(
    handler,
    url,
    "import_project",
    ref,
    identity,
  );
  assert(!result.isError);
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.fileCount, 8);
  await assert.rejects(
    runtime.callTool(handler, url, "import_project", ref, {
      ...identity,
      tenant: "reviewer",
    }),
    /HTTP 401/,
  );
  const wrongAgent = await runtime.callTool(
    handler,
    url,
    "import_project",
    ref,
    { ...identity, agent: "other" },
  );
  assert(wrongAgent.isError);
  assert.match(wrongAgent.content[0].text, /FORBIDDEN_PROJECT/);
  await assert.rejects(
    runtime.callTool(
      handler,
      url,
      "import_project",
      { ...ref, files: {} },
      identity,
    ),
    /arguments failed validation/,
  );
  const expired = await runtime.token(identity, url, { expiresIn: -60 });
  const response = await handler(
    new Request(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${expired}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
  );
  assert.equal(response.status, 401);
  const missingAuth = await handler(
    await runtime.request(
      url,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      null,
    ),
  );
  assert.equal(missingAuth.status, 401);
});
