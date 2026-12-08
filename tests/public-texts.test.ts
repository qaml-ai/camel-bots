import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Bots } from "../src/api/bots.ts";
import { Auth } from "../src/api/auth.ts";
import { API_ROUTES, createApi } from "../src/api/api.ts";
import { PublicLinks, publicLinksReport } from "../src/api/public-links.ts";
import { botHistory } from "../src/api/bot-changes.ts";
import { publicTextPreview } from "../src/app/public-text-preview.ts";
import { serveWeb } from "../src/app/static.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { appInstallUrl } from "../src/discord/apps.ts";
import { botPermissions } from "../src/discord/install.ts";
import { LEGAL_TEXT_DATE, legalFacts, legalText, normalizePublicText, publicTextChars } from "../src/shared/bot-legal.ts";
import { PRIVACY_URL } from "../src/shared/legal.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import type { BotManifest } from "../src/types.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const OWNER = "300000000000000001", EDITOR = "300000000000000002", STRANGER = "300000000000000003";
const APP = "500000000000000001", BOT = "private-bot-id", GUILD = "100000000000000001";
const origin = "https://bots.example", releasedAt = "2026-11-10T20:00:00.000Z";
const manifest: BotManifest = { storage: "bot", history: true, commands: [
  { name: "roll", description: "Roll dice" }, { group: "game", name: "score", description: "Show scores", dms: true },
] };

async function fixture(own = false) {
  const { pool } = await testDatabase(), db = pool(), directory = new PgBotDirectory(db);
  await db.query("insert into users (id, name) values ($1, 'Ana'), ($2, 'Bo')", [OWNER, EDITOR]);
  await db.query("insert into discord_bots (bot, name, manifest) values ($1, 'mochi', $2)", [BOT, manifest]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, OWNER]);
  await db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ($1, 1, '', $2, '{message}')", [BOT, manifest]);
  await db.query("insert into bot_releases (bot, version, released_at) values ($1, 1, $2)", [BOT, releasedAt]);
  await db.query("insert into bot_shares (bot) values ($1)", [BOT]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [BOT, EDITOR]);
  await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Own', 'test', 'test', 'disabled')", [APP, OWNER]);
  if (own) await directory.setApp(BOT, APP);
  else await db.query(`update bot_versions set manifest = manifest || '{"storage":"server"}' where bot = $1`, [BOT]);
  const bots = new Bots({ db } as ConstructorParameters<typeof Bots>[0]);
  bots.syncServer = async () => {};
  const links = new PublicLinks({ db, bots, publicUrl: origin, reportSecret: "test-report-key" });
  const auth = new Auth({ db, publicUrl: origin, clientId: APP, clientSecret: "test", sessionSecret: "s".repeat(32) });
  // Real owned()/worked() checks; only the session lookup is a fixture.
  auth.session = async request => {
    const id = request.headers.get("x-test-user");
    return id ? { id: "test-session", user: { id, name: "Reader", avatarUrl: null } } : null;
  };
  const api = createApi({ auth, bots, ideas: {} as never, directory, publicUrl: origin,
    discord: { clientId: APP, clientSecret: "test" }, publicLinks: links });
  const request = (path: string, method = "GET", data?: unknown, user?: string, extra: Record<string, string> = {}) => new Request(origin + path, {
    method, headers: { "x-requested-with": "fetch", origin, "content-type": "application/json", ...(user ? { "x-test-user": user } : {}), ...extra },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const call = async (path: string, method = "GET", data?: unknown, user?: string) => {
    const response = (await api(request(path, method, data, user)))!;
    return { status: response.status, body: await response.json() };
  };
  return { db, links, directory, api, request, call, auth };
}

test("ready-made facts follow handlers, storage and capabilities; every sentence can be translated", () => {
  const none = legalFacts({}, [], false);
  assert.deepEqual(none, { storage: "bot", sharedData: false, messages: "none", dms: false,
    history: false, members: false, presence: false, listen: false, recordVoice: false,
    ownApp: false, reactions: false, edits: false, voice: false });
  assert.equal(legalFacts({ dmChat: true }, [], false).dms, false);
  assert.equal(legalFacts({ dmChat: true }, ["message"], false).dms, true);
  assert.equal(legalFacts({}, null, false, true).dms, true, "old DM bots retain their carried setting");
  assert.equal(legalFacts({}, null, false).messages, "all", "an unknown legacy handler list still receives messages");
  assert.equal(legalFacts({ dmChat: false }, ["message"], false, true).dms, false);
  assert.equal(legalFacts({}, ["message"], true).dms, true);
  for (const ownApp of [false, true]) for (const flag of ["dms", "userInstall"]) {
    const commands = [{ name: "hi", description: "Hi", [flag]: true }];
    const facts = legalFacts({ commands }, [], ownApp);
    assert.equal(facts.dms, false, "DM commands alone do not receive messages");
    const text = legalText("privacy", "mochi", facts);
    assert.match(text, /When you use its commands, mochi receives what you send with them/);
    assert.doesNotMatch(text, /DMs/);
  }
  assert.equal(legalFacts({ recordVoice: true }, [], true).recordVoice, false);
  assert.equal(legalFacts({ presence: true }, [], false).presence, false);
  assert.equal(legalFacts({ presence: true }, [], false, false, true).presence, true);
  assert.equal(legalFacts({ presence: true }, [], true).presence, true);
  assert.doesNotMatch(legalText("privacy", "mochi", legalFacts({ presence: true }, [], false)), /who's online/);
  const all = legalFacts({ storage: "server", sharedMigrations: ["create table scores (n int)"], dmChat: true,
    history: true, members: true, presence: true, listen: true, recordVoice: true,
    reactions: true, edits: true, voice: true }, ["message"], false, false, true);
  const privacy = legalText("privacy", "mochi", all);
  for (const phrase of [
    "It can read messages in the channels it works in, and messages anywhere in the server that mention it, use its name or reply to it.",
    "It can receive DMs you send it.", "It can read past messages in the channels it works in.", "It can read the server's member list.",
    "It can see who's online and their status.", "It can see reactions in the channels it works in.",
    "It can see when messages are edited or deleted there.", "It can see who joins and leaves voice channels.",
    "Each server's data is kept apart.", "Some data, like a leaderboard, is shared by all its servers.",
    "Saved data stays until mochi or its maker deletes it, or mochi itself is deleted.",
    "It says so in the call's chat first.", "Recordings are deleted 30 days after they end.",
    "Its maker, and people they let edit it, can see what mochi saves. For 30 days they can also see who used it and when.",
    "They can also see the notes its code writes, called logs. Logs are deleted after 7 days.",
    "They can keep copies of what they see.",
    "They also see the server's name and your Discord name if you add mochi to a server.",
    "mochi can also send data to other websites and services its maker connects it to.",
    "mochi may use AI to answer. If it does, it sends what that answer needs to an AI company.",
    "To ask for your data to be removed, use Report this bot below, pick Something else, and say which server it's about. Reports go to the camelBots team.",
    PRIVACY_URL,
  ]) assert.ok(privacy.includes(phrase), phrase);
  // Only its own app's maker holds the token that reads messages outside camelAI.
  assert.doesNotMatch(privacy, /runs on its maker's own Discord app/);
  const addressed = legalText("privacy", "mochi", legalFacts({ messageEvents: "addressed" }, ["message"], true));
  assert.match(addressed, /It gets messages that mention it, use its name or command word, or reply to it\./);
  assert.doesNotMatch(addressed, /if you add mochi to a server/);
  assert.ok(addressed.includes("They also see the names of the servers mochi is in."));
  assert.ok(addressed.includes("They can keep copies of what they see."));
  // Only the first sentence of what its maker sees names them (K2), on either app.
  for (const text of [privacy, addressed]) assert.equal(text.split("Its maker, and people they let edit it,").length, 2);
  // The log sentences come after the servers sentence (T7).
  assert.ok(privacy.includes("They can keep copies of what they see. They also see the server's name and your Discord name if you add mochi to a server. They can also see the notes its code writes, called logs. Logs are deleted after 7 days."));
  assert.ok(addressed.includes("They also see the names of the servers mochi is in. They can also see the notes its code writes, called logs. Logs are deleted after 7 days. mochi runs on its maker's own Discord app"));
  assert.ok(addressed.includes("mochi runs on its maker's own Discord app, so its maker can also read past and new messages in every channel it can see, outside camelAI."));
  assert.doesNotMatch(privacy, /see the names of the servers mochi is in/);
  const plain = legalText("privacy", "mochi", none);
  assert.doesNotMatch(plain, /past messages|member list|Voice recordings|DMs|reactions|edited or deleted|joins and leaves|who's online/);
  assert.match(plain, /mochi may use AI to answer/); assert.match(plain, /All its servers share the same data/);
  assert.match(plain, /mochi can also send data to other websites and services its maker connects it to/);
  assert.match(plain, /They can keep copies of what they see/);
  const terms = legalText("terms", "mochi", none);
  assert.match(terms, /What you send to mochi stays yours/);
  assert.ok(terms.includes("It comes as it is. Don't rely on it for anything important."));
  assert.ok(terms.includes("If something looks wrong, use Report this bot below. Reports go to the camelBots team."));
  const seen: string[] = [];
  const translated = legalText("privacy", "mochi", all, (key, values) => { seen.push(key); return key.replaceAll("{name}", values?.name ?? "").toUpperCase(); });
  assert.ok(seen.includes("camelAI hosts {name}.")); assert.match(translated, /CAMELAI HOSTS MOCHI/);
  assert.ok(seen.includes("{name} can also send data to other websites and services its maker connects it to."));
});

test("public texts normalize Unicode and whitespace without treating markup or addresses as links", () => {
  assert.equal(normalizePublicText(" \u202eCafe\u0301\r\n\r\n \t\r\n\u0000hello\tthere\u2066 "), "Café\n\nhello\tthere");
  assert.equal(normalizePublicText("<script>x</script> https://example.test @everyone"), "<script>x</script> https://example.test @everyone");
  assert.equal(publicTextChars(normalizePublicText("🐪".repeat(20_000))), 20_000);
  assert.equal(normalizePublicText("a\ud800b"), "ab");
  assert.equal(normalizePublicText("e\u202e\u0301"), "é", "removing controls can bring a combining mark next to its base");
  const invisible = "\u00ad\u061c\u180e\u200b\u200c\u200e\u2060\u2061\u2062\u2063\u2064\u206a\ufeff\ufff9\ufffa\ufffb\u{e0001}\u{e0061}\u{e007f}";
  assert.equal(normalizePublicText(`disc${invisible}ord`), "discord");
  assert.equal(normalizePublicText("👩\u200d💻 👨\u200d👩\u200d👧"), "👩‍💻 👨‍👩‍👧");
  for (const emoji of ["❤️‍🔥", "🏳️‍🌈", "👩🏽‍💻"]) assert.equal(normalizePublicText(emoji), emoji);
  for (const invalid of ["a‍b", "a️‍🔥", "🏽‍💻", "👩🏽‍a", "x️‍́́́́"]) {
    const text = normalizePublicText(invalid);
    assert.ok(!text.includes("\u200d"));
    assert.doesNotMatch(text, /\p{M}{4}/u);
  }
  for (const line of ["\u0301", " \u0316", "\t\u0301", "\u2800\u0301", "\u00a0\u0316"]) {
    assert.equal(normalizePublicText(`a\n${line}\n${line}\nb`), "a\n\nb");
    assert.equal(normalizePublicText(line), "");
  }
  assert.equal(normalizePublicText("a\u2028\u00a0\u2029\u2007\n\u202fb"), "a\n\n\u202fb");
  // A run of more than 8 blanks inside a line is one space (F4): NBSP, U+3000, U+2800, mixed; 8 stay.
  for (const blank of ["\u00a0", "\u3000", "\u2800", "\u00a0\u3000\u2800 "]) {
    assert.equal(normalizePublicText(`Terms${blank.repeat(9_000).slice(0, 9_000)}Privacy\nnext`), "Terms Privacy\nnext", JSON.stringify(blank));
  }
  assert.equal(normalizePublicText(`a${"\u00a0".repeat(8)}b`), `a${"\u00a0".repeat(8)}b`);
  assert.equal(normalizePublicText(`a${"\u00a0".repeat(9)}b`), "a b");
  // The musical null notehead draws nothing in most fonts: gone, so it can't hold a line or break a run (T2).
  assert.equal(normalizePublicText(`# \u{1D159}\nText`), "# \nText");
  assert.equal(normalizePublicText(`x${`${"\u2800".repeat(8)}\u{1D159}`.repeat(2_000)}y`), "x y");
  // Not broken up by a tab or a variation selector between the blanks (S2); a line with a few tabs stays as written.
  assert.equal(normalizePublicText(`x${`${"\u2800".repeat(8)}\ufe0f`.repeat(2_200)}y`), "x y");
  assert.equal(normalizePublicText(`x${"\u3000\t".repeat(9_990)}y`), "x y");
  assert.equal(normalizePublicText("Name:\tAda\t\tRole: owner \u2764\ufe0f"), "Name:\tAda\t\tRole: owner \u2764\ufe0f");
  assert.equal(normalizePublicText(`x${"\u030d".repeat(12)} y${"\u030d".repeat(2)}`), `x${"\u030d".repeat(3)} y${"\u030d".repeat(2)}`);
  const cleaned = normalizePublicText(`e${invisible}${"\u0301".repeat(12)}\u2028\u2029end`);
  assert.equal(normalizePublicText(cleaned), cleaned);
  assert.doesNotMatch(cleaned, /\p{M}{4}/u);
});

test("text cleanup creates its segmenter on first use and reuses it", async () => {
  const OriginalSegmenter = Intl.Segmenter;
  let created = 0;
  (Intl as { Segmenter: unknown }).Segmenter = class extends OriginalSegmenter {
    constructor(...args: ConstructorParameters<typeof Intl.Segmenter>) {
      super(...args);
      created++;
    }
  };
  try {
    const { normalizePublicText: clean } = await import(new URL("../src/shared/bot-legal.ts?lazy-segmenter", import.meta.url).href);
    assert.equal(created, 0, "importing legal text must not create a segmenter");
    assert.equal(clean("👩🏽‍💻"), "👩🏽‍💻");
    assert.equal(created, 1);
    assert.equal(clean("plain text"), "plain text");
    assert.equal(created, 1);
  } finally {
    (Intl as { Segmenter: unknown }).Segmenter = OriginalSegmenter;
  }
});

test("text cleanup caps every grapheme at 16 code points and keeps emoji sequences whole", t => {
  const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
  for (const text of [
    "😀‍".repeat(2000) + "😀", "👍" + "🏽".repeat(4000), "ᄀ" + "ᅡ".repeat(4000),
    "가" + "ᆨ".repeat(4000), "ｶ" + "ﾞ".repeat(4000), "©‍".repeat(2000) + "©", "🇺".repeat(4000),
    ("क्".repeat(8) + "क").repeat(1176), ("ൎ".repeat(16) + "x").repeat(1176),
  ]) {
    const start = performance.now(), cleaned = normalizePublicText(text), elapsed = performance.now() - start;
    t.diagnostic(`${text.length} units starting with ${text.slice(0, 8)} cleaned in ${elapsed.toFixed(2)} ms`);
    assert.ok(elapsed < 500, `cleaning took ${elapsed.toFixed(2)} ms`);
    assert.ok(cleaned.length > 0);
    for (const { segment } of graphemes.segment(cleaned)) assert.ok(publicTextChars(segment) <= 16);
    assert.equal(normalizePublicText(cleaned), cleaned, "truncation leaves no dangling joiner");
    assert.equal(normalizePublicText(`before\n${text}\nafter`), `before\n${cleaned}\nafter`);
  }
  assert.equal(publicTextChars(normalizePublicText("👍" + "🏽".repeat(15))), 16);
  assert.equal(normalizePublicText("👍" + "🏽".repeat(16)), "👍" + "🏽".repeat(15));
  for (const emoji of [
    "❤️‍🔥", "🏳️‍🌈", "👩🏽‍💻", "🧑‍🦰", "👨‍⚕️", "🏳️‍⚧️", "🐻‍❄️", "🧑🏻‍❤️‍💋‍🧑🏼",
    "👨‍👩‍👧‍👦", "👨🏽‍👩🏽‍👧🏽‍👦🏽", "🫱🏻‍🫲🏿", "🇺🇸🇯🇵🇫🇷", "1️⃣", "क्ष",
  ]) {
    assert.equal(normalizePublicText(emoji), emoji);
  }
});

test("alternating combining classes are capped before NFC can reorder a long run", t => {
  const given = "a" + "\u0301\u0316".repeat(19_999) + "\u0301";
  assert.equal(given.length, 40_000);
  const start = performance.now(), cleaned = normalizePublicText(given), elapsed = performance.now() - start;
  t.diagnostic(`40,000 alternating-class characters cleaned in ${elapsed.toFixed(2)} ms`);
  assert.ok(elapsed < 500, `cleaning took ${elapsed.toFixed(2)} ms`);
  assert.equal(cleaned, normalizePublicText("a\u0301\u0316\u0301"));
  assert.doesNotMatch(cleaned, /\p{M}{4}/u);
});

test("text saves reject oversized input, non-owners and team blocks before cleaning", async t => {
  const { db, links, call } = await fixture();
  const path = `/api/bots/${BOT}/public-texts/terms`;
  const huge = "x".repeat(1024 * 1024 - 11), hostile = "a" + "\u0301\u0316".repeat(19_999) + "\u0301";
  assert.equal(Buffer.byteLength(JSON.stringify({ text: huge })), 1024 * 1024);
  const replace = String.prototype.replace;
  const spy = t.mock.method(String.prototype, "replace", function (this: string, ...args: Parameters<typeof replace>) {
    assert.ok(![huge, hostile].includes(String(this)), "refused text must never reach cleaning");
    return replace.apply(this, args);
  });
  takeLimitHits();
  const large = await call(path, "PUT", { text: huge }, OWNER);
  assert.equal(large.status, 400);
  assert.deepEqual(large.body.error, { code: "text_too_long", message: "Shorten it to 20,000 characters. It has 1,048,565." });
  assert.ok(takeLimitHits().some(hit => hit.limit === "public_text_chars" && hit.value === 20_000));
  await assert.rejects(links.setText(BOT, OWNER, "terms", huge), { status: 400, code: "text_too_long" });
  assert.equal((await call(path, "PUT", { text: hostile }, STRANGER)).status, 404);
  assert.equal((await call(path, "PUT", { text: hostile }, EDITOR)).body.error.code, "owner_only");
  await links.turnOff(BOT, "team", false, true);
  assert.equal((await call(path, "PUT", { text: hostile }, OWNER)).body.error.code, "public_link_blocked");
  await assert.rejects(links.setText(BOT, OWNER, "terms", hostile), { code: "public_link_blocked" });
  spy.mock.restore();
  assert.deepEqual((await db.query("select body from bot_public_texts where bot = $1", [BOT])).rows, []);
  await links.unblock(BOT);
  assert.equal((await call(path, "PUT", { text: hostile }, OWNER)).status, 200, "40,000 raw characters can be cleaned and saved");
  assert.equal((await call(path, "PUT", { text: hostile + "\u0301" }, OWNER)).body.error.code, "text_too_long");
});

test("the owner read replaces a dead Camel code after attachment and preserves an on code", async () => {
  for (const on of [false, true]) {
    const { db, directory, links, call } = await fixture();
    const link = await links.turnOn(BOT, OWNER), code = new URL(link.url!).pathname.split("/").at(-1)!;
    await links.setText(BOT, OWNER, "terms", "Kept terms");
    if (!on) await links.turnOff(BOT, OWNER, false);
    await db.query("update bot_public_links set made_at = now() - interval '1 day', changed_at = now() - interval '1 day' where bot = $1", [BOT]);
    const before = (await db.query("select made_at, changed_at, ever_public from bot_public_links where bot = $1", [BOT])).rows[0];
    await directory.setApp(BOT, APP);
    assert.equal((await db.query("select code from bot_public_links where bot = $1", [BOT])).rows[0].code, code, "attachment does not rotate");
    if (!on) await assert.rejects(links.page(code), { code: "link_off" });
    const view = await links.view(BOT), next = new URL(view.page!.url!).pathname.split("/").at(-1)!;
    assert.equal(next === code, on);
    assert.equal((await db.query('select "on" from bot_public_links where bot = $1', [BOT])).rows[0].on, on);
    const after = (await db.query("select made_at, changed_at, ever_public from bot_public_links where bot = $1", [BOT])).rows[0];
    assert.equal(before.ever_public, true);
    assert.equal(after.ever_public, false, "the returned code is now the own-app address");
    if (on) assert.deepEqual(after, { ...before, ever_public: false });
    else {
      assert.ok(after.made_at > before.made_at);
      assert.deepEqual(after.made_at, after.changed_at, "the new code starts with equal dates");
    }
    const changes = (await db.query("select detail from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows;
    assert.deepEqual(changes, on ? [] : [{ detail: null }]);
    assert.equal((await links.publicText(next, "terms")).text, "Kept terms");
    if (!on) for (const suffix of ["", "/terms", "/privacy"]) assert.equal((await call(`/api/public-bots/${code}${suffix}`)).status, 404);
    else assert.equal((await links.page(code)).app, APP);
    await directory.setApp(BOT, APP);
    assert.equal((await links.view(BOT)).page!.url, view.page!.url, "reattaching the same app keeps its fixed address");
    await directory.setApp(BOT, null);
    if (!on) await assert.rejects(links.page(next), { code: "link_off" });
    else assert.equal((await links.page(next)).app, null);
    await directory.setApp(BOT, APP);
    assert.equal((await links.view(BOT)).page!.url, view.page!.url, "a rotated code is now a fixed own-app address");
    assert.deepEqual((await db.query("select detail from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows, changes);
  }
});

test("on, attach, detach, off, attach refuses the dead code until the owner's read replaces it", async () => {
  for (const detach of ["move", "leave"]) for (const off of ["owner", "team", "breaker"]) {
    const { db, directory, links, call, api, request } = await fixture();
    const url = (await links.turnOn(BOT, OWNER)).url!, code = new URL(url).pathname.split("/").at(-1)!;
    await directory.setApp(BOT, APP);
    assert.equal((await links.view(BOT)).page!.url, url);
    if (detach === "move") await directory.setApp(BOT, null);
    else await directory.leaveApp(BOT);
    assert.equal((await links.page(code)).app, null);
    assert.equal((await db.query("select ever_public from bot_public_links where bot = $1", [BOT])).rows[0].ever_public, true);
    if (off === "breaker") await breakLink(directory);
    else await links.turnOff(BOT, off === "team" ? "team" : OWNER, false, off === "team");
    if (off === "team") await links.unblock(BOT);
    await directory.setApp(BOT, APP);
    await assert.rejects(links.page(code), { code: "link_off" });
    for (const suffix of ["", "/terms", "/privacy"]) assert.equal((await call(`/api/public-bots/${code}${suffix}`)).body.error.code, "link_off");
    for (const suffix of ["add", "picture"]) assert.equal((await api(request(`/b/${code}/${suffix}`)))?.status, 404);
    assert.equal((await api(request(`/b/${code}/make`)))?.headers.get("location"), "/new?ref=public-link-off");
    assert.equal((await db.query("select code from bot_public_links where bot = $1", [BOT])).rows[0].code, code);
    assert.deepEqual((await db.query("select detail from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows, []);
    const view = await call(`/api/bots/${BOT}/public-link`, "GET", undefined, OWNER);
    assert.equal(view.status, 200);
    assert.notEqual(view.body.page.url, url);
    const next = new URL(view.body.page.url).pathname.split("/").at(-1)!;
    assert.match(next, /^[a-z0-9]{10}$/);
    assert.equal((await links.page(next)).app, APP);
    await assert.rejects(links.page(code), { code: "link_off" });
    assert.equal((await db.query("select ever_public from bot_public_links where bot = $1", [BOT])).rows[0].ever_public, false);
    assert.deepEqual((await db.query("select detail from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows, [{ detail: null }]);
  }
});

async function breakLink(directory: PgBotDirectory) {
  for (const guild of [GUILD, "100000000000000002"]) {
    await directory.tripBreaker(BOT, { kind: "members", count: 21, max: 20, guild }, 60_000, guild);
  }
}

test("legacy off own-app codes are refused and replaced once on read, keeping any team block", async () => {
  for (const blocked of [false, true]) {
    const { db, links, call } = await fixture(true), code = "legacydead";
    // Seed the state an old node can leave after the migration has already run.
    await db.query(`insert into bot_public_links (bot, code, made_by, "on", ever_public, made_at, changed_at, blocked_at, blocked_by)
      values ($1, $2, $3, false, true, '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', $4, $5)`, [BOT, code, OWNER, blocked ? "2026-11-02T00:00:00Z" : null, blocked ? "team" : null]);
    await assert.rejects(links.page(code), { code: "link_off" });
    assert.equal((await call(`/api/public-bots/${code}/privacy`)).body.error.code, "link_off");
    const views = await Promise.all(Array.from({ length: 5 }, () => call(`/api/bots/${BOT}/public-link`, "GET", undefined, OWNER)));
    const row = (await db.query("select * from bot_public_links where bot = $1", [BOT])).rows[0];
    assert.notEqual(row.code, code);
    assert.match(row.code, /^[a-z0-9]{10}$/);
    assert.equal(row.ever_public, false);
    assert.equal(row.on, false);
    assert.equal(row.made_by, OWNER);
    assert.deepEqual(row.made_at, row.changed_at);
    assert.ok(row.made_at > new Date("2026-11-02"));
    assert.equal(row.blocked_by, blocked ? "team" : null);
    assert.deepEqual(row.blocked_at, blocked ? new Date("2026-11-02") : null);
    assert.ok(views.every(view => view.status === 200 && (blocked ? view.body.page.why === "team_blocked" : view.body.page.url === links.url(row.code))));
    assert.deepEqual((await db.query("select detail from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows, [{ detail: null }]);
    if (blocked) await links.unblock(BOT);
    assert.equal((await links.view(BOT)).page!.url, links.url(row.code));
    assert.equal((await links.page(row.code)).app, APP);
    await assert.rejects(links.page(code), { code: "link_off" });
  }
});

test("off paths repair old-node history and keep enabled own-app codes", async () => {
  for (const own of [false, true]) for (const everPublic of [false, true]) for (const off of ["owner", "team", "breaker"]) {
    const { db, directory, links } = await fixture();
    const url = (await links.turnOn(BOT, OWNER)).url!;
    if (own) await directory.setApp(BOT, APP);
    // Old nodes can leave either value when they turn on a Camel link or attach an app.
    await db.query("update bot_public_links set ever_public = $2 where bot = $1", [BOT, everPublic]);
    if (off === "breaker") await breakLink(directory);
    else await links.turnOff(BOT, off === "team" ? "team" : OWNER, false, off === "team");
    const row = (await db.query('select "on", ever_public from bot_public_links where bot = $1', [BOT])).rows[0];
    assert.deepEqual(row, { on: false, ever_public: !own });
    assert.equal(links.url((await db.query("select code from bot_public_links where bot = $1", [BOT])).rows[0].code), url);
    assert.deepEqual((await db.query("select id from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows, []);
    if (off === "team") await links.unblock(BOT);
    if (own) assert.equal((await links.view(BOT)).page!.url, url);
  }
});

test("a code made for an own-app page survives a move to Camel's app and reconnection", async () => {
  const { db, directory, links } = await fixture(true);
  const page = (await links.view(BOT)).page!;
  const state = async () => (await db.query("select code, made_at, changed_at from bot_public_links where bot = $1", [BOT])).rows[0];
  const before = await state();
  assert.deepEqual(before.made_at, before.changed_at);
  for (const detach of [() => directory.setApp(BOT, null), () => directory.leaveApp(BOT)]) {
    await detach();
    assert.equal((await links.view(BOT)).page, null);
    await directory.setApp(BOT, APP);
    assert.deepEqual((await links.view(BOT)).page, page);
    assert.deepEqual(await state(), before);
  }
  assert.deepEqual((await db.query("select id from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows, []);
});

test("an enabled Camel link kept on attach is never rotated by a later block, detach and reconnect", async () => {
  const { db, directory, links } = await fixture();
  const code = new URL((await links.turnOn(BOT, OWNER)).url!).pathname.split("/").at(-1)!;
  await directory.setApp(BOT, APP);
  assert.equal((await db.query("select ever_public from bot_public_links where bot = $1", [BOT])).rows[0].ever_public, false);
  await links.turnOff(BOT, "team", false, true);
  await links.unblock(BOT);
  await db.query('update bot_public_links set "on" = false where bot = $1', [BOT]);
  for (const detach of [() => directory.setApp(BOT, null), () => directory.leaveApp(BOT)]) {
    await detach();
    await directory.setApp(BOT, APP);
    assert.equal(new URL((await links.view(BOT)).page!.url!).pathname.split("/").at(-1), code);
  }
  assert.deepEqual((await db.query("select id from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows, []);
});

test("team block, unblock and app reconnection preserve a code that was never public on Camel's app", async () => {
  const { db, directory, links } = await fixture(true);
  const page = (await links.view(BOT)).page!;
  await db.query("update bot_public_links set made_at = now() - interval '1 day' where bot = $1", [BOT]);
  await links.turnOff(BOT, "team", false, true);
  assert.equal((await links.view(BOT)).page?.why, "team_blocked");
  await links.unblock(BOT);
  for (const detach of [() => directory.setApp(BOT, null), () => directory.leaveApp(BOT)]) {
    await detach();
    await directory.setApp(BOT, APP);
    assert.deepEqual((await links.view(BOT)).page, page);
  }
  const { rows: [row] } = await db.query("select ever_public, made_at, changed_at from bot_public_links where bot = $1", [BOT]);
  assert.equal(row.ever_public, false);
  assert.ok(row.changed_at > row.made_at, "a block changes the dates, not the history of the code");
  assert.deepEqual((await db.query("select id from bot_changes where bot = $1 and kind = 'public_link_code'", [BOT])).rows, []);
});

test("the public-text migration backfills history without rotating codes or changing team blocks", async () => {
  const { pool } = await testDatabase({ upTo: "202611100024_dm_origin_guild.sql" }), db = pool();
  await db.query("insert into users (id, name) values ($1, 'Ana')", [OWNER]);
  const cases = [
    { bot: "own-off", own: true, on: false, changed: true, blocked: false },
    { bot: "own-blocked", own: true, on: false, changed: true, blocked: true },
    { bot: "own-on", own: true, on: true, changed: false, blocked: false },
    { bot: "own-new", own: true, on: false, changed: false, blocked: false },
    { bot: "camel-on", own: false, on: true, changed: false, blocked: false },
    { bot: "camel-off", own: false, on: false, changed: true, blocked: false },
    { bot: "camel-new", own: false, on: false, changed: false, blocked: false },
  ];
  for (const [i, row] of cases.entries()) {
    const app = String(BigInt(APP) + BigInt(i));
    if (row.own) await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Own', 'test', 'test', 'disabled')", [app, OWNER]);
    await db.query("insert into discord_bots (bot, name, app) values ($1, $1, $2)", [row.bot, row.own ? app : null]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [row.bot, OWNER]);
    await db.query(`insert into bot_public_links (bot, code, made_by, "on", made_at, changed_at, blocked_at, blocked_by)
      values ($1, $2, $3, $4, '2026-11-01', $5, $6, $7)`, [row.bot, `legacy${String(i).padStart(4, "0")}`, OWNER, row.on,
      row.changed ? "2026-11-02" : "2026-11-01", row.blocked ? "2026-11-02" : null, row.blocked ? "team" : null]);
  }
  const before = new Map((await db.query("select * from bot_public_links")).rows.map(row => [row.bot, row]));
  await db.query(readFileSync(new URL("../migrations/202611102104_public_texts.sql", import.meta.url), "utf8"));
  const after = (await db.query("select * from bot_public_links")).rows;
  assert.equal(new Set(after.map(row => row.code)).size, cases.length);
  for (const row of after) {
    const old = before.get(row.bot)!, seed = cases.find(seed => seed.bot === row.bot)!;
    assert.equal(row.ever_public, seed.own && seed.on ? false : seed.on || seed.changed);
    assert.equal(row.code, old.code, row.bot);
    assert.equal(row.on, old.on);
    assert.deepEqual(row.blocked_at, old.blocked_at);
    assert.equal(row.blocked_by, old.blocked_by);
    assert.equal(row.made_by, old.made_by);
    assert.deepEqual(row.made_at, old.made_at);
    assert.deepEqual(row.changed_at, old.changed_at);
  }
});

test("the Remove route and design explain own-app unbinding and the scope of team blocks", () => {
  const summary = API_ROUTES.find(route => route.method === "DELETE" && route.path === "/api/bots/{id}/public-servers/{guild}")!.summary;
  const doc = readFileSync(new URL("../docs/design/public-add-link.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  const removal = "On its own app, Remove only unbinds; the app stays in that server, answering mentions and commands, until a server admin kicks it";
  assert.ok(summary.includes(removal));
  assert.ok(doc.includes(removal));
  assert.ok(doc.includes("Servers added directly through an own app have no other-server row, so a team block does not stop their guild events."));
  assert.ok(doc.includes("Pause the bot to stop it everywhere."));
  assert.ok(!doc.includes("Team blocks still stop dispatch on either app"));
});

test("only ready-made Privacy responses include released facts", async () => {
  for (const own of [false, true]) {
    const { links, call } = await fixture(own);
    const view = own ? await links.view(BOT) : await links.turnOn(BOT, OWNER);
    const code = new URL(view.page!.url!).pathname.split("/").at(-1)!;
    for (const terms of [null, "Owner terms"]) for (const privacy of [null, "Owner privacy"]) {
      await links.setText(BOT, OWNER, "terms", terms);
      await links.setText(BOT, OWNER, "privacy", privacy);
      for (const kind of ["terms", "privacy"] as const) {
        const response = await call(`/api/public-bots/${code}/${kind}`);
        assert.equal(response.status, 200);
        assert.equal(Object.hasOwn(response.body, "facts"), kind === "privacy" && privacy === null);
      }
    }
  }
});

test("page and live reject malformed codes before querying", async () => {
  let queries = 0;
  const links = new PublicLinks({ publicUrl: origin, bots: {} as Bots,
    db: { query: async () => { queries++; return { rows: [] }; } } as never });
  for (const code of ["", "%ZZ", "\u0000", "A", "a-b", "a_b", "a/b", "a\n", "a".repeat(33), "é"]) {
    await assert.rejects(links.page(code), { status: 404, code: "link_off" });
    await assert.rejects(links.live(code), { status: 404, code: "link_off" });
  }
  assert.equal(queries, 0);
  for (const code of ["a", "0", "az09", "a".repeat(32)]) {
    await assert.rejects(links.page(code), { code: "link_off" });
    await assert.rejects(links.live(code), { code: "link_off" });
  }
  assert.equal(queries, 8, "valid codes reach the lookup");
});

test("malformed public page escapes and invalid API codes answer 404 before the web fallback", async () => {
  const { api, request } = await fixture();
  const dir = tempDir();
  writeFileSync(`${dir}/index.html`, "<html>public SPA</html>");
  const web = serveWeb(dir);
  for (const path of ["/b/x%ZZ/terms", "/b/x%ZZ/privacy", "/%62/x%ZZ/terms", "/b%2Fx%ZZ/terms",
    "/api/public-bots/%ZZ/terms", "/api/public-bots/%00/privacy", "/b/%00/add", "/b/%00/picture"]) {
    for (const userAgent of ["Mozilla/5.0", "Discordbot/2.0"]) {
      const req = request(path, "GET", undefined, undefined, { "user-agent": userAgent });
      const response = await api(req) ?? await web(req);
      assert.equal(response?.status, 404, `${path}: ${userAgent}`);
    }
  }
  assert.equal((await api(request("/b/x%ZZ/terms", "HEAD")))?.status, 404);
});

test("removal clears other servers after a move to an own app, including the operator's --remove", async () => {
  const { opsHandler } = await import("../src/ops/api.ts");
  for (const action of ["team", "owner-list", "owner-all"] as const) {
    const { db, directory, links, call, api, request } = await fixture();
    await links.turnOn(BOT, OWNER);
    await directory.bind(BOT, GUILD, "all");
    await db.query("insert into bot_public_servers (bot, guild, added_by) values ($1, $2, $3)", [BOT, GUILD, STRANGER]);
    await directory.setApp(BOT, APP);
    const ops = opsHandler({ db, token: "test", operator: tokenOperator("test"), publicLinks: links });
    const operate = (verb: string, body = {}) => ops(new Request(`${origin}/ops/public-links/${BOT}/${verb}`, {
      method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    if (action === "team") assert.equal((await operate("off", { remove: true, reason: "reviewed" }))?.status, 200);
    else if (action === "owner-list") assert.equal((await api(request(`/api/bots/${BOT}/public-servers/${GUILD}`, "DELETE", undefined, OWNER)))!.status, 204);
    else assert.equal((await call(`/api/bots/${BOT}/public-link?remove=1`, "DELETE", undefined, OWNER)).status, 200);
    assert.equal(await directory.binding(BOT, GUILD), null);
    assert.deepEqual(await directory.publicGuilds(BOT), []);
    const blocks = (await db.query("select blocked_by from bot_public_blocks where bot = $1 and guild = $2", [BOT, GUILD])).rows;
    assert.deepEqual(blocks.map(row => row.blocked_by), action === "owner-all" ? [] : [action === "team" ? "team" : OWNER]);
    if (action === "team") assert.equal((await operate("unblock"))?.status, 200);
    await directory.setApp(BOT, null);
    assert.deepEqual(await directory.botGuilds(BOT), []);
    assert.deepEqual(await directory.publicGuilds(BOT), []);
    assert.deepEqual(await directory.guildBots(GUILD), []);
  }
});

test("ready-made dates use the later of the release and wording date; owner dates stay their own", async () => {
  const { db, links, call } = await fixture();
  const link = await links.turnOn(BOT, OWNER), code = new URL(link.url!).pathname.split("/").at(-1)!;
  const older = new Date(Date.parse(LEGAL_TEXT_DATE) - 86_400_000).toISOString(), later = new Date(Date.parse(LEGAL_TEXT_DATE) + 86_400_000).toISOString();
  for (const [release, expected] of [[older, LEGAL_TEXT_DATE], [later, later]]) {
    await db.query("update bot_releases set released_at = $2 where bot = $1", [BOT, release]);
    for (const kind of ["terms", "privacy"] as const) {
      assert.equal((await links.view(BOT)).page![kind]!.updatedAt, expected.slice(0, 10));
      assert.equal((await call(`/api/public-bots/${code}/${kind}`)).body.updatedAt, expected.slice(0, 10));
    }
  }
  await links.setText(BOT, OWNER, "terms", "Owner words");
  const editedAt = new Date(Date.parse(LEGAL_TEXT_DATE) - 2 * 86_400_000 + 123_456).toISOString();
  await db.query("update bot_public_texts set updated_at = $2 where bot = $1", [BOT, editedAt]);
  assert.equal((await links.publicText(code, "terms")).updatedAt, editedAt.slice(0, 10));
  assert.equal((await links.view(BOT)).page!.terms!.updatedAt, editedAt.slice(0, 10));
});

test("shared page lookups carry text flags and dates, and text reads fetch only their kind", async () => {
  const { links } = await fixture();
  const code = new URL((await links.turnOn(BOT, OWNER)).url!).pathname.split("/").at(-1)!;
  const terms = "🐪".repeat(20_000), privacy = "😀".repeat(20_000);
  await links.setText(BOT, OWNER, "terms", terms);
  await links.setText(BOT, OWNER, "privacy", privacy);
  for (const row of [await links.page(code), await links.live(code)]) {
    assert.equal(row.terms_edited, true);
    assert.equal(row.privacy_edited, true);
    assert.ok(row.terms_updated_at instanceof Date);
    assert.ok(row.privacy_updated_at instanceof Date);
    assert.equal(Object.hasOwn(row, "terms_body"), false);
    assert.equal(Object.hasOwn(row, "privacy_body"), false);
    assert.ok(!Object.values(row).includes(terms));
    assert.ok(!Object.values(row).includes(privacy));
  }
  const page = (await links.view(BOT)).page!;
  assert.equal(page.terms!.edited, true);
  assert.equal(page.privacy!.edited, true);
  assert.equal((await links.publicText(code, "terms")).text, terms);
  assert.equal((await links.publicText(code, "privacy")).text, privacy);
});

test("normalized no-op saves leave the text row, date and history alone", async () => {
  const { db, links } = await fixture(true);
  await links.view(BOT);
  const state = async () => ({
    texts: (await db.query("select xmin::text, body, updated_by, updated_at from bot_public_texts where bot = $1 order by kind", [BOT])).rows,
    history: (await db.query("select id, detail from bot_changes where bot = $1 and kind = 'public_text' order by id", [BOT])).rows,
  });
  const empty = await state();
  await links.setText(BOT, OWNER, "terms", null);
  await links.setText(BOT, OWNER, "terms", " \u200b\n ");
  assert.deepEqual(await state(), empty);
  await links.setText(BOT, OWNER, "terms", "Café\n\nhello");
  const saved = await state();
  await Promise.all(Array.from({ length: 3 }, () => links.setText(BOT, OWNER, "terms", " Cafe\u0301\r\n\r\n\r\nhello\u2060 ")));
  assert.deepEqual(await state(), saved);
  await links.setText(BOT, OWNER, "terms", null);
  const reset = await state();
  await links.setText(BOT, OWNER, "terms", "");
  assert.deepEqual(await state(), reset);
});

test("own-app pages are stable, idempotent, and never authorize a Camel install", async () => {
  const { db, links, api, request, call, auth } = await fixture(true);
  const views = await Promise.all(Array.from({ length: 5 }, () => links.view(BOT))), page = views[0]!.page!;
  assert.ok(views.every(view => view.page?.url === page.url));
  assert.equal(views[0]!.on, false); assert.equal(views[0]!.canTurnOn, false);
  assert.equal(page.ownApp, true); assert.equal(page.portalUrl, `https://discord.com/developers/applications/${APP}/information`);
  const code = new URL(page.url!).pathname.split("/").at(-1)!;
  const rows = (await db.query("select * from bot_public_links where bot = $1", [BOT])).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].on, false); assert.equal(rows[0].made_by, OWNER);
  assert.equal((await call(`/api/bots/${BOT}/public-link`, "GET", undefined, EDITOR)).status, 200);
  await assert.rejects(links.turnOn(BOT, OWNER), { code: "own_app" });
  await assert.rejects(links.turnOn(BOT, OWNER, true), { code: "link_fixed" });
  for (const run of [() => links.live(code), () => links.allowed(code, GUILD), () => links.installed(code, GUILD, null, Date.now() + 60_000), () => links.bind(code, GUILD, "all")]) {
    await assert.rejects(run, { code: "link_off" });
  }
  const claim = auth.seal(Buffer.from(JSON.stringify({ k: "use", c: code, q: "0", a: "0", capabilities: [], e: Date.now() + 60_000 })).toString("base64url"));
  const callback = await api(request(`/auth/install/callback?code=test&state=${encodeURIComponent(claim)}`));
  assert.equal(callback?.status, 404);
  const pub = (await call(`/api/public-bots/${code}`)).body;
  assert.equal(pub.ownApp, true); assert.equal(pub.addUrl, `/b/${code}/add`);
  assert.deepEqual(pub.bot.commands.map((c: { name: string }) => c.name), ["/roll", "/game score"]);
  for (const hidden of [BOT, OWNER, APP]) assert.ok(!JSON.stringify(pub).includes(hidden));
  const add = (await api(request(pub.addUrl)))!;
  assert.equal(add.status, 302); assert.equal(add.headers.get("location"), appInstallUrl(APP, undefined, botPermissions(manifest, { sharedApp: false })));
  assert.equal(new URL(add.headers.get("location")!).searchParams.has("state"), false);
  assert.equal((await api(request(`/b/${code}/make`)))?.headers.get("location"), `/new?ref=public-${code}`);
  // A move back to Camel's app cannot silently turn Anyone can add on.
  await db.query("update discord_bots set app = null where bot = $1", [BOT]);
  await assert.rejects(links.page(code), { code: "link_off" });
  assert.equal((await links.view(BOT)).page, null);
});

test("text saves enforce ownership and normalization, retain dates, and record metadata only", async () => {
  const { db, links, call, api, request } = await fixture();
  const on = await links.turnOn(BOT, OWNER), code = new URL(on.url!).pathname.split("/").at(-1)!;
  const path = `/api/bots/${BOT}/public-texts/privacy`, read = `/api/public-bots/${code}/privacy`;
  const initial = (await call(read)).body;
  assert.equal(initial.text, null); assert.equal(initial.updatedAt, releasedAt.slice(0, 10)); assert.equal(initial.facts.storage, "server");
  // A draft with new powers must not change the legal facts.
  await db.query(`insert into bot_versions (bot, version, script, manifest, handlers) values ($1, 2, '', '{"listen":true,"recordVoice":true}', '{message}')`, [BOT]);
  assert.equal((await call(read)).body.facts.recordVoice, false);
  assert.equal((await call(path, "PUT", { text: "forbidden" })).status, 401);
  assert.equal((await call(path, "PUT", { text: "forbidden" }, STRANGER)).status, 404);
  assert.equal((await call(path, "PUT", { text: "forbidden" }, EDITOR)).body.error.code, "owner_only");
  assert.equal((await call(path, "DELETE", undefined, EDITOR)).body.error.code, "owner_only");
  assert.equal((await api(new Request(origin + path, { method: "PUT", headers: { "x-test-user": OWNER }, body: JSON.stringify({ text: "bad" }) })))?.status, 403);
  assert.equal((await call(path.replace("privacy", "other"), "PUT", { text: "bad" }, OWNER)).status, 404);
  assert.equal((await call(path, "PUT", { text: 123 }, OWNER)).status, 400);
  const saved = await call(path, "PUT", { text: "  Cafe\u0301\r\n\r\n\r\n\u202ehello\u0000  " }, OWNER);
  assert.equal(saved.status, 200); assert.equal(saved.body.page.privacy.edited, true);
  const edited = (await call(read)).body;
  assert.equal(Object.hasOwn(edited, "facts"), false);
  assert.equal(edited.text, "Café\n\nhello"); assert.equal(edited.updatedAt, saved.body.page.privacy.updatedAt);
  const changes = (await db.query("select detail from bot_changes where bot = $1 and kind = 'public_text'", [BOT])).rows;
  assert.deepEqual(changes.map(r => r.detail), [{ kind: "privacy", chars: 11 }]);
  assert.ok(!JSON.stringify(changes).includes("Café"));
  const history = await botHistory(db, OWNER, { bot: BOT, owner: OWNER, role: "owner" });
  assert.deepEqual(history.items.find(row => row.kind === "public_text")?.detail, { kind: "privacy", chars: 11 });
  takeLimitHits();
  const large = await call(path, "PUT", { text: "x".repeat(23_140) }, OWNER);
  assert.equal(large.status, 400); assert.equal(large.body.error.code, "text_too_long");
  assert.equal(large.body.error.message, "Shorten it to 20,000 characters. It has 23,140.");
  assert.ok(takeLimitHits().some(hit => hit.limit === "public_text_chars" && hit.value === 20_000));
  assert.equal((await call(read)).body.text, edited.text);
  assert.equal((await call(path, "PUT", { text: "🐪".repeat(20_000) }, OWNER)).status, 200);
  assert.equal((await db.query("select length(body) as n from bot_public_texts where bot = $1", [BOT])).rows[0].n, 20_000);
  const replacement = await links.turnOn(BOT, OWNER, true), nextCode = new URL(replacement.url!).pathname.split("/").at(-1)!;
  assert.equal((await call(read)).status, 404);
  assert.equal(publicTextChars((await links.publicText(nextCode, "privacy")).text!), 20_000);
  assert.equal((await call(path, "PUT", { text: " \n\u0000\u202e " }, OWNER)).body.page.privacy.edited, false);
  assert.equal((await links.publicText(nextCode, "privacy")).updatedAt, releasedAt.slice(0, 10));
  await call(path, "PUT", { text: "custom" }, OWNER);
  assert.equal((await call(path, "DELETE", undefined, OWNER)).status, 200);
  assert.equal((await links.publicText(nextCode, "privacy")).text, null);
  assert.deepEqual((await db.query("select detail from bot_changes where bot = $1 and kind = 'public_text' order by id desc limit 1", [BOT])).rows[0].detail, { kind: "privacy", reset: true });
  const report = await api(request(`/api/public-bots/${nextCode}/report`, "POST", { reason: "other", page: "privacy" }));
  assert.equal(report?.status, 204);
  assert.equal((await db.query("select page from bot_public_reports where bot = $1", [BOT])).rows[0].page, "privacy");
});

test("policy HTML escapes hostile text and has fixed tags; ordinary fetchers receive the app and noscript text", async () => {
  const { links, api, request } = await fixture(true), page = (await links.view(BOT)).page!;
  const code = new URL(page.url!).pathname.split("/").at(-1)!;
  const hostile = '</noscript><script>alert(1)</script><img src=x onerror=alert(2)> https://phish.test $&';
  await links.setText(BOT, OWNER, "terms", hostile);
  const dir = tempDir();
  writeFileSync(`${dir}/index.html`, '<html><head><title>Old</title><meta property="og:title" content="Old"><meta name="robots" content="index"></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
  const web = serveWeb(dir, { preview: publicTextPreview(links) });
  const req = request(`/b/${code}/terms`);
  assert.equal(await api(req), null);
  const html = await (await web(req))!.text();
  assert.match(html, /<title>Terms of Service · mochi<\/title>/); assert.match(html, /name="robots" content="noindex"/);
  assert.match(html, /<div id="root"><\/div>/); assert.match(html, /src="\/app.js"/);
  assert.match(html, /Written by mochi&#39;s maker, not camelAI/);
  // Under the date and again after the text (F5); no phone, email or address links (F3).
  assert.equal(html.split("Written by mochi&#39;s maker, not camelAI.").length, 3);
  assert.match(html, /<meta name="format-detection" content="telephone=no,email=no,address=no">/);
  assert.match(html, /&lt;\/noscript&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!html.includes('<img src=x')); assert.ok(!html.includes('href="https://phish.test"'));
  assert.ok(!html.split("</head>")[0].includes("phish")); assert.match(html, /\$&amp;/);
  const preview = await api(request(`/b/${code}/terms`, "GET", undefined, undefined, { "user-agent": "Discordbot/2.0" }));
  const tags = await preview!.text();
  assert.match(tags, /Terms of Service · mochi/); assert.doesNotMatch(tags, /phish|alert|noscript/);
  const ready = await (await web(request(`/b/${code}/privacy`)))!.text();
  assert.match(ready, /camelAI hosts mochi/); assert.ok(ready.includes(PRIVACY_URL));
  assert.doesNotMatch(ready, /Written by mochi/);
  // The web page's break cap: a text of 600 one-letter lines keeps 500 breaks there too (F3).
  await links.setText(BOT, OWNER, "privacy", Array.from({ length: 600 }, () => "x").join("\n"));
  const lines = await (await web(request(`/b/${code}/privacy`)))!.text();
  const pre = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(lines)![1]!;
  assert.equal(pre.split("\n").length, 501);
  assert.ok(pre.endsWith(Array.from({ length: 100 }, () => "x").join(" ")));
  await links.setText(BOT, OWNER, "privacy", null);
  const encoded = request(`/%62/${code}/terms`);
  assert.equal(await api(encoded), null);
  assert.equal(await (await web(encoded))!.text(), html);
  const encodedPreview = await api(request(`/%62/${code}/terms`, "GET", undefined, undefined, { "user-agent": "Discordbot/2.0" }));
  assert.equal(await encodedPreview!.text(), tags);
});

test("dead and failing policy links serve the plain web app, including percent-encoded paths", async () => {
  const { db, links, api, request } = await fixture();
  const link = await links.turnOn(BOT, OWNER), code = new URL(link.url!).pathname.split("/").at(-1)!;
  const dir = tempDir(), shell = '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
  writeFileSync(`${dir}/index.html`, shell);
  const web = serveWeb(dir, { preview: publicTextPreview(links) });
  const plainApp = async (code: string) => {
    for (const kind of ["terms", "privacy"]) for (const prefix of ["/b/", "/%62/", "/b%2F"]) for (const ua of ["Mozilla/5.0", "Discordbot/2.0"]) {
      const req = request(`${prefix}${code}/${kind}`, "GET", undefined, undefined, { "user-agent": ua });
      const routed = await api(req);
      assert.equal(routed, null, `${prefix}${code}/${kind} ${ua}: the API must leave the page to the web app`);
      const response = (await web(req))!;
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type")!, /^text\/html/);
      assert.equal(await response.text(), shell);
    }
    const head = request(`/%62/${code}/terms`, "HEAD");
    assert.equal(await api(head), null);
    const response = (await web(head))!;
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /^text\/html/);
    assert.equal(await response.text(), "");
  };
  await plainApp("missing");
  await links.turnOff(BOT, OWNER, false);
  await plainApp(code);
  await links.turnOn(BOT, OWNER);
  links.options.mode = "off";
  await plainApp(code);
  links.options.mode = "on";
  await links.turnOff(BOT, "team", false, true);
  await plainApp(code);
  await links.unblock(BOT);
  await links.turnOn(BOT, OWNER);
  await db.query("update discord_bots set name = 'discord' where bot = $1", [BOT]);
  await plainApp(code);
  await db.query("update discord_bots set name = 'mochi' where bot = $1", [BOT]);
  await db.query("delete from bot_releases where bot = $1", [BOT]);
  await plainApp(code);
  await db.query("insert into bot_releases (bot, version, released_at) values ($1, 1, $2)", [BOT, releasedAt]);
  const replacement = await links.turnOn(BOT, OWNER, true), next = new URL(replacement.url!).pathname.split("/").at(-1)!;
  await plainApp(code);
  // The API has already handed a live URL to the app when the noscript read fails.
  assert.equal(await api(request(`/b/${next}/terms`)), null);
  links.publicText = async () => { throw new Error("read unavailable"); };
  links.publicBot = async () => { throw new Error("preview unavailable"); };
  await plainApp(next);
});

test("the public facts use the node's shared presence flag and declare only live event capabilities", async () => {
  const { db, links, directory, call } = await fixture();
  const link = await links.turnOn(BOT, OWNER), code = new URL(link.url!).pathname.split("/").at(-1)!;
  await db.query(`update bot_versions set manifest = manifest || '{"presence":true,"reactions":true,"edits":true,"voice":true}' where bot = $1 and version = 1`, [BOT]);
  const path = `/api/public-bots/${code}/privacy`;
  const facts = (await call(path)).body.facts;
  assert.equal(facts.presence, false);
  assert.deepEqual([facts.reactions, facts.edits, facts.voice], [true, true, true]);
  links.options.sharedPresence = true;
  assert.equal((await call(path)).body.facts.presence, true);
  links.options.sharedPresence = false;
  await directory.setApp(BOT, APP);
  assert.equal((await call(path)).body.facts.presence, true);
  await links.setText(BOT, OWNER, "privacy", "Owner policy");
  assert.equal(Object.hasOwn((await call(path)).body, "facts"), false);
});

test("team blocks, rollback and release/name checks protect own-app pages; unblocking keeps the addresses", async () => {
  const { db, links, api, request, call } = await fixture(true), page = (await links.view(BOT)).page!;
  const code = new URL(page.url!).pathname.split("/").at(-1)!;
  await links.setText(BOT, OWNER, "privacy", "Saved policy");
  // A binding added through the own app, with no other-server row, stays alone.
  await db.query("insert into discord_bindings (bot, guild, channels) values ($1, $2, '{}')", [BOT, GUILD]);
  await links.turnOff(BOT, "team", true, true);
  assert.equal((await links.view(BOT)).page?.why, "team_blocked");
  for (const path of [`/api/public-bots/${code}`, `/api/public-bots/${code}/terms`, `/api/public-bots/${code}/privacy`, `/b/${code}/add`, `/b/${code}/picture`]) {
    assert.equal((await api(request(path)))?.status, 404, path);
  }
  await assert.rejects(links.setText(BOT, OWNER, "terms", "new"), { code: "public_link_blocked" });
  await assert.rejects(links.setText(BOT, OWNER, "privacy", null), { code: "public_link_blocked" });
  assert.equal((await db.query("select count(*)::int as n from discord_bindings where bot = $1", [BOT])).rows[0].n, 1);
  assert.equal((await links.unblock(BOT)).page?.url, page.url);
  assert.equal((await links.publicText(code, "privacy")).text, "Saved policy");
  const ops = await publicLinksReport(db);
  assert.equal(ops.links[0].own_app, true); assert.equal(ops.links[0].privacy_chars, 12);
  assert.ok(ops.links[0].privacy_updated_at); assert.ok(!JSON.stringify(ops).includes("Saved policy"));
  links.options.mode = "off";
  assert.equal((await links.view(BOT)).available, false);
  for (const path of [`/api/public-bots/${code}/terms`, `/b/${code}/add`]) assert.equal((await api(request(path)))?.status, 404);
  assert.equal((await call(`/api/bots/${BOT}/public-texts/terms`, "PUT", { text: "no" }, OWNER)).status, 404);
  links.options.mode = "on";
  for (const name of [
    "discord", "camelBot", "MEE6 Bot", "camelbot", "mee6-bot", "camelbot-support", "camelai-official", "camelbots-team",
    "camelbuilder-helper", "Cámel AI official", "ＣａｍｅｌＢｏｔ-support", "camel\u200dbuilder-helper", "camelb0t", "came1ai",
    "came1bot-support", "carnelbot", "official-camelbot", "dyn0", "rnee6", "carnel-ai", "the-camelai", "pr0bot", "midj0urney",
    "camel-bot", "camel-ai", "rnidjourney", "midjoumey", "rnidjourney-bot", "midjoumey-bot", "official_camel_ai",
    "official.camel.bots", "the-camel-builder-helper",
    // One word with a camel word in it (F2).
    "camelaiofficial", "camelbotofficial", "camelbot2", "officialcamelbot", "camelBot\u2122", "carnelbuilderhelper",
  ]) {
    await db.query("update discord_bots set name = $2 where bot = $1", [BOT, name]);
    assert.equal((await links.view(BOT)).page?.why, "name_reserved", name);
    await assert.rejects(links.page(code), { code: "link_off" });
    assert.equal((await call(`/api/public-bots/${code}/terms`)).status, 404);
    assert.equal((await api(request(`/b/${code}/add`)))?.status, 404);
  }
  for (const name of [
    "mee6-premium", "camel", "camel-dice", "camel-support", "camel-bottle", "camel-botany", "camel-aid", "camel-air",
    "camel-aim", "camel-aisle", "came-lair", "midjourney-helper", "mee6-official", "corner-bot", "turnip",
    "learn-bot", "camel-staff", "camel-official", "camel-team", "vvick", "clyno", "nnee6", "m1djourney", "d1scord",
  ]) {
    await db.query("update discord_bots set name = $2 where bot = $1", [BOT, name]);
    assert.equal((await links.view(BOT)).page?.url, page.url, `${name} is not reserved`);
    assert.equal((await links.page(code)).name, name);
    assert.equal((await call(`/api/public-bots/${code}/terms`)).status, 200);
  }
  await db.query("update discord_bots set name = 'mochi' where bot = $1", [BOT]);
  await db.query("delete from bot_releases where bot = $1", [BOT]);
  assert.equal((await links.view(BOT)).page?.why, "not_live");
  await assert.rejects(links.publicText(code, "privacy"), { code: "link_off" });
  await db.query("delete from app_bots where bot = $1", [BOT]);
  assert.equal((await db.query("select count(*)::int as n from bot_public_texts where bot = $1", [BOT])).rows[0].n, 0);
});

test("an own-app page shows its app's About me, else the bot's description, never the hidden Camel's-app bio (A1)", async () => {
  const { db, links } = await fixture(true);
  const code = new URL((await links.view(BOT)).page!.url!).pathname.split("/").at(-1)!;
  await db.query("insert into bot_profiles (bot, bio, set_by) values ($1, 'Hidden bio from Camel''s app', $2)", [BOT, OWNER]);
  await db.query("update discord_apps set description = 'Welcomes people to Cozy Corner.' where application_id = $1", [APP]);
  await db.query("update discord_bots set description = 'Rolls dice.' where bot = $1", [BOT]);
  assert.equal((await links.publicBot(code)).bot.about, "Welcomes people to Cozy Corner.");
  await db.query("update discord_apps set description = '' where application_id = $1", [APP]);
  assert.equal((await links.publicBot(code)).bot.about, "Rolls dice.");
  await db.query("update discord_bots set description = null where bot = $1", [BOT]);
  assert.equal((await links.publicBot(code)).bot.about, null);
});

test("an own-app page shows its app's Discord avatar, else the emoji, never the picture uploaded on Camel's app (T3)", async () => {
  const { db, links, api, request } = await fixture(true);
  const code = new URL((await links.view(BOT)).page!.url!).pathname.split("/").at(-1)!;
  await db.query("update app_bots set picture_hash = repeat('a', 64) where bot = $1", [BOT]);
  assert.equal((await links.publicBot(code)).bot.picture, null);
  assert.equal((await api(request(`/b/${code}/picture`)))?.status, 404);
  await db.query("update discord_apps set avatar = 'abc123' where application_id = $1", [APP]);
  assert.equal((await links.publicBot(code)).bot.picture, `https://cdn.discordapp.com/avatars/${APP}/abc123.png?size=256`);
  const page = await (await api(request(`/api/public-bots/${code}`)))!.json();
  assert.equal(page.bot.picture, `https://cdn.discordapp.com/avatars/${APP}/abc123.png?size=256`);
  assert.equal((await api(request(`/b/${code}/picture`)))?.status, 404);
});

test("Camel's app: a camel-looking name can't turn a link on, and a link already on keeps working (S4)", async () => {
  const { db, links } = await fixture(false);
  await db.query("insert into bot_profiles (bot, bio, set_by) values ($1, 'Rolls dice for the table.', $2)", [BOT, OWNER]);
  const on = await links.turnOn(BOT, OWNER);
  const code = new URL(on.url!).pathname.split("/").at(-1)!;
  // Its server look's About me is Camel's app's About text.
  assert.equal((await links.publicBot(code)).bot.about, "Rolls dice for the table.");
  await db.query("update discord_bots set name = 'camelaiofficial' where bot = $1", [BOT]);
  assert.equal((await links.view(BOT)).on, true);
  assert.equal((await links.live(code)).name, "camelaiofficial");
  assert.equal((await links.page(code)).name, "camelaiofficial");
  await links.turnOff(BOT, OWNER, false);
  const off = await links.view(BOT);
  assert.equal(off.canTurnOn, false); assert.equal(off.on === false && !off.canTurnOn ? off.why : null, "name_reserved");
  await assert.rejects(links.turnOn(BOT, OWNER), { status: 409, code: "name_reserved", message: "Pick a name that doesn't look like camelBot's, Discord's or another bot's." });
  for (const name of ["camel-bottle", "camel-aid", "mochi"]) {
    await db.query("update discord_bots set name = $2 where bot = $1", [BOT, name]);
    assert.equal((await links.view(BOT)).canTurnOn, true, name);
  }
  assert.equal((await links.turnOn(BOT, OWNER)).on, true);
});

test("the owner and editor get page refusal reasons even before an own-app code exists", async () => {
  const { db, links, call } = await fixture(true);
  await db.query("delete from bot_releases where bot = $1", [BOT]);
  const read = async (why: string) => {
    for (const user of [OWNER, EDITOR]) {
      const response = await call(`/api/bots/${BOT}/public-link`, "GET", undefined, user);
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.page, { ownApp: true, portalUrl: `https://discord.com/developers/applications/${APP}/information`,
        url: null, terms: null, privacy: null, why });
    }
  };
  await read("not_live");
  assert.deepEqual((await db.query("select code from bot_public_links where bot = $1", [BOT])).rows, []);
  await links.turnOff(BOT, "team", false, true);
  await read("team_blocked");
  await links.unblock(BOT);
  await db.query("insert into bot_releases (bot, version, released_at) values ($1, 1, $2)", [BOT, releasedAt]);
  await db.query("update discord_bots set name = 'camelb0t' where bot = $1", [BOT]);
  await read("name_reserved");
  await db.query("update discord_bots set name = 'mochi' where bot = $1", [BOT]);
  // The display name of Camel's-app server look is hidden on its own app, and isn't the page's (A1): no refusal.
  await db.query("insert into bot_profiles (bot, display_name, set_by) values ($1, 'Discord Support', $2)", [BOT, OWNER]);
  for (const user of [OWNER, EDITOR]) {
    const { body } = await call(`/api/bots/${BOT}/public-link`, "GET", undefined, user);
    assert.equal(body.page.why, undefined); assert.ok(body.page.url); assert.ok(body.page.terms);
  }
  links.options.mode = "off";
  const off = await call(`/api/bots/${BOT}/public-link`, "GET", undefined, OWNER);
  assert.equal(off.body.available, false);
  assert.equal(off.body.page, null);
});
