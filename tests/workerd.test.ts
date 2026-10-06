import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  cpSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  truncateSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { starter } from "../server/domain.ts";
import {
  compileFiles,
  artifactHash,
  hashText,
  verifyArtifact,
} from "../server/engine.ts";
import { execute } from "../server/sandbox.ts";
import { sandboxArgs } from "../runner/gvisor.ts";
import { frame, executeLocal } from "../runner/engine-local.ts";
import {
  checkStorage,
  storageBytes,
  assertBoundedFilesystem,
  requireBoundedFilesystem,
} from "../runner/storage.ts";
import { BotState } from "../runner/state.ts";
import { Broker } from "../runner/broker.ts";
const event = {
  version: 1 as const,
  kind: "discord.message" as const,
  guildId: "1556799757756661770",
  channelId: "general",
  id: "native",
  author: "Miguel",
  text: "hi",
  mentioned: true,
};
const namespace = hashText("native-test-v1");
const source = (code: string) => ({ ...starter(), "bot.js": code });
function directory() {
  return mkdtempSync(join(tmpdir(), "cw-native-"));
}
function fingerprints(path: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(path, { recursive: true, withFileTypes: true })
      .filter((x) => x.isFile())
      .map((x) => {
        const file = join(x.parentPath, x.name);
        return [
          file.slice(path.length),
          hashText(readFileSync(file).toString("base64")),
        ];
      }),
  );
}
test("Worker compiler accepts TypeScript, rejects imported clients, raw Node/filesystem/socket modules and dependencies", async () => {
  const files = starter();
  delete files["bot.js"];
  files["bot.ts"] =
    "export function handle(event: {mentioned:boolean}) {return {actions:[]}}";
  assert.match((await compileFiles(files)).code, /function handle/);
  for (const module of [
    "discord.js",
    "node:fs",
    "node:net",
    "cloudflare:sockets",
    "./entry.mjs",
    "https://discord.com/api",
  ]) {
    await assert.rejects(
      compileFiles(
        source(
          `import x from ${JSON.stringify(module)}; export function handle(){return x}`,
        ),
      ),
      /Source rejected/,
    );
  }
  await assert.rejects(
    compileFiles(
      source(
        'let module = "cloudflare:sockets"; export function handle(){ return import(module); }',
      ),
    ),
    /Source rejected/,
  );
  await assert.rejects(
    compileFiles(source("function handle(){return {actions:[]}}")),
    /Source rejected/,
  );
});
test("artifact boundary verifies code, runtime, compatibility date and migration hashes independently", async () => {
  const artifact = await compileFiles(starter());
  for (const bad of [
    { ...artifact, code: "bad" },
    { ...artifact, runtime: "node" },
    { ...artifact, compatibilityDate: "2025-01-01" },
  ])
    assert.throws(() => verifyArtifact(bad));
  const bad = structuredClone(artifact);
  bad.migrations[0].hash = "a".repeat(64);
  bad.hash = artifactHash(bad);
  assert.throws(() => frame(bad, event), /verification/);
});
test("workerd explicitly denies internet, Discord REST, metadata and loopback egress", async () => {
  for (const url of [
    "https://example.com/",
    "https://discord.com/api/v10/gateway",
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:4310/",
  ]) {
    const result = await execute(
      source(
        `let denied=false; try {await fetch(${JSON.stringify(url)})} catch {denied=true} export function handle(){return {actions:[{type:'reply',text:String(denied)}]}}`,
      ),
      event,
    );
    assert.equal(result.actions[0].text, "true");
  }
});
test("native DO SQLite preserves stable object files across restart and code rollback", async () => {
  const dir = directory();
  try {
    const a = await compileFiles(starter());
    assert.match(
      (await execute(a, event, dir, namespace)).actions[0].text,
      /#1/,
    );
    const paths = Object.keys(fingerprints(dir));
    assert.ok(paths.some((x) => x.endsWith(".sqlite")));
    const b = await compileFiles(starter("Counter", "New {count}"));
    assert.equal(
      (await execute(b, event, dir, namespace)).actions[0].text,
      "New 2",
    );
    assert.match(
      (await execute(a, event, dir, namespace)).actions[0].text,
      /#3/,
    );
    assert.deepEqual(Object.keys(fingerprints(dir)), paths);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("additive migrations are tested on a copy, reject rewritten/destructive versions, preserve original data", async () => {
  const dir = directory(),
    copy = directory();
  try {
    const files = starter();
    await execute(files, event, dir, namespace);
    const before = fingerprints(dir);
    cpSync(dir, copy, { recursive: true });
    const migrations = JSON.parse(files["migrations.json"]);
    files["migrations.json"] = JSON.stringify([
      ...migrations,
      { version: 2, statements: ["ALTER TABLE counter ADD COLUMN label TEXT"] },
    ]);
    assert.match(
      (await execute(files, event, copy, namespace)).actions[0].text,
      /#2/,
    );
    assert.deepEqual(fingerprints(dir), before);
    files["migrations.json"] = JSON.stringify([
      { version: 1, statements: ["CREATE TABLE rewritten(id INTEGER)"] },
    ]);
    await assert.rejects(execute(files, event, copy, namespace));
    for (const statement of [
      "DROP TABLE counter",
      "ALTER TABLE counter DROP COLUMN count",
      "CREATE TABLE x(id); DROP TABLE counter",
      "PRAGMA journal_mode=OFF",
      "CREATE TABLE __camel_migrations(x)",
    ]) {
      await assert.rejects(
        compileFiles({
          ...files,
          "migrations.json": JSON.stringify([
            { version: 1, statements: [statement] },
          ]),
        }),
      );
    }
    await assert.rejects(
      compileFiles({
        ...files,
        "migrations.json": JSON.stringify([
          { version: 2, statements: ["CREATE TABLE x(id INTEGER)"] },
        ]),
      }),
    );
    assert.match(
      (await execute(starter(), event, dir, namespace)).actions[0].text,
      /#2/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(copy, { recursive: true, force: true });
  }
});
test("failed handlers and forged/oversized actions roll back native SQL writes", async () => {
  const dir = directory();
  try {
    await execute(starter(), event, dir, namespace);
    for (const tail of [
      "throw Error('private raw data')",
      "return {actions:[{type:'reply',text:'x',channelId:'other'}]}",
      "return {actions:[{type:'reply',text:'x'.repeat(12001)}]}",
      "while(true){}",
    ]) {
      await assert.rejects(
        execute(
          source(
            `export function handle(event,storage){ storage.sql.exec('UPDATE counter SET count=99');${tail}}`,
          ),
          event,
          dir,
          namespace,
        ),
      );
    }
    assert.match(
      (await execute(starter(), event, dir, namespace)).actions[0].text,
      /#2/,
    );
    await assert.rejects(
      execute(
        source("export async function handle(){return {actions:[]}}"),
        event,
        dir,
        namespace,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("trusted mounts expose only private tenant data and bounded transient storage; no broad Disk binding or Node compatibility", () => {
  const args = sandboxArgs(
    "sha256:" + "a".repeat(64),
    "fixture",
    "/var/lib/camel-bots-runner/tenants/abc",
    namespace,
    "/var/lib/camel-bots-runner/tenants/abc/.runtime-tmp-fixture",
  );
  assert.deepEqual(
    args.filter((arg) => arg.startsWith("type=bind,")),
    [
      "type=bind,src=/var/lib/camel-bots-runner/tenants/abc/.runtime-tmp-fixture,dst=/tmp",
      "type=bind,src=/var/lib/camel-bots-runner/tenants/abc,dst=/data",
    ],
  );
  assert.ok(!args.some((arg) => arg.startsWith("--tmpfs=")));
  const config = readFileSync("runner/workerd/worker.capnp", "utf8");
  assert.match(config, /globalOutbound = "deny-network"/);
  assert.match(config, /enableSql = true/);
  assert.match(config, /localDisk = "data"/);
  assert.match(config, /compatibilityFlags = \[\]/);
  assert.ok(!/bindings[^\n]*disk/.test(config));
});
test("broker enforces a single owner across restart", async () => {
  const dir = directory(),
    image = "sha256:" + "a".repeat(64);
  const broker = new Broker(dir, { kind: "test-only", image, execute }, []);
  try {
    assert.throws(
      () => new Broker(dir, { kind: "test-only", image, execute }, []),
      /EEXIST/,
    );
  } finally {
    await broker.close();
  }
  const restarted = new Broker(dir, { kind: "test-only", image, execute }, []);
  await restarted.close();
  rmSync(dir, { recursive: true, force: true });
});

test("storage quota and symlinks fail closed without touching other files", () => {
  const dir = directory();
  try {
    writeFileSync(join(dir, "oversize"), "");
    truncateSync(join(dir, "oversize"), storageBytes + 1);
    assert.throws(() => checkStorage(dir), /quota/);
    rmSync(join(dir, "oversize"));
    symlinkSync("/etc/passwd", join(dir, "link"));
    assert.throws(() => checkStorage(dir), /Invalid tenant/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("legacy broker data remains intact and uncertain native commits cannot be replayed", async () => {
  const dir = directory();
  const path = join(dir, "broker.sqlite");
  let state = new BotState(path);
  const artifact = await compileFiles(starter());
  try {
    state.db.prepare("UPDATE state SET json=? WHERE id=1").run('{"count":41}');
    let calls = 0;
    await assert.rejects(
      state.event(artifact, event, async () => {
        calls++;
        throw Error("uncertain");
      }),
    );
    state.close();
    state = new BotState(path);
    await assert.rejects(
      state.event(artifact, event, async () => {
        calls++;
        return { actions: [] };
      }),
      /Uncertain/,
    );
    assert.equal(calls, 1);
    await state.event(artifact, { ...event, id: "next" }, async () => ({
      actions: [],
    }));
    assert.equal(
      (
        state.db.prepare("SELECT json FROM state WHERE id=1").get() as {
          json: string;
        }
      ).json,
      '{"count":41}',
    );
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native storage is revoked before async continuations and queued callbacks can write", async () => {
  const attempts = [
    {
      reject: true,
      body: "storage.sql.exec('UPDATE counter SET count=99');await Promise.resolve();try{storage.sql.exec('UPDATE counter SET count=199')}catch{};return {actions:[]}",
      async: true,
    },
    {
      reject: true,
      body: "const exec=storage.sql.exec;Promise.resolve().then(()=>{try{exec('UPDATE counter SET count=199')}catch{}});return {actions:[{type:'reply',text:'bad',channelId:'other'}]}",
    },
    {
      reject: false,
      body: "queueMicrotask(()=>{try{storage.transactionSync(()=>storage.sql.exec('UPDATE counter SET count=199'))}catch{}});return {actions:[]}",
    },
    {
      reject: false,
      body: "Promise.resolve().then(async()=>{await Promise.resolve();try{storage.sql.exec('UPDATE counter SET count=199')}catch{}});return {actions:[]}",
    },
    {
      reject: true,
      body: "const cursor=storage.sql.exec('UPDATE counter SET count=99 RETURNING count');const iterator=cursor[Symbol.iterator]();const raw=cursor.raw();Promise.resolve().then(()=>{for(const read of [()=>cursor.one(),()=>cursor.toArray(),()=>cursor.columnNames,()=>cursor.rowsRead,()=>iterator.next(),()=>raw.next()])try{read();storage.sql.exec('UPDATE counter SET count=199')}catch{}});return {actions:[{type:'reply',text:'bad',guildId:'other'}]}",
    },
  ];
  for (const attempt of attempts) {
    const dir = directory();
    try {
      await execute(starter(), event, dir, namespace);
      const run = execute(
        source(
          `export ${attempt.async ? "async " : ""}function handle(event,storage){${attempt.body}}`,
        ),
        event,
        dir,
        namespace,
      );
      if (attempt.reject) await assert.rejects(run);
      else assert.deepEqual(await run, { actions: [] });
      assert.match(
        (await execute(starter(), event, dir, namespace)).actions[0].text,
        /#2/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
test("tenant global and prototype tampering cannot bypass validation or commit invalid native actions", async () => {
  const modifications = [
    "Object.keys=()=>['type','text'];JSON.stringify=()=>'{\"actions\":[]}';JSON.parse=()=>({actions:[]})",
    "globalThis.Object={keys:()=>['type','text'],getOwnPropertyDescriptor:()=>({value:[]})};globalThis.JSON={stringify:()=>'{\"actions\":[]}'};globalThis.TextEncoder=class{encode(){return []}}",
    "Array.isArray=()=>true;Reflect.ownKeys=()=>['actions'];Object.getPrototypeOf=()=>null",
    "Object.defineProperty(Object.prototype,'toJSON',{value:()=>({actions:[]})})",
    "Array.prototype[Symbol.iterator]=function*(){yield {type:'reply',text:'ok'}}",
  ];
  for (const modification of modifications) {
    const dir = directory();
    try {
      await execute(starter(), event, dir, namespace);
      await assert.rejects(
        execute(
          source(
            `export function handle(event,storage){storage.sql.exec('UPDATE counter SET count=99');${modification};return {actions:[{type:'reply',text:'bad',channelId:'other'}]}}`,
          ),
          event,
          dir,
          namespace,
        ),
      );
      assert.match(
        (await execute(starter(), event, dir, namespace)).actions[0].text,
        /#2/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // Initialization happens before the DO is constructed; private fields and
  // captured Request/Response/validator functions must still work safely.
  const dir = directory();
  try {
    await execute(starter(), event, dir, namespace);
    await assert.rejects(
      execute(
        source(
          "globalThis.Object={freeze:x=>x,keys:()=>[]};globalThis.JSON={parse:()=>({}),stringify:()=>'{\"actions\":[]}'};globalThis.Response=class{};export function handle(event,storage){storage.sql.exec('UPDATE counter SET count=99');return {actions:[{type:'reply',text:'bad',channelId:'other'}]}}",
        ),
        event,
        dir,
        namespace,
      ),
    );
    assert.match(
      (await execute(starter(), event, dir, namespace)).actions[0].text,
      /#2/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("Linux generated writes require kernel-bounded aggregate byte and inode capacity, not an env flag", () => {
  assert.doesNotThrow(() =>
    assertBoundedFilesystem({ bsize: 4096n, blocks: 2048n, files: 1024n }),
  );
  for (const stats of [
    { bsize: 4096n, blocks: 2049n, files: 1024n },
    { bsize: 4096n, blocks: 2048n, files: 1025n },
    { bsize: 4096n, blocks: 2048n, files: 0n },
  ])
    assert.throws(() => assertBoundedFilesystem(stats), /Pre-write/);
  const dir = directory();
  try {
    if (process.platform === "darwin")
      assert.throws(() => requireBoundedFilesystem(dir), /Pre-write/);
    else requireBoundedFilesystem(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "native retained cursor/iterator/SQL/transaction references all reject after revocation and an await",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = directory(),
      assets = directory();
    try {
      cpSync("runner/workerd", assets, { recursive: true });
      writeFileSync(
        join(assets, "entry.mjs"),
        `import {safe as s} from './safe.mjs';import {storageCapability} from './capability.mjs';
export class BotRuntime { #storage;constructor(ctx){this.#storage=ctx.storage;}async fetch(){
 const access=storageCapability(this.#storage),storage=access.capability;
 storage.sql.exec('CREATE TABLE IF NOT EXISTS probe(value INTEGER)');storage.sql.exec('INSERT INTO probe VALUES(1)');
 const cursor=storage.sql.exec('SELECT value FROM probe'),iterator=cursor[Symbol.iterator](),raw=cursor.raw();
 if(cursor.one().value !== 1)throw Error('fixture setup failed');
 const calls=[()=>storage.sql.exec('INSERT INTO probe VALUES(2)'),()=>storage.transactionSync(()=>{}),()=>cursor.one(),()=>cursor.toArray(),()=>cursor.columnNames,()=>cursor.rowsRead,()=>cursor.rowsWritten,()=>iterator.next(),()=>raw.next(),()=>cursor.raw()];
 access.revoke();await Promise.resolve();let rejected=0;
 for(const call of calls){try{call()}catch(e){if(e.message==='Storage capability expired')rejected++;}}
 return Response.json({actions:[{type:'reply',text:String(rejected)}]});}}
export default {fetch(request,env){if(request.url.endsWith('/__ready'))return new Response('\"native-do-v2\"');return env.BOT.get(env.BOT.idFromName('primary-v1')).fetch(request);}}`,
      );
      const result = await executeLocal(
        await compileFiles(starter()),
        event,
        dir,
        namespace,
        "event",
        assets,
      );
      assert.equal(result.actions[0].text, "10");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(assets, { recursive: true, force: true });
    }
  },
);
