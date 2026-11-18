import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";
import { S3ObjectStore } from "../src/storage/object-store.ts";
import { checkPictureId, newPictureId, PICTURE_ID, pictureKey, PictureCleanup, scanPicture } from "../src/api/page-pictures.ts";
import { checkPictureInput, pictureBodyLimit, pictureContentType, pictureType, PICTURE_LIMITS, PICTURE_WORDS } from "../src/runtime/picture.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { PictureScanner } from "../src/runtime/picture-scan.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";
import { nodeListener } from "../src/discord/http.ts";

test("refusals keep the spec's words", () => {
  assert.equal(PICTURE_WORDS.type, "Use a PNG, JPG, WebP or GIF picture.");
  assert.equal(PICTURE_WORDS.pixels, "Use a picture of at most 2048 by 2048 pixels.");
  assert.equal(PICTURE_WORDS.busy, "Lots of uploads right now. Try again in a moment.");
  assert.equal(PICTURE_WORDS.scan, "Couldn't check this picture. Try again in a few minutes.");
  assert.equal(PICTURE_WORDS.refused, "This picture can't be used here.");
});

test("scan defaults closed and keeps the exact refusal words", async () => {
  const bytes = new Uint8Array([255, 216, 255]);
  const scanner = (fetch: typeof globalThis.fetch) => new PictureScanner(new CamelRun({ url: "https://camelrun.example", apiKey: "test", fetch }));
  assert.equal(await new PictureScanner().checkPicture(bytes), "unavailable");
  await assert.rejects(scanPicture(bytes), { status: 503, code: "picture_check_unavailable", message: PICTURE_WORDS.scan });
  assert.deepEqual(await scanPicture(bytes, scanner(async () => Response.json(pictureModeration()))), pictureModeration());
  await assert.rejects(scanPicture(bytes, scanner(async () => Response.json(pictureModeration({ categories: { sexual: true } })))),
    { status: 400, message: PICTURE_WORDS.refused });
  await assert.rejects(scanPicture(bytes, scanner(async () => { throw new Error("scan failed"); })), { status: 503, message: PICTURE_WORDS.scan });
});

test("only the picture upload route and its image content types get 10 MB", () => {
  const path = "/api/servers/123/bots/test/pictures";
  for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif", "image/png; charset=binary"]) {
    assert.equal(pictureContentType(type), true);
    assert.equal(pictureBodyLimit(path + "?preview=true", new Headers({ "content-type": type })), PICTURE_LIMITS.inputBytes);
  }
  for (const type of ["image/svg+xml", "image/avif", "text/plain", "application/octet-stream", "image/pngjunk"]) {
    assert.equal(pictureBodyLimit(path, new Headers({ "content-type": type })), undefined);
  }
  for (const url of [path + "/pic_a", path + "-extra", "/api/bots/test/pages/call"]) {
    assert.equal(pictureBodyLimit(url, new Headers({ "content-type": "image/png" })), undefined);
  }
  assert.throws(() => checkPictureInput(new Uint8Array(PICTURE_LIMITS.inputBytes + 1)), { message: PICTURE_WORDS.input });
  assert.throws(() => checkPictureInput(Buffer.from("<svg/>")), { message: PICTURE_WORDS.type });
  assert.equal(pictureType(Buffer.from("GIF89a")), "image/gif");
  assert.equal(pictureType(Buffer.from("RIFF0000WEBP")), "image/webp");
  assert.equal(pictureType(Buffer.from([255, 216, 255])), "image/jpeg");
});

test("picture ids and object keys separate live and preview scopes", () => {
  const ids = Array.from({ length: 100 }, newPictureId);
  assert.equal(new Set(ids).size, 100);
  assert.ok(ids.every(id => PICTURE_ID.test(id)));
  const row = { id: ids[0], bot_id: "bot", guild_id: "server", format: "jpg" as const, preview: false };
  assert.equal(pictureKey(row), `p/bot/server/${row.id}.jpg`);
  assert.equal(pictureKey({ ...row, preview: true }), `pv/bot/server/${row.id}.jpg`);
});

test("HTTP body overflow returns the route's JSON refusal before dispatch", async () => {
  const request = Object.assign(Readable.from([Buffer.alloc(8)]), { url: "/picture-test", headers: {}, method: "POST" });
  let status = 0, body = "", dispatched = false;
  const response = { writeHead(code: number) { status = code; return this; }, end(text: string) { body = text; } };
  await nodeListener(async () => { dispatched = true; return new Response(); }, { maxBodyBytes: 4,
    bodyTooLarge: () => new Response(JSON.stringify({ error: { code: "picture_input", message: PICTURE_WORDS.input } }), { status: 413, headers: { "content-type": "application/json" } })
  })(request as any, response as any);
  assert.equal(dispatched, false); assert.equal(status, 413);
  assert.deepEqual(JSON.parse(body), { error: { code: "picture_input", message: PICTURE_WORDS.input } });
});

test("invalid picture ids fail before a database read and name the Field", async () => {
  const db = { query: async () => { throw new Error("must not query"); } } as any;
  for (const value of [null, 2, {}, "https://example.test/a.png", "pic_abc", "pic_" + "0".repeat(26)]) {
    await assert.rejects(checkPictureId(db, { bot: "a", guild: "b", preview: false }, value, "banner"),
      { status: 400, code: "field_invalid", field: "banner", message: "Pick a picture again." });
  }
});

test("private S3 GET links last ten minutes and use the bucket's own host", async () => {
  const client = new S3Client({ region: "us-west-2", credentials: { accessKeyId: "test-access", secretAccessKey: "test-secret" } });
  try {
    const store = new S3ObjectStore(client, { bucket: "camel-bots-pictures-test" });
    const url = new URL(await store.signedGet("p/bot/guild/pic_test.jpg", "image/jpeg", 600));
    assert.equal(url.protocol, "https:");
    assert.equal(url.host, "camel-bots-pictures-test.s3.us-west-2.amazonaws.com");
    assert.equal(url.pathname, "/p/bot/guild/pic_test.jpg");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "600");
    assert.match(url.searchParams.get("X-Amz-Credential")!, /\/us-west-2\/s3\/aws4_request$/);
    assert.equal(url.searchParams.get("response-content-type"), "image/jpeg");
    assert.equal(url.searchParams.get("response-content-disposition"), "inline");
    assert.match(url.searchParams.get("X-Amz-Signature")!, /^[a-f0-9]{64}$/);
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
    assert.equal(url.searchParams.get("x-amz-content-sha256") ?? url.searchParams.get("X-Amz-Content-Sha256"), "UNSIGNED-PAYLOAD");
  } finally { client.destroy(); }
});

test("picture cleanup runs at startup and daily, only while its lease is held, and stops on shutdown", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let held = false, rounds = 0, acquires = 0, continueCleanup: (() => boolean) | undefined;
  const claim = { bot: "gc:pictures", epoch: 1 };
  const cleanup = new PictureCleanup({ cleanup: async (_now: Date, holds: () => boolean) => {
    rounds++; continueCleanup = holds;
  } } as any, { acquire: async (key: string) => {
    assert.equal(key, "gc:pictures"); acquires++; return held ? { claim } : {};
  }, holds: () => held } as any);
  t.after(() => cleanup.stop());
  cleanup.start(); await cleanup.run();
  assert.equal(rounds, 0, "a different lease holder keeps this node out");
  held = true;
  t.mock.timers.tick(24 * 3600_000 - 1);
  assert.equal(rounds, 0);
  t.mock.timers.tick(1); await cleanup.run();
  assert.equal(rounds, 1); assert.equal(acquires, 2);
  assert.equal(continueCleanup!(), true);
  held = false;
  assert.equal(continueCleanup!(), false, "lease loss also stops an in-flight collection");
  t.mock.timers.tick(24 * 3600_000); await cleanup.run();
  assert.equal(rounds, 1);
  held = true;
  cleanup.stop();
  assert.equal(continueCleanup!(), false);
  t.mock.timers.tick(24 * 3600_000); await cleanup.run();
  assert.equal(rounds, 1);
  cleanup.start(); await cleanup.run();
  assert.equal(rounds, 2, "a restart collects immediately instead of postponing cleanup a day");
});
