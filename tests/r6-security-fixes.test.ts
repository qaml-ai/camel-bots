import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Bots } from "../src/api/bots.ts";
import { ApiError } from "../src/api/http.ts";
import { OAuth } from "../src/api/oauth.ts";
import { BotSecrets } from "../src/app/bot-secrets.ts";
import { Dispatcher } from "../src/app/dispatcher.ts";
import { ERLC_API_HOST, ROBLOX_OPEN_CLOUD_HOST, robloxHost } from "../src/app/roblox-host.ts";
import { parseStripePrices } from "../src/app/stripe-client.ts";
import { StripePurchases } from "../src/app/stripe-purchases.ts";
import { DiscordApps, AppError } from "../src/discord/apps.ts";
import { DiscordRest, HostError, SendLimiter } from "../src/discord/index.ts";
import type { BotManifest } from "../src/types.ts";

describe("Round 6 verified fixes (non-DB unit tests)", () => {
  it("Item 2: Bots.previewAgentEvent and Bots.previewTool authorize and bill collaborators via workedBy", async () => {
    const OWNER = "owner-1";
    const COLLAB = "collab-2";
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const previewCalls: Array<{ owner: string; bot: string }> = [];
    const toolPreviewCalls: Array<{ user: { id: string; name: string }; bot: string }> = [];

    const db = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params });
        // previewAgentEvent lookup
        if (sql.includes("select b.preview_generation from app_bots b")) {
          assert.match(sql, /bot_collaborators/);
          assert.equal(params[1], COLLAB);
          return { rows: [{ preview_generation: 4 }], rowCount: 1 };
        }
        // previewTool lookup
        if (sql.includes("select b.preview_generation, u.id, u.name from app_bots b join users u on u.id = $2")) {
          assert.match(sql, /bot_collaborators/);
          assert.equal(params[1], COLLAB);
          return { rows: [{ preview_generation: 4, id: COLLAB, name: "Collab Name" }], rowCount: 1 };
        }
        // preview_runs.get / preview_runs.finish
        if (sql.includes("from preview_runs")) {
          return { rows: [{ actions: [] }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const bots = new Bots({
      db: db as any,
      drafts: {
        read: async () => ({ files: { "index.ts": "export default { manifest: {} };" }, problems: [], ignored: [] }),
      } as any,
      versions: {} as any,
      dispatcher: {
        preview: async (input: { bot: string; owner: string }) => {
          previewCalls.push({ bot: input.bot, owner: input.owner });
          return { outcome: { ok: true, wallMs: 5, logs: [] }, actions: [], costUsd: 0.01 };
        },
      } as any,
      release: async () => {},
      admin: {} as any,
      rest: {} as any,
    });
    // Stub bundle() so we don't invoke esbuild in this unit test.
    (bots as any).bundle = async () => ({ ok: true, script: "", manifest: {}, warnings: [] });
    (bots as any).runs = {
      get: async () => ({ actions: [] }),
      finish: async () => {},
    };

    const dispatched = await bots.previewAgentEvent(
      {
        kind: "agent",
        bot: "shared-bot",
        guild: null,
        channel: null,
        user: null,
        at: Date.now(),
        agent: "helper",
        key: "k1",
        turn: "t1",
        text: "done",
        status: "completed",
      } as any,
      { owner: COLLAB, generation: 4, code: "draft", run: 9, actor: "person" },
      0.02,
    );
    assert.equal(dispatched.ran, true, "collaborator preview agent turn must not be dropped");
    assert.deepEqual(previewCalls, [{ bot: "shared-bot", owner: COLLAB }]);

    // Verify previewTool resolves the collaborator's user row (not OWNER) and passes it to this.preview().
    (bots as any).preview = async (user: { id: string; name: string }, bot: string) => {
      toolPreviewCalls.push({ user, bot });
      return { seq: 10, outcome: { ok: true, result: "ok", wallMs: 1, logs: [] } };
    };
    await bots.previewTool({
      bot: "shared-bot",
      preview: { owner: COLLAB, generation: 4, code: "draft", actor: "person" },
      name: "lookup",
      args: {},
      call: { id: "c1", agent: { name: "helper", key: "k1" }, turn: "t1" },
    });
    assert.deepEqual(toolPreviewCalls, [{ user: { id: COLLAB, name: "Collab Name" }, bot: "shared-bot" }]);
    assert.notEqual(toolPreviewCalls[0]!.user.id, OWNER);
  });

  it("Item 3: collaborator release cannot add, remove, or change manifest.webhooks", async () => {
    const OWNER = "owner-1";
    const COLLAB = "collab-2";
    let role: "owner" | "collaborator" = "collaborator";
    let liveManifest: BotManifest = { webhooks: [{ name: "existing" }] };

    const db = {
      async query(sql: string) {
        if (sql.includes("from app_bots b left join bot_shares")) {
          return {
            rows: [{ owner: OWNER, shared: true, collaborator: role === "collaborator" }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const bots = new Bots({
      db: db as any,
      drafts: {} as any,
      versions: {
        releasedManifest: async () => ({ version: 1, manifest: liveManifest }),
      } as any,
      dispatcher: {} as any,
      release: async () => {},
      admin: {} as any,
      rest: {} as any,
    });

    const check = (manifest: BotManifest, user: string) =>
      (bots as any).assertCollaboratorWebhookPolicy("shared-bot", manifest, user);

    // Collaborator adding a webhook -> 403 owner_only
    await assert.rejects(
      check({ webhooks: [{ name: "existing" }, { name: "added" }] }, COLLAB),
      (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "owner_only",
    );
    // Collaborator removing a webhook -> 403 owner_only
    await assert.rejects(
      check({ webhooks: [] }, COLLAB),
      (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "owner_only",
    );
    // Collaborator renaming a webhook -> 403 owner_only
    await assert.rejects(
      check({ webhooks: [{ name: "renamed" }] }, COLLAB),
      (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "owner_only",
    );
    // Collaborator keeping webhooks identical -> allowed
    await assert.doesNotReject(check({ webhooks: [{ name: "existing" }] }, COLLAB));

    // Owner changing webhooks -> allowed
    role = "owner";
    await assert.doesNotReject(check({ webhooks: [{ name: "new-hook" }] }, OWNER));
  });

  it("Item 3: Dispatcher refuses ctx.webhooks.* on shared bots while allowing unshared bots", async () => {
    let hasCollaborators = true;
    let listCalls = 0;
    let createCalls = 0;
    let rotateCalls = 0;
    let removeCalls = 0;

    const db = {
      async query(sql: string) {
        if (sql.includes("from bot_collaborators where bot = $1")) {
          return { rows: hasCollaborators ? [{ "?column?": 1 }] : [], rowCount: hasCollaborators ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const script = `
      var __bot = {
        default: {
          manifest: {},
          async schedule(_event, ctx) {
            const out = {};
            for (const [k, fn] of [
              ["list", () => ctx.webhooks.list()],
              ["create", () => ctx.webhooks.create("gh")],
              ["rotate", () => ctx.webhooks.rotate("gh")],
              ["remove", () => ctx.webhooks.remove("gh")],
            ]) {
              try { out[k] = { ok: true, value: await fn() }; }
              catch (e) { out[k] = { ok: false, error: String(e?.message ?? e) }; }
            }
            ctx.log(JSON.stringify(out));
          },
        },
      };
    `;

    const dispatcher = new Dispatcher({
      db: db as any,
      node: "test-node",
      versions: {
        releasedMetadata: async () => ({ version: 1, hasOtherServers: false, publicBlocked: false }),
        shared: async () => ({ version: 1, script, manifest: {}, handlers: ["schedule"] }),
        get: async () => ({ version: 1, script, manifest: {}, handlers: ["schedule"] }),
      } as any,
      store: {
        open: async () => ({
          bot: "shared-bot",
          sql: async () => [],
          beginEvent: async () => {},
          commitEvent: async () => ({ wrote: false }),
          rollbackEvent: async () => {},
          endEvent: async () => {},
          abortEvent: () => {},
          backlog: 0,
          waitingIn: () => 0,
        }),
        sharedSql: () => async () => [],
      } as any,
      schedules: {
        take: async () => true,
        done: async () => {},
        retry: async () => false,
        release: async () => false,
        every: async () => {},
        at: async () => {},
        cancel: async () => false,
      } as any,
      webhooks: {
        list: async () => { listCalls++; return [{ name: "gh", url: "https://bots.example/hooks/b/gh/secret" }]; },
        create: async (_b: string, name: string) => { createCalls++; return { name, url: "https://bots.example/hooks/b/gh/secret" }; },
        rotate: async (_b: string, name: string) => { rotateCalls++; return { name, url: "https://bots.example/hooks/b/gh/secret2" }; },
        remove: async () => { removeCalls++; },
      } as any,
      feeds: { host: () => ({}) } as any,
      outbound: { fetch: async () => ({}) } as any,
      ai: { run: async () => ({}), transcribe: async () => ({}), image: async () => ({}), decide: async () => ({}) } as any,
      agents: {} as any,
      discord: {
        directory: { bot: async () => ({ name: "TestBot", app: null, prefix: "!" }) },
        rest: new DiscordRest({ token: "test" }),
        applicationId: "100000000000000001",
        limiter: new SendLimiter(),
      } as any,
    } as any);

    const runOnce = async () => {
      const dispatched = await dispatcher.dispatch({
        kind: "schedule",
        bot: "shared-bot",
        guild: null,
        channel: null,
        user: null,
        at: Date.now(),
        name: "tick",
        scheduledAt: Date.now(),
        firedAt: Date.now(),
      } as any);
      assert.equal(dispatched.ran, true);
      assert.equal(dispatched.outcome?.ok, true, dispatched.outcome?.error);
      const lastLog = dispatched.outcome?.logs.at(-1)?.message;
      assert.ok(lastLog, "expected handler log output");
      return JSON.parse(lastLog) as Record<string, { ok: boolean; error?: string; value?: unknown }>;
    };

    const sharedResult = await runOnce();
    for (const op of ["list", "create", "rotate", "remove"]) {
      assert.equal(sharedResult[op]?.ok, false, `ctx.webhooks.${op} must fail on shared bots`);
      assert.match(sharedResult[op]?.error ?? "", /shared bots/i);
    }
    assert.equal(listCalls + createCalls + rotateCalls + removeCalls, 0);

    // Unshared bot: ctx.webhooks.* works normally.
    hasCollaborators = false;
    const unsharedResult = await runOnce();
    for (const op of ["list", "create", "rotate", "remove"]) {
      assert.equal(unsharedResult[op]?.ok, true, `ctx.webhooks.${op} must succeed on unshared bots: ${unsharedResult[op]?.error}`);
    }
    assert.deepEqual([listCalls, createCalls, rotateCalls, removeCalls], [1, 1, 1, 1]);
  });

  it("Item 3 (R7): Dispatcher refuses ctx.webhooks.* when running version was released by a non-owner even with no active collaborators", async () => {
    const OWNER = "owner-1";
    let currentVersion = 7;
    const releasedByByVersion: Record<number, string | null> = {
      7: "former-collab-2",
      8: OWNER,
      9: null,
    };
    const seenChecks: Array<{ sql: string; params: unknown[] }> = [];
    let webhookCalls = 0;

    const db = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes("from bot_collaborators where bot = $1")) {
          seenChecks.push({ sql, params });
          assert.match(sql, /from bot_versions v join app_bots b using \(bot\)/);
          assert.match(sql, /v\.released_by is not null and v\.released_by <> b\.owner/);
          const ver = params[1] as number;
          const releasedBy = releasedByByVersion[ver] ?? null;
          const blocked = releasedBy !== null && releasedBy !== OWNER;
          return { rows: blocked ? [{ "?column?": 1 }] : [], rowCount: blocked ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const script = `
      var __bot = {
        default: {
          manifest: {},
          async schedule(_event, ctx) {
            const out = {};
            for (const [k, fn] of [
              ["list", () => ctx.webhooks.list()],
              ["create", () => ctx.webhooks.create("gh")],
              ["rotate", () => ctx.webhooks.rotate("gh")],
              ["remove", () => ctx.webhooks.remove("gh")],
            ]) {
              try { out[k] = { ok: true, value: await fn() }; }
              catch (e) { out[k] = { ok: false, error: String(e?.message ?? e) }; }
            }
            ctx.log(JSON.stringify(out));
          },
        },
      };
    `;

    const dispatcher = new Dispatcher({
      db: db as any,
      node: "test-node",
      versions: {
        releasedMetadata: async () => ({ version: currentVersion, hasOtherServers: false, publicBlocked: false }),
        shared: async () => ({ version: currentVersion, script, manifest: {}, handlers: ["schedule"] }),
        get: async () => ({ version: currentVersion, script, manifest: {}, handlers: ["schedule"] }),
      } as any,
      store: {
        open: async () => ({
          bot: "shared-bot",
          sql: async () => [],
          beginEvent: async () => {},
          commitEvent: async () => ({ wrote: false }),
          rollbackEvent: async () => {},
          endEvent: async () => {},
          abortEvent: () => {},
          backlog: 0,
          waitingIn: () => 0,
        }),
        sharedSql: () => async () => [],
      } as any,
      schedules: {
        take: async () => true,
        done: async () => {},
        retry: async () => false,
        release: async () => false,
        every: async () => {},
        at: async () => {},
        cancel: async () => false,
      } as any,
      webhooks: {
        list: async () => { webhookCalls++; return []; },
        create: async (_b: string, name: string) => { webhookCalls++; return { name, url: "https://bots.example/h" }; },
        rotate: async (_b: string, name: string) => { webhookCalls++; return { name, url: "https://bots.example/h2" }; },
        remove: async () => { webhookCalls++; },
      } as any,
      feeds: { host: () => ({}) } as any,
      outbound: { fetch: async () => ({}) } as any,
      ai: { run: async () => ({}), transcribe: async () => ({}), image: async () => ({}), decide: async () => ({}) } as any,
      agents: {} as any,
      discord: {
        directory: { bot: async () => ({ name: "TestBot", app: null, prefix: "!" }) },
        rest: new DiscordRest({ token: "test" }),
        applicationId: "100000000000000001",
        limiter: new SendLimiter(),
      } as any,
    } as any);

    const runOnce = async () => {
      const dispatched = await dispatcher.dispatch({
        kind: "schedule",
        bot: "shared-bot",
        guild: null,
        channel: null,
        user: null,
        at: Date.now(),
        name: "tick",
        scheduledAt: Date.now(),
        firedAt: Date.now(),
      } as any);
      assert.equal(dispatched.ran, true);
      assert.equal(dispatched.outcome?.ok, true, dispatched.outcome?.error);
      return JSON.parse(dispatched.outcome!.logs.at(-1)!.message) as Record<string, { ok: boolean; error?: string }>;
    };

    // Version 7 released by a former collaborator (collaborators table empty): blocked!
    const formerCollabResult = await runOnce();
    for (const op of ["list", "create", "rotate", "remove"]) {
      assert.equal(formerCollabResult[op]?.ok, false, `ctx.webhooks.${op} must fail when running version was released by non-owner`);
      assert.match(formerCollabResult[op]?.error ?? "", /shared bots/i);
    }
    assert.equal(webhookCalls, 0);
    assert.deepEqual(seenChecks[0]?.params, ["shared-bot", 7]);

    // Version 8 released by the current owner: allowed!
    currentVersion = 8;
    const ownerResult = await runOnce();
    for (const op of ["list", "create", "rotate", "remove"]) {
      assert.equal(ownerResult[op]?.ok, true, `ctx.webhooks.${op} must succeed on owner-released version: ${ownerResult[op]?.error}`);
    }
    assert.equal(webhookCalls, 4);

    // Version 9 with legacy null released_by and no collaborators: allowed!
    currentVersion = 9;
    const legacyResult = await runOnce();
    for (const op of ["list", "create", "rotate", "remove"]) {
      assert.equal(legacyResult[op]?.ok, true, `ctx.webhooks.${op} must succeed when released_by is null: ${legacyResult[op]?.error}`);
    }
    assert.equal(webhookCalls, 8);
  });

  it("Item 4: BotSecrets.valueForHost and robloxHost enforce bot_secrets.hosts allowlist for ER:LC and Roblox Open Cloud", async () => {
    let vaultOpens = 0;
    const rowsByName: Record<string, { sealed: string; hosts: string[] | null }> = {
      STRIPE_KEY: { sealed: "sealed-stripe", hosts: ["api.stripe.com"] },
      ERLC_BOUND: { sealed: "sealed-erlc", hosts: ["api.erlc.gg"] },
      ROBLOX_WILD: { sealed: "sealed-rblx", hosts: ["*.roblox.com"] },
      PLATFORM_EMPTY: { sealed: "sealed-empty", hosts: [] },
      LEGACY_NULL: { sealed: "sealed-legacy", hosts: null },
    };
    const secrets = new BotSecrets({
      db: {
        async query(_sql: string, params: unknown[]) {
          const [, name] = params as [string, string];
          const row = rowsByName[name];
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        },
      } as any,
      vault: {
        seal: async (_k, v) => v,
        open: async (_k, sealed) => { vaultOpens++; return `open:${sealed}`; },
      },
    });

    // Mismatched host rejected BEFORE calling vault.open!
    await assert.rejects(
      secrets.valueForHost("bot1", "STRIPE_KEY", ERLC_API_HOST),
      (err: unknown) => err instanceof HostError && /api\.stripe\.com/.test(err.message),
    );
    await assert.rejects(
      secrets.valueForHost("bot1", "STRIPE_KEY", ROBLOX_OPEN_CLOUD_HOST),
      (err: unknown) => err instanceof HostError && /api\.stripe\.com/.test(err.message),
    );
    await assert.rejects(
      secrets.valueForHost("bot1", "ERLC_BOUND", ROBLOX_OPEN_CLOUD_HOST),
      (err: unknown) => err instanceof HostError && /api\.erlc\.gg/.test(err.message),
    );
    assert.equal(vaultOpens, 0, "disallowed secrets must be rejected before vault.open");

    // Empty hosts (platform-only), legacy null hosts, and matching hosts all succeed!
    assert.equal(await secrets.valueForHost("bot1", "PLATFORM_EMPTY", ERLC_API_HOST), "open:sealed-empty");
    assert.equal(await secrets.valueForHost("bot1", "LEGACY_NULL", ROBLOX_OPEN_CLOUD_HOST), "open:sealed-legacy");
    assert.equal(await secrets.valueForHost("bot1", "ERLC_BOUND", ERLC_API_HOST), "open:sealed-erlc");
    assert.equal(await secrets.valueForHost("bot1", "ROBLOX_WILD", ROBLOX_OPEN_CLOUD_HOST), "open:sealed-rblx");

    // Verify robloxHost passes the exact target host for both erlc() and setRank().
    const seenHosts: Array<[string, string]> = [];
    const host = robloxHost({
      roblox: {
        role: async () => ({ id: 1, name: "Member", rank: 10 }),
        setRank: async () => ({ group: 1, user: 2, from: { id: 0, name: "Guest", rank: 0 }, to: { id: 1, name: "Member", rank: 10 }, changed: true }),
      } as any,
      links: {} as any,
      publicUrl: "https://bots.example",
      manifest: { robloxRanks: true, erlcCommands: true },
      erlc: { snapshot: async () => ({ id: "srv" } as any), command: async () => ({ message: "ok" }) } as any,
      sharesServer: async () => true,
      secret: async (name, targetHost) => {
        seenHosts.push([name, targetHost]);
        return secrets.valueForHost("bot1", name, targetHost);
      },
      act: async (_call, _action, _guild, _target, _reason, _said, fn) => { await fn(); },
    });

    await assert.rejects(host.erlc("STRIPE_KEY"), HostError);
    await assert.rejects(host.setRank(1, 2, 10, { secret: "STRIPE_KEY" }), HostError);
    await host.erlc("ERLC_BOUND");
    await host.setRank(1, 2, 10, { secret: "ROBLOX_WILD" });
    assert.deepEqual(seenHosts, [
      ["STRIPE_KEY", "api.erlc.gg"],
      ["STRIPE_KEY", "apis.roblox.com"],
      ["ERLC_BOUND", "api.erlc.gg"],
      ["ROBLOX_WILD", "apis.roblox.com"],
    ]);
  });

  it("Item 7: DiscordApps.setClientSecret scopes UPDATE by owner and throws 404 on mid-flight transfer", async () => {
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      async query(sql: string, params: unknown[] = []) {
        executed.push({ sql, params });
        if (sql.includes("from discord_apps a where a.application_id = $1 and a.owner = $2")) {
          return {
            rows: [{
              application_id: "100000000000000001",
              owner: "owner-old",
              bot_user_id: "200000000000000001",
              name: "MyApp",
              avatar: null,
              banner: null,
              description: null,
              public_key: "0".repeat(64),
              flags: 0,
              token_generation: 1,
              status: "ready",
              status_detail: null,
              gateway_state: null,
              gateway_detail: null,
              gateway_since: null,
              commands_problem_kind: null,
              commands_problem: null,
              has_secret: false,
              activity: null,
              presence_status: "online",
              activity_type: "custom",
              activity_url: null,
              redirect_uris: null,
              oauth_redirect: null,
              created_at: new Date(),
              updated_at: new Date(),
              bot: null,
              bot_name: null,
            }],
            rowCount: 1,
          };
        }
        if (sql.startsWith("update discord_apps set client_secret")) {
          // Simulate ownership transferred mid-flight: 0 rows updated!
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const apps = new DiscordApps({
      db: db as any,
      publicUrl: "https://bots.example",
      sharedApplicationId: "999999999999999999",
      vault: { open: async (_c, v) => v, seal: async (_c, v) => v },
    });
    await assert.rejects(
      apps.setClientSecret("owner-old", "100000000000000001", null),
      (err: unknown) => err instanceof AppError && err.code === "not_found" && err.status === 404,
    );
    const upd = executed.find(q => q.sql.startsWith("update discord_apps set client_secret"));
    assert.ok(upd, "expected client_secret UPDATE");
    assert.match(upd!.sql, /and owner = \$3/i);
    assert.deepEqual(upd!.params, ["100000000000000001", null, "owner-old"]);
  });

  it("Item 9: OAuth /oauth/token returns 401 invalid_client (not 500) on malformed Basic percent-encoding (%zz)", async () => {
    const oauth = new OAuth({
      db: { query: async () => ({ rows: [], rowCount: 0 }) } as any,
      auth: {} as any,
      publicUrl: "https://bots.example",
      secret: "test-secret-0123456789abcdef",
      counts: { add: () => {} } as any,
    });

    for (const rawCreds of ["%zz:secret", "client:%zz", "bad%2:also%E0%A4%A"]) {
      const encoded = Buffer.from(rawCreds, "utf8").toString("base64");
      const res = await oauth.handle(new Request("https://bots.example/oauth/token", {
        method: "POST",
        headers: {
          authorization: `Basic ${encoded}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ grant_type: "authorization_code", code: "abc" }),
      }));
      assert.ok(res, "OAuth.handle must handle /oauth/token");
      assert.equal(res.status, 401, `expected 401 for malformed Basic creds ${rawCreds}, got ${res.status}`);
      const body = (await res.json()) as { error: string; error_description: string };
      assert.equal(body.error, "invalid_client");
    }
  });

  it("Item 6: StripePurchases historical full refund & incomplete-grant retry never expire newer lots or delete active subscriptions", async () => {
    const prices = parseStripePrices("pack500:price_s,pack1000:price_m,pack2500:price_l,plan:price_plus,pro:price_pro")!;
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    let grantCalls = 0;
    let refundCalls = 0;
    const now = Math.floor(Date.now() / 1000);
    const periodAStart = new Date((now - 40_000) * 1000);
    const periodAEnd = new Date((now + 5_000) * 1000);
    const periodBStart = new Date((now + 5_000) * 1000);
    const periodBEnd = new Date((now + 45_000) * 1000);

    const exec = async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params });
      if (sql.includes("select lot_key from credit_plan_months") && sql.includes("order by period_end desc")) {
        return { rows: [{ lot_key: "stripe-plan:sub_1:B" }], rowCount: 1 };
      }
      if (sql.includes("select lot_key, credits from stripe_invoices")) {
        return { rows: [{ lot_key: "stripe-plan:sub_1:A", credits: 1000 }], rowCount: 1 };
      }
      if (sql.includes("select granted_at, expired_at, clawed_back, period_start, period_end from credit_plan_months")) {
        return { rows: [{ granted_at: null, expired_at: null, clawed_back: false, period_start: periodAStart, period_end: periodAEnd }], rowCount: 1 };
      }
      if (sql.includes("select p.deleted, s.status, s.stripe_deleted from credit_subscriptions")) {
        return { rows: [{ deleted: false, status: 0, stripe_deleted: false }], rowCount: 1 };
      }
      if (sql.includes("select period_start, period_end from credit_plan_months") && sql.includes("order by period_end desc")) {
        return { rows: [{ period_start: periodBStart, period_end: periodBEnd }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };
    const db = {
      query: exec,
      connect: async () => ({ query: exec, release() {} }),
    };

    const stripe = new StripePurchases({
      db: db as any,
      client: { getInvoice: async () => ({ id: "in_A" }) } as any,
      credits: {
        get: async () => ({ balance: 0 }),
        grant: async () => { grantCalls++; },
        refund: async () => { refundCalls++; return { entry: { id: "e1" } }; },
        adjust: async () => {},
      } as any,
      prices,
      publicUrl: "https://bots.example",
    });

    // 1) Historical full refund of invoice A when latest paid lot is B:
    await (stripe as any).postRefund("u1", "sub_1", {
      payment: "in_A",
      cumulative_cents: 999,
      entitlement: "stripe:sub_1",
      recovered: "200",
      owed: "0",
      lot_key: "stripe-plan:sub_1:A",
      full_refund: true,
    });
    assert.equal(refundCalls, 1);
    assert.ok(!executed.some(q => q.sql.includes("update end_user_lots")), "must not expire newer lot B");
    assert.ok(!executed.some(q => q.sql.includes("update credit_subscriptions set status=1,stripe_deleted=true")), "must not delete active subscription");
    const purchaseUpd = executed.find(q => q.sql.includes("update credit_purchases set clawback="));
    assert.ok(purchaseUpd);
    assert.equal(purchaseUpd!.params[3], false, "credit_purchases.deleted must stay false on historical refund");
    assert.ok(executed.some(q => q.sql.includes("update credit_plan_months set clawed_back=true") && q.params[1] === "stripe-plan:sub_1:A"));

    // 2) Retrying incomplete invoice A after later-period invoice B already succeeded:
    executed.length = 0;
    await (stripe as any).fulfillPaidInvoice({
      id: "in_A",
      billing_reason: "subscription_create",
      subscription: "sub_1",
      amount_paid: 999,
      parent: { subscription_details: { subscription: "sub_1", metadata: { owner: "u1" } } },
      lines: { data: [{ pricing: { price_details: { price: prices.price.plan } }, amount: 999, period: { start: now - 40_000, end: now + 5_000 } }] },
    });
    assert.equal(grantCalls, 0, "stale incomplete invoice A must not grant credits after newer invoice B succeeded");
    assert.ok(!executed.some(q => q.sql.includes("update end_user_lots")), "stale retry must not expire newer invoice B");
  });
});
