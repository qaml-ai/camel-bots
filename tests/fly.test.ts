import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { FlyProvider } from "../server/fly.ts";
import { starter, digest } from "../server/domain.ts";

test("app-scoped Fly deploys verify exact identity and fail closed on isolation or access denial", async (t) => {
  const previous = {
    ALLOW_LIVE_FLY: process.env.ALLOW_LIVE_FLY,
    FLY_ORG: process.env.FLY_ORG,
  };
  process.env.ALLOW_LIVE_FLY = "true";
  process.env.FLY_ORG = "test-org";
  const bot: any = {
    id: randomUUID(),
    owner: "tenant-one",
    connector: { secretReady: true },
  };
  const files = starter();
  const version = {
    id: randomUUID(),
    files,
    hash: digest(files),
    createdAt: new Date().toISOString(),
    runnerImage: "registry.fly.io/runner@sha256:" + "a".repeat(64),
  };
  const binding = {
    app: "bot-test",
    volumeId: "vol_test",
    network: "bot-test",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const app = {
    id: "app-test-id",
    name: binding.app,
    organization: { slug: "test-org" },
    network: binding.network,
  };
  const verification = {
    source: "operator-app-list" as const,
    appId: app.id,
    app: binding.app,
    org: "test-org",
    network: binding.network,
    botId: bot.id,
    owner: bot.owner,
    verifiedAt: new Date(Date.now() - 1000).toISOString(),
  };
  const noNetwork = { ...app, network: undefined };
  async function attempt(
    metadata: unknown,
    selectedBinding: any = binding,
    selectedBot: any = bot,
    deniedStatus?: number,
    resources: { encrypted?: boolean; machines?: unknown[] } = {},
  ) {
    const calls: { path: string; method: string }[] = [];
    const fetcher = async (url: any, init: any) => {
      const path = String(url).replace("https://api.machines.dev/v1/", "");
      calls.push({ path, method: init.method });
      // Simulated single-app authorization: org listing and other apps deny.
      if (path !== "apps/bot-test" && !path.startsWith("apps/bot-test/"))
        return new Response("{}", { status: 403 });
      if (path === "apps/bot-test")
        return new Response(JSON.stringify(metadata), {
          status: deniedStatus || 200,
        });
      let result: unknown;
      if (path.endsWith("/volumes"))
        result = [
          {
            id: "vol_test",
            encrypted: resources.encrypted ?? true,
            region: "iad",
          },
        ];
      else if (path.endsWith("/machines") && init.method === "GET")
        result = resources.machines || [];
      else if (path.endsWith("/machines") && init.method === "POST")
        result = { id: "1234567890abcd" };
      else if (path.includes("/wait?")) result = {};
      else throw new Error("Unexpected mocked Fly request");
      return new Response(JSON.stringify(result), { status: 200 });
    };
    const fly = new FlyProvider(
      "live",
      fetcher as any,
      "mock-app-scoped-token",
    );
    try {
      return {
        calls,
        deployment: await fly.deploy(selectedBot, version, selectedBinding),
      };
    } catch (error) {
      return { calls, error };
    }
  }
  try {
    await t.test(
      "direct network metadata uses only target-app endpoints",
      async () => {
        const result = await attempt(app);
        assert.equal(result.deployment?.state, "started");
        assert.deepEqual(
          result.calls.map((c) => c.path),
          [
            "apps/bot-test",
            "apps/bot-test/volumes",
            "apps/bot-test/machines",
            "apps/bot-test/machines",
            "apps/bot-test/machines/1234567890abcd/wait?state=started&timeout=30",
          ],
        );
      },
    );
    await t.test(
      "missing network requires a recent operator record pinned to this app and tenant",
      async () => {
        const result = await attempt(noNetwork, {
          ...binding,
          networkVerification: verification,
        });
        assert.equal(result.deployment?.state, "started");
      },
    );
    const cases = [
      {
        name: "missing network and no operator verification",
        metadata: noNetwork,
      },
      { name: "other app returned", metadata: { ...app, name: "bot-other" } },
      {
        name: "other organization returned",
        metadata: { ...app, organization: { slug: "other-org" } },
      },
      {
        name: "missing organization",
        metadata: { ...app, organization: undefined },
      },
      { name: "missing app identity", metadata: { ...app, id: undefined } },
      { name: "default network", metadata: { ...app, network: "default" } },
      {
        name: "wrong network cannot be overridden by operator record",
        metadata: { ...app, network: "bot-other" },
        proof: verification,
      },
      {
        name: "app name reused with new id",
        metadata: { ...noNetwork, id: "replacement-app-id" },
        proof: verification,
      },
      {
        name: "operator record belongs to other app",
        metadata: noNetwork,
        proof: { ...verification, app: "bot-other" },
      },
      {
        name: "operator record belongs to other organization",
        metadata: noNetwork,
        proof: { ...verification, org: "other-org" },
      },
      {
        name: "operator record belongs to other network",
        metadata: noNetwork,
        proof: { ...verification, network: "bot-other" },
      },
      {
        name: "operator record belongs to other bot",
        metadata: noNetwork,
        proof: { ...verification, botId: randomUUID() },
      },
      {
        name: "operator record belongs to other owner",
        metadata: noNetwork,
        proof: { ...verification, owner: "tenant-two" },
      },
      {
        name: "operator record transplanted to other tenant",
        metadata: noNetwork,
        proof: verification,
        selectedBot: { ...bot, owner: "tenant-two" },
      },
      {
        name: "stale operator record",
        metadata: noNetwork,
        proof: {
          ...verification,
          verifiedAt: new Date(Date.now() - 25 * 3600000).toISOString(),
        },
      },
      {
        name: "future operator record",
        metadata: noNetwork,
        proof: {
          ...verification,
          verifiedAt: new Date(Date.now() + 3600000).toISOString(),
        },
      },
      { name: "401 authentication denied", metadata: app, status: 401 },
      { name: "403 scoped access denied", metadata: app, status: 403 },
      { name: "404 target app missing", metadata: app, status: 404 },
    ];
    for (const scenario of cases)
      await t.test(scenario.name, async () => {
        const result = await attempt(
          scenario.metadata,
          scenario.proof
            ? { ...binding, networkVerification: scenario.proof }
            : binding,
          scenario.selectedBot || bot,
          scenario.status,
        );
        assert.ok(result.error, scenario.name);
        assert.deepEqual(result.calls, [
          { path: "apps/bot-test", method: "GET" },
        ]);
      });
    await t.test(
      "token cannot reach another app and no broad fallback is attempted",
      async () => {
        const result = await attempt(app, { ...binding, app: "bot-other" });
        assert.match(String(result.error), /403/);
        assert.deepEqual(result.calls, [
          { path: "apps/bot-other", method: "GET" },
        ]);
      },
    );
    await t.test(
      "encrypted volume and existing bot ownership remain required before any mutation",
      async () => {
        for (const resources of [
          { encrypted: false },
          { machines: [{ config: { metadata: { bot_id: randomUUID() } } }] },
          { machines: [{}, {}] },
        ]) {
          const result = await attempt(app, binding, bot, undefined, resources);
          assert.ok(result.error);
          assert.ok(result.calls.every((c) => c.method === "GET"));
        }
      },
    );
  } finally {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});
