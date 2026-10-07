import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../server/app.ts";
import {
  registerChatGptPlugin,
  chatgptToolCatalog,
  publishedChatGptListing,
  type ChatGptPluginOptions,
} from "../server/chatgpt-mcp.ts";
import type { DiscordProfileMetadata } from "../server/byob-profile-metadata.ts";
import type { TokenClaims, ChatGptScope } from "../server/chatgpt-oauth.ts";
import type { OwnerSession } from "../server/chatgpt-links.ts";

const origin = "https://bots.example.test",
  issuer = "https://identity.example.test",
  resource = origin + "/chatgpt/mcp";
async function fixture(
  listDiscordProfiles?: ChatGptPluginOptions["listDiscordProfiles"],
) {
  const root = mkdtempSync(join(tmpdir(), "chatgpt-mcp-")),
    instance = await createApp({
      fixture: true,
      publicOrigin: origin,
      dataPath: join(root, "control.sqlite"),
    });
  const { app, store, actions } = instance;
  const sessions = {
    alice: {
      owner: "local-owner",
      sessionId: "a".repeat(64),
      expires: Date.now() + 86400000,
    },
    bob: {
      owner: "bob-owner",
      sessionId: "b".repeat(64),
      expires: Date.now() + 86400000,
    },
  };
  for (const s of Object.values(sessions))
    store.db
      .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
      .run(s.sessionId, s.owner, "test-csrf", s.expires);
  const tokens = new Map<string, TokenClaims>();
  let currentSubject = "alice",
    calls = 0;
  let finishHook: (() => void) | undefined;
  const links = registerChatGptPlugin(app, {
    listDiscordProfiles,
    origin,
    store,
    actions,
    clientIds: ["chatgpt-client"],
    provider: {
      issuer,
      async begin(c) {
        return issuer + "/authorize?state=" + c.state;
      },
      async finish(url, c) {
        assert.equal(url.searchParams.get("state"), c.state);
        finishHook?.();
        return { issuer, subject: currentSubject };
      },
      async introspect(t) {
        calls++;
        const claims = tokens.get(t);
        if (!claims) throw Error("private provider diagnostics");
        return claims;
      },
    },
    authorize(req, mutation) {
      const id = req.headers.cookie?.match(/session=([ab]{64})/)?.[1];
      const signed = Object.values(sessions).find((s) => s.sessionId === id);
      if (!signed) throw Object.assign(Error("Sign in"), { statusCode: 401 });
      links.assertSession(signed);
      if (mutation && req.headers["x-csrf-token"] !== "test-csrf")
        throw Object.assign(Error("CSRF"), { statusCode: 403 });
      return signed;
    },
  });
  const headers = (s: OwnerSession = sessions.alice, extra = {}) => ({
    host: new URL(origin).host,
    origin,
    cookie: "session=" + s.sessionId,
    "x-csrf-token": "test-csrf",
    ...extra,
  });
  const post = (
    url: string,
    body: Record<string, unknown>,
    s = sessions.alice,
    extra = {},
  ) =>
    app.inject({
      method: "POST",
      url,
      payload: body,
      headers: headers(s, extra),
    });
  const authorize = (
    subject = "alice",
    scopes: ChatGptScope[] = ["read", "write"],
    s = sessions.alice,
  ) => {
    const link = links.consent(
      s,
      { issuer, subject },
      scopes,
      Date.now() - 5000,
    );
    const token = "synthetic-" + randomUUID(),
      now = Math.floor(Date.now() / 1000);
    tokens.set(token, {
      active: true,
      token_type: "Bearer",
      iss: issuer,
      sub: subject,
      aud: resource,
      client_id: "chatgpt-client",
      iat: now - 1,
      auth_time: now - 1,
      exp: now + 300,
      scope: scopes.join(" "),
    });
    return { token, link };
  };
  const rpc = (
    token: string | undefined,
    method = "tools/list",
    params?: unknown,
    extra = {},
  ) =>
    app.inject({
      method: "POST",
      url: "/chatgpt/mcp",
      headers: {
        host: new URL(origin).host,
        ...(token ? { authorization: "Bearer " + token } : {}),
        accept: "application/json, text/event-stream",
        ...extra,
      },
      payload: { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) },
    });
  const start = async (scopes = ["read", "write"], s = sessions.alice) => {
    const r = await post("/api/chatgpt/link/start", { scopes }, s);
    assert.equal(r.statusCode, 200, r.body);
    const state = new URL(r.json().authorizationUrl).searchParams.get("state")!;
    return {
      state,
      flowCookie: r.headers["set-cookie"]!.toString().split(";")[0],
      response: r,
    };
  };
  const callback = (f: { state: string; flowCookie: string }) =>
    app.inject({
      url:
        "/api/chatgpt/link/callback?code=synthetic&state=" +
        f.state +
        "&iss=" +
        encodeURIComponent(issuer),
      headers: { host: new URL(origin).host, cookie: f.flowCookie },
    });
  return {
    ...instance,
    links,
    sessions,
    tokens,
    headers,
    post,
    authorize,
    rpc,
    start,
    callback,
    setSubject: (s: string) => {
      currentSubject = s;
    },
    calls: () => calls,
    onFinish: (hook: () => void) => {
      finishHook = hook;
    },
    close: async () => {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const result = (r: { json(): any }) => r.json().result;
test("separate catalog has exactly 13 accurately annotated OAuth tools and no paid model builder", () => {
  const tools = chatgptToolCatalog();
  assert.equal(tools.length, 13);
  assert.equal(
    tools.some((t) => t.name === "camel_build_bot"),
    false,
  );
  assert.equal(
    tools.find((t) => t.name === "camel_runtime")!.annotations.readOnlyHint,
    false,
  );
  for (const t of tools) {
    assert.notEqual(t.securitySchemes[0].scopes[0], "build");
    for (const v of Object.values(t.annotations))
      assert.equal(typeof v, "boolean");
  }
  assert.equal(publishedChatGptListing(), undefined);
  assert.equal(
    publishedChatGptListing("https://chatgpt.com/plugins/actual-published-id"),
    "https://chatgpt.com/plugins/actual-published-id",
  );
  for (const u of [
    "https://chatgpt.com/plugins",
    "https://platform.openai.com/plugins",
    "https://chatgpt.com/plugins/example?token=bad",
    "javascript:bad",
  ])
    assert.throws(() => publishedChatGptListing(u));
});
test("resource discovery, challenge and exact transport reject manual tokens, hostile origins/hosts, sessions, batches and oversized input", async () => {
  const f = await fixture();
  try {
    const metadata = (
      await f.app.inject("/.well-known/oauth-protected-resource/chatgpt/mcp")
    ).json();
    assert.equal(metadata.resource, resource);
    assert.deepEqual(metadata.authorization_servers, [issuer]);
    assert.deepEqual(metadata.scopes_supported, ["read", "write"]);
    const missing = await f.rpc(undefined);
    assert.equal(missing.statusCode, 401);
    assert.match(
      String(missing.headers["www-authenticate"]),
      /resource_metadata=.*chatgpt\/mcp/,
    );
    assert.equal((await f.rpc("cmb_" + "a".repeat(64))).statusCode, 401);
    assert.equal(f.calls(), 0);
    const g = f.authorize();
    assert.equal(
      (
        await f.rpc(g.token, "tools/list", undefined, {
          origin: "https://evil.test",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await f.rpc(g.token, "tools/list", undefined, { host: "evil.test" }))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await f.rpc(g.token, "tools/list", undefined, {
          "mcp-session-id": "foreign",
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await f.rpc(g.token, "tools/list", undefined, {
          "mcp-protocol-version": "unsupported",
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await f.app.inject({
          url: "/chatgpt/mcp?access_token=synthetic",
          headers: { host: new URL(origin).host },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: "/chatgpt/mcp",
          payload: [],
          headers: {
            host: new URL(origin).host,
            authorization: "Bearer " + g.token,
          },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await f.rpc(g.token, "tools/call", {
          name: "camel_update_files",
          arguments: { source: "a".repeat(33000) },
        })
      ).statusCode,
      413,
    );
    assert.equal(
      (
        await f.app.inject({
          url: "/chatgpt/mcp",
          headers: {
            host: new URL(origin).host,
            authorization: "Bearer " + g.token,
          },
        })
      ).statusCode,
      405,
    );
    const cfg = (await f.app.inject("/api/chatgpt/plugin")).json();
    assert.equal(cfg.publishedListingUrl, undefined);
  } finally {
    await f.close();
  }
});
test("owner binding, execution scope and explicit allowlist deny foreign source and paid inference without charging model spend", async () => {
  const f = await fixture();
  try {
    const a = f.authorize(),
      b = f.authorize("bob", ["read"], f.sessions.bob);
    const owned = f.store.create(
        f.sessions.alice.owner,
        "Alice private source",
      ),
      foreign = f.store.create(f.sessions.bob.owner, "Bob private source");
    const list = result(await f.rpc(a.token));
    assert.equal(list.tools.length, 13);
    assert.deepEqual(list.tools[0].securitySchemes, [
      { type: "oauth2", scopes: ["read"] },
    ]);
    assert.equal(
      result(
        await f.rpc(a.token, "tools/call", {
          name: "camel_get_bot",
          arguments: { projectId: owned.id },
        }),
      ).isError,
      undefined,
    );
    const read = result(
      await f.rpc(a.token, "tools/call", {
        name: "camel_read_source",
        arguments: { projectId: foreign.id },
      }),
    );
    assert.equal(read.isError, true);
    assert.doesNotMatch(
      JSON.stringify(read),
      /Bob private source|owner|provider-alice/,
    );
    assert.equal(
      result(
        await f.rpc(b.token, "tools/call", {
          name: "camel_create_bot",
          arguments: { name: "x", operationId: randomUUID() },
        }),
      )._meta["mcp/www_authenticate"][0].includes('scope="write"'),
      true,
    );
    for (const name of [
      "camel_build_bot",
      "constructor",
      "__proto__",
      "camel_reset_playground",
    ])
      assert.equal(
        result(
          await f.rpc(a.token, "tools/call", {
            name,
            arguments: {
              projectId: owned.id,
              operationId: randomUUID(),
              text: "build",
              acknowledgeModelCost: true,
            },
          }),
        ).isError,
        true,
      );
    assert.equal(
      (
        f.store.db
          .prepare("SELECT count(*) n FROM model_reservations")
          .get() as { n: number }
      ).n,
      0,
    );
    const denied = result(
      await f.rpc(a.token, "tools/call", {
        name: "camel_publish_bot",
        arguments: {
          projectId: owned.id,
          operationId: randomUUID(),
          confirmDeployment: true,
        },
      }),
    );
    assert.equal(denied.isError, true);
    assert.match(
      denied._meta["mcp/www_authenticate"][0],
      /insufficient_scope.*error_description/,
    );
    // Provider cannot widen the persisted consent even when it returns deploy.
    f.tokens.get(a.token)!.scope = "read write deploy";
    assert.equal(
      result(
        await f.rpc(a.token, "tools/call", {
          name: "camel_stop_bot",
          arguments: { projectId: owned.id, operationId: randomUUID() },
        }),
      ).isError,
      true,
    );
    f.tokens.get(a.token)!.scope = "read write build";
    assert.equal((await f.rpc(a.token)).statusCode, 401);
  } finally {
    await f.close();
  }
});
test("source edits retain idempotency and strict inputs; revoked authorization is rechecked even on cached operations", async () => {
  const f = await fixture();
  try {
    const g = f.authorize(),
      args = { name: "Conversation-authored draft", operationId: randomUUID() };
    const first = result(
      await f.rpc(g.token, "tools/call", {
        name: "camel_create_bot",
        arguments: args,
      }),
    );
    const second = result(
      await f.rpc(g.token, "tools/call", {
        name: "camel_create_bot",
        arguments: args,
      }),
    );
    assert.deepEqual(first, second);
    assert.equal(
      result(
        await f.rpc(g.token, "tools/call", {
          name: "camel_create_bot",
          arguments: { ...args, owner: "foreign" },
        }),
      ).isError,
      true,
    );
    f.links.revoke(f.sessions.alice.owner, g.link.id);
    assert.equal(
      (
        await f.rpc(g.token, "tools/call", {
          name: "camel_create_bot",
          arguments: args,
        })
      ).statusCode,
      401,
    );
    const refreshed = "synthetic-refreshed";
    f.tokens.set(refreshed, {
      ...f.tokens.get(g.token)!,
      iat: Math.floor(Date.now() / 1000),
    });
    assert.equal((await f.rpc(refreshed)).statusCode, 401);
    const linked = f.links.consent(
      f.sessions.alice,
      { issuer, subject: "alice" },
      ["read"],
    );
    assert.equal(linked.id, g.link.id);
    assert.equal((await f.rpc(g.token)).statusCode, 401);
    // Refreshing an old family after reconnection still has the original auth_time.
    assert.equal((await f.rpc(refreshed)).statusCode, 401);
    assert.throws(
      () =>
        f.links.consent(f.sessions.bob, { issuer, subject: "alice" }, ["read"]),
      /another Camel account/,
    );
    // Browser sign-out alone leaves an independently consented link active.
    const current = f.authorize("another");
    f.store.db
      .prepare("DELETE FROM sessions WHERE id=?")
      .run(f.sessions.alice.sessionId);
    assert.equal((await f.rpc(current.token)).statusCode, 200);
    f.links.revokeOwner(f.sessions.alice.owner);
    assert.equal((await f.rpc(current.token)).statusCode, 401);
  } finally {
    await f.close();
  }
});
test("revocation during asynchronous action suppresses results and rechecks local authorization", async () => {
  const f = await fixture();
  try {
    const g = f.authorize();
    f.actions.call = async (_owner, _name, _args, _scopes, check) => {
      f.links.revoke(f.sessions.alice.owner, g.link.id);
      check!();
      return { private: "must not return" };
    };
    const r = result(
      await f.rpc(g.token, "tools/call", {
        name: "camel_list_bots",
        arguments: {},
      }),
    );
    assert.equal(r.isError, true);
    assert.ok(r._meta["mcp/www_authenticate"]);
    assert.doesNotMatch(JSON.stringify(r), /must not return/);
  } finally {
    await f.close();
  }
});
test("browser linking consumes callback once, requires flow cookie, same session/CSRF and separate deploy consent", async () => {
  const f = await fixture();
  try {
    assert.equal(
      (await f.post("/api/chatgpt/link/start", { scopes: ["build"] }))
        .statusCode,
      400,
    );
    assert.equal(
      (
        await f.post(
          "/api/chatgpt/link/start",
          { scopes: ["read"] },
          f.sessions.alice,
          { "x-csrf-token": "bad" },
        )
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.post(
          "/api/chatgpt/link/start",
          { scopes: ["read"] },
          f.sessions.alice,
          { origin: "https://evil.test" },
        )
      ).statusCode,
      403,
    );
    const flow = await f.start();
    assert.match(
      String(flow.response.headers["set-cookie"]),
      /HttpOnly; Secure; SameSite=Lax/,
    );
    const withoutCookie = await f.app.inject({
      url: "/api/chatgpt/link/callback?state=" + flow.state,
      headers: { host: new URL(origin).host },
    });
    assert.equal(withoutCookie.statusCode, 400);
    const callback = await f.callback(flow);
    assert.equal(callback.statusCode, 200, callback.body);
    assert.doesNotMatch(
      callback.body,
      /test-csrf|sessionId|provider-alice|access_token|email_verified/,
    );
    assert.equal((await f.callback(flow)).statusCode, 400);
    // A replayed callback consumed the pending flow: restart, rather than accept it.
    const fresh = await f.start();
    assert.equal((await f.callback(fresh)).statusCode, 200);
    const consent = await f.post(
      "/api/chatgpt/link/consent",
      { state: fresh.state, acknowledgeAccountWide: true },
      f.sessions.alice,
      { cookie: f.headers().cookie + "; " + fresh.flowCookie },
    );
    assert.equal(consent.statusCode, 200, consent.body);
    assert.deepEqual(consent.json().scopes, ["read", "write"]);
    const deploy = await f.start(["read", "deploy"]);
    await f.callback(deploy);
    assert.equal(
      (
        await f.post(
          "/api/chatgpt/link/consent",
          { state: deploy.state, acknowledgeAccountWide: true },
          f.sessions.alice,
          { cookie: f.headers().cookie + "; " + deploy.flowCookie },
        )
      ).statusCode,
      403,
    );
    const confirmed = await f.start(["read", "deploy"]);
    await f.callback(confirmed);
    assert.equal(
      (
        await f.post(
          "/api/chatgpt/link/consent",
          {
            state: confirmed.state,
            acknowledgeAccountWide: true,
            confirmDeployment: true,
          },
          f.sessions.alice,
          { cookie: f.headers().cookie + "; " + confirmed.flowCookie },
        )
      ).statusCode,
      200,
    );
    const foreign = await f.start();
    await f.callback(foreign);
    assert.equal(
      (
        await f.post(
          "/api/chatgpt/link/consent",
          { state: foreign.state, acknowledgeAccountWide: true },
          f.sessions.bob,
          {
            cookie:
              f.headers(f.sessions.bob).cookie + "; " + foreign.flowCookie,
          },
        )
      ).statusCode,
      403,
    );
  } finally {
    await f.close();
  }
});
test("disconnect is owner-bound and does not leak identities; link expiry, pending-session expiry and capacities are enforced", async () => {
  const f = await fixture();
  try {
    const g = f.authorize();
    const listing = await f.app.inject({
      url: "/api/chatgpt/connections",
      headers: f.headers(),
    });
    assert.doesNotMatch(
      listing.body,
      /subject|issuer|principal|local-owner|synthetic/,
    );
    await f.post(
      "/api/chatgpt/connections/" + g.link.id + "/revoke",
      {},
      f.sessions.bob,
    );
    assert.equal((await f.rpc(g.token)).statusCode, 200);
    await f.post("/api/chatgpt/connections/" + g.link.id + "/revoke", {});
    assert.equal((await f.rpc(g.token)).statusCode, 401);
    const expired = f.authorize("expired");
    f.store.db
      .prepare("UPDATE chatgpt_owner_links SET expires=1 WHERE id=?")
      .run(expired.link.id);
    assert.equal((await f.rpc(expired.token)).statusCode, 401);
    const flow = await f.start();
    f.store.db
      .prepare("DELETE FROM sessions WHERE id=?")
      .run(f.sessions.alice.sessionId);
    assert.equal((await f.callback(flow)).statusCode, 400);
  } finally {
    await f.close();
  }
  const f2 = await fixture();
  try {
    for (let i = 0; i < 5; i++) await f2.start();
    assert.equal(
      (await f2.post("/api/chatgpt/link/start", { scopes: ["read"] }))
        .statusCode,
      429,
    );
    for (let i = 0; i < 5; i++) f2.authorize("subject-" + i);
    assert.throws(() => f2.authorize("subject-6"), /capacity/);
  } finally {
    await f2.close();
  }
});
test("revocation during provider exchange cancels the processing flow without restoring consent", async () => {
  const f = await fixture();
  try {
    const flow = await f.start();
    f.onFinish(() => f.links.revokeOwner(f.sessions.alice.owner));
    assert.equal((await f.callback(flow)).statusCode, 400);
    assert.equal(
      (
        f.store.db
          .prepare("SELECT count(*) n FROM chatgpt_link_flows")
          .get() as { n: number }
      ).n,
      0,
    );
    assert.equal(f.links.list(f.sessions.alice.owner).length, 0);
  } finally {
    await f.close();
  }
});
test("real MCP SDK client initializes, lists OAuth metadata, and invokes owner tools through injected Streamable HTTP", async () => {
  const f = await fixture(),
    client = new Client({ name: "synthetic-review-client", version: "1.0.0" });
  try {
    const g = f.authorize();
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { authorization: "Bearer " + g.token } },
      async fetch(input, init) {
        const request = new Request(input, init),
          payload = await request.text();
        const headers = Object.fromEntries(request.headers.entries());
        headers.host = new URL(origin).host;
        const response = await f.app.inject({
          method: request.method as "POST" | "GET" | "DELETE",
          url: new URL(request.url).pathname,
          headers,
          ...(payload ? { payload } : {}),
        });
        return new Response(response.body || null, {
          status: response.statusCode,
          headers: response.headers as Record<string, string>,
        });
      },
    });
    await client.connect(transport);
    // This SDK strips nonstandard top-level fields when parsing ToolSchema;
    // the raw wire declaration above and backwards-compatible _meta both exist.
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 13);
    assert.ok(tools.tools[0]._meta?.securitySchemes);
    const bots = await client.callTool({
      name: "camel_list_bots",
      arguments: {},
    });
    assert.equal(bots.isError, undefined);
    assert.equal(
      (await client.callTool({ name: "camel_build_bot", arguments: {} }))
        .isError,
      true,
    );
  } finally {
    await client.close();
    await f.close();
  }
});

const profileName = "camel_list_discord_profiles";
const profile: DiscordProfileMetadata = {
  identityId: "617f5698-b9eb-423c-96bc-1a67dced1448",
  kind: "byob",
  applicationId: "123456789012345678",
  botUserId: "123456789012345679",
  status: "ready",
  credentialGeneration: 2,
  displayName: "Connected bot",
  applicationName: "Connected application",
  avatarUrl: null,
  editInDiscordUrl:
    "https://discord.com/developers/applications/123456789012345678/bot",
};
test("optional profile reader adds exactly one read tool with strict public input; absent capability stays unavailable", async () => {
  const f = await fixture(async () => [profile]);
  const disabled = await fixture();
  try {
    const g = f.authorize("alice", ["read"]);
    const catalog = result(await f.rpc(g.token)).tools;
    assert.equal(catalog.length, 14);
    const tool = catalog.find((t: { name: string }) => t.name === profileName);
    assert.deepEqual(tool.securitySchemes, [
      { type: "oauth2", scopes: ["read"] },
    ]);
    assert.deepEqual(tool._meta.securitySchemes, tool.securitySchemes);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ["projectId"]);
    assert.deepEqual(tool.inputSchema.required, ["projectId"]);
    const d = disabled.authorize();
    assert.equal(result(await disabled.rpc(d.token)).tools.length, 13);
    assert.equal(
      result(
        await disabled.rpc(d.token, "tools/call", {
          name: profileName,
          arguments: { projectId: randomUUID() },
        }),
      ).isError,
      true,
    );
    const page = await f.app.inject({
      url: "/chatgpt/connect",
      headers: f.headers(),
    });
    assert.match(page.body, /connected bot profile metadata/);
    assert.deepEqual(
      (
        await f.app.inject("/.well-known/oauth-protected-resource/chatgpt/mcp")
      ).json().scopes_supported,
      ["read", "write"],
    );
  } finally {
    await f.close();
    await disabled.close();
  }
});
test("profile read requires OAuth and consent read intersection and validated project owner; strict arguments never supply authority", async () => {
  const seen: unknown[] = [];
  const f = await fixture(async (scope) => {
    seen.push(scope);
    return [profile];
  });
  try {
    const owned = f.store.create(f.sessions.alice.owner, "Owned"),
      foreign = f.store.create(f.sessions.bob.owner, "Foreign source");
    const read = f.authorize("reader", ["read"]);
    const call = (token: string, args: unknown) =>
      f.rpc(token, "tools/call", { name: profileName, arguments: args });
    const ok = result(await call(read.token, { projectId: owned.id }));
    assert.deepEqual(ok.structuredContent.result, { profiles: [profile] });
    assert.deepEqual(seen, [
      { projectId: owned.id, ownerId: f.sessions.alice.owner },
    ]);
    for (const args of [
      { projectId: foreign.id },
      { projectId: "invalid" },
      {},
      { projectId: owned.id, ownerId: f.sessions.bob.owner },
      { projectId: owned.id, identityId: profile.identityId },
      { projectId: owned.id, confirm: true },
    ]) {
      const denied = result(await call(read.token, args));
      assert.equal(denied.isError, true);
      assert.doesNotMatch(
        JSON.stringify(denied),
        /Foreign source|bob-owner|Connected bot/,
      );
    }
    assert.equal(seen.length, 1);
    for (const [consented, returned] of [
      [["write"], "read write"],
      [["read", "write"], "write"],
    ] as [ChatGptScope[], string][]) {
      const g = f.authorize("intersection-" + randomUUID(), consented);
      f.tokens.get(g.token)!.scope = returned;
      const denied = result(await call(g.token, { projectId: owned.id }));
      assert.equal(denied.isError, true);
      assert.match(
        denied._meta["mcp/www_authenticate"][0],
        /scope="read".*insufficient_scope/,
      );
    }
    assert.equal(seen.length, 1);
  } finally {
    await f.close();
  }
});
test("revocation or project removal during profile I/O suppresses public metadata", async () => {
  for (const during of ["revoke", "delete"] as const) {
    let intervene = () => {};
    const f = await fixture(async () => {
      intervene();
      return [profile];
    });
    try {
      const owned = f.store.create(f.sessions.alice.owner, "Owned"),
        g = f.authorize("reader", ["read"]);
      intervene = () => {
        if (during === "revoke") f.links.revokeOwner(f.sessions.alice.owner);
        else f.store.archive(owned.id, f.sessions.alice.owner);
      };
      const denied = result(
        await f.rpc(g.token, "tools/call", {
          name: profileName,
          arguments: { projectId: owned.id },
        }),
      );
      assert.equal(denied.isError, true);
      assert.doesNotMatch(
        JSON.stringify(denied),
        /Connected bot|discord.com|credentialGeneration/,
      );
      if (during === "revoke") assert.ok(denied._meta["mcp/www_authenticate"]);
    } finally {
      await f.close();
    }
  }
});
test("unsafe metadata and secret fields fail closed; profile mutations and paid inference remain unavailable in every scope", async () => {
  let returned: unknown = [profile],
    helperCalls = 0;
  const f = await fixture(async () => {
    helperCalls++;
    return returned as DiscordProfileMetadata[];
  });
  try {
    let actionCalls = 0;
    f.actions.call = async () => {
      actionCalls++;
      throw Error("Mutation adapter must not run");
    };
    const owned = f.store.create(f.sessions.alice.owner, "Owned"),
      g = f.authorize("reader", ["read", "write", "deploy"]);
    for (const field of [
      { editInDiscordUrl: "https://evil.test/credentials" },
      { editInDiscordUrl: profile.editInDiscordUrl + "?token=private" },
      {
        editInDiscordUrl:
          "https://discord.com/developers/applications/123456789012345680/bot",
      },
      { avatarUrl: "https://evil.test/token" },
      { token: "private-marker" },
      { secretRef: "private-marker" },
      { ownerId: "private-marker" },
      { browserEditorUrl: "https://evil.test" },
      { kind: "managed" },
    ]) {
      returned = [{ ...profile, ...field }];
      const denied = result(
        await f.rpc(g.token, "tools/call", {
          name: profileName,
          arguments: { projectId: owned.id },
        }),
      );
      assert.equal(denied.isError, true);
      assert.doesNotMatch(
        JSON.stringify(denied),
        /private-marker|evil.test|Connected bot/,
      );
    }
    const callsBefore = helperCalls;
    for (const scopes of [
      ["read"],
      ["write"],
      ["deploy"],
      ["read", "write", "deploy"],
    ] as ChatGptScope[][]) {
      const grant = f.authorize("scope-" + randomUUID(), scopes);
      const catalog = result(await f.rpc(grant.token)).tools;
      for (const name of ["camel_update_discord_profile", "camel_build_bot"]) {
        assert.equal(
          catalog.some((tool: { name: string }) => tool.name === name),
          false,
        );
        const denied = result(
          await f.rpc(grant.token, "tools/call", {
            name,
            arguments: {
              projectId: owned.id,
              identityId: profile.identityId,
              input: {
                confirm: true,
                credentialGeneration: 2,
                username: "Changed",
              },
            },
          }),
        );
        assert.equal(denied.isError, true);
        assert.match(denied.content[0].text, /unavailable/);
      }
    }
    assert.equal(helperCalls, callsBefore);
    assert.equal(actionCalls, 0);
    assert.equal(
      (
        f.store.db
          .prepare("SELECT count(*) n FROM model_reservations")
          .get() as { n: number }
      ).n,
      0,
    );
  } finally {
    await f.close();
  }
});
