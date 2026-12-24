// Test-channel files (src/app/preview-files.ts): who may fetch them, and what a person's bots may keep.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PreviewFiles } from "../src/app/preview-files.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { testDatabase } from "./storage-helpers.ts";

const PUBLIC = "https://bots.test";
const { pool } = await testDatabase();
const db = pool();
await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo'), ('cy', 'Cy')");
await db.query("insert into app_bots (bot, owner) values ('dice', 'ana'), ('cards', 'ana'), ('bos', 'bo')");
// Cy edits Ana's dice (a shared bot's collaborator).
await db.query("insert into bot_shares (bot) values ('dice')");
await db.query("insert into bot_collaborators (bot, person) values ('dice', 'cy')");

const files = (limits: ConstructorParameters<typeof PreviewFiles>[0]["limits"] = {}) =>
  new PreviewFiles({ db, objects: new MemoryObjectStore(), publicUrl: PUBLIC, secret: "a-session-secret-of-at-least-32-characters", limits });
const png = { name: "cat.png", contentType: "image/png", data: new Uint8Array([137, 80, 78, 71]) };
const serve = (store: PreviewFiles, url: string, viewer: string | null, now?: number) => {
  const parsed = new URL(url);
  return store.serve(parsed.pathname.slice("/preview-files/".length), parsed.searchParams, async () => viewer, now);
};

test("a signed link works for anyone for an hour; after it, and without one, only the bot's owner and editors", async () => {
  const store = files();
  const file = await store.put("dice", 1, png);
  assert.match(file.url, /^https:\/\/bots\.test\/preview-files\/pf_[0-9a-f]{32}\?ex=\d+&hm=[\w-]{43}$/);
  assert.equal(store.localGet(new URL(file.url.replace(PUBLIC, PUBLIC + ".evil"))), undefined);
  assert.equal(store.localGet(new URL("/other", PUBLIC)), undefined);
  assert.equal((await store.localGet(new URL(file.url + "x")))?.status, 404);
  assert.equal((await store.localGet(new URL(store.url(file.id, 0))))?.status, 403);
  // By the link alone it downloads (its type kept, for the bot and camelRun), and no other site may embed it.
  const signed = await serve(store, file.url, null);
  assert.deepEqual([signed.status, signed.headers.get("content-type"), signed.headers.get("content-disposition"), signed.headers.get("cross-origin-resource-policy"), [...new Uint8Array(await signed.arrayBuffer())]],
    [200, "image/png", "attachment; filename*=UTF-8''cat.png", "same-site", [137, 80, 78, 71]]);
  // The owner's browser shows it, by the signed link or without one.
  assert.equal((await serve(store, file.url, "ana")).headers.get("content-disposition"), "inline; filename*=UTF-8''cat.png");
  assert.equal((await serve(store, file.url, "bo")).headers.get("content-disposition"), "attachment; filename*=UTF-8''cat.png");

  const plain = `${PUBLIC}/preview-files/${file.id}`;
  assert.equal((await serve(store, plain, null)).status, 404);
  assert.equal((await serve(store, plain, "bo")).status, 404);
  const owner = await serve(store, plain, "ana");
  assert.deepEqual([owner.status, owner.headers.get("content-disposition")], [200, "inline; filename*=UTF-8''cat.png"]);
  assert.equal((await serve(store, plain, "cy")).status, 200);

  // Past its hour: expired for the public, still shown in the owner's test channel.
  const later = Date.now() + 3601_000;
  const expired = await serve(store, file.url, null, later);
  assert.deepEqual([expired.status, expired.headers.get("cache-control")], [403, "no-store"]);
  assert.equal((await serve(store, file.url, "ana", later)).status, 200);
  assert.equal((await serve(store, file.url, "bo", later)).status, 403);

  // A signature changed, or one made for another file, signs nothing.
  const other = await store.put("dice", 1, png);
  const forged = new URL(file.url);
  forged.searchParams.set("hm", new URL(other.url).searchParams.get("hm")!);
  assert.equal((await serve(store, forged.toString(), null)).status, 404);
  forged.searchParams.set("ex", String(Number(forged.searchParams.get("ex")) + 3600));
  assert.equal((await serve(store, forged.toString(), null)).status, 404);
  // Another node's key (another SESSION_SECRET) doesn't sign ours.
  const elsewhere = new PreviewFiles({ db, objects: new MemoryObjectStore(), publicUrl: PUBLIC, secret: "another-session-secret-of-32-characters!" });
  assert.equal((await serve(store, elsewhere.url(file.id), null)).status, 404);
  assert.equal((await serve(store, `${PUBLIC}/preview-files/pf_${"0".repeat(32)}?ex=1&hm=x`, "ana")).status, 404);

  // Past its week, not yet swept: never served, attached or read again, by a fresh link or the owner.
  await db.query("update preview_files set created_at = now() - interval '8 days' where id = $1", [file.id]);
  assert.equal((await serve(store, store.url(file.id), null)).status, 404);
  assert.equal((await serve(store, plain, "ana")).status, 404);
  assert.deepEqual((await store.find("dice", 1, [file.id, other.id])).map(found => found.id), [other.id]);
  assert.equal(await store.read(file.id), null);
  assert.equal(await store.sweep(), 1);
});

test("nothing shows as a page on our origin", async () => {
  const store = files();
  const page = await store.put("dice", 1, { name: "x.html", contentType: "text/html", data: new TextEncoder().encode("<script>alert(1)</script>") });
  const served = await serve(store, page.url, null);
  assert.deepEqual(
    [served.headers.get("content-type"), served.headers.get("content-disposition"), served.headers.get("x-content-type-options"), served.headers.get("content-security-policy")?.includes("sandbox")],
    ["application/octet-stream", "attachment; filename*=UTF-8''x.html", "nosniff", true]);
});

test("old links are signed again; other links stay as they are", () => {
  const store = files();
  const id = `pf_${"a".repeat(32)}`;
  assert.match(store.fresh(`${PUBLIC}/preview-files/${id}`), new RegExp(`^${PUBLIC}/preview-files/${id}\\?ex=\\d+&hm=`));
  assert.match(store.fresh(`${PUBLIC}/preview-files/${id}?ex=1&hm=old`), new RegExp(`^${PUBLIC}/preview-files/${id}\\?ex=(?!1&)\\d+&hm=(?!old)`));
  for (const url of [`https://elsewhere.test/preview-files/${id}`, `${PUBLIC}.evil/preview-files/${id}`, "https://cdn.discordapp.com/attachments/1/2/cat.png", "not a url"]) assert.equal(store.fresh(url), url);
});

test("a person's bots keep so many bytes and files together, and take so many new files a minute", async () => {
  // The earlier tests' files are Ana's too.
  for (const bot of ["dice", "cards", "bos"]) await files().drop(bot);
  const kept = files({ keptBytes: 10 });
  await kept.put("dice", 1, { name: "a.bin", data: new Uint8Array(6) });
  // Ana's other bot shares her room; Bo's bots have their own.
  await assert.rejects(kept.put("cards", 1, { name: "b.bin", data: new Uint8Array(6) }), { status: 429, code: "files_full" });
  await kept.put("bos", 1, { name: "c.bin", data: new Uint8Array(6) });
  // A reset of dice's test data clears its files, and the room with them.
  await kept.drop("dice");
  await kept.put("cards", 1, { name: "b.bin", data: new Uint8Array(6) });
  await kept.drop("cards");
  await kept.drop("bos");

  const counted = files({ keptFiles: 2 });
  await counted.put("dice", 1, png);
  await counted.put("cards", 1, png);
  await assert.rejects(counted.put("dice", 1, png), { status: 429, code: "files_full", message: /2 files a person/ });
  await counted.drop("dice");
  await counted.drop("cards");

  const quick = files({ perMinute: 2 });
  // The count is a minute's (ClientLimit): start early enough in one that the three puts share it.
  if (Date.now() % 60_000 > 50_000) await new Promise(resolve => setTimeout(resolve, 60_000 - (Date.now() % 60_000) + 100));
  await quick.put("dice", 1, png);
  await quick.put("cards", 1, png);
  await assert.rejects(quick.put("dice", 1, png), (error: { status: number; code: string; retryAfter: number }) => error.status === 429 && error.code === "rate_limited" && error.retryAfter > 0);
  await quick.put("bos", 1, png);
  await quick.drop("dice");
  await quick.drop("cards");
  await quick.drop("bos");
});
