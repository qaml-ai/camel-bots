import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  answerMcp,
  toolServer,
  toolContext,
  type Agents,
  type AgentConfig,
} from "@camelai/run";
import { Store } from "../server/store.ts";
import { SourceWorkspace } from "../server/source-workspace.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { Builder } from "../server/builder.ts";
import { BotService } from "../server/service.ts";
import { HostingProvider, type Hosting } from "../server/hosting.ts";
import { BuilderPublishSession } from "../server/builder-deploy.ts";

async function setup(t: import("node:test").TestContext, live = false) {
  const root = mkdtempSync(join(tmpdir(), "agent-deploy-")),
    store = new Store(join(root, "control.sqlite")),
    runtime = new LocalSourceRuntime(store),
    source = new SourceWorkspace(
      store,
      new LocalObjectStore(join(root, "objects")),
      runtime,
    ),
    bot = store.create("synthetic-owner", "Synthetic scoped agent");
  await source.migrate(bot);
  bot.connector.secretReady = true;
  store.save(bot);
  let config: AgentConfig,
    deploys = 0,
    authorized = true;
  const mock = new HostingProvider("mock");
  const hosting: Hosting = {
    mode: live ? "live" : "mock",
    image: "sha256:" + "a".repeat(64),
    deploy: async (b, v) => {
      deploys++;
      if (live) throw Error("Synthetic lost activation response");
      return mock.deploy(b, v);
    },
    stop: (b) => mock.stop(b),
    status: (b) => mock.status(b),
    logs: (b) => mock.logs(b),
  };
  let run = async () => {};
  const agents = {
    runtime: {
      me: () => runtime.me(),
      mounts: async () => config.mounts,
      setMounts: async () => [],
    },
    upsert: async (_key: string, c: AgentConfig) => {
      config = c;
      return {
        id: "synthetic-agent",
        run: async () => {
          await run();
          return {
            status: "completed",
            text: "Synthetic agent MCP fixture; no inference",
          };
        },
        abort: async () => {},
        close: async () => {},
      };
    },
    close: async () => {},
  } as unknown as Agents;
  const builder = new Builder(
      store,
      "camelrun",
      undefined,
      source,
      () => agents,
    ),
    service = new BotService(store, builder, hosting, source);
  const previous = process.env.CAMELAI_API_KEY;
  process.env.CAMELAI_API_KEY = "LOCAL_FIXTURE_ONLY";
  const identity = {
    tenant: "local-fixture",
    agent: "synthetic-agent",
    user: bot.owner,
    actor: bot.owner,
    subject: bot.owner,
    context: {},
  };
  const rpc = async (
    name: string,
    args: Record<string, unknown>,
    call = "synthetic-call",
    overrides = {},
    signal = new AbortController().signal,
  ) =>
    answerMcp(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
      toolServer(config.tools!),
      () => toolContext({}, call, signal, { ...identity, ...overrides }),
    );
  const result = (r: any) => {
    assert(!r.error, JSON.stringify(r));
    assert(!r.result.isError, JSON.stringify(r));
    return r.result.structuredContent;
  };
  const rejected = (r: any) =>
    assert(r.error || r.result.isError, JSON.stringify(r));
  t.after(async () => {
    await builder.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.CAMELAI_API_KEY;
    else process.env.CAMELAI_API_KEY = previous;
  });
  const test = async () => result(await rpc("test_bot", {}, "native-test"));
  const publishArgs = (report: any) => ({
    testedSourceHash: report.hash,
    testedPackageHash: report.sourceRelease.packageHash,
  });
  return {
    store,
    source,
    runtime,
    bot,
    builder,
    service,
    hosting,
    rpc,
    result,
    rejected,
    test,
    publishArgs,
    configure: (fn: () => Promise<void>) => {
      run = fn;
    },
    config: () => config,
    deploys: () => deploys,
    authorize: () => {
      if (!authorized) throw Error("Session revoked");
    },
    revoke: () => {
      authorized = false;
    },
  };
}
test("ordinary edit-and-go-live request invokes scoped attached MCP, real workerd tests and one idempotent platform activation", async (t) => {
  const f = await setup(t),
    runKey = randomUUID();
  let receipt: any, args: any;
  f.configure(async () => {
    assert.match(f.config().instructions!, /scoped MCP tool camel_publish_bot/);
    const tools = await toolServer(f.config().tools!).listTools();
    assert(tools.some((x) => x.name === "camel_publish_bot"));
    await f.runtime
      .volume(f.bot.workspace!.volumeId)
      .write(
        "project/bot.js",
        f.bot.files["bot.js"].replace("Hey {author}", "Agent hi {author}"),
      );
    const report = await f.test();
    assert.equal(report.passed, true);
    assert.equal(report.cases.length, 4);
    args = f.publishArgs(report);
    receipt = f.result(await f.rpc("camel_publish_bot", args, "publish-once"));
    assert.equal(receipt.state, "started");
    assert.equal(receipt.projectId, f.bot.id);
    assert.deepEqual(
      f.result(await f.rpc("camel_publish_bot", args, "publish-once")),
      receipt,
    );
    f.rejected(await f.rpc("camel_publish_bot", args, "another-publish"));
  });
  await f.service.chat(
    f.bot,
    "Make the reply friendlier and put it live",
    runKey,
    true,
    f.authorize,
  );
  assert.equal(f.deploys(), 1);
  assert.equal(f.bot.versions.length, 1);
  assert.match(f.bot.versions[0].files["bot.js"], /Agent hi/);
  f.rejected(await f.rpc("camel_publish_bot", args, "expired-after-run"));
  assert.equal(f.deploys(), 1);
  const reopened = new BuilderPublishSession(
    f.store,
    f.bot,
    runKey,
    async () => {
      throw Error("Replay must not activate");
    },
    f.authorize,
  );
  assert.deepEqual(
    await reopened.call(args, "publish-once", new AbortController().signal),
    receipt,
  );
  await assert.rejects(
    reopened.call(
      { ...args, testedSourceHash: "f".repeat(64) },
      "publish-once",
      new AbortController().signal,
    ),
    /different tested source/,
  );
});
test("build-only has no deploy tool; an authorized tool still rejects destination forgery and foreign runtime principals", async (t) => {
  const f = await setup(t);
  f.configure(async () =>
    assert.equal(f.config().tools!.camel_publish_bot, undefined),
  );
  await f.service.chat(f.bot, "Make a friendly counter", randomUUID());
  assert.equal(f.deploys(), 0);
  f.configure(async () => {
    const args = f.publishArgs(await f.test());
    f.rejected(
      await f.rpc(
        "camel_publish_bot",
        { ...args, projectId: randomUUID() },
        "forged-project",
      ),
    );
    for (const principal of [
      { tenant: "foreign" },
      { agent: "foreign" },
      { user: "foreign" },
      { actor: "foreign" },
      { subject: "foreign" },
    ])
      f.rejected(await f.rpc("camel_publish_bot", args, "foreign", principal));
    assert.equal(f.deploys(), 0);
    f.result(await f.rpc("camel_publish_bot", args, "authorized"));
  });
  await f.service.chat(
    f.bot,
    "Make changes and put them live",
    randomUUID(),
    true,
    f.authorize,
  );
  assert.equal(f.deploys(), 1);
});
test("stale working source after native tests cannot activate; session revocation and cancellation prevent effects", async (t) => {
  const f = await setup(t);
  f.configure(async () => {
    const args = f.publishArgs(await f.test());
    const cancelled = new AbortController();
    cancelled.abort();
    f.rejected(
      await f.rpc("camel_publish_bot", args, "cancelled", {}, cancelled.signal),
    );
    await f.runtime
      .volume(f.bot.workspace!.volumeId)
      .write("project/README.md", "Changed after tests");
    f.rejected(await f.rpc("camel_publish_bot", args, "stale"));
    assert.equal(f.deploys(), 0);
    const fresh = f.publishArgs(await f.test());
    f.revoke();
    f.rejected(await f.rpc("camel_publish_bot", fresh, "revoked"));
    assert.equal(f.deploys(), 0);
  });
  await assert.rejects(
    f.service.chat(
      f.bot,
      "Make changes and put them live",
      randomUUID(),
      true,
      f.authorize,
    ),
    /Session revoked/,
  );
  assert.equal(f.bot.versions.length, 0);
});
test("lost activation response is durably fenced, cannot retry within the grant, and never returns a running receipt", async (t) => {
  const f = await setup(t, true);
  f.configure(async () => {
    const args = f.publishArgs(await f.test());
    f.rejected(await f.rpc("camel_publish_bot", args, "lost"));
    f.rejected(await f.rpc("camel_publish_bot", args, "lost"));
    f.rejected(await f.rpc("camel_publish_bot", args, "fresh-call"));
  });
  await assert.rejects(
    f.service.chat(
      f.bot,
      "Make changes and put them live",
      randomUUID(),
      true,
      f.authorize,
    ),
    /without a confirmed deployment/,
  );
  assert.equal(f.deploys(), 1);
  assert.equal(f.bot.deploymentAttempt?.state, "uncertain");
  assert.equal(f.bot.deployment, undefined);
  assert.equal(
    (
      f.store.db.prepare("SELECT status FROM builder_publish_calls").get() as {
        status: string;
      }
    ).status,
    "uncertain",
  );
});
test("cancellation during package preflight is rechecked before the runner effect", async (t) => {
  const f = await setup(t, true),
    controller = new AbortController(),
    capture = f.source.capture.bind(f.source);
  f.source.capture = async (...args) => {
    const result = await capture(...args);
    if (args[1].startsWith("publish-")) controller.abort();
    return result;
  };
  f.configure(async () => {
    const args = f.publishArgs(await f.test());
    f.rejected(
      await f.rpc(
        "camel_publish_bot",
        args,
        "cancel-during-publish",
        {},
        controller.signal,
      ),
    );
  });
  await assert.rejects(
    f.service.chat(
      f.bot,
      "Make changes and put them live",
      randomUUID(),
      true,
      f.authorize,
    ),
    /without a confirmed deployment/,
  );
  assert.equal(f.deploys(), 0);
  assert.equal(f.bot.deploymentAttempt, undefined);
  assert.equal(f.bot.deployment, undefined);
});
