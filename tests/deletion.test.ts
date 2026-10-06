import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Agents } from "@camelai/run";
import { createApp } from "../server/app.ts";
import { Store } from "../server/store.ts";
import { BotService } from "../server/service.ts";
import { Builder } from "../server/builder.ts";
import { HostingProvider, type Hosting } from "../server/hosting.ts";
import {
  SourceWorkspace,
  type SourceRuntime,
} from "../server/source-workspace.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { discordOwner } from "../server/auth-discord.ts";
import { createBackup, restoreBackup } from "../scripts/preview-backup.ts";
import { approval } from "./helpers/launch.ts";
import { Broker } from "../runner/broker.ts";
import { compileFiles, hashText } from "../server/engine.ts";
import { digest, starter, type Bot, type Version } from "../server/domain.ts";

const image = "sha256:" + "b".repeat(64);
async function report(files = starter()) {
  const artifact = await compileFiles(files);
  return {
    artifact,
    engine: artifact.runtime,
    hash: digest(files),
    passed: true,
    cases: [],
    at: new Date().toISOString(),
  };
}
test("deletion API requires owned identity, CSRF/origin, exact confirmation and retention acknowledgment; retries reconcile without data removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-delete-api-"));
  let failing = true,
    calls = 0;
  const hosting: Hosting = {
    ...new HostingProvider("mock"),
    mode: "live",
    deploy: async () => {
      throw Error("unused");
    },
    stop: async () => {
      throw Error("unused");
    },
    status: async () => null,
    logs: async () => [],
    archive: async (b) => {
      calls++;
      if (failing) throw Error("synthetic lost reply");
      return { owner: b.owner, bot: b.id, archived: true, retained: true };
    },
  };
  const { app, store } = await createApp({
    fixture: true,
    hosting,
    dataPath: join(root, "control.sqlite"),
  });
  try {
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      headers: { origin: "http://127.0.0.1:4310" },
      payload: {},
    });
    const cookie = String(login.headers["set-cookie"]).split(";")[0],
      csrf = login.json().csrf;
    const bot = store.create("local-owner", "Remove me"),
      other = store.create("another-owner", "Private");
    const stale = structuredClone(bot);
    const payload = { confirmName: bot.name, acknowledgeRetention: true };
    const remove = (
      id = bot.id,
      body: Record<string, unknown> = payload,
      extra: Record<string, string> = {},
    ) =>
      app.inject({
        method: "POST",
        url: `/api/bots/${id}/delete`,
        headers: {
          cookie,
          origin: "http://127.0.0.1:4310",
          "x-csrf-token": csrf,
          "idempotency-key": randomUUID(),
          ...extra,
        },
        payload: body,
      });
    assert.equal(
      (await remove(other.id, { ...payload, confirmName: other.name }))
        .statusCode,
      404,
    );
    assert.equal(
      (await remove(bot.id, payload, { "x-csrf-token": "wrong" })).statusCode,
      403,
    );
    assert.equal(
      (await remove(bot.id, payload, { origin: "https://evil.example" }))
        .statusCode,
      403,
    );
    assert.equal(
      (await remove(bot.id, { ...payload, confirmName: "wrong" })).statusCode,
      400,
    );
    assert.equal(
      (await remove(bot.id, { confirmName: bot.name })).statusCode,
      400,
    );
    assert.equal(store.list("local-owner").length, 1);
    assert.equal(calls, 0);
    const first = await remove();
    assert.equal(first.statusCode, 202);
    assert.equal(first.json().status, "runtime-pending");
    assert.equal(store.list("local-owner").length, 0);
    assert.throws(() => store.save(stale), /not found/);
    assert.equal(
      (await app.inject({ url: `/api/bots/${bot.id}`, headers: { cookie } }))
        .statusCode,
      404,
    );
    assert.equal(store.get(other.id, "another-owner").name, "Private");
    failing = false;
    const retry = await remove();
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.json().status, "archived");
    assert.equal((await remove()).json().deletedAt, first.json().deletedAt);
    assert.equal(calls, 2);
    assert.deepEqual(store.archivedBot(bot.id, bot.owner).files, bot.files);
    assert.equal(
      (
        await app.inject({ url: "/api/deletions", headers: { cookie } })
      ).json()[0].owner,
      undefined,
    );
    assert.equal(
      (store.db.prepare("SELECT count(*) n FROM bots").get() as { n: number })
        .n,
      2,
    );
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test(
  "delete aborts only its own in-flight generation, revokes retained tool callbacks and cannot commit a stale result",
  { timeout: 10000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bot-delete-build-")),
      store = new Store(join(root, "control.sqlite")),
      bot = store.create("owner", "Building");
    let started!: () => void,
      callback: any,
      aborts = 0;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const agent = {
      id: "synthetic-own-agent",
      run: async (_text: string, { signal }: { signal: AbortSignal }) => {
        started();
        return new Promise<never>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(Error("aborted")), {
            once: true,
          }),
        );
      },
      abort: async () => {
        aborts++;
      },
      close: async () => {},
    };
    const sdk = {
      upsert: async (_name: string, options: any) => {
        callback = options.tools.write_files;
        return agent;
      },
      runtime: { mounts: async () => [] },
      close: async () => {},
    } as unknown as Agents;
    const previous = process.env.CAMELAI_API_KEY;
    process.env.CAMELAI_API_KEY = "synthetic-deletion-fixture";
    const builder = new Builder(
        store,
        "camelrun",
        async () => report(),
        undefined,
        () => sdk,
      ),
      service = new BotService(store, builder, new HostingProvider("mock"));
    const key = randomUUID(),
      build = service.operation(bot.owner, bot.id, key, (b) =>
        service.chat(b, "mention", key),
      );
    try {
      await entered;
      await service.remove(bot.owner, bot.id, bot.name);
      await assert.rejects(build);
      assert.throws(
        () => callback.execute({ files: starter() }),
        /not found|expired/,
      );
      assert.equal(aborts, 1);
      assert.equal(store.list(bot.owner).length, 0);
      assert.equal(
        store.db
          .prepare("SELECT result FROM operations WHERE bot=? AND id=?")
          .get(bot.id, key),
        undefined,
      );
    } finally {
      if (previous === undefined) delete process.env.CAMELAI_API_KEY;
      else process.env.CAMELAI_API_KEY = previous;
      await builder.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
test("delete during uncertain publish permanently fences stale saves and cached success across web restart while retaining immutable release references", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-delete-publish-"));
  let store = new Store(join(root, "control.sqlite"));
  const bot = store.create("owner", "Publishing");
  bot.test = await report(bot.files);
  store.save(bot);
  let enter!: () => void,
    finish!: (value: NonNullable<Bot["deployment"]>) => void;
  const entered = new Promise<void>((r) => (enter = r));
  const hosting: Hosting = {
    mode: "live",
    image,
    deploy: async () => {
      enter();
      return new Promise((resolve) => (finish = resolve));
    },
    archive: async (b) => ({
      owner: b.owner,
      bot: b.id,
      archived: true,
      retained: true,
    }),
    stop: async () => {
      throw Error("unused");
    },
    status: async () => null,
    logs: async () => [],
  };
  const service = new BotService(store, new Builder(store, "fixture"), hosting),
    key = randomUUID();
  const publish = service.operation(bot.owner, bot.id, key, (b) =>
    service.publish(b, undefined, key),
  );
  try {
    await entered;
    await service.remove(bot.owner, bot.id, bot.name);
    finish({
      version: bot.id,
      machineId: "synthetic",
      volumeId: "retained",
      app: "fixture",
      mode: "live",
      state: "started",
    });
    await assert.rejects(publish, /not found/);
    const retained = store.archivedBot(bot.id, bot.owner);
    assert.equal(retained.versions.length, 1);
    const stale = structuredClone(retained);
    store.close();
    store = new Store(join(root, "control.sqlite"));
    assert.throws(() => store.save(stale), /not found/);
    assert.equal(store.list(bot.owner).length, 0);
    assert.equal(store.deletion(bot.id, bot.owner)?.status, "archived");
    assert.equal(
      store.db
        .prepare("SELECT result FROM operations WHERE bot=? AND id=?")
        .get(bot.id, key),
      undefined,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("broker deletion revokes routes, cancels only the owned sandbox, drops queued publishes/events and survives restart with data retained", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-delete-runner-")),
    bot = randomUUID(),
    other = randomUUID(),
    owner = "owner",
    guild = "1550000000000000001",
    channel = "1550000000000000002";
  const routes = [
    {
      owner,
      bot,
      guildId: guild,
      channelIds: [channel],
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    },
    {
      owner: "other",
      bot: other,
      guildId: guild,
      channelIds: ["1550000000000000003"],
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    },
  ];
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>((r) => (enter = r)),
    gate = new Promise<void>((r) => (finish = r));
  const canceled: string[] = [];
  const executor = {
    kind: "test-only" as const,
    image,
    cancel: (scope: string) => {
      canceled.push(scope);
      finish();
    },
    execute: async (
      _a: unknown,
      _e: unknown,
      _d: string,
      _n: string,
      operation?: string,
    ) => {
      if (operation === "migrate") return { actions: [] };
      if (operation !== "migrate") {
        enter();
        await gate;
      }
      return { actions: [{ type: "reply", text: "synthetic" }] };
    },
  };
  let broker = new Broker(root, executor, routes);
  const files = starter(),
    tests = await report(files),
    version: Version = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      hash: digest(files),
      files,
      tests,
      artifact: tests.artifact,
      runnerImage: image,
    };
  try {
    await broker.deploy(owner, bot, version);
    await broker.deploy("other", other, version);
    const event = {
      version: 1 as const,
      kind: "discord.message" as const,
      guildId: guild,
      id: "event1",
      channelId: channel,
      author: "Synthetic",
      text: "hi",
      mentioned: true,
    };
    const active = broker.dispatch(owner, bot, guild, event);
    await entered;
    const queued = broker.deploy(owner, bot, version);
    const outcomes = Promise.allSettled([active, queued]);
    await broker.archive(owner, bot);
    assert((await outcomes).every((r) => r.status === "rejected"));
    assert.deepEqual(canceled, [hashText(JSON.stringify([owner, bot]))]);
    assert.equal(broker.status(owner, bot), null);
    assert.equal(broker.canDeliver(owner, bot, channel), false);
    assert.equal(broker.status("other", other)?.state, "started");
    assert.equal(broker.enrollment(owner, bot), null);
    assert(
      existsSync(join(root, "tenants", hashText(JSON.stringify([owner, bot])))),
    );
    await broker.close();
    broker = new Broker(root, executor, routes);
    assert.equal(
      broker.allowances.some((a) => a.bot === bot),
      false,
    );
    await assert.rejects(broker.deploy(owner, bot, version), /deleted/);
    await broker.archive(owner, bot);
    assert.equal(broker.status("other", other)?.state, "started");
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("deletion during a source snapshot keeps source and objects but fences the subsequent fork and stale capture", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-delete-source-")),
    store = new Store(join(root, "web/control.sqlite")),
    objects = new LocalObjectStore(join(root, "objects")),
    local = new LocalSourceRuntime(store);
  let paused = false,
    forks = 0,
    entered!: () => void,
    release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  const runtime: SourceRuntime = {
    kind: "local",
    me: () => local.me(),
    createVolume: () => local.createVolume(),
    volume: (id) => {
      const volume = local.volume(id);
      return {
        ...volume,
        snapshot: async (options) => {
          const result = await volume.snapshot(options);
          if (paused) {
            entered();
            await gate;
          }
          return result;
        },
        fork: (options) => {
          forks++;
          return volume.fork(options);
        },
      };
    },
  };
  const source = new SourceWorkspace(store, objects, runtime),
    bot = store.create("owner", "Source"),
    service = new BotService(
      store,
      new Builder(store, "fixture"),
      new HostingProvider("mock"),
      source,
    );
  try {
    await source.migrate(bot);
    const retained = structuredClone(bot.sourceRelease!),
      originalForks = forks;
    paused = true;
    const capturing = source.capture(bot, "inflight-delete");
    const rejected = assert.rejects(capturing, /not found/);
    await started;
    await service.remove(bot.owner, bot.id, bot.name);
    release();
    await rejected;
    assert.equal(forks, originalForks);
    assert.deepEqual((await source.resolve(retained)).files, bot.files);
    assert.deepEqual(
      store.archivedBot(bot.id, bot.owner).sourceRelease,
      retained,
    );
    await assert.rejects(
      source.saveFile(bot, "bot.js", "blocked", 1),
      /not found/,
    );
    assert(
      store.db
        .prepare("SELECT 1 FROM local_source_volumes WHERE id=?")
        .get(bot.workspace!.volumeId),
    );
  } finally {
    release?.();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("archived enrollment retains its slot and tombstone in backups, frees only the channel, and cannot finish an in-flight enrollment", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bot-delete-slots-"))),
    runner = join(root, "runner"),
    a = approval(),
    owner = discordOwner("1550000000000000001"),
    guildId = "1550000000000000100",
    channelId = "1550000000000000200",
    bot = randomUUID();
  for (let n = 0; n < 10; n++)
    mkdirSync(join(runner, "slots", `slot-${n}`), { recursive: true });
  const options = {
      serviceMode: "ongoing" as const,
      publicRehearsalUntil: a.host.expiresAt,
      publicHosting: { slots: 10 as const, expiresAt: a.host.expiresAt },
    },
    executor = {
      kind: "test-only" as const,
      image,
      execute: async () => ({ actions: [] }),
    };
  let broker = new Broker(runner, executor, [], options);
  const proof = () => ({
    id: randomUUID(),
    owner,
    guildId,
    channelId,
    expiresAt: new Date(Date.now() + 55000).toISOString(),
  });
  try {
    broker.setEnrollmentVerifier(async () => {});
    await broker.enroll(owner, bot, proof());
    writeFileSync(
      join(runner, "slots/slot-0/tenant/retained"),
      "saved SQL fixture",
    );
    await broker.archive(owner, bot);
    const replacement = randomUUID();
    await broker.enroll(owner, replacement, proof());
    assert.equal(
      (
        broker.db
          .prepare("SELECT slot FROM enrollments WHERE scope=?")
          .get(hashText(JSON.stringify([owner, replacement]))) as {
          slot: number;
        }
      ).slot,
      1,
    );
    const raced = randomUUID();
    let enter!: () => void, finish!: () => void;
    const entered = new Promise<void>((r) => (enter = r)),
      gate = new Promise<void>((r) => (finish = r));
    broker.setEnrollmentVerifier(async () => {
      enter();
      await gate;
    });
    const enrollment = broker.enroll(owner, raced, {
      ...proof(),
      channelId: "1550000000000000201",
    });
    const rejected = assert.rejects(enrollment, /deleted/);
    await entered;
    const deletion = broker.archive(owner, raced);
    finish();
    await rejected;
    await deletion;
    assert.equal(broker.enrollment(owner, raced), null);
    assert.equal(
      broker.db
        .prepare("SELECT 1 FROM enrollments WHERE scope=?")
        .get(hashText(JSON.stringify([owner, raced]))),
      undefined,
    );
    await broker.close();
    broker = new Broker(runner, executor, [], options);
    assert.equal(broker.enrollment(owner, bot), null);
    assert.equal(
      broker.enrollment(owner, replacement)?.channelIds[0],
      channelId,
    );
    await broker.close();
    const web = join(root, "web"),
      maintenance = join(root, "maintenance"),
      store = new Store(join(web, "control.sqlite"));
    store.close();
    mkdirSync(join(maintenance, ".maintenance"), { recursive: true });
    createBackup(
      a.host,
      { web, runner, maintenance, enrollmentSlots: 10 },
      join(root, "backup"),
      () => {},
    );
    restoreBackup(a.host, join(root, "backup"), join(root, "restore"), {
      enrollmentSlots: 10,
    });
    assert.equal(
      readFileSync(
        join(root, "restore/runner/slots/slot-0/tenant/retained"),
        "utf8",
      ),
      "saved SQL fixture",
    );
    assert(existsSync(join(root, "restore/runner/.restore-pending")));
    assert.throws(
      () => new Broker(join(root, "restore/runner"), executor, [], options),
      /fenced/,
    );
  } finally {
    await broker.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
