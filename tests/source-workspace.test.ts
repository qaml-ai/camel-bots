import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../server/store.ts";
import { Builder } from "../server/builder.ts";
import type { Agents, AgentConfig } from "@camelai/run";
import {
  SourceWorkspace,
  type SourceRuntime,
} from "../server/source-workspace.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { digest, starter } from "../server/domain.ts";
import { compileFiles, hashText } from "../server/engine.ts";
import { execute } from "../server/sandbox.ts";
import { createApp } from "../server/app.ts";
const event = {
  version: 1 as const,
  kind: "discord.message" as const,
  guildId: "1556799757756661770",
  channelId: "general",
  id: "source-test",
  author: "Synthetic",
  text: "hi",
  mentioned: true,
};
function setup(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "source-integration-")),
    store = new Store(join(root, "control.sqlite")),
    objects = new LocalObjectStore(join(root, "objects")),
    runtime = new LocalSourceRuntime(store),
    source = new SourceWorkspace(store, objects, runtime);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    objects,
    runtime,
    source,
    bot: store.create("owner", "Synthetic"),
  };
}
test("opt-in source migration preserves legacy source/history and native DO data; reference survives source changes", async (t) => {
  const { root, store, source, runtime, bot } = setup(t),
    original = structuredClone(bot.files),
    originalHash = digest(original),
    native = join(root, "native");
  mkdirSync(native, { mode: 0o700 });
  assert.match(
    (await execute(original, event, native, hashText("separate-runtime")))
      .actions[0].text,
    /#1/,
  );
  await source.migrate(bot);
  assert.equal(digest(bot.files), originalHash);
  const backup = store.db
    .prepare("SELECT files,hash FROM source_migrations WHERE bot=?")
    .get(bot.id) as { files: string; hash: string };
  assert.equal(backup.hash, originalHash);
  assert.deepEqual(JSON.parse(backup.files), original);
  const first = structuredClone(bot.sourceRelease!);
  await runtime
    .volume(bot.workspace!.volumeId)
    .write("project/bot.js", original["bot.js"].replace("Hey", "Changed"));
  assert.deepEqual((await source.resolve(first)).files, original);
  assert.match(
    (
      await execute(
        original,
        { ...event, id: "second" },
        native,
        hashText("separate-runtime"),
      )
    ).actions[0].text,
    /#2/,
  );
  await source.capture(bot, "new-content");
  assert.notEqual(bot.sourceRelease!.packageHash, first.packageHash);
  assert.deepEqual((await source.resolve(first)).files, original);
  assert(
    !Object.keys(bot.sourceRelease!).some((k) => /volume|fork|url/i.test(k)),
  );
});
test("nested TS/JSON imports bundle only authorized in-memory source; external/builtin/escaping imports never resolve", async () => {
  const files = {
    ...starter(),
    "bot.js": `import {greet} from './src/nested/greet.ts';export function handle(){return {actions:[{type:'reply',text:greet}]}}`,
    "src/nested/greet.ts": `import data from '../message.json';export const greet: string = data.text;`,
    "src/message.json": JSON.stringify({ text: "Private project" }),
  };
  assert.equal(
    (await execute(files, event)).actions[0].text,
    "Private project",
  );
  for (const name of [
    "node:fs",
    "cloudflare:sockets",
    "discord.js",
    "https://example.com/x.js",
    "../../server/app.ts",
    "/etc/passwd",
    "./src/missing.ts",
  ])
    await assert.rejects(
      compileFiles({
        ...files,
        "bot.js": `import x from ${JSON.stringify(name)};export function handle(){return x}`,
      }),
      /Source rejected/,
    );
  await assert.rejects(
    compileFiles({
      ...files,
      "bot.js":
        "export async function handle(){return import('./src/nested/greet.ts')}",
    }),
    /Source rejected/,
  );
});
test("server selects snapshot, forks after source mutation, excludes sibling/binary data from executable projection, and authorizes small references", async (t) => {
  const { store, source, runtime, bot } = setup(t);
  await source.migrate(bot);
  await source.bindAgent(bot, "agent-one", "local-fixture");
  const identity = {
    tenant: "local-fixture",
    agent: "agent-one",
    subject: "owner",
    user: "owner",
  };
  const original = bot.files["bot.js"],
    base = runtime.volume(bot.workspace!.volumeId);
  await base.write("project/assets/icon.bin", new Uint8Array([0, 255, 1, 2]), {
    contentType: "application/octet-stream",
  });
  await base.write("sibling/private.txt", "EXCLUDED", {
    contentType: "text/plain",
  });
  const originalVolume = runtime.volume.bind(runtime);
  let changed = false;
  runtime.volume = (id) => {
    const volume = originalVolume(id);
    if (id !== bot.workspace!.volumeId) return volume;
    return {
      ...volume,
      snapshot: async (o) => {
        const snap = await volume.snapshot(o);
        if (!changed) {
          changed = true;
          await volume.write(
            "project/bot.js",
            original.replace("Hey", "Later"),
          );
        }
        return snap;
      },
    };
  };
  const ref = await source.prepareTool(bot, "prepare-one", identity);
  assert(Buffer.byteLength(JSON.stringify(ref)) < 400);
  assert.deepEqual(Object.keys(ref).sort(), [
    "expectedManifestHash",
    "projectId",
    "snapshotId",
  ]);
  for (const edit of [
    { tenant: "other" },
    { agent: "other" },
    { subject: "other" },
    { user: "other" },
    { actor: "other" },
  ])
    await assert.rejects(
      source.importTool(bot, ref, "bad", { ...identity, ...edit }),
      /access denied/,
    );
  await assert.rejects(
    source.importTool(bot, { ...ref, projectId: "other" }, "bad", identity),
    /not authorized/,
  );
  await assert.rejects(
    source.importTool(bot, { ...ref, snapshotId: "made-up" }, "bad", identity),
    /not authorized/,
  );
  const receipt = await source.importTool(bot, ref, "import-one", identity);
  assert.equal(receipt.fileCount, 5);
  assert.equal(bot.files["bot.js"], original);
  const resolved = await source.resolve(bot.sourceRelease!);
  const parsed = JSON.parse(resolved.pkg.bytes.toString());
  assert(!resolved.pkg.bytes.includes(Buffer.from("EXCLUDED")));
  assert.equal(
    parsed.manifest.files.find(
      (x: { path: string }) => x.path === "assets/icon.bin",
    ).size,
    4,
  );
  assert(!Object.hasOwn(bot.files, "assets/icon.bin"));
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM source_exports WHERE bot=?")
      .get(bot.id)!.n,
    2,
  );
});
test("unknown volume/snapshot/fork creation never retries creates after restart", async (t) => {
  for (const stage of ["volume", "snapshot", "fork"]) {
    const { store, objects, runtime, bot } = setup(t);
    let calls = 0;
    const broken: SourceRuntime = {
      kind: "local",
      me: () => runtime.me(),
      createVolume: async () => {
        if (stage === "volume") {
          calls++;
          await runtime.createVolume();
          throw Error("unknown response");
        }
        return runtime.createVolume();
      },
      volume: (id) => {
        const v = runtime.volume(id);
        return {
          ...v,
          snapshot: async (o) => {
            if (stage === "snapshot") {
              calls++;
              await v.snapshot(o);
              throw Error("unknown response");
            }
            return v.snapshot(o);
          },
          fork: async (o) => {
            if (stage === "fork") {
              calls++;
              await v.fork(o);
              throw Error("unknown response");
            }
            return v.fork(o);
          },
        };
      },
    };
    const first = new SourceWorkspace(store, objects, broken);
    await assert.rejects(first.migrate(bot), /unknown response/);
    const after = store.get(bot.id, bot.owner),
      restarted = new SourceWorkspace(store, objects, broken);
    await assert.rejects(restarted.migrate(after), /uncertain/);
    assert.equal(calls, 1);
    assert.equal(after.workspace!.status, "uncertain");
    assert.deepEqual(after.files, starter("Synthetic"));
  }
});
test("corrupt immutable package/blob and incompatible project files reject without activation; stale source revisions reject", async (t) => {
  const { root, source, runtime, bot } = setup(t);
  await source.migrate(bot);
  const version = bot.sourceVersions!["bot.js"],
    volume = runtime.volume(bot.workspace!.volumeId);
  await volume.write(
    "project/bot.js",
    bot.files["bot.js"] + "\n// other writer",
    { version },
  );
  await assert.rejects(
    source.saveFile(
      bot,
      "bot.js",
      bot.files["bot.js"] + "\n// stale editor",
      version,
    ),
    /Source changed/,
  );
  await volume.write("project/package.json", "{}", {
    contentType: "application/json",
  });
  const previous = structuredClone(bot.sourceRelease);
  await assert.rejects(
    source.capture(bot, "dependencies-rejected"),
    /Unsupported project file/,
  );
  assert.deepEqual(bot.sourceRelease, previous);
  writeFileSync(
    join(root, "objects", "packages", previous!.packageHash),
    "corrupt",
  );
  await assert.rejects(source.resolve(previous!), /corrupt/);
});
test("owner/CSRF source endpoints, versioned edits, fresh-package publish, rollback and restart use immutable deployment interface", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "source-product-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let instance = await createApp({
    dataPath: join(root, "control.sqlite"),
    fixture: true,
  });
  const login = await instance.app.inject({
      method: "POST",
      url: "/api/login",
      headers: { origin: "http://127.0.0.1:4310" },
      payload: {},
    }),
    cookie = login.headers["set-cookie"]!.toString().split(";")[0];
  const headers = {
    cookie,
    origin: "http://127.0.0.1:4310",
    "x-csrf-token": login.json().csrf,
  };
  const bot = (
    await instance.app.inject({
      method: "POST",
      url: "/api/bots",
      headers,
      payload: { name: "Synthetic" },
    })
  ).json();
  const post = (
    action: string,
    payload: Record<string, unknown> = {},
    key = randomUUID(),
  ) =>
    instance.app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/${action}`,
      headers: { ...headers, "idempotency-key": key },
      payload,
    });
  try {
    assert.equal((await post("source-workspace", {})).statusCode, 400);
    let response = await post("source-workspace", {
      acknowledgeSourceCopy: true,
    });
    assert.equal(response.statusCode, 200, response.body);
    let current = response.json();
    assert.equal(
      (await post("files", { files: current.files })).statusCode,
      400,
    );
    response = await post("source-file", {
      path: "src/greeting.ts",
      text: "export const greeting:string='Package hello';",
      version: 0,
    });
    assert.equal(response.statusCode, 200, response.body);
    current = response.json();
    response = await post("source-file", {
      path: "bot.js",
      text: "import {greeting} from './src/greeting.ts';export function handle(event){return {actions:event.mentioned?[{type:'reply',text:greeting}]:[]}}",
      version: current.sourceVersions["bot.js"],
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((await post("publish")).statusCode, 400);
    assert.equal((await post("test")).json().test.passed, true);
    response = await post("publish");
    assert.equal(response.statusCode, 200, response.body);
    current = response.json();
    const release = current.versions[0];
    assert.equal(release.sourceRelease.sourceHash, release.hash);
    assert.equal(
      release.tests.sourceRelease.packageHash,
      release.sourceRelease.packageHash,
    );
    assert.equal(
      (await post("simulate", event)).json().actions[0].text,
      "Package hello",
    );
    const stored = instance.store.get(bot.id, "local-owner");
    await instance.service
      .source!.runtime.volume(stored.workspace!.volumeId)
      .write("project/assets/new.bin", new Uint8Array([1, 2, 3]), {
        contentType: "application/octet-stream",
      });
    assert.equal((await post("publish")).statusCode, 400);
    assert.equal(
      instance.store.get(bot.id, "local-owner").deployment!.version,
      release.id,
    );
    assert.equal(instance.store.get(bot.id, "local-owner").versions.length, 1);
    assert.equal((await post("test")).json().test.passed, true);
    response = await post("publish");
    assert.equal(response.statusCode, 200, response.body);
    const assetRelease = response.json().versions[1];
    assert.equal(response.json().versions.length, 2);
    assert.equal(assetRelease.hash, release.hash);
    assert.notEqual(assetRelease.id, release.id);
    assert.notEqual(
      assetRelease.sourceRelease.packageHash,
      release.sourceRelease.packageHash,
    );
    assert.equal(response.json().deployment.version, assetRelease.id);
    response = await post("publish");
    assert.equal(response.json().versions.length, 2);
    assert.equal(response.json().deployment.version, assetRelease.id);
    const other = instance.store.create("other", "Other");
    assert.equal(
      (
        await instance.app.inject({
          url: `/api/bots/${other.id}/source`,
          headers,
        })
      ).statusCode,
      404,
    );
    response = await instance.app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/source-file`,
      headers: {
        cookie,
        origin: headers.origin,
        "idempotency-key": randomUUID(),
      },
      payload: { path: "bot.js", text: "bad", version: 1 },
    });
    assert.equal(response.statusCode, 403);
    assert.equal((await post("stop")).json().deployment.state, "stopped");
    await instance.app.close();
    instance = await createApp({
      dataPath: join(root, "control.sqlite"),
      fixture: true,
    });
    response = await post("publish", {
      version: release.id,
      acknowledgeData: true,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(
      response.json().versions[0].sourceRelease.packageHash,
      release.sourceRelease.packageHash,
    );
    assert.equal(
      instance.store.db
        .prepare("SELECT count(*) n FROM source_migrations")
        .get()!.n,
      1,
    );
  } finally {
    await instance.app.close();
  }
});

test("pre-integration single-file native-do-v2 release compiles to the exact same artifact for existing rollback", async () => {
  const legacy = JSON.parse(
    readFileSync(
      new URL("./file-fixtures/legacy-v2-artifact.json", import.meta.url),
      "utf8",
    ),
  );
  const legacySource = JSON.parse(
    readFileSync(
      new URL("./file-fixtures/legacy-v2-source.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(await compileFiles(legacySource), legacy);
});

test("main builder has one file authority: inline callbacks disable builtins; workspace tools mount only source, never export fork", async (t) => {
  const { store, source, bot } = setup(t);
  let config: AgentConfig | undefined;
  let actualMounts: NonNullable<AgentConfig["mounts"]> = [
    {
      volumeId: "stale-export-fork",
      path: "/workspace/export",
      mode: "rw",
    },
  ];
  const mountChanges: NonNullable<AgentConfig["mounts"]>[] = [];
  let mountFailure = false;
  let runs = 0;
  const agents = {
    runtime: {
      me: async () => ({ tenant: "local-fixture" }),
      mounts: async () => structuredClone(actualMounts),
      setMounts: async (
        _id: string,
        mounts: NonNullable<AgentConfig["mounts"]>,
      ) => {
        mountChanges.push(structuredClone(mounts));
        if (!mountFailure) actualMounts = structuredClone(mounts);
        return structuredClone(actualMounts);
      },
    },
    upsert: async (_key: string, input: AgentConfig) => {
      config = input;
      return {
        id: "synthetic-agent",
        run: async () => {
          runs++;
          assert.deepEqual(actualMounts, input.mounts);
          return { status: "completed", text: "Synthetic configuration test" };
        },
        abort: async () => {},
        close: async () => {},
      };
    },
    close: async () => {},
  } as unknown as Agents;
  const originalKey = process.env.CAMELAI_API_KEY;
  process.env.CAMELAI_API_KEY = "LOCAL_FIXTURE_ONLY";
  try {
    const builder = new Builder(
      store,
      "camelrun",
      undefined,
      source,
      () => agents,
    );
    await builder.chat(bot, "Configuration only", "inline-one");
    assert.equal(config!.fileTools, false);
    assert.deepEqual(config!.mounts, []);
    assert.deepEqual(actualMounts, []);
    assert.deepEqual(Object.keys(config!.tools!).sort(), [
      "read_files",
      "test_bot",
      "write_files",
    ]);
    await source.migrate(bot);
    await builder.chat(bot, "Configuration only", "workspace-one");
    assert.equal(config!.fileTools, true);
    assert.deepEqual(config!.mounts, [
      {
        volumeId: bot.workspace!.volumeId,
        path: "/workspace/project",
        subpath: "project",
        mode: "rw",
      },
    ]);
    assert.deepEqual(Object.keys(config!.tools!).sort(), [
      "import_project",
      "prepare_project",
      "test_bot",
    ]);
    assert.match(config!.instructions!, /platform manages Discord tokens/);
    assert.match(config!.instructions!, /private unmounted export fork/);
    assert.match(
      config!.instructions!,
      /Source import is packaging, not activation/,
    );
    assert.match(
      config!.instructions!,
      /Mention replies do not require slash-command registration/,
    );
    const forks = store.db
      .prepare("SELECT json FROM source_exports WHERE bot=?")
      .all(bot.id) as { json: string }[];
    assert(
      forks.every(
        (r) => JSON.parse(r.json).forkId !== config!.mounts![0].volumeId,
      ),
    );
    assert.equal(mountChanges.length, 2);
    await builder.chat(bot, "Same mounts", "workspace-two");
    assert.equal(
      mountChanges.length,
      2,
      "verified mounts are not needlessly replaced",
    );
    const previousRuns = runs;
    actualMounts = [
      { volumeId: "unexpected-fork", path: "/workspace/project", mode: "rw" },
    ];
    mountFailure = true;
    await assert.rejects(
      builder.chat(bot, "Deny mismatched mounts", "workspace-denied"),
      /mounts could not be verified/,
    );
    assert.equal(
      runs,
      previousRuns,
      "no model run after failed mount reconciliation",
    );
    await builder.close();
  } finally {
    if (originalKey === undefined) delete process.env.CAMELAI_API_KEY;
    else process.env.CAMELAI_API_KEY = originalKey;
  }
});

test("camelRun provider errors and unsafe failure codes do not expose provider metadata to the product", async (t) => {
  const { store, bot } = setup(t);
  const previousKey = process.env.CAMELAI_API_KEY;
  process.env.CAMELAI_API_KEY = "LOCAL_FIXTURE_ONLY";
  try {
    for (const failure of ["upsert", "run", "code", "close"] as const) {
      const metadata = "SENSITIVE_SYNTHETIC_PROVIDER_DATA";
      const agents = {
        runtime: { mounts: async () => [], setMounts: async () => [] },
        upsert: async () => {
          if (failure === "upsert") throw Error(metadata);
          return {
            id: "synthetic-provider-agent",
            run: async () => {
              if (failure === "run") throw Error(metadata);
              return failure === "code"
                ? { status: "failed", error: { code: "unsafe/" + metadata } }
                : { status: "completed", text: "Synthetic response" };
            },
            abort: async () => {},
            close: async () => {
              if (failure === "close") throw Error(metadata);
            },
          };
        },
        close: async () => {},
      } as unknown as Agents;
      const builder = new Builder(
        store,
        "camelrun",
        undefined,
        undefined,
        () => agents,
      );
      await assert.rejects(
        builder.chat(bot, "Synthetic request", "metadata-" + failure),
        (error: Error) => {
          assert(!error.message.includes(metadata));
          assert.match(
            error.message,
            /^(Builder provider (configuration|run) failed|Builder stopped: failed|Builder connection cleanup failed)$/,
          );
          return true;
        },
      );
      await builder.close();
    }
  } finally {
    if (previousKey === undefined) delete process.env.CAMELAI_API_KEY;
    else process.env.CAMELAI_API_KEY = previousKey;
  }
});

test("recorded migration recovery commits the same fork after publisher failure without new resources or source writes; audited reservations retain replay fences", async (t) => {
  const { store, objects, runtime, bot } = setup(t);
  let failed = true;
  const source = new SourceWorkspace(
    store,
    {
      get: async (key) => {
        if (failed) throw Error("publisher failed");
        return objects.get(key);
      },
      putIfAbsent: (key, bytes) => objects.putIfAbsent(key, bytes),
    },
    runtime,
  );
  await assert.rejects(source.migrate(bot), /publisher failed/);
  assert.equal(store.get(bot.id, bot.owner).workspace!.status, "uncertain");
  const journal = store.db
    .prepare("SELECT json FROM source_exports WHERE bot=?")
    .get(bot.id) as { json: string };
  const volumeId = bot.workspace!.volumeId;
  const count = () => [
    store.db.prepare("SELECT count(*) n FROM local_source_volumes").get(),
    store.db.prepare("SELECT count(*) n FROM local_source_snapshots").get(),
  ];
  const before = count();
  for (const key of ["blocked-a", "blocked-b", "blocked-c"])
    store.db
      .prepare(
        "INSERT INTO model_reservations VALUES('synthetic-launch',?,?,?,?,25)",
      )
      .run(bot.owner, bot.id, key, "2026-10-07");
  await runtime
    .volume(volumeId)
    .write("project/README.md", "Working source edit must survive");
  failed = false;
  await source.reconcileMigration(bot);
  assert.equal(bot.workspace!.status, "ready");
  assert.equal(bot.workspace!.volumeId, volumeId);
  assert.deepEqual(count(), before);
  assert.equal(
    (
      store.db
        .prepare("SELECT json FROM source_exports WHERE bot=?")
        .get(bot.id) as { json: string }
    ).json,
    journal.json,
  );
  assert.equal(
    (await runtime.volume(volumeId).read("project/README.md")).data.toString(),
    "Working source edit must survive",
  );
  assert.equal(
    (
      store.db.prepare("SELECT count(*) n FROM model_reservations").get() as {
        n: number;
      }
    ).n,
    3,
  );
  assert.equal(
    (
      store.db
        .prepare("SELECT count(*) n FROM model_reservation_refunds")
        .get() as { n: number }
    ).n,
    3,
  );
  assert.deepEqual((await source.resolve(bot.sourceRelease!)).files, bot.files);
  await source.reconcileMigration(bot);
  assert.deepEqual(count(), before);
});
test("source migration recovery fails closed on missing creation IDs, foreign tenant, changed fork or archived project", async (t) => {
  const { store, objects, runtime, bot } = setup(t);
  const broken = new SourceWorkspace(
    store,
    {
      get: async () => {
        throw Error("unavailable");
      },
      putIfAbsent: (k, b) => objects.putIfAbsent(k, b),
    },
    runtime,
  );
  await assert.rejects(broken.migrate(bot));
  const source = new SourceWorkspace(store, objects, runtime);
  const selected = JSON.parse(
    (
      store.db
        .prepare("SELECT json FROM source_exports WHERE bot=?")
        .get(bot.id) as { json: string }
    ).json,
  );
  const foreign = new SourceWorkspace(store, objects, {
    ...runtime,
    kind: "local",
    me: async () => ({ tenant: "foreign" }),
    createVolume: () => runtime.createVolume(),
    volume: (id) => runtime.volume(id),
  });
  await assert.rejects(foreign.reconcileMigration(bot), /tenant mismatch/);
  store.db
    .prepare("UPDATE source_exports SET json=? WHERE bot=?")
    .run(JSON.stringify({ ...selected, forkId: undefined }), bot.id);
  await assert.rejects(
    source.reconcileMigration(bot),
    /cannot be safely resumed/,
  );
  store.db
    .prepare("UPDATE source_exports SET json=? WHERE bot=?")
    .run(JSON.stringify(selected), bot.id);
  await runtime
    .volume(selected.forkId)
    .write("project/README.md", "tampered fork");
  await assert.rejects(source.reconcileMigration(bot), /manifest changed/);
  assert.equal(store.get(bot.id, bot.owner).workspace!.status, "uncertain");
  bot.messages.push({
    role: "user",
    text: "inference may have started",
    at: new Date().toISOString(),
  });
  store.save(bot);
  store.db
    .prepare(
      "INSERT INTO model_reservations VALUES('synthetic-launch',?,?,?,?,25)",
    )
    .run(bot.owner, bot.id, "possible-inference", "2026-10-07");
  store.refundUnstartedSourceBuilds(bot);
  assert.equal(
    (
      store.db
        .prepare("SELECT count(*) n FROM model_reservation_refunds")
        .get() as { n: number }
    ).n,
    0,
  );
  store.db
    .prepare("INSERT INTO bot_deletions VALUES(?,?,?)")
    .run(bot.id, bot.owner, "{}");
  await assert.rejects(source.reconcileMigration(bot));
});
