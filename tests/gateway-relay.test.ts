import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Broker } from "../runner/broker.ts";
import { GatewayRelay, listenGatewayRelay } from "../runner/gateway-relay.ts";
import { RemoteGatewayBroker } from "../runner/gateway-client.ts";
import { type RelayPolicy, hash } from "../runner/relay-policy.ts";
import { GvisorExecutor, type Executor } from "../runner/gvisor.ts";
import { compileFiles } from "../server/engine.ts";
import {
  digest,
  starter,
  type BotEvent,
  type Version,
} from "../server/domain.ts";
import { execute, testFiles } from "../server/sandbox.ts";

const key = "1234abcd".repeat(8),
  guild = "1556799757756661770",
  channel = "1556799758314635327";
async function fixture(t: TestContext, actions = 1, native = false) {
  const root = mkdtempSync(join(tmpdir(), "gateway-relay-"));
  let now = Date.now(),
    executions = 0;
  const policy: RelayPolicy = {
    owner: "local-owner",
    bot: randomUUID(),
    guildId: guild,
    channelIds: [channel],
    armedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
    sessionId: randomUUID(),
    marker: "aws-live-counter-12345678",
    sourceHash: "",
  };
  const files = starter("Synthetic source pipeline", "Synthetic count {count}");
  policy.sourceHash = digest(files);
  const image =
    process.env.RUN_GVISOR_TESTS === "true"
      ? process.env.SANDBOX_IMAGE!
      : "sha256:" + "a".repeat(64);
  const executor: Executor = native
    ? process.env.RUN_GVISOR_TESTS === "true"
      ? new GvisorExecutor(image)
      : { kind: "test-only", image, execute }
    : {
        kind: "test-only",
        image,
        execute: async (_a, _e, _d, _n, operation) => {
          if (operation === "migrate") return { actions: [] };
          executions++;
          return {
            actions: Array.from({ length: actions }, () => ({
              type: "reply",
              text: "Synthetic count 1",
            })),
          };
        },
      };
  if (executor instanceof GvisorExecutor) executor.preflight();
  let broker = new Broker(join(root, "remote"), executor, [
    {
      owner: policy.owner,
      bot: policy.bot,
      guildId: guild,
      channelIds: [channel],
      expiresAt: policy.expiresAt,
    },
  ]);
  const artifact = await compileFiles(files);
  const report = native
    ? await testFiles(files)
    : {
        hash: policy.sourceHash,
        artifact,
        engine: artifact.runtime,
        passed: true,
        cases: [],
        at: new Date().toISOString(),
      };
  assert(report.passed);
  const version: Version = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    hash: policy.sourceHash,
    files,
    artifact,
    tests: report,
    runnerImage: image,
  };
  await broker.deploy(policy.owner, policy.bot, version);
  let relay = new GatewayRelay(broker, policy, key, () => now);
  const server = await listenGatewayRelay(relay, 0);
  const url =
    "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
  const clients: RemoteGatewayBroker[] = [];
  const makeClient = (
    transport: typeof fetch = fetch,
    suffix = "local",
    timeout = 1000,
  ) => {
    const c = new RemoteGatewayBroker(
      policy,
      key,
      url,
      join(root, suffix + ".sqlite"),
      transport,
      () => now,
      timeout,
    );
    clients.push(c);
    c.setGatewayConnected();
    return c;
  };
  const event: BotEvent = {
    version: 1,
    kind: "discord.message",
    guildId: guild,
    channelId: channel,
    id: "1556799758314635500",
    author: "Synthetic",
    text: policy.marker,
    mentioned: true,
  };
  t.after(async () => {
    for (const c of clients) await c.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await relay.close();
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    policy,
    event,
    server,
    url,
    makeClient,
    broker: () => broker,
    relay: () => relay,
    executions: () => executions,
    expire: () => {
      now = Date.parse(policy.expiresAt);
    },
    restart: async () => {
      await broker.close();
      broker = new Broker(join(root, "remote"), executor, [
        {
          owner: policy.owner,
          bot: policy.bot,
          guildId: guild,
          channelIds: [channel],
          expiresAt: policy.expiresAt,
        },
      ]);
      relay = new GatewayRelay(broker, policy, key, () => now);
    },
  };
}

test("relay actual HTTP and native Worker enforce one event/send; normalized payload contains no raw user text or token", async (t) => {
  const f = await fixture(t, 1, true);
  const wire: string[] = [];
  const client = f.makeClient(async (url, init) => {
    wire.push(String(init!.body));
    return fetch(url, init);
  });
  const botUser = "1556799758314635330";
  assert.equal(
    client.normalizeEvent(
      {
        ...f.event,
        author: "private username",
        text: "unrelated private text",
      },
      "1556799758314635331",
      botUser,
    ),
    undefined,
  );
  const normalized = client.normalizeEvent(
    {
      ...f.event,
      author: "private username",
      text: `<@${botUser}> ${f.policy.marker}`,
    },
    "1556799758314635331",
    botUser,
  )!;
  assert.deepEqual(normalized, f.event);
  await client.dispatch(f.policy.owner, f.policy.bot, guild, normalized);
  await client.dispatch(f.policy.owner, f.policy.bot, guild, normalized);
  let sends = 0;
  await client.drain(
    f.policy.owner,
    f.policy.bot,
    async (route, text, nonce) => {
      assert.equal(route, channel);
      assert.equal(text, "Synthetic count 1");
      assert.equal(nonce, f.event.id + "-0");
      sends++;
    },
  );
  client.setGatewayConnected(false);
  client.setGatewayConnected();
  await client.drain(f.policy.owner, f.policy.bot, async () => {
    sends++;
  });
  await assert.rejects(
    client.dispatch(f.policy.owner, f.policy.bot, guild, {
      ...f.event,
      id: "1556799758314635501",
    }),
  );
  assert.equal(sends, 1);
  assert.equal(client.status().phase, "sent");
  assert.equal(f.relay().status().phase, "sent");
  assert(
    !wire.join("").includes("private username") &&
      !wire.join("").includes("unrelated private text"),
  );
  assert(!readFileSync(join(f.root, "local.sqlite")).includes(key));
});

test("server authenticates, rejects browser origins and forged scope, bounds bodies and redacts errors", async (t) => {
  const f = await fixture(t);
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(new URL(path, f.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + key,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  for (const [path, body, headers] of [
    [
      "/dispatch",
      { event: f.event },
      { authorization: "Bearer " + "b".repeat(64) },
    ],
    ["/dispatch", { event: f.event }, { origin: "https://attacker.example" }],
    [
      "/dispatch",
      { event: { ...f.event, guildId: "1556799757756661771" } },
      {},
    ],
    ["/dispatch", { event: { ...f.event, author: "PRIVATE_SECRET" } }, {}],
    ["/dispatch", { event: { ...f.event, text: "PRIVATE_SECRET" } }, {}],
    ["/claim", { owner: "other-owner" }, {}],
    ["/dispatch", { event: f.event, token: "PRIVATE_SECRET" }, {}],
    ["/dispatch", { padding: "PRIVATE_SECRET".repeat(1000) }, {}],
  ] as [string, unknown, Record<string, string>][]) {
    const response = await post(path, body, headers);
    assert.equal(response.status, 403);
    assert.equal(await response.text(), '{"error":"Gateway relay rejected"}');
  }
  assert.equal(f.executions(), 0);
  assert.equal(f.relay().status().eventReserved, false);
  assert.throws(
    () =>
      new RemoteGatewayBroker(
        f.policy,
        key,
        "https://example.com/",
        join(f.root, "wrong.sqlite"),
      ),
    /Private SSM/,
  );
});

test("remote dispatch duplicate never reexecutes and a conflicting event ID cannot use the allowance", async (t) => {
  const f = await fixture(t);
  await f.relay().dispatch(f.event);
  assert.deepEqual(await f.relay().dispatch(f.event), {
    accepted: true,
    duplicate: true,
  });
  await assert.rejects(
    f.relay().dispatch({ ...f.event, id: "1556799758314635501" }),
  );
  await assert.rejects(f.relay().dispatch({ ...f.event, mentioned: false }));
  assert.equal(f.executions(), 1);
});

test("dispatch response loss is durable uncertainty locally, with no reconnect or automatic event replay", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const c = f.makeClient(async (url, init) => {
    calls++;
    const response = await fetch(url, init);
    await response.text();
    throw Error("PRIVATE_PROVIDER_METADATA " + key);
  });
  await assert.rejects(
    c.dispatch(f.policy.owner, f.policy.bot, guild, f.event),
    /^Error: Gateway event uncertain; no automatic replay$/,
  );
  c.setGatewayConnected(false);
  c.setGatewayConnected();
  await c.drain(f.policy.owner, f.policy.bot, async () =>
    assert.fail("must not send"),
  );
  await assert.rejects(
    c.dispatch(f.policy.owner, f.policy.bot, guild, f.event),
  );
  assert.equal(calls, 1);
  assert.equal(f.executions(), 1);
  assert.equal(c.status().phase, "uncertain");
  const reopened = f.makeClient();
  assert.equal(reopened.status().phase, "uncertain");
});

test("lost claim response consumes remote and local send reservations; restart cannot issue another lease", async (t) => {
  const f = await fixture(t);
  const c = f.makeClient(async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(String(url)).pathname === "/claim") {
      await response.text();
      throw Error("PRIVATE_HTTP_FAILURE");
    }
    return response;
  });
  await c.dispatch(f.policy.owner, f.policy.bot, guild, f.event);
  await assert.rejects(
    c.drain(f.policy.owner, f.policy.bot, async () =>
      assert.fail("must not send"),
    ),
    /no automatic resend/,
  );
  await assert.rejects(f.relay().claim());
  await f.restart();
  assert.equal(f.relay().status().phase, "uncertain");
  await assert.rejects(f.relay().claim());
});

test("send failure and lost acknowledgement never resend on reconnect; acknowledgements are idempotent", async (t) => {
  for (const loseAck of [false, true]) {
    await t.test(String(loseAck), async (t) => {
      const f = await fixture(t);
      const c = f.makeClient(async (url, init) => {
        const response = await fetch(url, init);
        if (loseAck && new URL(String(url)).pathname === "/ack") {
          await response.text();
          throw Error("PRIVATE_ACK_FAILURE");
        }
        return response;
      });
      await c.dispatch(f.policy.owner, f.policy.bot, guild, f.event);
      let sends = 0;
      await assert.rejects(
        c.drain(f.policy.owner, f.policy.bot, async () => {
          sends++;
          if (!loseAck) throw Error("PRIVATE_DISCORD_ERROR");
        }),
        /no automatic resend/,
      );
      c.setGatewayConnected(false);
      c.setGatewayConnected();
      await c.drain(f.policy.owner, f.policy.bot, async () => {
        sends++;
      });
      assert.equal(sends, 1);
      assert.equal(c.status().phase, "uncertain");
      assert.equal(f.relay().status().phase, loseAck ? "sent" : "uncertain");
      assert.deepEqual(
        await f
          .relay()
          .acknowledge(f.event.id + "-0", loseAck ? "sent" : "uncertain"),
        { acknowledged: true },
      );
      await assert.rejects(
        f
          .relay()
          .acknowledge(f.event.id + "-0", loseAck ? "uncertain" : "sent"),
      );
    });
  }
});

test("expiry before event, after dispatch, and during send closes allowance with no extension", async (t) => {
  for (const stage of ["before", "claim", "send"])
    await t.test(stage, async (t) => {
      const f = await fixture(t),
        c = f.makeClient();
      if (stage === "before") {
        f.expire();
        await assert.rejects(
          c.dispatch(f.policy.owner, f.policy.bot, guild, f.event),
        );
      } else {
        await c.dispatch(f.policy.owner, f.policy.bot, guild, f.event);
        if (stage === "claim") f.expire();
        await assert.rejects(
          c.drain(f.policy.owner, f.policy.bot, async () => {
            f.expire();
          }),
          /expired|uncertain/,
        );
      }
      await f.relay().expire();
      await assert.rejects(f.relay().dispatch(f.event));
      await assert.rejects(f.relay().claim());
      assert.throws(
        () =>
          new GatewayRelay(
            f.broker(),
            {
              ...f.policy,
              expiresAt: new Date(
                Date.parse(f.policy.expiresAt) + 1000,
              ).toISOString(),
            },
            key,
          ),
        /allowance|binding/,
      );
    });
});

test("two generated actions cannot obtain a lease under the single-reply adapter", async (t) => {
  const f = await fixture(t, 2),
    c = f.makeClient();
  await c.dispatch(f.policy.owner, f.policy.bot, guild, f.event);
  await assert.rejects(
    c.drain(f.policy.owner, f.policy.bot, async () =>
      assert.fail("must not send"),
    ),
    /uncertain/,
  );
  assert.equal(f.relay().status().phase, "uncertain");
});

test("real HTTP timeout is redacted and persists before the request, not retried after reconnect", async (t) => {
  const f = await fixture(t);
  let requests = 0;
  const stalled = createServer(() => {
    requests++;
  });
  await new Promise<void>((r) => stalled.listen(0, "127.0.0.1", r));
  t.after(() => {
    stalled.closeAllConnections();
    stalled.close();
  });
  const c = f.makeClient(
    (url, init) =>
      fetch(
        new URL(
          new URL(String(url)).pathname,
          "http://127.0.0.1:" + (stalled.address() as AddressInfo).port,
        ),
        init,
      ),
    "timeout",
    50,
  );
  await assert.rejects(
    c.dispatch(f.policy.owner, f.policy.bot, guild, f.event),
    /uncertain; no automatic replay/,
  );
  await assert.rejects(
    c.dispatch(f.policy.owner, f.policy.bot, guild, f.event),
  );
  assert.equal(requests, 1);
  assert.equal(c.status().phase, "uncertain");
});

test("remote durable claim marker recovers after lost local state; private binding cannot change on restart", async (t) => {
  const f = await fixture(t);
  await f.relay().dispatch(f.event);
  const lease = await f.relay().claim();
  assert.equal(lease.replyId, f.event.id + "-0");
  assert.throws(
    () => new GatewayRelay(f.broker(), f.policy, "b".repeat(64)),
    /binding conflict/,
  );
  await f.restart();
  await assert.rejects(f.relay().claim());
  assert.equal(f.relay().status().phase, "uncertain");
  assert(
    !readFileSync(join(f.root, "remote", "registry.sqlite")).includes(key),
  );
  assert.notEqual(hash(key), key);
});
