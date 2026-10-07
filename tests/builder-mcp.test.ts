import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { compileFiles } from "../server/engine.ts";
import { createApp } from "../server/app.ts";
import { toolCatalog, toolResult } from "../server/builder-actions.ts";
const origin = "http://127.0.0.1:4310";
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "builder-mcp-")),
    instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
    });
  const login = await instance.app.inject({
    method: "POST",
    url: "/api/login",
    headers: { origin },
    payload: {},
  });
  const cookie = login.headers["set-cookie"]!.toString().split(";")[0],
    headers = { origin, cookie, "x-csrf-token": login.json().csrf };
  const post = (url: string, payload: any, extra = {}) =>
    instance.app.inject({
      method: "POST",
      url,
      headers: { ...headers, ...extra },
      payload,
    });
  const grant = async (
    scopes: string[] = ["read", "write", "build", "deploy"],
  ) => {
    const result = await post("/api/mcp/grants", {
      name: "Synthetic test client",
      scopes,
      acknowledgeExternalAccess: true,
    });
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  };
  const rpc = (
    token: string,
    method: string,
    params?: unknown,
    extra = {},
    id: unknown = 1,
  ) =>
    instance.app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        host: new URL(origin).host,
        authorization: "Bearer " + token,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...extra,
      },
      payload: {
        jsonrpc: "2.0",
        ...(id === undefined ? {} : { id }),
        method,
        ...(params === undefined ? {} : { params }),
      },
    });
  const close = async () => {
    await instance.app.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { ...instance, root, headers, cookie, post, grant, rpc, close };
}
function textResult(response: { json: () => any }) {
  return response.json().result;
}
test("a coding-only MCP grant and chat deploy request cannot activate a release or spend model budget", async () => {
  const f = await fixture();
  try {
    const bot = f.store.create("local-owner", "Existing synthetic bot");
    const g = await f.grant(["read", "build"]);
    let deploys = 0;
    f.service.hosting.deploy = async () => {
      deploys++;
      throw Error("Unexpected activation");
    };
    const result = textResult(
      await f.rpc(g.token, "tools/call", {
        name: "camel_build_bot",
        arguments: {
          projectId: bot.id,
          operationId: randomUUID(),
          text: "deploy please",
          acknowledgeModelCost: true,
        },
      }),
    );
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /camel_publish_bot/);
    const denied = await f.rpc(g.token, "tools/call", {
      name: "camel_publish_bot",
      arguments: {
        projectId: bot.id,
        operationId: randomUUID(),
        confirmDeployment: true,
      },
    });
    assert(
      denied.json().error,
      "a deploy tool is not exposed to a coding-only grant",
    );
    const rest = await f.post(
      `/api/bots/${bot.id}/chat`,
      { text: "deploy" },
      { "idempotency-key": randomUUID() },
    );
    assert.equal(rest.statusCode, 400);
    assert.equal(deploys, 0);
    for (const scopes of [["build"], ["build", "deploy"]]) {
      const grant = await f.grant(scopes);
      const response = await f.rpc(grant.token, "tools/call", {
        name: "camel_build_bot",
        arguments: {
          projectId: bot.id,
          operationId: randomUUID(),
          text: "Change it and put it live",
          acknowledgeModelCost: true,
          allowDeployment: true,
          ...(scopes.length === 1 ? { confirmDeployment: true } : {}),
        },
      });
      assert(
        response.json().error || textResult(response)?.isError,
        "both deploy scope and explicit confirmation are required",
      );
    }
    for (const table of ["budgets", "model_reservations"])
      assert.equal(
        (
          f.store.db.prepare(`SELECT count(*) n FROM ${table}`).get() as {
            n: number;
          }
        ).n,
        0,
      );
    const current = f.store.get(bot.id, bot.owner);
    assert.equal(current.messages.length, 0);
    assert.equal(current.versions.length, 0);
    assert.equal(current.deployment, undefined);
  } finally {
    await f.close();
  }
});
test("official MCP client initializes, discovers scoped tools and executes against the actual HTTP transport", async () => {
  const f = await fixture(),
    g = await f.grant(["read", "write"]);
  const client = new Client({ name: "isolated-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(origin + "/mcp"),
    {
      requestInit: { headers: { authorization: "Bearer " + g.token } },
      fetch: async (input, init) => {
        const request = new Request(input, init),
          url = new URL(request.url),
          headers = Object.fromEntries(request.headers);
        headers.host = url.host;
        const r = await f.app.inject({
          method: request.method as "POST" | "GET",
          url: url.pathname,
          headers,
          ...(request.method === "POST"
            ? { payload: await request.text() }
            : {}),
        });
        return new Response(r.body || null, {
          status: r.statusCode,
          headers: r.headers as Record<string, string>,
        });
      },
    },
  );
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, "camel-bots-builder");
    assert.equal(transport.sessionId, undefined);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 10);
    assert(!tools.tools.some((t) => t.name === "camel_build_bot"));
    const args = { name: "MCP draft", operationId: randomUUID() };
    const first = await client.callTool({
        name: "camel_create_bot",
        arguments: args,
      }),
      again = await client.callTool({
        name: "camel_create_bot",
        arguments: args,
      });
    assert.deepEqual(first, again);
    assert.equal(f.store.list("local-owner").length, 1);
    const list = await client.callTool({
      name: "camel_list_bots",
      arguments: {},
    });
    assert.equal(
      (list.structuredContent as { result: any[] }).result[0].name,
      "MCP draft",
    );
    assert(!JSON.stringify(list).includes("local-owner"));
    assert(!JSON.stringify(list).includes(g.token));
  } finally {
    await client.close();
    await f.close();
  }
});
test("remote MCP rejects cookies, query tokens, foreign origins/hosts and malformed protocol; notifications have no effect", async () => {
  const f = await fixture(),
    g = await f.grant(["read"]);
  try {
    for (const method of [
      "GET",
      "POST",
      "DELETE",
      "OPTIONS",
      "HEAD",
    ] as const) {
      const request = {
        method,
        url: "/mcp",
        headers: {
          host: new URL(origin).host,
          cookie: f.cookie,
          authorization: "Bearer " + g.token,
          origin: "https://foreign.invalid",
        },
        ...(method === "POST" ? { payload: {} } : {}),
      };
      assert.equal((await f.app.inject(request)).statusCode, 403);
    }
    assert.equal(
      (
        await f.app.inject({
          url: "/mcp?token=" + g.token,
          headers: { host: new URL(origin).host, cookie: f.cookie },
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (await f.rpc(g.token, "tools/list", {}, { host: "evil.invalid" }))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await f.rpc(
          g.token,
          "tools/list",
          {},
          { "mcp-protocol-version": "1999-01-01" },
        )
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await f.rpc(
          g.token,
          "tools/list",
          {},
          { "mcp-session-id": randomUUID() },
        )
      ).statusCode,
      400,
    );
    assert.equal(
      (await f.rpc(g.token, "tools/list", {}, { accept: "application/json" }))
        .statusCode,
      406,
    );
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: "/mcp",
          headers: {
            host: new URL(origin).host,
            authorization: "Bearer " + g.token,
            accept: "application/json, text/event-stream",
          },
          payload: [{ jsonrpc: "2.0", id: 1, method: "tools/list" }],
        })
      ).statusCode,
      400,
    );
    const notification = await f.app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        host: new URL(origin).host,
        authorization: "Bearer " + g.token,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    assert.equal(notification.statusCode, 202);
    assert.equal(notification.body, "");
    assert.equal(
      (
        await f.app.inject({
          url: "/mcp",
          headers: {
            host: new URL(origin).host,
            authorization: "Bearer " + g.token,
          },
        })
      ).statusCode,
      405,
    );
    assert.equal(f.store.list("local-owner").length, 0);
  } finally {
    await f.close();
  }
});
test("grants share session ownership and CSRF, store hashes only, are bounded, revocable and expire on logout", async () => {
  const f = await fixture();
  try {
    const input = {
      name: "Consent",
      scopes: ["read"],
      acknowledgeExternalAccess: true,
    };
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: "/api/mcp/grants",
          headers: { origin, cookie: f.cookie },
          payload: input,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.post("/api/mcp/grants", input, {
          origin: "https://foreign.invalid",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await f.post("/api/mcp/grants", { ...input, owner: "another-owner" }))
        .statusCode,
      400,
    );
    assert.equal(
      (await f.post("/api/mcp/grants", { ...input, scopes: ["admin"] }))
        .statusCode,
      400,
    );
    assert.equal(
      (
        await f.post("/api/mcp/grants", {
          ...input,
          acknowledgeExternalAccess: false,
        })
      ).statusCode,
      400,
    );
    const g = await f.grant(["read"]),
      row = f.store.db
        .prepare("SELECT * FROM builder_mcp_grants WHERE id=?")
        .get(g.id)!;
    assert(!JSON.stringify(row).includes(g.token));
    assert(g.expiresAt <= Date.now() + 3600000);
    const listed = await f.app.inject({
      url: "/api/mcp/grants",
      headers: { cookie: f.cookie },
    });
    assert(!listed.body.includes(g.token));
    assert(!listed.body.includes("hash"));
    assert(!listed.body.includes("session"));
    // A foreign account cannot revoke or inspect this grant.
    f.store.db
      .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
      .run("f".repeat(64), "other-owner", "other-csrf", Date.now() + 10000);
    await f.app.inject({
      method: "POST",
      url: `/api/mcp/grants/${g.id}/revoke`,
      headers: {
        origin,
        cookie: "session=" + "f".repeat(64),
        "x-csrf-token": "other-csrf",
      },
      payload: {},
    });
    assert.equal((await f.rpc(g.token, "tools/list", {})).statusCode, 200);
    await f.post(`/api/mcp/grants/${g.id}/revoke`, {});
    assert.equal((await f.rpc(g.token, "tools/list", {})).statusCode, 401);
    const expired = await f.grant(["read"]);
    f.store.db
      .prepare("UPDATE builder_mcp_grants SET expires=0 WHERE id=?")
      .run(expired.id);
    assert.equal(
      (await f.rpc(expired.token, "tools/list", {})).statusCode,
      401,
    );
    const logout = await f.grant(["read"]);
    await f.post("/api/logout", {});
    assert.equal((await f.rpc(logout.token, "tools/list", {})).statusCode, 401);
  } finally {
    await f.close();
  }
});
test("remote and browser tools enforce ownership, strict inputs, grants and shared idempotency across REST", async () => {
  const f = await fixture(),
    g = await f.grant(),
    read = await f.grant(["read"]),
    bot = f.store.create("local-owner", "Shared"),
    foreign = f.store.create("other-owner", "Private");
  const call = (name: string, args: unknown, token = g.token) =>
    f.rpc(token, "tools/call", { name, arguments: args });
  try {
    const hidden = await call("camel_get_bot", { projectId: foreign.id });
    assert(textResult(hidden).isError);
    assert(!hidden.body.includes("Private"));
    const forged = await call("camel_get_bot", {
      projectId: bot.id,
      owner: "other-owner",
    });
    assert(textResult(forged).isError);
    const denied = await call(
      "camel_stop_bot",
      { projectId: bot.id, operationId: randomUUID() },
      read.token,
    );
    assert(denied.json().error);
    assert.equal(
      (
        await f.post("/api/builder/tools/camel_get_bot", {
          projectId: foreign.id,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: "/api/builder/tools/camel_get_bot",
          headers: { origin, cookie: f.cookie },
          payload: { projectId: bot.id },
        })
      ).statusCode,
      403,
    );
    const key = randomUUID(),
      files = {
        ...bot.files,
        "bot.js": bot.files["bot.js"] + "\n// shared source",
      };
    assert.equal(
      (
        await f.post(
          `/api/bots/${bot.id}/files`,
          { files },
          { "idempotency-key": key },
        )
      ).statusCode,
      200,
    );
    assert(
      !textResult(
        await call("camel_update_files", {
          projectId: bot.id,
          operationId: key,
          files,
        }),
      ).isError,
    );
    assert(
      textResult(
        await call("camel_update_files", {
          projectId: bot.id,
          operationId: key,
          files: bot.files,
        }),
      ).isError,
    );
    assert(
      textResult(
        await call("camel_stop_bot", { projectId: bot.id, operationId: key }),
      ).isError,
    );
    const hostile = {
      ...files,
      "bot.js": "import { Client } from 'discord.js'; export default {};",
    };
    // Draft editing stays reversible; the same compiler rejects client imports
    // before any generated code can be tested or published.
    const hostileSave = await call("camel_update_files", {
      projectId: bot.id,
      operationId: randomUUID(),
      files: hostile,
    });
    assert(!textResult(hostileSave).isError);
    await assert.rejects(
      compileFiles(f.store.get(bot.id, bot.owner).files),
      /Source rejected/,
    );
    assert(
      textResult(
        await call("camel_update_files", {
          projectId: bot.id,
          operationId: randomUUID(),
          files: { ...files, "package.json": "{}" },
        }),
      ).isError,
    );
    f.store.archive(bot.id, bot.owner);
    assert(
      textResult(await call("camel_get_bot", { projectId: bot.id })).isError,
    );
    assert(
      textResult(
        await call("camel_update_files", {
          projectId: bot.id,
          operationId: key,
          files,
        }),
      ).isError,
    );
  } finally {
    await f.close();
  }
});
test("tool builds cannot bypass acknowledgements, paid budget, deploy proof or rollback/data guards", async () => {
  const f = await fixture(),
    g = await f.grant(),
    bot = f.store.create("local-owner", "Budget");
  let builds = 0;
  // A synthetic in-process builder checks budgets without spending inference.
  f.service.builder.chat = async () => {
    builds++;
  };
  const call = (name: string, args: unknown) =>
    f.rpc(g.token, "tools/call", { name, arguments: args });
  try {
    assert(
      textResult(
        await call("camel_build_bot", {
          projectId: bot.id,
          operationId: randomUUID(),
          text: "Change bot",
        }),
      ).isError,
    );
    assert.equal(builds, 0);
    const args = {
      projectId: bot.id,
      operationId: randomUUID(),
      text: "Change bot",
      acknowledgeModelCost: true,
    };
    assert(!textResult(await call("camel_build_bot", args)).isError);
    assert(!textResult(await call("camel_build_bot", args)).isError);
    assert.equal(builds, 1);
    for (let i = 0; i < 3; i++)
      assert(
        !textResult(
          await call("camel_build_bot", { ...args, operationId: randomUUID() }),
        ).isError,
      );
    assert(
      textResult(
        await call("camel_build_bot", { ...args, operationId: randomUUID() }),
      ).isError,
    );
    assert.equal(builds, 4);
    assert(
      textResult(
        await call("camel_publish_bot", {
          projectId: bot.id,
          operationId: randomUUID(),
        }),
      ).isError,
    );
    assert(
      textResult(
        await call("camel_publish_bot", {
          projectId: bot.id,
          operationId: randomUUID(),
          confirmDeployment: true,
        }),
      ).isError,
    );
    assert(
      textResult(
        await call("camel_publish_bot", {
          projectId: bot.id,
          operationId: randomUUID(),
          confirmDeployment: true,
          version: randomUUID(),
        }),
      ).isError,
    );
    assert.equal(f.store.get(bot.id, bot.owner).versions.length, 0);
  } finally {
    await f.close();
  }
});
test("tool projections exclude authority records, bound output and redact runtime credentials", async () => {
  const f = await fixture(),
    g = await f.grant(["read"]),
    bot = f.store.create("local-owner", "Logs");
  f.service.hosting.logs = async () => [
    {
      at: "now",
      text:
        "Bearer SYNTHETIC_SECRET cmb_" + "a".repeat(64) + " art_SUPERSECRET",
    },
  ];
  try {
    bot.workspace = {
      kind: "local",
      volumeId: "private-volume",
      prefix: "private-root",
      tenant: "private-tenant",
    } as any;
    f.store.save(bot);
    const result = await f.rpc(g.token, "tools/call", {
      name: "camel_runtime",
      arguments: { projectId: bot.id },
    });
    assert(!result.body.includes("SYNTHETIC_SECRET"));
    assert(!result.body.includes("private-volume"));
    assert(!result.body.includes("local-owner"));
    assert(result.body.includes("[redacted]"));
    assert.throws(() => toolResult("a".repeat(98305)), /output limit/);
    assert(
      toolCatalog().every(
        (t) => (t.inputSchema as any).additionalProperties === false,
      ),
    );
  } finally {
    await f.close();
  }
});
test("MCP grants and per-grant request limits cannot grow without bound", async () => {
  const f = await fixture();
  try {
    const g = await f.grant(["read"]);
    for (let i = 0; i < 4; i++) await f.grant(["read"]);
    assert.equal(
      (
        await f.post("/api/mcp/grants", {
          name: "sixth",
          scopes: ["read"],
          acknowledgeExternalAccess: true,
        })
      ).statusCode,
      429,
    );
    let blocked = false;
    for (let i = 0; i < 62; i++) {
      if ((await f.rpc(g.token, "ping")).statusCode === 429) {
        blocked = true;
        break;
      }
    }
    assert(blocked);
  } finally {
    await f.close();
  }
});

test("native workerd tool rehearsal uses versioned source, test/deploy proofs and retained rollback semantics", async () => {
  const f = await fixture(),
    g = await f.grant(),
    bot = f.store.create("local-owner", "Native tools");
  const call = (name: string, input: Record<string, unknown>) =>
    f.rpc(g.token, "tools/call", {
      name,
      arguments: { projectId: bot.id, operationId: randomUUID(), ...input },
    });
  try {
    assert(
      !textResult(
        await call("camel_source_workspace", { acknowledgeSourceCopy: true }),
      ).isError,
    );
    const captured = f.store.get(bot.id, bot.owner),
      version = captured.sourceVersions!["bot.js"],
      text = captured.files["bot.js"] + "\n// versioned agent edit";
    assert(
      !textResult(
        await call("camel_save_source_file", { path: "bot.js", text, version }),
      ).isError,
    );
    assert(
      textResult(
        await call("camel_save_source_file", {
          path: "bot.js",
          text: text + "\n// stale",
          version,
        }),
      ).isError,
    );
    assert.equal(f.store.get(bot.id, bot.owner).files["bot.js"], text);
    const tested = await call("camel_test_bot", {});
    assert(!textResult(tested).isError, tested.body);
    assert.equal(textResult(tested).structuredContent.result.test.passed, true);
    const rehearsal = await call("camel_rehearse_bot", {
      event: {
        version: 1,
        kind: "discord.message",
        guildId: "100000000000000001",
        id: "isolated-probe",
        channelId: "test1",
        author: "Synthetic",
        text: "hello",
        mentioned: true,
      },
    });
    assert(!textResult(rehearsal).isError, rehearsal.body);
    assert.equal(
      textResult(rehearsal).structuredContent.result.actions.length,
      1,
    );
    const published = await call("camel_publish_bot", {
      confirmDeployment: true,
    });
    assert(!textResult(published).isError, published.body);
    const release =
      textResult(published).structuredContent.result.versions[0].id;
    assert(!textResult(await call("camel_stop_bot", {})).isError);
    assert(
      textResult(
        await call("camel_publish_bot", {
          version: release,
          confirmDeployment: true,
        }),
      ).isError,
    );
    const rollback = await call("camel_publish_bot", {
      version: release,
      confirmDeployment: true,
      acknowledgeData: true,
    });
    assert(!textResult(rollback).isError, rollback.body);
    assert.equal(
      textResult(rollback).structuredContent.result.deployment.state,
      "started",
    );
    assert.equal(f.service.hosting.mode, "mock");
  } finally {
    await f.close();
  }
});
test("active grants survive control process restart while revoked sessions and in-flight revocation remain fenced", async () => {
  const f = await fixture(),
    g = await f.grant(["read"]),
    bot = f.store.create("local-owner", "Restart");
  await f.app.close();
  const second = await createApp({
    fixture: true,
    dataPath: join(f.root, "control.sqlite"),
  });
  const rpc = () =>
    second.app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        host: new URL(origin).host,
        authorization: "Bearer " + g.token,
        accept: "application/json, text/event-stream",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "camel_runtime", arguments: { projectId: bot.id } },
      },
    });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve)),
    started = new Promise<void>((resolve) => (entered = resolve));
  try {
    assert.equal(
      (
        await second.app.inject({
          method: "POST",
          url: "/mcp",
          headers: {
            host: new URL(origin).host,
            authorization: "Bearer " + g.token,
            accept: "application/json, text/event-stream",
          },
          payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        })
      ).statusCode,
      200,
    );
    second.service.hosting.logs = async () => {
      entered();
      await gate;
      return [{ at: "now", text: "No late disclosure" }];
    };
    const pending = rpc();
    await started;
    await second.app.inject({
      method: "POST",
      url: `/api/mcp/grants/${g.id}/revoke`,
      headers: f.headers,
      payload: {},
    });
    release();
    const response = await pending;
    assert(textResult(response).isError);
    assert(!response.body.includes("No late disclosure"));
    assert.equal((await rpc()).statusCode, 401);
  } finally {
    release?.();
    await second.app.close();
    await f.close();
  }
});
