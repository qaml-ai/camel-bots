import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createApi } from "../src/api/api.ts";
import { ApiError } from "../src/api/http.ts";
import { PagePictures, PICTURE_QUOTAS } from "../src/api/page-pictures.ts";
import { readPictureUpload, refuseLargePicture } from "../src/api/picture-upload.ts";
import { nodeListener } from "../src/discord/http.ts";
import { attachPictures } from "../src/discord/pictures.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { PictureError, PICTURE_WORDS } from "../src/runtime/picture.ts";
import { MemoryObjectStore } from "../src/storage/object-store.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";

const scope = { bot: "pictures", guild: "100000000000000001", preview: false }, user = "uploader";
const bytes = new Uint8Array([255, 216, 255, 217]);

function fixture(options: { attempts?: number; minuteAttempts?: number; count?: number; bytes?: number; redrawError?: PictureError;
  moderate?: () => Promise<unknown> } = {}) {
  const calls: string[] = [], objects = new MemoryObjectStore();
  let attempts = options.attempts ?? 0;
  let minuteAttempts = options.minuteAttempts ?? attempts;
  const query = async (sql: string) => {
    calls.push(sql);
    if (sql.includes("insert into page_picture_attempts")) { attempts++; minuteAttempts++; }
    if (sql.includes("from page_picture_attempts")) return { rows: [{ hour: attempts, minute: minuteAttempts }] };
    if (sql.includes("as bytes")) return { rows: [{ count: options.count ?? 0, bytes: options.bytes ?? 0, name: "Welcome Bot" }] };
    return { rows: [] };
  };
  const pictures = new PagePictures({ db: { query, connect: async () => ({ query, release() {} }) } as any,
    objects, host: "pictures.example", sign: async () => { throw new Error("must not sign refused uploads"); },
    redraw: async () => { calls.push("redraw"); if (options.redrawError) throw options.redrawError;
      return { bytes, width: 1, height: 1, format: "jpg" }; },
    camelRun: options.moderate ? { moderateImage: options.moderate } as any : undefined, scanTimeoutMs: 1,
  });
  return { pictures, calls, objects, attempts: () => attempts };
}

test("attempt commits before the body/type check or redraw, including refused uploads", async t => {
  t.mock.method(console, "log", () => {});
  for (const reason of ["type", "input", "corrupt", "pixels", "output", "busy", "worker"] as const) {
    const w = fixture({ redrawError: new PictureError(reason) });
    await assert.rejects(w.pictures.upload(scope, user, async () => {
      assert.ok(w.calls.includes("commit"), "attempt must survive a refusal");
      if (reason === "type" || reason === "input") throw new PictureError(reason);
      return bytes;
    }, async () => {}), { message: PICTURE_WORDS[reason], status: reason === "busy" || reason === "worker" ? 503 : reason === "input" ? 413 : 400 });
    assert.equal(w.attempts(), 1);
    assert.equal(w.objects.objects.size, 0);
  }
  const full = fixture({ attempts: 30 });
  await assert.rejects(full.pictures.upload(scope, user, async () => assert.fail("must not read or decode after 30 attempts"), async () => {}),
    { code: "pictures_hour_limit", message: "You've uploaded a lot of pictures. Try again in an hour.", retryAfter: 3600 });
  assert.equal(full.attempts(), 30);
  assert.ok(takeLimitHits().some(hit => hit.limit === "pictures_person_hour" && hit.value === 30));
});

test("five attempts pass the minute check; the sixth is refused before reading the body", async t => {
  t.mock.method(console, "log", () => {});
  takeLimitHits();
  const w = fixture();
  for (let i = 0; i < 5; i++) {
    await assert.rejects(w.pictures.upload(scope, user, Buffer.from("not a picture"), async () => {}), { code: "picture_type" });
  }
  await assert.rejects(w.pictures.upload(scope, user, async () => assert.fail("must not read the sixth body"), async () => {}),
    { status: 429, code: "pictures_minute_limit", message: "You've uploaded a lot of pictures. Try again in a minute.", retryAfter: 60 });
  assert.equal(w.attempts(), 5);
  assert.ok(takeLimitHits().some(hit => hit.limit === "pictures_person_minute" && hit.owner === user && hit.value === 5));
  const older = fixture({ attempts: 29, minuteAttempts: 0 });
  await assert.rejects(older.pictures.upload(scope, user, Buffer.from("not a picture"), async () => {}), { code: "picture_type" });
  await assert.rejects(older.pictures.upload(scope, user, bytes, async () => {}), { code: "pictures_hour_limit" });
  assert.equal(older.attempts(), 30, "older attempts still use the hourly allowance");
});

test("the upload route logs refusals only after sign-in, including signed-in callers without rights", async t => {
  const lines: any[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(JSON.parse(line)));
  let signedIn = false;
  for (const off of [true, false]) {
    const api = createApi({ publicUrl: "https://example.test", bots: { setPageAuthorizer() {} },
      auth: { session: async () => signedIn ? { id: "session", user: { id: user, name: user, avatarUrl: null } } : null },
      pagePictures: off ? undefined : { upload() { assert.fail("must not reach upload"); } },
      guildAccess: { pictureAccess: async () => { throw new ApiError(403, "not_a_manager", "Only a manager can upload pictures."); } },
    } as any);
    const post = () => api(new Request(`https://example.test/api/servers/${scope.guild}/bots/${scope.bot}/pictures`,
      { method: "POST", headers: { "x-requested-with": "fetch", "content-type": "image/jpeg" }, body: bytes }));
    signedIn = false; lines.length = 0;
    for (let i = 0; i < 3; i++) assert.equal((await post())!.status, 401);
    assert.deepEqual(lines, [], "anonymous refusals write no picture log line");
    signedIn = true;
    assert.equal((await post())!.status, off ? 503 : 403);
    assert.deepEqual(lines, [{ type: "picture_refused", ...scope, user, reason: off ? "pictures_off" : "not_a_manager" }]);
  }
});

test("count and bytes quotas have their own exact words", async t => {
  t.mock.method(console, "log", () => {});
  for (const [counts, words, limit] of [
    [{ count: 50 }, "This server has 50 pictures for Welcome Bot. Remove one first.", "pictures_server_count"],
    [{ bytes: PICTURE_QUOTAS.bytes + 1 }, "This server's pictures for Welcome Bot use 100 MB. Remove one first.", "pictures_server_bytes"],
  ] as const) {
    const w = fixture(counts);
    await assert.rejects(w.pictures.upload(scope, user, bytes, async () => {}), { code: "pictures_server_limit", message: words });
    assert.ok(!w.calls.includes("redraw")); assert.equal(w.attempts(), 1);
    assert.ok(takeLimitHits().some(hit => hit.limit === limit));
  }
});

test("every processing refusal logs scope and reason, including repeated failures and scan details", async t => {
  const lines: any[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(JSON.parse(line)));
  const keepAlive = setInterval(() => {}, 1000);
  try {
    for (const reason of ["type", "input", "corrupt", "pixels", "output", "busy", "worker", "corrupt"] as const) {
      const w = fixture({ redrawError: new PictureError(reason) });
      await assert.rejects(w.pictures.upload(scope, user, bytes, async () => {}));
    }
    for (const moderate of [async () => pictureModeration({ id: "moderation-test", category_scores: { sexual: 0.25 } }),
      async () => { throw new Error("https://private.example/picture-bytes"); },
      () => new Promise<never>(() => {})]) {
      const w = fixture({ moderate });
      await assert.rejects(w.pictures.upload(scope, user, bytes, async () => {}));
      assert.equal(w.attempts(), 1);
    }
  } finally { clearInterval(keepAlive); }
  const refusals = lines.filter(line => line.type === "picture_refused");
  assert.deepEqual(refusals.map(line => line.reason), ["picture_type", "picture_input", "picture_corrupt", "picture_pixels",
    "picture_output", "picture_busy", "picture_worker", "picture_corrupt", "picture_refused", "picture_check_unavailable", "picture_scan_timeout"]);
  for (const line of refusals) assert.deepEqual({ bot: line.bot, user: line.user, guild: line.guild, preview: line.preview }, { ...scope, user });
  assert.deepEqual(refusals.slice(-3).map(line => [line.moderation_id, line.moderation_sexual]), [["moderation-test", 0.25], [null, null], [null, null]]);
  assert.doesNotMatch(JSON.stringify(lines), /https:|private\.example|picture-bytes/);
});

test("HTTP overflow keeps the authenticated upload path, charges the attempt and logs the size refusal", async t => {
  const lines: any[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(JSON.parse(line)));
  const w = fixture();
  const handler = async (request: Request) => {
    assert.equal(request.method, "POST"); assert.equal(request.headers.get("cookie"), "session=test");
    try { await w.pictures.upload(scope, user, () => readPictureUpload(request), async () => {}); }
    catch (error: any) { return Response.json({ code: error.code }, { status: error.status }); }
    assert.fail("oversized uploads cannot succeed");
  };
  const request = Object.assign(Readable.from([Buffer.alloc(8)]), {
    url: `/api/servers/${scope.guild}/bots/pictures/pictures`, headers: { "content-type": "image/jpeg", cookie: "session=test" }, method: "POST",
  });
  let status = 0, body = "";
  const response = { writeHead(code: number) { status = code; return this; }, end(text: string) { body = text; } };
  await nodeListener(handler, { maxBodyBytes: 4, bodyTooLarge: (url, headers, method) => refuseLargePicture(handler, url, headers, method) })(request as any, response as any);
  assert.equal(status, 413); assert.deepEqual(JSON.parse(body), { code: "picture_input" });
  assert.equal(w.attempts(), 1); assert.ok(!w.calls.includes("redraw"));
  assert.equal(lines.filter(line => line.type === "picture_refused" && line.reason === "picture_input").length, 1);
});

test("S3 AccessDenied behaves as missing on a post, while other storage failures still surface", async () => {
  const row = { id: "pic_" + "a".repeat(26), bot_id: scope.bot, guild_id: scope.guild, preview: false, format: "jpg" };
  let failure = Object.assign(new Error("missing"), { name: "AccessDenied" });
  const pictures = new PagePictures({ db: { query: async () => ({ rows: [row] }) } as any,
    objects: { get: async () => { throw failure; } } as any, host: "pictures.example",
    sign: async () => "", redraw: async () => { throw new Error("unused"); } });
  assert.equal(await pictures.read(scope, row.id), null);
  const warnings: string[] = [];
  const result = await attachPictures({ embeds: [{ image: { url: row.id } }] }, pictures, scope, line => warnings.push(line));
  assert.deepEqual(result, { embeds: [], content: "A picture was removed." });
  assert.deepEqual(warnings, ["A picture was removed."]);
  failure = Object.assign(new Error("unavailable"), { name: "ServiceUnavailable" });
  await assert.rejects(pictures.read(scope, row.id), { name: "ServiceUnavailable" });
});
