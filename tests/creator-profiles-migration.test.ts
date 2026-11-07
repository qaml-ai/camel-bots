import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { creatorProfile } from "../src/shared/creators.ts";

// Exercise the upgrade with existing production-shaped rows without a network database.
test("creator profile migration backfills canonical claims, keeps the earliest duplicate and marks old videos unchecked", async t => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec("create table users(id text primary key)");
  await db.exec(readFileSync(new URL("../migrations/202611020049_creators.sql", import.meta.url), "utf8"));
  const links = ["https://www.tiktok.com/@Sky", "https://m.youtube.com/@Sky", "youtube.com/channel/UCabc", "https://www.youtube.com/c/Name",
    "https://youtube.com/user/Name", "https://www.instagram.com/Sky/", "http://m.twitter.com/Sky/?tracking=1", "https://EXAMPLE.org/People/Sky/?q=1#bio",
    "https://tiktok.com/@SKY/", "https://instagram.com/reel", "https://x.com/home"];
  for (const [index, url] of links.entries()) {
    const id = String(index);
    await db.query("insert into users values($1)", [id]);
    await db.query(`insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at,applied_at)
      values($1,'pending',$2,$3,'https://youtu.be/old',now(),'2026-11-01'::timestamptz + $4 * interval '1 second')`, [id, `CODE${id}`, url, index]);
  }
  await db.exec("insert into creator_videos(creator,url,url_key) values('0','https://youtu.be/old','youtube.com/watch?v=old')");
  await db.exec(readFileSync(new URL("../migrations/202611022021_creator_profiles.sql", import.meta.url), "utf8"));
  const { rows } = await db.query<{ user_id: string; platform: string; handle: string; url: string; key: string }>("select user_id,platform,handle,url,key from creator_profiles order by user_id::int");
  assert.equal(rows.length, links.length - 1);
  for (const row of rows) {
    if (["9", "10"].includes(row.user_id)) { assert.equal(row.platform, "other"); continue; }
    const { user_id, ...profile } = row;
    assert.deepEqual(profile, creatorProfile("other", links[Number(user_id)]));
  }
  assert.equal(rows.find(row => row.key === "tiktok:sky")?.user_id, "0");
  assert.ok((await db.query<{ video_author: string | null; video_check: string }>("select video_author,video_check from creators")).rows.every(row => row.video_author === null && row.video_check === "unchecked"));
  assert.deepEqual((await db.query("select author,author_check from creator_videos")).rows, [{ author: null, author_check: "unchecked" }]);
  await assert.rejects(db.query("insert into creator_profiles(user_id,platform,handle,url,key) values('8','tiktok','sky','https://www.tiktok.com/@sky','tiktok:sky')"),
    (error: unknown) => (error as { code: string; constraint: string }).code === "23505" && (error as { constraint: string }).constraint === "creator_profiles_key_key");
  await db.query("delete from creators where user_id='0'");
  assert.equal((await db.query("select * from creator_profiles where user_id='0'")).rows.length, 0);
});

test("profile backfill excludes removed accounts, even when they applied before the current claimant", async t => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec("create table users(id text primary key)");
  await db.exec(readFileSync(new URL("../migrations/202611020049_creators.sql", import.meta.url), "utf8"));
  const accounts = [
    { status: "removed", url: "https://tiktok.com/@sky" },
    { status: "pending", url: "https://tiktok.com/@SKY" },
    { status: "removed", url: "https://youtube.com/@gone" },
    { status: "approved", url: "https://x.com/approved" },
    { status: "declined", url: "https://instagram.com/declined" },
  ];
  for (const [index, account] of accounts.entries()) {
    const id = String(index);
    await db.query("insert into users values($1)", [id]);
    await db.query(`insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at,applied_at)
      values($1,$2,$3,$4,'https://youtu.be/old',now(),'2026-11-01'::timestamptz + $5 * interval '1 second')`,
    [id, account.status, `CODE${id}`, account.url, index]);
  }
  await db.exec(readFileSync(new URL("../migrations/202611022021_creator_profiles.sql", import.meta.url), "utf8"));
  assert.deepEqual((await db.query("select user_id,key from creator_profiles order by user_id")).rows, [
    { user_id: "1", key: "tiktok:sky" }, { user_id: "3", key: "x:approved" }, { user_id: "4", key: "instagram:declined" },
  ]);
});

test("profile backfill cleans default ports like creatorProfile and keeps other ports on Other profiles", async t => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec("create table users(id text primary key)");
  await db.exec(readFileSync(new URL("../migrations/202611020049_creators.sql", import.meta.url), "utf8"));
  const links = ["https://www.tiktok.com:443/@Sky", "http://m.tiktok.com:80/@Sunny", "https://youtube.com:443/channel/UCabc",
    "http://www.youtube.com:80/@Sky", "https://EXAMPLE.org:443/People/Sky", "http://EXAMPLE.org:80/People/Sunny",
    "example.org:443/People/Cloud", "https://example.org:8443/Sky", "http://example.org:8080/Sky",
    "https://example.org:80/Sky", "http://example.org:443/Sky"];
  for (const [index, url] of links.entries()) {
    const id = String(index);
    await db.query("insert into users values($1)", [id]);
    await db.query(`insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at)
      values($1,'pending',$2,$3,'https://youtu.be/old',now())`, [id, `CODE${id}`, url]);
  }
  await db.exec(readFileSync(new URL("../migrations/202611022021_creator_profiles.sql", import.meta.url), "utf8"));
  const { rows } = await db.query<{ user_id: string; platform: string; handle: string; url: string; key: string }>(
    "select user_id,platform,handle,url,key from creator_profiles order by user_id::int");
  assert.equal(rows.length, links.length);
  for (const { user_id, ...profile } of rows) assert.deepEqual(profile, creatorProfile("other", links[Number(user_id)]));
  assert.equal(rows[0].key, "tiktok:sky");
});

test("profile and owner writes work against the migrated schema, including rollback on a unique claim race", async t => {
  const { migrate } = await import("../src/db.ts");
  const { Creators } = await import("../src/app/creators.ts");
  const { creatorsReport, compactCreatorsReport } = await import("../src/ops/creators-report.ts");
  const pg = new PGlite(); t.after(() => pg.close());
  let inTransaction = false, hideClaim = false;
  const query = async (sql: string, params?: unknown[]) => {
    if (sql === "begin") inTransaction = true;
    if (sql === "commit" || sql === "rollback") inTransaction = false;
    if (hideClaim && sql.startsWith("select platform,handle,url from creator_profiles")) return { rows: [], rowCount: 0 };
    const result = params ? await pg.query(sql, params) : (await pg.exec(sql)).at(-1)!;
    // pg's rowCount counts a select's rows; PGlite's affectedRows is 0 for one.
    return { rows: result.rows, rowCount: result.rows.length || result.affectedRows };
  };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as import("../src/db.ts").Db;
  await migrate(db);
  for (const id of ["one", "two"]) {
    await db.query("insert into users(id,name) values($1,$1)", [id]);
    await db.query("insert into user_days(owner,day) select $1,current_date - n from generate_series(0,2) n", [id]);
    await db.query("insert into app_bots(bot,owner) values($1,$1)", [id]);
    await db.query("insert into bot_versions(bot,version,script,manifest) values($1,1,'','{}')", [id]);
  }
  let lookup: unknown = { author_url: "https://www.youtube.com/@sky" };
  const service = new Creators({ db, mode: "on", team: [], credits: { applyAllowances: async () => {} }, fetch: async () => {
    assert.equal(inTransaction, false, "oEmbed happens before any row lock");
    if (lookup instanceof Error) throw lookup;
    return Response.json(lookup);
  } });
  const input = { profiles: [{ platform: "youtube" as const, handle: "sky" }, { platform: "tiktok" as const, handle: "sky" }],
    videoUrl: "https://youtu.be/app", code: "SKY", disclosure: true };
  const applied = await service.apply("one", input);
  assert.deepEqual(applied.profiles.map(p => p.platform), ["youtube", "tiktok"]);
  assert.equal(applied.socialUrl, "https://www.youtube.com/@sky");
  assert.deepEqual((await creatorsReport(db, [])).pending[0].profiles, applied.profiles);
  assert.equal((await creatorsReport(db, [])).pending[0].video_check, "lookup");
  await assert.rejects(service.apply("one", { ...input, profiles: [...input.profiles, { platform: "x", handle: "sky" }, { platform: "instagram", handle: "sky" }] }), { code: "bad_profiles" });
  const deduped = await service.apply("one", { ...input, profiles: [...input.profiles, { platform: "other", handle: "youtube.com/@SKY" }] });
  assert.deepEqual(deduped.profiles, applied.profiles);
  hideClaim = true;
  await assert.rejects(service.apply("two", { ...input, code: "OTHER" }), { code: "profile_taken" });
  hideClaim = false;
  assert.equal((await db.query("select * from creators where user_id='two'")).rowCount, 0, "claim failure rolls back the application");
  await service.decline("one", { author: "Team" });
  await service.apply("one", input);
  const approved = await service.approve("one", { author: "Team" });
  assert.equal(approved.videos[0].author, "sky"); assert.equal(approved.videos[0].authorCheck, "lookup");
  await assert.rejects(service.addVideo("one", "https://tiktok.com/@other/video/1"), { code: "video_new_profile" });
  lookup = { author_url: "https://www.youtube.com/@other" };
  await assert.rejects(service.addVideo("one", "https://youtu.be/other"), { code: "video_new_profile" });
  const added = await service.addVideo("one", "https://tiktok.com/@sky/video/2");
  assert.equal(added.videos[0].authorCheck, "link");
  const report = await creatorsReport(db, []);
  assert.deepEqual(report.creators[0].profiles, applied.profiles.map(p => ({ ...p, waiting: false })));
  assert.equal(report.recent_videos[0].author, "sky"); assert.equal(report.recent_videos[0].author_check, "link");
  assert.equal(compactCreatorsReport(report).creators[0].profiles, "youtube @sky, tiktok @sky");
  assert.equal(compactCreatorsReport(report).recent_videos[0].owner, "by @sky (link)");
  await service.approveVideo("one", { video: added.videos[0].id, author: "Team" });
  for (const [index, result] of [new Error("offline"), { author_url: "https://youtube.com/channel/UCabc" }, null].entries()) {
    lookup = result;
    const status = await service.addVideo("one", `https://youtu.be/unchecked-${index}`);
    assert.equal(status.videos[0].author, null); assert.equal(status.videos[0].authorCheck, "unchecked");
    await service.approveVideo("one", { video: status.videos[0].id, author: "Team" });
  }
  lookup = { author_unique_id: "sky" };
  const short = await service.addVideo("one", "https://vm.tiktok.com/short");
  assert.equal(short.videos[0].author, "sky"); assert.equal(short.videos[0].authorCheck, "lookup");
  lookup = { author_unique_id: "other" };
  await assert.rejects(service.addVideo("one", "https://vt.tiktok.com/mismatch"), { code: "video_waiting" });
  await service.approveVideo("one", { video: short.videos[0].id, author: "Team" });
  await assert.rejects(service.addVideo("one", "https://vt.tiktok.com/mismatch"), { code: "video_new_profile" });
  const timeout = new Creators({ ...service.options, fetch: async () => new Promise<Response>(() => {}) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const work = timeout.addVideo("one", "https://youtu.be/timeout");
  t.mock.timers.tick(4_000); t.mock.timers.reset();
  assert.equal((await work).videos[0].authorCheck, "unchecked");
  await service.remove("one", { author: "Team" });
  assert.deepEqual((await service.status("one")).profiles, []);
  await service.apply("two", { ...input, videoUrl: "https://example.org/new", code: "OTHER" });
  await service.withdraw("two");
  assert.equal((await db.query("select * from creator_profiles")).rowCount, 0);
});

test("video review migration backfills only non-rejected videos and leaves new submissions waiting", async t => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec("create table users(id text primary key)");
  await db.exec(readFileSync(new URL("../migrations/202611020049_creators.sql", import.meta.url), "utf8"));
  await db.exec(`insert into users values('one');
    insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at)
      values('one','approved','ONE','https://example.org','https://example.org/video',now());
    insert into creator_videos(creator,url,url_key,added_at,rejected_at) values
      ('one','https://example.org/approved','approved','2026-11-01T00:00:00Z',null),
      ('one','https://example.org/rejected','rejected','2026-11-02T00:00:00Z','2026-11-03T00:00:00Z');`);
  await db.exec(readFileSync(new URL("../migrations/202611051835_creator_video_review.sql", import.meta.url), "utf8"));
  const { rows } = await db.query("select url_key,approved_at,approved_by,note from creator_videos order by id");
  assert.deepEqual(rows, [
    { url_key: "approved", approved_at: new Date("2026-11-01T00:00:00Z"), approved_by: null, note: null },
    { url_key: "rejected", approved_at: null, approved_by: null, note: null },
  ]);
  await db.exec("insert into creator_videos(creator,url,url_key) values('one','https://example.org/new','new')");
  assert.deepEqual((await db.query("select url_key from creator_videos where approved_at is null and rejected_at is null")).rows, [{ url_key: "new" }]);
  assert.deepEqual((await db.query("select decision_note from creators")).rows, [{ decision_note: null }]);
});
