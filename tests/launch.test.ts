import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  realpathSync,
  readFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Client, ClientUser, Events } from "discord.js";
import { connectGateway } from "../runner/gateway.ts";
import { createBackup, restoreBackup } from "../scripts/preview-backup.ts";
import {
  launchParameter,
  launchReadPolicy,
} from "../scripts/launch-handoff.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { request } from "node:http";
import type { Agents } from "@camelai/run";
import {
  LaunchApproval,
  currentLaunchApproval,
  sourceRolePolicy,
  launchCredentials,
  assertLaunchWebConfig,
} from "../scripts/launch-config.ts";
import { Store } from "../server/store.ts";
import { Builder } from "../server/builder.ts";
import { BotService } from "../server/service.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { SourceWorkspace } from "../server/source-workspace.ts";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { hash } from "../server/file-pipeline/package.mjs";
import {
  SourceObjectClient,
  SourceObjectQuota,
  listenSourceObjects,
} from "../server/source-objects.ts";
import { Broker } from "../runner/broker.ts";
import { RelayPolicy } from "../runner/relay-policy.ts";
import { execute } from "../server/sandbox.ts";
import { starter } from "../server/domain.ts";
import { discordOwner } from "../server/auth-discord.ts";
import { createApp } from "../server/app.ts";
import { approval } from "./helpers/launch.ts";
import {
  validateLaunchServiceConfig,
  slotMounts,
} from "../scripts/launch-service-config.ts";

const owner = discordOwner("1550000000000000001");
test("non-expiring routes require trusted ongoing policy; temporary relay grants never accept them", () => {
  const directory = mkdtempSync(join(tmpdir(), "ongoing-route-denial-"));
  const route = {
    owner,
    bot: randomUUID(),
    guildId: "1550000000000000001",
    channelIds: ["1550000000000000002"],
    expiresAt: null,
  };
  try {
    assert.throws(
      () =>
        new Broker(
          directory,
          {
            kind: "test-only",
            image: "synthetic",
            execute: async () => ({ actions: [], logs: [] }),
          },
          [route],
        ),
      /trusted ongoing/,
    );
    assert.equal(existsSync(join(directory, ".owner")), false);
    assert.equal(
      RelayPolicy.safeParse({
        ...route,
        sessionId: randomUUID(),
        armedAt: new Date().toISOString(),
        marker: "aws-live-counter-12345678",
        sourceHash: "a".repeat(64),
      }).success,
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test("launch is a separate exact approval, requires real public config, narrowly scoped S3 objects and service-owned credentials", () => {
  const a = approval();
  for (const bad of [
    { ...a, approved: false },
    { ...a, builder: "fixture" },
    { ...a, inference: { ...a.inference, totalCents: 2000 } },
    {
      ...a,
      source: { ...a.source, prefix: "camel-bots-production/other/source-v1" },
    },
    { ...a, host: { ...a.host, exposure: "cloudflare-tunnel" } },
    { ...a, source: { ...a.source, bucket: "camelqa" } },
    { ...a, host: { ...a.host, exposure: "existing-alb" } },
    {
      ...a,
      infrastructure: { ...a.infrastructure, vpcId: "vpc-0df695a36bbb5a37f" },
    },
  ])
    assert.equal(LaunchApproval.safeParse(bad).success, false);
  const policy = sourceRolePolicy(a);
  assert.deepEqual(policy.Statement[0].Action, ["s3:GetObject"]);
  assert.equal(policy.Statement[0].Resource.length, 5);
  assert(
    policy.Statement[0].Resource.every((x) =>
      x.startsWith(`arn:aws:s3:::${a.source.bucket}/${a.source.prefix}/`),
    ),
  );
  assert.deepEqual(launchCredentials("web"), [
    "discord-oauth.secret",
    "camelrun.key",
  ]);
  assert.deepEqual(launchCredentials("runner"), ["discord.token"]);
  for (const name of [
    ...launchCredentials("web"),
    ...launchCredentials("runner"),
  ]) {
    const parameter = launchParameter(a, name);
    assert.equal(
      parameter,
      `/camel-bots-production/${a.host.previewId}/${name}`,
    );
    assert.deepEqual(launchReadPolicy(a, name).Statement[0].Action, [
      "ssm:GetParameter",
    ]);
    assert.equal(
      launchReadPolicy(a, name).Statement[0].Resource,
      `arn:aws:ssm:us-west-2:904534089871:parameter${parameter}`,
    );
  }
  assert.throws(
    () => launchParameter(a, "AWS_SECRET_ACCESS_KEY"),
    /Unapproved/,
  );
  assert.throws(() => assertLaunchWebConfig(a, {}), /differs/);
  assert.doesNotThrow(() =>
    currentLaunchApproval(a, Date.now() + 400 * 86400000),
  );
  assert.equal(
    LaunchApproval.safeParse({
      ...a,
      host: {
        ...a.host,
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      },
    }).success,
    false,
  );
});
test("reviewable launch env templates enforce real builder/source/Gateway modes and ten physical storage plans without ambient secrets", () => {
  const a = approval(),
    web = readFileSync(
      new URL("../deploy/launch-web.env.example", import.meta.url),
      "utf8",
    ).replace("REPLACE-WITH-TESTED-SHA256-DIGEST", a.sandboxImage),
    runner = readFileSync(
      new URL("../deploy/launch-runner.env.example", import.meta.url),
      "utf8",
    ).replace("REPLACE-WITH-TESTED-SHA256-DIGEST", a.sandboxImage);
  validateLaunchServiceConfig(a, web, runner, []);
  assert.match(web, /^BIND_HOST=::ffff:0\.0\.0\.0$/m);
  validateLaunchServiceConfig(
    a,
    web.replace("BIND_HOST=::ffff:0.0.0.0", "BIND_HOST=0.0.0.0"),
    runner,
    [],
  );
  assert.throws(
    () =>
      validateLaunchServiceConfig(
        a,
        web.replace("BIND_HOST=::ffff:0.0.0.0", "BIND_HOST=::"),
        runner,
        [],
      ),
    /bind address/,
  );
  for (const bad of [
    web.replace("BUILDER_MODE=camelrun", "BUILDER_MODE=fixture"),
    web.replace("SOURCE_OBJECT_STORE=proxy", "SOURCE_OBJECT_STORE=s3"),
    web + "\nDISCORD_TOKEN=synthetic-forbidden\n",
  ])
    assert.throws(() => validateLaunchServiceConfig(a, bad, runner, []));
  assert.throws(() =>
    validateLaunchServiceConfig(
      a,
      web,
      runner.replace(
        "DISCORD_SYSTEMD_CREDENTIAL=true",
        "DISCORD_SYSTEMD_CREDENTIAL=false",
      ),
      [],
    ),
  );
  const mounts = slotMounts(a);
  assert.equal(mounts.length, 10);
  assert(
    mounts.every(
      (m) =>
        m.bytes === 8 * 1024 * 1024 &&
        m.inodes === 1024 &&
        m.user === "camel-runner",
    ),
  );
});
test("model reservations enforce persistent account/day/global/monthly caps and never refund failed or uncertain provider attempts", () => {
  const dir = mkdtempSync(join(tmpdir(), "launch-budget-")),
    a = approval(),
    bot = randomUUID();
  let store = new Store(join(dir, "control.sqlite"));
  try {
    const now = Date.UTC(
      new Date().getUTCFullYear(),
      new Date().getUTCMonth(),
      6,
    );
    a.host.startsAt = new Date(now - 86400000).toISOString();
    for (let n = 0; n < 4; n++)
      store.reserveModelBuild(a, owner, bot, "a" + n, now);
    assert.throws(
      () => store.reserveModelBuild(a, owner, bot, "a0", now),
      /already reserved/,
    );
    assert.throws(
      () => store.reserveModelBuild(a, owner, bot, "a4", now),
      /allowance/,
    );
    store.close();
    store = new Store(join(dir, "control.sqlite"));
    for (let n = 0; n < 4; n++)
      store.reserveModelBuild(a, "other", bot, "b" + n, now);
    assert.throws(
      () => store.reserveModelBuild(a, "third", bot, "c", now),
      /allowance/,
    );
    for (let day = 1; day <= 4; day++)
      for (let n = 0; n < 8; n++)
        store.reserveModelBuild(
          a,
          "owner" + Math.floor(n / 4),
          bot,
          `${day}-${n}`,
          now + day * 86400000,
        );
    assert.throws(
      () =>
        store.reserveModelBuild(
          a,
          owner,
          bot,
          "month-limit",
          now + 5 * 86400000,
        ),
      /allowance/,
    );
    assert.equal(
      (
        store.db
          .prepare("SELECT sum(cents) n FROM model_reservations")
          .get() as { n: number }
      ).n,
      1000,
    );
    const nextMonth = new Date(now);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    store.reserveModelBuild(a, owner, bot, "next-month", nextMonth.getTime());
    assert.throws(
      () => store.reserveModelBuild(a, owner, bot, "a0", nextMonth.getTime()),
      /already reserved/,
    );
    store.close();
    store = new Store(join(dir, "control.sqlite"));
    assert.equal(
      (
        store.db
          .prepare("SELECT sum(cents) n FROM model_reservations")
          .get() as { n: number }
      ).n,
      1025,
    );
    store.create(owner, "one", a);
    store.create(owner, "two", a);
    assert.throws(() => store.create(owner, "three", a), /Maximum 2/);
    for (let n = 0; n < 18; n++) store.create("u" + n, "project", a);
    assert.throws(() => store.create("last", "project", a), /capacity/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("real Unix publisher boundary enforces immutable content, quotas across restart, malformed route denial and fixed redacted errors (synthetic object backend)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "source-proxy-")),
    socket = join(dir, "objects.sock"),
    backend = new LocalObjectStore(join(dir, "objects"));
  let quota = new SourceObjectQuota(join(dir, "quota"), {
    maxBytes: 6,
    maxObjects: 2,
    maxRequestsPerDay: 30,
  });
  let server = await listenSourceObjects(backend, quota, socket);
  const client = new SourceObjectClient(socket),
    key = "blobs/" + hash("one");
  const stop = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    quota.close();
  };
  try {
    await client.putIfAbsent(key, Buffer.from("one"));
    await client.putIfAbsent(key, Buffer.from("one"));
    assert.equal((await client.get(key))!.toString(), "one");
    await assert.rejects(
      client.putIfAbsent(key, Buffer.from("two")),
      /rejected/,
    );
    await assert.rejects(client.get("../outside"));
    const denied = await new Promise<{ status: number; text: string }>(
      (resolve) => {
        const r = request(
          { socketPath: socket, path: "/objects", method: "POST" },
          (res) => {
            let text = "";
            res.on("data", (x) => (text += x));
            res.on("end", () => resolve({ status: res.statusCode!, text }));
          },
        );
        r.end(
          JSON.stringify({
            action: "get",
            key,
            bucket: "another",
            url: "https://evil.invalid",
          }),
        );
      },
    );
    assert.equal(denied.status, 400);
    assert.doesNotMatch(denied.text, /another|evil/);
    await stop();
    quota = new SourceObjectQuota(join(dir, "quota"), {
      maxBytes: 6,
      maxObjects: 2,
      maxRequestsPerDay: 30,
    });
    server = await listenSourceObjects(backend, quota, socket);
    await client.putIfAbsent("blobs/" + hash("two"), Buffer.from("two"));
    await assert.rejects(
      client.putIfAbsent("blobs/" + hash("x"), Buffer.from("x")),
      /rejected/,
    );
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("approved public source build uses server-selected volume and private publisher with SDK run cap; cached success never starts another run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "launch-source-build-")),
    a = approval(),
    store = new Store(join(dir, "control.sqlite")),
    local = new LocalSourceRuntime(store),
    socket = join(dir, "objects.sock");
  const quota = new SourceObjectQuota(join(dir, "quota"), a.source),
    server = await listenSourceObjects(
      new LocalObjectStore(join(dir, "objects")),
      quota,
      socket,
    );
  const runtime = {
    kind: "camelrun" as const,
    me: () => local.me(),
    createVolume: (o: { name: string }) => local.createVolume(),
    volume: (id: string) => local.volume(id),
  };
  const source = new SourceWorkspace(
      store,
      new SourceObjectClient(socket),
      runtime,
      2,
    ),
    bot = store.create(owner, "Real-mode synthetic provider", a);
  let runs = 0,
    mounts: any[] = [],
    definition: any;
  const fake = {
    runtime: { mounts: async () => mounts, me: () => runtime.me() },
    upsert: async (_key: string, d: any) => {
      definition = d;
      mounts = d.mounts;
      return {
        id: "synthetic-agent",
        run: async (_text: string, options: any) => {
          runs++;
          assert.equal(options.spendLimit.usd, 0.25);
          assert.equal(options.user, owner);
          assert.equal(options.idempotencyKey, "first");
          await runtime
            .volume(store.get(bot.id, owner).workspace!.volumeId)
            .write(
              "project/bot.js",
              starter("test", "Built {count}")["bot.js"],
            );
          return {
            id: "synthetic-accounted-run",
            status: "completed",
            text: "Synthetic real-mode transport; no inference call",
            usage: { costUsd: 0.03 },
          };
        },
        abort: async () => {},
        close: async () => {},
      };
    },
    close: async () => {},
  } as unknown as Agents;
  const prior = process.env.CAMELAI_API_KEY;
  process.env.CAMELAI_API_KEY = "synthetic-no-network";
  const builder = new Builder(
      store,
      "camelrun",
      async () => {
        throw Error("Not requested");
      },
      source,
      () => fake,
    ),
    hosting = {} as any,
    service = new BotService(store, builder, hosting, source, a);
  try {
    await service.operation(owner, bot.id, "first", (b) =>
      service.chat(b, "Create a counter", "first"),
    );
    await service.operation(owner, bot.id, "first", (b) =>
      service.chat(b, "Repeated", "first"),
    );
    assert.equal(runs, 1);
    assert.equal(
      (store.accountQuota(owner, a).spending as any).accountMonth
        .providerReportedUSD,
      0.03,
    );
    assert.equal(
      (store.accountQuota(owner, a).spending as any)
        .sharedMonthlyGuardChargeCents,
      25,
    );
    assert.equal(definition.fileTools, true);
    assert.equal(mounts.length, 1);
    assert.equal(
      mounts[0].volumeId,
      store.get(bot.id, owner).workspace!.volumeId,
    );
    assert.match(definition.instructions, /platform manages Discord tokens/);
    const saved = store.get(bot.id, owner);
    assert(saved.sourceRelease);
    await assert.rejects(
      source.capture(saved, "extra-export"),
      /Global source export/,
    );
    assert.match(
      (await source.resolve(saved.sourceRelease!)).files["bot.js"],
      /Built/,
    );
    assert.equal(
      (
        store.db.prepare("SELECT count(*) n FROM model_reservations").get() as {
          n: number;
        }
      ).n,
      1,
    );
  } finally {
    if (prior === undefined) delete process.env.CAMELAI_API_KEY;
    else process.env.CAMELAI_API_KEY = prior;
    await builder.close();
    await new Promise<void>((r) => server.close(() => r()));
    quota.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("launch closed-store backup preserves model reservations and publisher quota identity; restored clone denies admission", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "launch-backup-"))),
    a = approval(),
    web = join(dir, "web"),
    runner = join(dir, "runner"),
    source = join(dir, "source"),
    maintenance = join(dir, "maintenance");
  const store = new Store(join(web, "control.sqlite"));
  store.reserveModelBuild(a, owner, randomUUID(), "reserved");
  const broker = new Broker(
    runner,
    { kind: "test-only", image: a.sandboxImage, execute },
    [],
  );
  const binding = JSON.stringify([a.source.bucket, a.source.prefix]),
    quota = new SourceObjectQuota(source, a.source, binding);
  quota.reserve("blobs/" + hash("kept"), Buffer.from("kept"));
  quota.close();
  store.close();
  await broker.close();
  mkdirSync(maintenance);
  mkdirSync(join(maintenance, ".maintenance"));
  try {
    createBackup(
      a.host,
      { web, runner, source, maintenance },
      join(dir, "backup"),
      () => {},
    );
    restoreBackup(a.host, join(dir, "backup"), join(dir, "restored"));
    for (const sub of ["web", "runner", "source"])
      assert(existsSync(join(dir, "restored", sub, ".restore-pending")));
    assert.throws(
      () =>
        new SourceObjectQuota(join(dir, "restored/source"), a.source, binding),
      /fenced/,
    );
    const db = new DatabaseSync(join(dir, "restored/source/objects.sqlite"), {
      readOnly: true,
    });
    assert.equal(
      (db.prepare("SELECT sum(bytes) n FROM objects").get() as { n: number }).n,
      4,
    );
    assert.equal(
      (db.prepare("SELECT binding FROM identity").get() as { binding: string })
        .binding,
      binding,
    );
    db.close();
    const control = new DatabaseSync(join(dir, "restored/web/control.sqlite"), {
      readOnly: true,
    });
    assert.equal(
      (
        control
          .prepare("SELECT sum(cents) n FROM model_reservations")
          .get() as { n: number }
      ).n,
      25,
    );
    control.close();
    assert.throws(
      () => new SourceObjectQuota(source, a.source, "another-prefix"),
      /identity differs/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("approved Gateway identity rejects a wrong existing token before any dispatch or send (synthetic Discord SDK login)", async () => {
  let sends = 0,
    destroyed = 0;
  const broker = {
    allowances: [],
    setGatewayConnected: () => {},
    dispatch: async () => {
      sends++;
    },
    drain: async () => {
      sends++;
    },
  };
  await assert.rejects(
    connectGateway(
      broker,
      "synthetic-token",
      (options) => {
        const client = new Client(options);
        Object.defineProperty(client, "user", {
          value: Reflect.construct(ClientUser, [
            client,
            {
              id: "1550000000000000009",
              username: "Synthetic wrong app",
              discriminator: "0",
              bot: true,
            },
          ]),
        });
        Object.defineProperty(client, "login", {
          value: async () => {
            client.emit(Events.ClientReady, client as Client<true>);
            return "synthetic-token";
          },
        });
        Object.defineProperty(client, "destroy", {
          value: async () => {
            destroyed++;
          },
        });
        return client;
      },
      "1556800379226951682",
    ),
    /login failed/,
  );
  assert.equal(sends, 0);
  assert(destroyed >= 1);
});
test("public launch exposes real provider modes while fixture public staging remains separate; unregistered public rehearsal grants no deployment or Discord route", async () => {
  const dir = mkdtempSync(join(tmpdir(), "launch-http-")),
    a = approval(),
    scratch = new Store(join(dir, "scratch.sqlite")),
    local = new LocalSourceRuntime(scratch);
  const runtime = {
    kind: "camelrun" as const,
    me: () => local.me(),
    createVolume: (o: { name: string }) => local.createVolume(),
    volume: (id: string) => local.volume(id),
  };
  const instance = await createApp({
    publicAccess: true,
    publicOrigin: a.host.publicOrigin,
    launchApproval: a,
    enrollmentProvider: {
      begin: async () => "https://discord.com/oauth2/authorize",
      finish: async () => {},
    },
    sourceRuntime: runtime,
    sourceObjects: new LocalObjectStore(join(dir, "objects")),
    hosting: { mode: "live" } as any,
    identityProvider: {
      kind: "discord",
      begin: async () => "https://discord.com/oauth2/authorize",
      finish: async () => owner,
    },
    dataPath: join(dir, "control.sqlite"),
  });
  const broker = new Broker(
    join(dir, "broker"),
    { kind: "test-only", image: "sha256:" + "a".repeat(64), execute },
    [],
    { serviceMode: "ongoing", publicRehearsalUntil: a.host.expiresAt },
  );
  try {
    assert.equal(
      (await instance.app.inject({ url: "/api/auth/config" })).json().builder,
      "camelrun",
    );
    const report = await broker.rehearse(owner, randomUUID(), starter());
    assert.equal((report as any).passed, true);
    assert.throws(() => broker.status(owner, randomUUID()), /scope denied/);
    assert.throws(
      () => broker.deploy(owner, randomUUID(), {} as any),
      /scope denied/,
    );
    await assert.rejects(
      broker.rehearse("forged-owner", randomUUID(), starter()),
      /scope/,
    );
    assert.deepEqual(broker.allowances, []);
  } finally {
    await broker.close();
    await instance.app.close();
    scratch.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blocked source migration consumes no model reservation; refunds exclude only positively proven unstarted runs while original keys remain fenced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "source-budget-")),
    store = new Store(join(dir, "control.sqlite")),
    a = approval(),
    bot = store.create(owner, "Blocked", a);
  let runs = 0;
  const source = {
    migrate: async () => {
      throw Error("publisher unavailable");
    },
  } as unknown as SourceWorkspace;
  const service = new BotService(
    store,
    {
      chat: async () => {
        runs++;
      },
    } as unknown as Builder,
    {} as any,
    source,
    a,
  );
  try {
    await assert.rejects(
      service.chat(bot, "Build", "blocked"),
      /publisher unavailable/,
    );
    assert.equal(runs, 0);
    assert.equal(
      (
        store.db.prepare("SELECT count(*) n FROM model_reservations").get() as {
          n: number;
        }
      ).n,
      0,
    );
    store.reserveModelBuild(a, owner, bot.id, "old");
    store.db
      .prepare(
        "INSERT INTO model_reservation_refunds VALUES(?,?,?,'test-pre-run-proof','synthetic')",
      )
      .run(a.host.previewId, bot.id, "old");
    await assert.rejects(
      async () => store.reserveModelBuild(a, owner, bot.id, "old"),
      /already reserved/,
    );
    for (let i = 0; i < a.inference.accountRunsPerDay; i++)
      store.reserveModelBuild(a, owner, bot.id, "new" + i);
    assert.throws(
      () => store.reserveModelBuild(a, owner, bot.id, "beyond"),
      /allowance/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
