import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDatabase } from "./storage-helpers.ts";
import { transaction } from "../src/db.ts";
import { Feeds } from "../src/app/feeds.ts";
import { FEED_LIMITS, parseFeed, feedUrl } from "../src/app/feed-parser.ts";
import { Outbound } from "../src/app/outbound.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";

const db = (await testDatabase()).pool();
const url = "https://example.com/feed.xml";
const rss = (...ids: string[]) => `<rss version="2.0"><channel>${ids.map(id => `<item><guid>${id}</guid><title>${id}</title><link>https://example.com/${id}</link><description><![CDATA[<b>Hello</b> world]]></description></item>`).join("")}</channel></rss>`;
class Origin extends Outbound {
  calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  status = 200;
  body = rss("old");
  headers: Record<string, string> = { etag: '"v1"', "last-modified": "Wed, 28 Oct 2026 00:00:00 GMT" };
  /** Answers by URL, before the default answer: a redirect, say. */
  routes = new Map<string, { status: number; headers: Record<string, string> }>();
  override async fetchBytes(_bot: string, url: string, init: { headers?: Record<string, string> } = {}) {
    this.calls.push({ url, headers: init.headers });
    const route = this.routes.get(url);
    if (route) return { ...route, body: Buffer.alloc(0) };
    return { status: this.status, headers: this.headers, body: Buffer.from(this.body) };
  }
}
let origin: Origin, feeds: Feeds;
async function bot(id: string, owner = "owner") {
  await db.query("insert into users(id,name) values($1,$1) on conflict do nothing", [owner]);
  await db.query("insert into discord_bots(bot,name) values($1,$1)", [id]);
  await db.query("insert into app_bots(bot,owner) values($1,$2)", [id, owner]);
}
const due = () => db.query("update feeds set next_at=now()-interval '1 second'");
const events = async () => (await db.query("select events->0 as event from event_inbox order by key")).rows.map(r => r.event);
beforeEach(async () => {
  await db.query("delete from event_inbox; delete from feeds; delete from feed_reads; delete from app_bots; delete from discord_bots; delete from users");
  origin = new Origin(); feeds = new Feeds(db, origin); await bot("a");
});

test("RSS, Atom namespaces, YouTube media, safe missing links and bounded text", () => {
  const item = parseFeed(rss("01"), url)[0]!;
  assert.equal(item.id, "01"); assert.equal(item.summary, "Hello world");
  const atom = `<a:feed xmlns:a="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/"><a:entry><a:id>yt:video:123</a:id><a:title>Upload &amp; news</a:title><a:link rel="self" href="ignore"/><a:link rel="alternate" href="https://youtube.com/watch?v=123"/><a:author><a:name>Creator</a:name></a:author><a:published>2026-10-28T12:00:00Z</a:published><media:group><media:description>${"x".repeat(5000)}</media:description><media:thumbnail url="https://img.youtube.com/123.jpg"/></media:group></a:entry></a:feed>`;
  const video = parseFeed(atom, url)[0]!;
  assert.equal(video.title, "Upload & news"); assert.equal(video.author, "Creator");
  assert.equal(video.published, "2026-10-28T12:00:00.000Z"); assert.equal(video.summary.length, 4000);
  assert.equal(video.image, "https://img.youtube.com/123.jpg"); assert.equal(video.link, "https://youtube.com/watch?v=123");
  assert.equal(parseFeed("<rss><channel><item><title>No link</title></item></channel></rss>", url)[0]!.link, "");
});

test("dated items are sorted before the output cap, including oldest-first feeds", () => {
  const xml = `<rss><channel>${Array.from({length: 60}, (_, n) => `<item><guid>${n}</guid><pubDate>${new Date(1700000000000+n*86400_000).toISOString()}</pubDate></item>`).join("")}</channel></rss>`;
  const items = parseFeed(xml, url);
  assert.equal(items.length, 50); assert.equal(items[0]!.id, "59"); assert.equal(items.at(-1)!.id, "10");
});

test("rejects HTML, invalid XML, DTDs, oversized XML and credential URLs", () => {
  for (const xml of ["<html>blocked</html>", "<rss><channel></rss>", '<!DOCTYPE rss [<!ENTITY x "x">]><rss/>', "x".repeat(FEED_LIMITS.bytes + 1)]) assert.throws(() => parseFeed(xml, url));
  for (const u of ["http://example.com/rss", "https://user:pass@example.com/rss", "not-url"]) assert.throws(() => feedUrl(u));
  assert.equal(feedUrl(url + "#fragment"), url);
  assert.equal(BotManifestSchema.safeParse({ feeds: [{ url: "bad" }] }).success, false);
  assert.equal(BotManifestSchema.safeParse({ feeds: [{ url: "http://example.com" }] }).success, false);
  assert.deepEqual(parseFeed("<rss><channel/></rss>", url), []);
  assert.deepEqual(parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"/>', url), []);
  assert.equal(BotManifestSchema.safeParse({ feeds: [{ url }, { url: url + "#duplicate" }] }).success, false);
});

test("shared polling seeds each subscriber, dedupes IDs and inserts durable events atomically", async () => {
  await feeds.watch("a", url, "news"); await feeds.tick();
  assert.equal(origin.calls.length, 1); assert.equal((await events()).length, 0);
  await bot("b"); await feeds.watch("b", url);
  origin.body = rss("new", "old"); await feeds.tick();
  assert.deepEqual((await events()).map(e => [e.bot, e.item.id, e.feed.name]), [["a", "new", "news"]]);
  origin.body = rss("next", "new", "old"); await due(); await feeds.tick();
  const delivered = await events(); assert.equal(delivered.length, 3);
  assert.equal(delivered.filter(e => e.item.id === "next").length, 2);
  await due(); await feeds.tick(); assert.equal((await events()).length, 3);
  assert.equal(origin.calls[1]!.headers!["if-none-match"], '"v1"');
  assert.equal(origin.calls[1]!.headers!["if-modified-since"], "Wed, 28 Oct 2026 00:00:00 GMT");
});

test("304 seeds a new subscriber from cached items; failed seed waits for success", async () => {
  await feeds.watch("a", url); origin.status = 403; await feeds.tick();
  assert.equal((await db.query("select seeded from bot_feeds")).rows[0].seeded, false);
  await due(); origin.status = 200; await feeds.tick();
  await bot("b"); await feeds.watch("b", url); origin.status = 304; await feeds.tick();
  assert.equal((await db.query("select count(*)::int n from bot_feeds where seeded")).rows[0].n, 2);
  assert.equal((await events()).length, 0);
  assert.equal((await db.query("select polls,failed_polls,failures from feeds")).rows[0].failed_polls, "1");
});

test("parallel pollers fetch a URL once, while paused bots skip new items", async () => {
  await feeds.watch("a", url);
  await Promise.all([feeds.tick(), new Feeds(db, origin).tick()]); assert.equal(origin.calls.length, 1);
  await db.query("update app_bots set paused=true where bot='a'"); origin.body = rss("new", "old"); await due(); await feeds.tick();
  await db.query("update app_bots set paused=false where bot='a'"); await due(); await feeds.tick();
  assert.equal((await events()).length, 0);
});

test("reads share cache and respect owner rate limits and error backoff", async () => {
  await bot("b"); assert.equal((await feeds.read("a", url))[0]!.id, "old");
  await feeds.read("b", url); assert.equal(origin.calls.length, 1);
  for (let n=0;n<28;n++) await feeds.read("a", url);
  await assert.rejects(feeds.read("b", url), /30 per owner/);
  await db.query("delete from feed_reads; update feeds set fetched_at=null"); origin.status=403;
  await assert.rejects(feeds.read("a", url), /HTTP 403/);
  await assert.rejects(feeds.read("a", url), /retried later/);
  assert.equal(origin.calls.length, 2);
});

test("manifest sync preserves baseline, removes only manifest entries; dynamic and owner caps are atomic", async () => {
  await feeds.watch("a", url); await feeds.tick();
  await transaction(db, sql => feeds.sync("a", { feeds: [{ url, name: "manifest" }] }, sql));
  assert.equal((await db.query("select seeded from bot_feeds")).rows[0].seeded, true);
  await assert.rejects(feeds.unwatch("a", url), /manifest/);
  await feeds.watch("a", "https://example.com/dynamic");
  await transaction(db, sql => feeds.sync("a", {}, sql));
  assert.deepEqual(await feeds.list("a"), [{ url: "https://example.com/dynamic" }]);
  for (let n=0;n<19;n++) await feeds.watch("a", `https://example.com/${n}`);
  await assert.rejects(feeds.watch("a", "https://example.com/overflow"), /20 per bot/);
  assert.equal((await feeds.list("a")).length, 20);
});

test("preview watch/unwatch refuse clearly and cannot change live subscriptions", async () => {
  const host = feeds.host("a", true);
  await assert.rejects(host.watch(url), /not changed in preview/);
  await assert.rejects(host.unwatch(url), /not changed in preview/);
  assert.deepEqual(await host.list(), []);
});

test("real outbound policy refuses private and mixed DNS destinations before connecting", async () => {
  for (const addresses of [[{ address: "127.0.0.1", family: 4 }], [{ address: "8.8.8.8", family: 4 }, { address: "169.254.169.254", family: 4 }]]) {
    const safe = new Feeds(db, new Outbound({ resolve: async () => addresses }));
    await assert.rejects(safe.read("a", "https://private.example/rss"), /private|reserved/);
    await db.query("delete from feeds; delete from feed_reads");
  }
});

test("owner and global caps hold across bots and concurrent admissions", async () => {
  for (let b=0;b<5;b++) {
    const id = `limit${b}`; await bot(id);
    for (let n=0;n<20;n++) await feeds.watch(id, `https://example.com/${b}/${n}`);
  }
  await assert.rejects(feeds.watch("a", url), /100 per owner/);
  await bot("other", "other-owner"); await feeds.watch("other", url);
  await feeds.unwatch("other", url);
  await db.query("insert into feeds(url) select 'https://global.example/'||n from generate_series(1,4899) n");
  await assert.rejects(feeds.watch("other", "https://new.example/feed"), /platform feed limit/);
  await db.query("delete from feeds where url like 'https://global.example/%'");
  await Promise.all(Array.from({length: 25}, (_, n) => feeds.watch("other", `https://race.example/${n}`).then(() => true, () => false)));
  assert.equal((await feeds.list("other")).length, 20);
});

test("failed inbox write rolls back seen IDs, so a retry cannot lose items", async () => {
  await feeds.watch("a", url); await feeds.tick();
  origin.body = rss("new", "old"); await due();
  await db.query(`create function fail_feed_event() returns trigger language plpgsql as $$ begin raise exception 'test unavailable inbox'; end $$;
    create trigger fail_feed_event before insert on event_inbox for each row execute function fail_feed_event()`);
  await feeds.tick();
  assert.equal((await events()).length, 0);
  await db.query("drop trigger fail_feed_event on event_inbox; drop function fail_feed_event()");
  // Its lease runs out; the next poll finds the item still new.
  await due(); await feeds.tick(); assert.equal((await events())[0].item.id, "new");
});

test("seen IDs, stale caches and quota windows have bounded retention", async () => {
  await feeds.watch("a", url); await feeds.tick();
  const staleSeen = Object.fromEntries(Array.from({ length: 1100 }, (_, n) => [`key${n}`, n < 100 ? Date.now()-31*86400_000 : Date.now()-n]));
  await db.query("update feeds set seen=$1,next_at=now()", [JSON.stringify(staleSeen)]); await feeds.tick();
  const row = (await db.query("select seen,next_at from feeds")).rows[0];
  assert.equal(Object.keys(row.seen).length, 1000); assert.equal(row.seen.key1, undefined);
  const delay = row.next_at.getTime()-Date.now(); assert.ok(delay > 290_000 && delay <= 900_000);
  await db.query("insert into feeds(url,touched_at) values('https://orphan.example/',now()-interval '2 days')");
  await db.query("insert into feed_reads(owner,window_at) values('owner',now()-interval '2 days')");
  await feeds.tick(); assert.equal((await db.query("select count(*)::int n from feeds")).rows[0].n, 1);
  assert.equal((await db.query("select count(*)::int n from feed_reads")).rows[0].n, 0);
  await db.query("delete from discord_bots where bot='a'");
  assert.deepEqual(await feeds.list("a"), []);
});

test("preview reads never seed subscriptions or queue live events", async () => {
  await feeds.watch("a", url); await feeds.tick();
  origin.body = rss("latest", "old");
  await db.query("update feeds set fetched_at=now()-interval '10 minutes'");
  assert.equal((await feeds.host("a", true).read(url))[0]!.id, "latest");
  assert.equal((await events()).length, 0);
  await due(); await feeds.tick();
  assert.equal((await events())[0].item.id, "latest");
});

test("YouTube's channel feed: video ID, title, channel, upload time, description and thumbnail", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <link rel="self" href="http://www.youtube.com/feeds/videos.xml?channel_id=UCxyz"/>
 <id>yt:channel:xyz</id><yt:channelId>xyz</yt:channelId><title>Some Channel</title>
 <link rel="alternate" href="https://www.youtube.com/channel/UCxyz"/>
 <author><name>Some Channel</name><uri>https://www.youtube.com/channel/UCxyz</uri></author>
 <published>2019-01-01T00:00:00+00:00</published>
 <entry>
  <id>yt:video:abc123</id><yt:videoId>abc123</yt:videoId><yt:channelId>UCxyz</yt:channelId>
  <title>Patch 1.2 &amp; more</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=abc123"/>
  <author><name>Some Channel</name><uri>https://www.youtube.com/channel/UCxyz</uri></author>
  <published>2026-10-28T15:00:07+00:00</published><updated>2026-10-28T16:00:00+00:00</updated>
  <media:group>
   <media:title>Patch 1.2 &amp; more</media:title>
   <media:content url="https://www.youtube.com/v/abc123?version=3" type="application/x-shockwave-flash" width="640" height="390"/>
   <media:thumbnail url="https://i2.ytimg.com/vi/abc123/hqdefault.jpg" width="480" height="360"/>
   <media:description>Line one
Line two</media:description>
   <media:community><media:starRating count="10" average="5.00" min="1" max="5"/><media:statistics views="100"/></media:community>
  </media:group>
 </entry>
</feed>`;
  assert.deepEqual(parseFeed(xml, "https://www.youtube.com/feeds/videos.xml?channel_id=UCxyz"), [{
    id: "yt:video:abc123", title: "Patch 1.2 & more", link: "https://www.youtube.com/watch?v=abc123", published: "2026-10-28T15:00:07.000Z",
    author: "Some Channel", summary: "Line one\nLine two", image: "https://i2.ytimg.com/vi/abc123/hqdefault.jpg",
  }]);
});

test("HTML summaries become text, and RSS items with an atom:link keep their own link", () => {
  const xml = `<rss xmlns:atom="http://www.w3.org/2005/Atom"><channel><item><guid isPermaLink="false">g1</guid><link>https://example.com/post</link>
    <atom:link rel="related" href="https://example.com/other"/><description>&lt;p&gt;Fish &amp;amp; chips&lt;/p&gt;&lt;p&gt;&amp;#8212; tonight&lt;/p&gt;</description></item></channel></rss>`;
  const [item] = parseFeed(xml, url);
  assert.equal(item!.id, "g1"); assert.equal(item!.link, "https://example.com/post");
  assert.equal(item!.summary, "Fish & chips\n\u2014 tonight");
});

test("deeply nested or prototype-named XML fails cleanly", () => {
  assert.throws(() => parseFeed(`<rss><channel><item><title>${"<a>".repeat(5000)}x${"</a>".repeat(5000)}</title></item></channel></rss>`, url));
  assert.throws(() => parseFeed("<rss><channel><item><__proto__><polluted>yes</polluted></__proto__></item></channel></rss>", url));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("redirects are followed up to three hops, each HTTPS and checked like the first", async () => {
  origin.routes.set(url, { status: 301, headers: { location: "/moved.xml" } });
  assert.equal((await feeds.read("a", url))[0]!.id, "old");
  assert.deepEqual(origin.calls.map(call => call.url), [url, "https://example.com/moved.xml"]);
  // To plain http, or to a private address once resolved, is a failure.
  await db.query("delete from feeds; delete from feed_reads");
  origin.routes.set(url, { status: 302, headers: { location: "http://example.com/feed.xml" } });
  await assert.rejects(feeds.read("a", url), /HTTPS/);
  const resolve = async (host: string) => [{ address: host === "inside.example" ? "10.0.0.5" : "93.184.215.14", family: 4 }];
  class Redirecting extends Outbound {
    override async fetchBytes(bot: string, target: string, init: { headers?: Record<string, string>; maxBytes?: number } = {}) {
      if (target === url) return { status: 302, headers: { location: "https://inside.example/feed" }, body: Buffer.alloc(0) };
      return super.fetchBytes(bot, target, init);
    }
  }
  await db.query("delete from feeds; delete from feed_reads");
  await assert.rejects(new Feeds(db, new Redirecting({ resolve })).read("a", url), /10\.0\.0\.5, a private/);
  // A loop ends after three redirects as a failure.
  await db.query("delete from feeds; delete from feed_reads");
  origin.routes.set(url, { status: 302, headers: { location: url } });
  await assert.rejects(feeds.read("a", url), /HTTP 302/);
});

test("a poll sends each bot its newest ten new items, oldest first", async () => {
  await feeds.watch("a", url); await feeds.tick();
  origin.body = rss(...Array.from({ length: 30 }, (_, n) => `n${29 - n}`), "old"); await due(); await feeds.tick();
  const sent = (await db.query("select events->0->'item'->>'id' as id from event_inbox order by due_at, key")).rows.map(r => r.id);
  assert.deepEqual(sent, ["n20", "n21", "n22", "n23", "n24", "n25", "n26", "n27", "n28", "n29"]);
  // The rest were seen with them: none come later.
  await due(); await feeds.tick(); assert.equal((await events()).length, 10);
});

test("unwatching leaves the URL unpolled, and its row goes a day after its last use", async () => {
  await feeds.watch("a", url); await feeds.tick(); await feeds.unwatch("a", url);
  assert.deepEqual(await feeds.list("a"), []);
  origin.body = rss("new", "old"); await due(); await feeds.tick();
  assert.equal(origin.calls.length, 1); assert.equal((await events()).length, 0);
  await db.query("update feeds set touched_at = now() - interval '25 hours'"); await feeds.tick();
  assert.equal((await db.query("select count(*)::int n from feeds")).rows[0].n, 0);
});
