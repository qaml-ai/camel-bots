import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Broker } from "../runner/broker.ts";
import {
  GvisorExecutor,
  sandboxArgs,
  type Executor,
} from "../runner/gvisor.ts";
import { listenControl } from "../runner/control.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import { createApp } from "../server/app.ts";
import { HostingProvider } from "../server/hosting.ts";
import { hashText } from "../server/engine.ts";
import { starter, digest, type Version } from "../server/domain.ts";

const real = process.env.RUN_GVISOR_TESTS === "true";
const image = real ? process.env.SANDBOX_IMAGE! : "sha256:" + "a".repeat(64);
function runtime(): Executor {
  if (real) {
    const executor = new GvisorExecutor(image);
    executor.preflight();
    return executor;
  }
  // Native workerd under Mac OS sandbox; not Linux/gVisor verification.
  return { kind: "test-only", image, execute };
}
const event = {
  version: 1 as const,
  kind: "discord.message" as const,
  guildId: "1556799757756661770",
  id: "event1",
  channelId: "1556799758314635327",
  author: "Miguel",
  text: "@bot hello",
  mentioned: true,
};
const guild = "1556799757756661770";
const bot = randomUUID(),
  other = randomUUID();
const allowance = (
  owner = "owner-a",
  id: string = bot,
  channel = event.channelId,
) => ({
  owner,
  bot: id,
  guildId: guild,
  channelIds: [channel],
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
});
async function version(greeting?: string): Promise<Version> {
  const files = starter("Counter", greeting);
  const tests = await testFiles(files);
  return {
    artifact: tests.artifact,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    hash: digest(files),
    files,
    tests,
    runnerImage: image,
  };
}
function fixture(executor = runtime()) {
  const dir = mkdtempSync(join(tmpdir(), "gvisor-product-"));
  const allowances = [
    allowance(),
    allowance("owner-b", other, "1556799758314635328"),
  ];
  const broker = new Broker(dir, executor, allowances);
  return {
    broker,
    dir,
    allowances,
    async close() {
      await broker.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("sandbox command pins runsc/image, resource limits, no network, only private tenant storage mount and no credentials", () => {
  const args = sandboxArgs(image, "fixture");
  for (const flag of [
    "--runtime=runsc",
    "--pull=never",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--memory=128m",
    "--memory-swap=128m",
    "--cpus=0.5",
    "--pids-limit=64",
    "--security-opt=no-new-privileges",
  ])
    assert.ok(args.includes(flag));
  assert.ok(
    !args.some((x) => /^(?:-v|--mount|--env|--privileged|--publish)$/.test(x)),
  );
  assert.throws(() => sandboxArgs("latest", "fixture"));
  if (process.platform !== "linux")
    assert.throws(() => new GvisorExecutor(image).preflight(), /Native Linux/);
});

test("product broker isolates tenants, channels, bot state and action capabilities", async () => {
  const f = fixture();
  try {
    const v = await version();
    await f.broker.deploy("owner-a", bot, v);
    await f.broker.deploy("owner-b", other, v);
    assert.throws(() => f.broker.status("owner-b", bot), /scope denied/);
    await assert.rejects(
      f.broker.dispatch("owner-a", bot, "1111111111111111111", event),
      /route denied/,
    );
    await assert.rejects(
      f.broker.dispatch("owner-a", bot, guild, {
        ...event,
        channelId: "1556799758314635328",
      }),
      /route denied/,
    );
    await f.broker.dispatch("owner-a", bot, guild, event);
    await f.broker.dispatch("owner-a", bot, guild, { ...event, id: "event2" });
    const b = await f.broker.dispatch("owner-b", other, guild, {
      ...event,
      channelId: "1556799758314635328",
    });
    assert.match(b.actions[0].text, /#1/);
    const receipts: string[] = [];
    await f.broker.drain("owner-a", bot, async (_channel, text) => {
      receipts.push(text);
    });
    assert.equal(receipts.length, 2);
    assert.match(receipts[1], /#2/);
  } finally {
    await f.close();
  }
});

test("concurrent duplicate events commit once; source redeploy and runner restart keep SQLite state", async () => {
  const f = fixture();
  let broker = f.broker;
  try {
    const v = await version();
    await broker.deploy("owner-a", bot, v);
    const result = await Promise.all([
      broker.dispatch("owner-a", bot, guild, event),
      broker.dispatch("owner-a", bot, guild, event),
    ]);
    assert.equal(result.filter((r) => r.duplicate).length, 1);
    await assert.rejects(
      broker.dispatch("owner-a", bot, guild, { ...event, text: "conflict" }),
    );
    await broker.close();
    broker = new Broker(f.dir, runtime(), f.allowances);
    assert.equal(
      (await broker.dispatch("owner-a", bot, guild, event)).duplicate,
      true,
    );
    const next = await version("Count {count}");
    await broker.deploy("owner-a", bot, next);
    assert.equal(
      (await broker.dispatch("owner-a", bot, guild, { ...event, id: "event2" }))
        .actions[0].text,
      "Count 2",
    );
    await broker.stop("owner-a", bot);
    await assert.rejects(
      broker.dispatch("owner-a", bot, guild, { ...event, id: "event3" }),
      /not active/,
    );
    await broker.deploy("owner-a", bot, v);
    assert.match(
      (await broker.dispatch("owner-a", bot, guild, { ...event, id: "event3" }))
        .actions[0].text,
      /#3/,
    );
  } finally {
    await broker.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("invalid raw proposals and handler limits fail without committing; failures recover", async () => {
  // A forged executor result is validated by the trusted state broker itself.
  const forged = fixture({
    kind: "test-only",
    image,
    async execute(_artifact, _event, _directory, _namespace, operation) {
      if (operation === "migrate") return { actions: [] };
      return {
        state: {},
        actions: [{ type: "reply", text: "bad", channelId: "other" }],
      };
    },
  });
  try {
    await forged.broker.deploy("owner-a", bot, await version());
    await assert.rejects(forged.broker.dispatch("owner-a", bot, guild, event));
    let calls = 0;
    await forged.broker.drain("owner-a", bot, async () => {
      calls++;
    });
    assert.equal(calls, 0);
  } finally {
    await forged.close();
  }
  const f = fixture();
  try {
    const good = await version();
    for (const source of [
      "function handle(){while(true){}}",
      "function handle(){return {state:{x:'x'.repeat(9000)},actions:[]}}",
      "function handle(){return process.env}",
      "function handle(){return {state:{},actions:Array(3).fill({type:'reply',text:'x'})}}",
    ]) {
      const v = {
        ...good,
        id: randomUUID(),
        files: { ...good.files, "bot.js": source },
      };
      v.hash = digest(v.files);
      const { compileFiles } = await import("../server/engine.ts");
      v.artifact = await compileFiles({
        ...v.files,
        "bot.js": source.replace("function handle", "export function handle"),
      });
      v.files["bot.js"] = source.replace(
        "function handle",
        "export function handle",
      );
      v.hash = digest(v.files);
      v.tests = { ...good.tests!, hash: v.hash, artifact: v.artifact };
      await f.broker.deploy("owner-a", bot, v);
      await assert.rejects(
        f.broker.dispatch("owner-a", bot, guild, { ...event, id: v.id }),
      );
    }
    await f.broker.deploy("owner-a", bot, good);
    assert.match(
      (await f.broker.dispatch("owner-a", bot, guild, event)).actions[0].text,
      /#1/,
    );
    const logs = JSON.stringify(f.broker.logs("owner-a", bot));
    assert.ok(!logs.includes("process.env"));
    assert.ok(!logs.includes("repeat(9000)"));
  } finally {
    await f.close();
  }
});

test("expiry, immutable version/image/hash and duplicate route registration fail closed", async () => {
  const f = fixture();
  try {
    const v = await version();
    for (const bad of [
      { ...v, runnerImage: "latest" },
      { ...v, hash: "wrong" },
      { ...v, tests: { ...v.tests!, passed: false } },
    ])
      await assert.rejects(f.broker.deploy("owner-a", bot, bad));
    await f.broker.deploy("owner-a", bot, v);
    await f.broker.deploy("owner-a", bot, v);
    const changed = await version("New {count}");
    await assert.rejects(
      f.broker.deploy("owner-a", bot, { ...changed, id: v.id }),
      /Immutable/,
    );
    const expired = new Broker(join(f.dir, "expired"), runtime(), [
      { ...allowance(), expiresAt: "2000-01-01T00:00:00.000Z" },
    ]);
    try {
      await assert.rejects(expired.deploy("owner-a", bot, v), /expired/);
    } finally {
      await expired.close();
    }
    assert.throws(
      () =>
        new Broker(join(f.dir, "ambiguous"), runtime(), [
          allowance(),
          allowance("owner-b", other),
        ]),
      /Ambiguous/,
    );
  } finally {
    await f.close();
  }
});

test("outbox uncertainty prevents automatic duplicate sends across restart", async () => {
  const f = fixture();
  let broker = f.broker;
  try {
    await broker.deploy("owner-a", bot, await version());
    await broker.dispatch("owner-a", bot, guild, event);
    let sent = 0;
    await broker.drain("owner-a", bot, async () => {
      sent++;
      throw Error("Bearer synthetic-private-value");
    });
    await broker.close();
    broker = new Broker(f.dir, runtime(), f.allowances);
    await broker.drain("owner-a", bot, async () => {
      sent++;
    });
    assert.equal(sent, 1);
    assert.ok(
      !JSON.stringify(broker.logs("owner-a", bot)).includes(
        "synthetic-private-value",
      ),
    );
  } finally {
    await broker.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("per-bot queue admission is bounded and stop waits for committed event", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture({
    kind: "test-only",
    image,
    async execute(source, event, directory, namespace, operation) {
      if (operation !== "migrate") await gate;
      return execute(source, event, directory, namespace, operation);
    },
  });
  try {
    await f.broker.deploy("owner-a", bot, await version());
    const jobs = Array.from({ length: 31 }, (_, i) =>
      f.broker.dispatch("owner-a", bot, guild, { ...event, id: "q" + i }),
    );
    const stopped = f.broker.stop("owner-a", bot);
    await assert.rejects(
      f.broker.dispatch("owner-a", bot, guild, event),
      /capacity/,
    );
    release();
    await Promise.all(jobs);
    await stopped;
    assert.equal(f.broker.status("owner-a", bot)?.state, "stopped");
  } finally {
    release();
    await f.close();
  }
});

test("web release lifecycle integrates real Unix socket protocol, preserves UI modes and idempotency", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gvisor-web-"));
  const socket = join(dir, "runner.sock");
  const oldImage = process.env.SANDBOX_IMAGE,
    oldApproval = process.env.ALLOW_LOCAL_RUNNER;
  process.env.SANDBOX_IMAGE = image;
  process.env.ALLOW_LOCAL_RUNNER = "true";
  const instance = await createApp({
    dataPath: join(dir, "web.sqlite"),
    fixture: true,
    hosting: new HostingProvider("live", socket),
  });
  const b = instance.store.create("local-owner", "Counter");
  const broker = new Broker(join(dir, "runner"), runtime(), [
    allowance("local-owner", b.id),
  ]);
  const server = await listenControl(broker, socket);
  try {
    await instance.service.test(b);
    const key = randomUUID();
    await instance.service.operation(b.owner, b.id, key, (bot) =>
      instance.service.publish(bot),
    );
    await instance.service.operation(b.owner, b.id, key, () => {
      throw Error("Idempotency failed");
    });
    const release = instance.store.get(b.id, b.owner);
    assert.equal(release.versions.length, 1);
    assert.equal(release.deployment?.state, "started");
    await broker.dispatch(b.owner, b.id, guild, event);
    await instance.service.stop(release);
    assert.equal(release.deployment?.state, "stopped");
    await instance.service.publish(release, release.versions[0].id);
    assert.match(
      (await broker.dispatch(b.owner, b.id, guild, { ...event, id: "event2" }))
        .actions[0].text,
      /#2/,
    );
    await assert.rejects(
      new HostingProvider("live", socket).status({ ...b, owner: "intruder" }),
      /rejected/,
    );
    const oldVersion = release.deployment!.version;
    const migrations = JSON.parse(release.files["migrations.json"]);
    release.files = {
      ...release.files,
      "bot.js": release.files["bot.js"].replace(
        "counter(id,count) VALUES(1,0)",
        'counter(id,count,required) VALUES(1,0,"known")',
      ),
      "migrations.json": JSON.stringify([
        ...migrations,
        {
          version: 2,
          statements: ["ALTER TABLE counter ADD COLUMN required TEXT NOT NULL"],
        },
      ]),
    };
    await instance.service.test(release);
    await assert.rejects(
      instance.service.publish(release),
      /Migration validation on current data failed/,
    );
    assert.equal(release.deploymentAttempt, undefined);
    assert.equal(release.deployment?.version, oldVersion);
    assert.equal(broker.status(b.owner, b.id)?.version, oldVersion);
    // A definitively rejected migration can retry a safe old code release;
    // unknown-outcome guards are still covered by the separate core regression.
    await instance.service.publish(release, oldVersion);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await broker.close();
    await instance.app.close();
    if (oldImage === undefined) delete process.env.SANDBOX_IMAGE;
    else process.env.SANDBOX_IMAGE = oldImage;
    if (oldApproval === undefined) delete process.env.ALLOW_LOCAL_RUNNER;
    else process.env.ALLOW_LOCAL_RUNNER = oldApproval;
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "native Linux runsc filesystem/network and cgroup physical memory checks",
  { skip: !real },
  () => {
    const executor = new GvisorExecutor(image);
    executor.preflight();
    function probe(source: string, directory?: string) {
      const name = "camel-bots-probe-" + randomUUID();
      const temporary = mkdtempSync(join(tmpdir(), "physical-tmp-"));
      const args = sandboxArgs(image, name, directory, undefined, temporary);
      const at = args.length - 1;
      args.splice(at, 0, "--entrypoint=node");
      args.push("--eval", source);
      try {
        return execFileSync("docker", args, {
          env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
          encoding: "utf8",
          timeout: 15000,
          maxBuffer: 12000,
          stdio: ["ignore", "pipe", "ignore"],
        });
      } finally {
        execFileSync(
          "docker",
          ["--host", "unix:///var/run/docker.sock", "rm", "-f", name],
          { stdio: "ignore", timeout: 5000 },
        );
        rmSync(temporary, { recursive: true, force: true });
      }
    }
    const output = probe(
      "const fs=require('fs');for(const p of ['/var/run/docker.sock','/var/lib/camel-bots-runner','/etc/camel-bots/runner.env'])if(fs.existsSync(p))throw Error('host path exposed');if(process.env.DISCORD_TOKEN||process.env.CAMELAI_API_KEY)throw Error('secret exposed');try{fs.writeFileSync('/app/escape','bad');process.exit(2)}catch{};fetch('http://169.254.169.254/latest/meta-data/',{signal:AbortSignal.timeout(1000)}).then(()=>process.exit(3),()=>console.log('isolated'));",
    );
    assert.match(output, /isolated/);
    const temporary = probe(
      "const fs=require('fs');let stopped=false,created=0;try{for(let i=0;i<1025;i++){fs.writeFileSync('/tmp/inode'+i,'');created++}}catch(e){if(e.code!=='ENOSPC')throw e;stopped=true}if(!stopped)throw Error('tmp inode bound not enforced');console.log('tmp-inode-bounded:'+created)",
    );
    assert.match(temporary, /tmp-inode-bounded:/);
    // Probe aggregate byte/inode exhaustion on the actual backing filesystem
    // through runsc's mounted /data. Host setup is a prerequisite, not mocked.
    const quotaDir = mkdtempSync(join(tmpdir(), "quota-probe-"));
    try {
      const capacity = probe(
        "const fs=require('fs'),p='/data',s=fs.statfsSync(p);if(s.bsize*s.blocks>8388608||s.files<=0||s.files>1024)throw Error('unbounded');let stopped=false;try{for(let i=0;i<9;i++)fs.writeFileSync(p+'/b'+i,Buffer.alloc(1048576,1))}catch(e){if(e.code!=='ENOSPC')throw e;stopped=true}if(!stopped)throw Error('byte bound not enforced');for(const f of fs.readdirSync(p))fs.unlinkSync(p+'/'+f);stopped=false;try{for(let i=0;i<1025;i++)fs.writeFileSync(p+'/i'+i,'')}catch(e){if(e.code!=='ENOSPC')throw e;stopped=true}if(!stopped)throw Error('inode bound not enforced');console.log('byte-and-inode-bounded')",
        quotaDir,
      );
      assert.match(capacity, /byte-and-inode-bounded/);
    } finally {
      rmSync(quotaDir, { recursive: true, force: true });
    }

    assert.throws(() =>
      probe(
        "const buffers=[];while(true){const b=Buffer.alloc(16*1024*1024,1);buffers.push(b)}",
      ),
    );
    // A failing process alone is insufficient: inspect cgroup OOM evidence below
    // in the dedicated retention probe before removing its container.
    const name = "camel-bots-oom-" + randomUUID();
    const args = sandboxArgs(image, name);
    args.splice(args.length - 1, 0, "--entrypoint=node");
    args.push(
      "--eval",
      "const a=[];while(true)a.push(Buffer.alloc(16*1024*1024,1))",
    );
    try {
      try {
        execFileSync("docker", args, { timeout: 15000, stdio: "ignore" });
      } catch {}
      const inspected = JSON.parse(
        execFileSync(
          "docker",
          ["--host", "unix:///var/run/docker.sock", "inspect", name],
          { encoding: "utf8" },
        ),
      )[0];
      assert.equal(inspected.HostConfig.Runtime, "runsc");
      assert.equal(inspected.HostConfig.Memory, 128 * 1024 * 1024);
      assert.equal(inspected.HostConfig.MemorySwap, 128 * 1024 * 1024);
      assert.equal(inspected.HostConfig.NanoCpus, 500000000);
      assert.equal(inspected.State.OOMKilled, true);
    } finally {
      execFileSync(
        "docker",
        ["--host", "unix:///var/run/docker.sock", "rm", "-f", name],
        { stdio: "ignore", timeout: 5000 },
      );
    }
  },
);

test("production rehearsal and simulation go through the scoped runner socket without web Docker access", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-control-"));
  const socket = join(dir, "runner.sock");
  const previous = process.env.ALLOW_LOCAL_RUNNER,
    previousMode = process.env.NODE_ENV;
  process.env.ALLOW_LOCAL_RUNNER = "true";
  const hosting = new HostingProvider("live", socket);
  const instance = await createApp({
    dataPath: join(dir, "control.sqlite"),
    fixture: true,
    hosting,
  });
  const b = instance.store.create("local-owner", "Counter");
  let calls = 0;
  const broker = new Broker(
    join(dir, "runner"),
    {
      kind: "test-only",
      image,
      async execute(_a, e) {
        calls++;
        return {
          actions: e.mentioned ? [{ type: "reply", text: "fixture" }] : [],
        };
      },
    },
    [allowance("local-owner", b.id)],
  );
  const server = await listenControl(broker, socket);
  try {
    process.env.NODE_ENV = "production";
    await instance.service.test(b);
    // This transport fixture returns a fixed reply and has no native SQLite.
    // It must no longer earn a passing persistence result merely by replying.
    assert.equal(b.test?.passed, false);
    assert.equal(
      b.test?.cases.find(
        (c) => c.name === "Keeps state across process restarts",
      )?.passed,
      false,
    );
    assert.equal(calls, 5);
    assert.deepEqual(await hosting.simulate(b, event), {
      actions: [{ type: "reply", text: "fixture" }],
    });
    await assert.rejects(execute(starter(), event), /trusted runner rehearsal/);
    await assert.rejects(hosting.test({ ...b, owner: "intruder" }), /rejected/);
    assert.equal(broker.status(b.owner, b.id), null);
  } finally {
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
    if (previous === undefined) delete process.env.ALLOW_LOCAL_RUNNER;
    else process.env.ALLOW_LOCAL_RUNNER = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await broker.close();
    await instance.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy validates migrations on closed current-data copies before activation and retains old release on failure", async () => {
  const f = fixture();
  const make = async (files: ReturnType<typeof starter>): Promise<Version> => {
    const tests = await testFiles(files);
    assert.equal(tests.passed, true);
    return {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      files,
      hash: digest(files),
      artifact: tests.artifact,
      tests,
      runnerImage: image,
    };
  };
  const fingerprint = (path: string) =>
    Object.fromEntries(
      readdirSync(path, { recursive: true, withFileTypes: true })
        .filter((x) => x.isFile())
        .map((x) => {
          const p = join(x.parentPath, x.name);
          return [
            p.slice(path.length),
            hashText(readFileSync(p).toString("base64")),
          ];
        }),
    );
  try {
    const files = starter();
    files["bot.js"] = files["bot.js"].replace(
      "  if (!event.mentioned)",
      "  if(event.text === 'seed duplicate'){storage.sql.exec('INSERT OR IGNORE INTO counter(id,count) VALUES(2,1)');return {actions:[]};}\n  if (!event.mentioned)",
    );
    const good = await make(files);
    await f.broker.deploy("owner-a", bot, good);
    await f.broker.dispatch("owner-a", bot, guild, event);
    await f.broker.dispatch("owner-a", bot, guild, {
      ...event,
      id: "seed",
      text: "seed duplicate",
    });
    const namespace = hashText(JSON.stringify(["owner-a", bot])),
      path = join(f.dir, "tenants", namespace);
    const before = fingerprint(path),
      migrations = JSON.parse(files["migrations.json"]);
    for (const sql of [
      "CREATE UNIQUE INDEX unique_count ON counter(count)",
      "ALTER TABLE counter ADD COLUMN required TEXT NOT NULL",
    ]) {
      // Both migrations pass on an empty database, but fail with actual populated
      // data. The broker must reject before release or migration reservation writes.
      const candidate = await make({
        ...files,
        "bot.js": sql.startsWith("ALTER")
          ? files["bot.js"].replace(
              "counter(id,count) VALUES(1,0)",
              'counter(id,count,required) VALUES(1,0,"known")',
            )
          : files["bot.js"],
        "migrations.json": JSON.stringify([
          ...migrations,
          { version: 2, statements: [sql] },
        ]),
      });
      await assert.rejects(
        f.broker.deploy("owner-a", bot, candidate),
        /Migration validation on current data failed/,
      );
      assert.equal(f.broker.status("owner-a", bot)?.version, good.id);
      assert.deepEqual(fingerprint(path), before);
      assert.deepEqual(readdirSync(join(f.dir, "rehearsals")), []);
      assert.equal(
        (
          f.broker.db.prepare("SELECT count(*) n FROM versions").get() as {
            n: number;
          }
        ).n,
        1,
      );
      assert.equal(
        (
          f.broker.db.prepare("SELECT count(*) n FROM migrations").get() as {
            n: number;
          }
        ).n,
        1,
      );
    }
    assert.match(
      (
        await f.broker.dispatch("owner-a", bot, guild, {
          ...event,
          id: "still-old",
        })
      ).actions[0].text,
      /#2/,
    );
    const upgraded = await make({
      ...files,
      "migrations.json": JSON.stringify([
        ...migrations,
        {
          version: 2,
          statements: ["ALTER TABLE counter ADD COLUMN label TEXT"],
        },
      ]),
    });
    const beforeSuccess = fingerprint(path);
    await f.broker.deploy("owner-a", bot, upgraded);
    assert.deepEqual(fingerprint(path), beforeSuccess);
    assert.deepEqual(readdirSync(join(f.dir, "rehearsals")), []);
    const check = f.broker.db
      .prepare(
        "SELECT artifact,migrations,snapshot FROM migration_checks WHERE version=?",
      )
      .get(upgraded.id) as {
      artifact: string;
      migrations: string;
      snapshot: string;
    };
    assert.equal(check.artifact, upgraded.artifact!.hash);
    assert.deepEqual(
      JSON.parse(check.migrations),
      upgraded.artifact!.migrations,
    );
    assert.match(check.snapshot, /^[a-f0-9]{64}$/);
    assert.match(
      (
        await f.broker.dispatch("owner-a", bot, guild, {
          ...event,
          id: "upgraded",
        })
      ).actions[0].text,
      /#3/,
    );
    await f.broker.deploy("owner-a", bot, good);
    assert.match(
      (
        await f.broker.dispatch("owner-a", bot, guild, {
          ...event,
          id: "rolled-back",
        })
      ).actions[0].text,
      /#4/,
    );
  } finally {
    await f.close();
  }
});
