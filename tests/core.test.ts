import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { starter, validateFiles, digest } from "../server/domain.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import { compileFiles, hashText } from "../server/engine.ts";
import { BotState } from "../runner/state.ts";
import { createApp } from "../server/app.ts";
import { machineConfig, FlyProvider } from "../server/fly.ts";
const event = {
  version: 1 as const,
  kind: "discord.message" as const,
  guildId: "1556799757756661770",
  id: "event1",
  channelId: "general",
  author: "Miguel",
  text: "@bot hey",
  mentioned: true,
};
test("counter persists, duplicates do not increment, conflicting receipt rejects, restart recovers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bots-"));
  mkdirSync(join(dir, "native"), { mode: 0o700 });
  const artifact = await compileFiles(starter());
  const run = (a: typeof artifact, e: typeof event) =>
    execute(a, e, join(dir, "native"), hashText("core"));
  let state = new BotState(join(dir, "bot.sqlite"));
  await state.event(artifact, event, run);
  assert.equal((await state.event(artifact, event, run)).duplicate, true);
  await assert.rejects(
    state.event(artifact, { ...event, text: "conflict" }, run),
    /conflict/,
  );
  state.close();
  state = new BotState(join(dir, "bot.sqlite"));
  const result = await state.event(artifact, { ...event, id: "event2" }, run);
  assert.match(result.actions[0].text, /#2/);
  assert.equal(
    (state.db.prepare("SELECT count(*) n FROM outbox").get() as any).n,
    2,
  );
  state.close();
  rmSync(dir, { recursive: true });
});
test("sandbox rejects loops, process access, oversized state, forged cross-channel actions and too many replies", async () => {
  for (const source of [
    "function handle(){while(true){}}",
    "function handle(){return process.env}",
    "function handle(){return {state:{a:'x'.repeat(9000)},actions:[]}}",
    "function handle(){return {state:{},actions:[{type:'reply',text:'x',channelId:'other'}]}}",
    "function handle(){return {state:{},actions:Array(3).fill({type:'reply',text:'x'})}}",
  ]) {
    await assert.rejects(
      execute(
        {
          ...starter(),
          "bot.js": source.replace("function handle", "export function handle"),
        },
        event,
      ),
    );
  }
  assert.match((await execute(starter(), event)).actions[0].text, /#1/);
});
test("source validation denies traversal, dependency files, invalid manifest and embedded secrets", () => {
  for (const files of [
    { ...starter(), "../leak": "x" },
    { ...starter(), "package.json": "{}" },
    { ...starter(), "bot.json": '{"schemaVersion":2}' },
    { ...starter(), "bot.js": "art_" + "a".repeat(30) },
  ])
    assert.throws(() => validateFiles(files));
});
test("contract tests are hash-linked to exact source", async () => {
  const files = starter();
  const r = await testFiles(files);
  assert.equal(r.passed, true);
  assert.equal(r.hash, digest(files));
  files["bot.js"] = 'function handle(){throw Error("bad")}';
  assert.equal((await testFiles(files)).passed, false);
});
test("HTTP auth, ownership, CSRF, repeat publish, stop, rollback, stale tests and retries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bots-api-"));
  const { app, store } = await createApp({
    dataPath: join(dir, "control.sqlite"),
    fixture: true,
  });
  try {
    assert.equal((await app.inject({ url: "/api/bots" })).statusCode, 401);
    assert.equal(
      (await app.inject({ method: "POST", url: "/api/login", payload: {} }))
        .statusCode,
      403,
    );
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      headers: { origin: "http://127.0.0.1:4310" },
      payload: {},
    });
    assert.equal(login.statusCode, 200);
    const cookie = login.headers["set-cookie"]!.toString().split(";")[0],
      csrf = login.json().csrf;
    const headers = {
      cookie,
      origin: "http://127.0.0.1:4310",
      "x-csrf-token": csrf,
      "idempotency-key": randomUUID(),
    };
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/bots",
          headers: { cookie, origin: headers.origin },
          payload: { name: "Mochi" },
        })
      ).statusCode,
      403,
    );
    const b = (
      await app.inject({
        method: "POST",
        url: "/api/bots",
        headers,
        payload: { name: "Mochi" },
      })
    ).json();
    const other = store.create("another-owner", "Other");
    assert.equal(
      (await app.inject({ url: "/api/bots/" + other.id, headers: { cookie } }))
        .statusCode,
      404,
    );
    const post = (action: string, payload: any = {}, key = randomUUID()) =>
      app.inject({
        method: "POST",
        url: "/api/bots/" + b.id + "/" + action,
        headers: { ...headers, "idempotency-key": key },
        payload,
      });
    assert.equal((await post("publish")).statusCode, 400);
    assert.equal((await post("test")).statusCode, 200);
    const key = randomUUID(),
      release = (await post("publish", {}, key)).json();
    assert.equal(release.versions.length, 1);
    assert.equal((await post("publish", {}, key)).json().versions.length, 1);
    assert.equal((await post("stop")).json().deployment.state, "stopped");
    assert.equal(
      (await post("publish", { version: release.versions[0].id })).statusCode,
      400,
    );
    assert.equal(
      (
        await post("publish", {
          version: release.versions[0].id,
          acknowledgeData: true,
        })
      ).json().deployment.state,
      "started",
    );
    assert.equal(
      (
        await post("files", {
          files: { ...b.files, "bot.js": b.files["bot.js"] + "\n// changed" },
        })
      ).statusCode,
      200,
    );
    assert.equal((await post("publish")).statusCode, 400);
    assert.equal(
      (
        await post("chat", {
          text: 'Make the reply "Hi {author}! Count {count}."',
        })
      ).statusCode,
      200,
    );
    const sim = (await post("simulate", event)).json();
    assert.equal(sim.actions[0].text, "Hi Miguel! Count 1.");
    assert.equal(
      (await post("simulate", { ...event, channelId: "../other" })).statusCode,
      400,
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true });
  }
});
test("per-bot operation concurrency rejects repeat clicks in flight and allows retry after failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bots-lock-"));
  const { app, store, service } = await createApp({
    dataPath: join(dir, "c.sqlite"),
    fixture: true,
  });
  try {
    const bot = store.create("a", "M");
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const running = service.operation("a", bot.id, randomUUID(), async () => {
      await wait;
      return {};
    });
    await assert.rejects(
      service.operation("a", bot.id, randomUUID(), async () => ({})),
      /already running/,
    );
    release();
    await running;
    await assert.rejects(
      service.operation("a", bot.id, randomUUID(), async () => {
        throw new Error("failure");
      }),
    );
    assert.deepEqual(
      await service.operation("a", bot.id, randomUUID(), async () => ({
        ok: true,
      })),
      { ok: true },
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true });
  }
});
test("Fly config is bounded, immutable, bot-scoped and never includes credential source", () => {
  const bot: any = { id: randomUUID() },
    files = starter(),
    v = {
      id: randomUUID(),
      files,
      hash: digest(files),
      createdAt: new Date().toISOString(),
    };
  const c = machineConfig(
    bot,
    v,
    { app: "bot-test", volumeId: "vol_test", network: "bot-test" },
    "registry.fly.io/test@sha256:" + "a".repeat(64),
  );
  assert.equal(c.guest.memory_mb, 256);
  assert.deepEqual(c.services, []);
  assert.equal(c.mounts[0].path, "/data");
  assert.equal(c.env.BOT_ID, bot.id);
  assert.ok(!JSON.stringify(c).includes("TOKEN"));
  assert.throws(() =>
    machineConfig(
      bot,
      v,
      { app: "bot-test", volumeId: "vol_test", network: "bot-test" },
      "image:latest",
    ),
  );
});
test("live Fly fails closed before network without approval and mock never calls fetch", async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    throw new Error("unexpected");
  };
  const mock = new FlyProvider("mock", fetcher as any);
  const bot: any = { id: randomUUID() },
    files = starter(),
    v = {
      id: randomUUID(),
      files,
      hash: digest(files),
      createdAt: "",
      runnerImage: "registry.fly.io/runner@sha256:" + "a".repeat(64),
    };
  assert.equal((await mock.deploy(bot, v)).mode, "mock");
  const live = new FlyProvider("live", fetcher as any, "fake");
  await assert.rejects(live.request("apps/test"));
  assert.equal(calls, 0);
});
test("Fly mocked HTTP lifecycle verifies network, encrypted volume and immutable release before create/update", async () => {
  const old = process.env.ALLOW_LIVE_FLY,
    org = process.env.FLY_ORG,
    image = process.env.RUNNER_IMAGE;
  process.env.ALLOW_LIVE_FLY = "true";
  process.env.FLY_ORG = "test-org";
  process.env.RUNNER_IMAGE = "registry.fly.io/runner@sha256:" + "a".repeat(64);
  let existing: any,
    requests: { path: string; method: string; body: any }[] = [];
  const bot: any = { id: randomUUID(), connector: { secretReady: true } },
    files = starter(),
    v = {
      id: randomUUID(),
      files,
      hash: digest(files),
      createdAt: "",
      runnerImage: "registry.fly.io/runner@sha256:" + "a".repeat(64),
    };
  const fetcher = async (url: any, init: any) => {
    const path = String(url).replace("https://api.machines.dev/v1/", ""),
      body = init.body ? JSON.parse(init.body) : null;
    requests.push({ path, method: init.method, body });
    let result: any = {};
    if (path === "apps/bot-test")
      result = {
        id: "app-test-id",
        name: "bot-test",
        organization: { slug: "test-org" },
        network: "bot-test",
      };
    else if (path.endsWith("/volumes"))
      result = [{ id: "vol_test", encrypted: true, region: "iad" }];
    else if (path.endsWith("/machines") && init.method === "GET")
      result = existing ? [existing] : [];
    else if (init.method === "POST" && body?.config) {
      existing = {
        id: "1234567890abcd",
        instance_id: "instance",
        config: body.config,
        state: "started",
      };
      result = existing;
    } else if (path.includes("/wait?")) result = { ok: true };
    else if (path.endsWith("/stop")) result = {};
    else result = existing;
    return new Response(JSON.stringify(result), { status: 200 });
  };
  try {
    const fly = new FlyProvider("live", fetcher as any, "never-real");
    const binding = {
      app: "bot-test",
      volumeId: "vol_test",
      network: "bot-test",
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    bot.deployment = await fly.deploy(bot, v, binding);
    assert.equal(bot.deployment.state, "started");
    assert.ok(requests.every((r) => r.path.startsWith("apps/bot-test")));
    assert.equal(requests.filter((r) => r.body?.config).length, 1);
    bot.deployment = await fly.deploy(bot, v, binding);
    assert.ok(
      requests.some(
        (r) =>
          r.path.endsWith("/1234567890abcd") &&
          r.body?.current_version === "instance",
      ),
    );
    assert.equal((await fly.stop(bot)).state, "stopped");
    await assert.rejects(
      fly.deploy(bot, v, { ...binding, network: "bot-other" }),
      /isolation/,
    );
    await assert.rejects(
      fly.deploy(bot, v, { ...binding, expiresAt: "2000-01-01T00:00:00.000Z" }),
      /expired/,
    );
  } finally {
    for (const [key, value] of [
      ["ALLOW_LIVE_FLY", old],
      ["FLY_ORG", org],
      ["RUNNER_IMAGE", image],
    ])
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
  }
});
test("daily builder budget and bot quotas are enforced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bots-budget-"));
  const { app, store, service } = await createApp({
    dataPath: join(dir, "c.sqlite"),
    fixture: true,
  });
  try {
    const bot = store.create("a", "M");
    for (let i = 0; i < 4; i++)
      await service.chat(bot, "mention counter", randomUUID());
    await assert.rejects(
      service.chat(bot, "mention counter", randomUUID()),
      /allowance/,
    );
    for (let i = 0; i < 9; i++) store.create("a", "M");
    assert.throws(() => store.create("a", "M"), /Maximum/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true });
  }
});
test("uncertain live deployment is persisted and cannot blindly create again after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bots-uncertain-"));
  const path = join(dir, "control.sqlite");
  const oldImage = process.env.RUNNER_IMAGE;
  process.env.RUNNER_IMAGE = "image@sha256:" + "a".repeat(64);
  let count = 0;
  const fake = new FlyProvider("live");
  fake.deploy = async () => {
    count++;
    throw new Error("unknown upstream outcome");
  };
  let instance = await createApp({
    dataPath: path,
    fixture: true,
    hosting: fake,
  });
  const bot = instance.store.create("a", "M");
  try {
    bot.versions = [];
    await instance.service.test(bot);
    await assert.rejects(instance.service.publish(bot), /unknown/);
    assert.equal(
      instance.store.get(bot.id, "a").deploymentAttempt?.state,
      "uncertain",
    );
  } finally {
    await instance.app.close();
  }
  instance = await createApp({ dataPath: path, fixture: true, hosting: fake });
  try {
    await assert.rejects(
      instance.service.publish(instance.store.get(bot.id, "a")),
      /reconcile/,
    );
    assert.equal(count, 1);
    if (oldImage === undefined) delete process.env.RUNNER_IMAGE;
    else process.env.RUNNER_IMAGE = oldImage;
  } finally {
    await instance.app.close();
    rmSync(dir, { recursive: true });
  }
});
test("workerd deadlines and globals are isolated across invocations", async () => {
  await assert.rejects(
    execute(
      {
        ...starter(),
        "bot.js":
          'export function handle(){ const a=[]; while(true) a.push(new Array(10000).fill("x")); }',
      },
      event,
    ),
  );
  await execute(
    {
      ...starter(),
      "bot.js":
        "export function handle(){globalThis.privateState=42;return {actions:[]}}",
    },
    event,
  );
  const result = await execute(
    {
      ...starter(),
      "bot.js":
        "export function handle(){return {actions:[{type:'reply',text:typeof privateState}]}}",
    },
    event,
  );
  assert.equal(result.actions[0].text, "undefined");
});
test("Fly log reader uses the official fixed cmd contract and validates bounded output", async () => {
  const old = process.env.ALLOW_LIVE_FLY;
  process.env.ALLOW_LIVE_FLY = "true";
  let body: any;
  const fly = new FlyProvider(
    "live",
    (async (_url: any, init: any) => {
      body = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          exit_code: 0,
          stdout: JSON.stringify([{ at: "now", text: "Discord connected" }]),
        }),
      );
    }) as any,
    "fake",
  );
  try {
    const bot: any = {
      deployment: { app: "test-app", machineId: "1234567890abcd" },
    };
    assert.equal((await fly.logs(bot))[0].text, "Discord connected");
    assert.equal(
      body.cmd,
      "node --experimental-strip-types /app/runner/read-logs.ts",
    );
    assert.equal(body.command, undefined);
  } finally {
    if (old === undefined) delete process.env.ALLOW_LIVE_FLY;
    else process.env.ALLOW_LIVE_FLY = old;
  }
});
test("production start refuses missing password auth and insecure cookies", async () => {
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await assert.rejects(createApp({ fixture: true }), /Production requires/);
  } finally {
    if (old === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = old;
  }
});

test("rehearsal persistence requires a retained SQL value, not two replies, and supports stateless bot handlers", async () => {
  const fake = await testFiles(starter(), async (_a, event) => ({
    actions: event.mentioned ? [{ type: "reply", text: "same reply" }] : [],
  }));
  assert.equal(fake.passed, false);
  assert.equal(
    fake.cases.find((c) => c.name === "Keeps state across process restarts")
      ?.passed,
    false,
  );
  const actual = await testFiles({
    ...starter(),
    "bot.js":
      "export function handle(event){return {actions:event.mentioned?[{type:'reply',text:'constant'}]:[]}}",
  });
  assert.equal(actual.passed, true);
  const persistence = actual.cases.find(
    (c) => c.name === "Keeps state across process restarts",
  )!;
  assert.equal(persistence.passed, true);
  assert.match(persistence.detail, /persisted 1.*2/);
});
