// The page's five methods and the setup card use the same operations. Compare their saved state and external acts,
// then exercise the page-only checks, real history writers, pruning and Camel's app rules (#819).
import { test } from "node:test";
import assert from "node:assert/strict";
import { feedState } from "../templates/lib/streams/youtube.ts";
import { ALERT_FAILED, NO_ALERTS_CHANNEL } from "../templates/lib/streams/deliver.ts";
import { OVER_SHARE } from "../templates/lib/streams/store.ts";
import { NOT_LISTED, SHORTS_OVER } from "../templates/lib/streams/setup.ts";
import { SETTINGS } from "../templates/lib/streams/settings.ts";
import { logPrefix, LOG_KEEP, type LogEntry } from "../templates/lib/streams/history.ts";
import {
  addChannels, addRow, ALERTS, answer, bo, call, cy, DAY, feedUrl, HOUR, IDS, kv, logEntry, logRows, logs, MANAGED, MEMBERS, ok, OTHER_ALERTS, OTHER_PING, PAGE,
  pageBot, PING, pool, problems, putKv, QUIET, read, refused, rowFor, rows, seedServer, seedYouTubeRows, sent, sends, serverReads, setStreams,
  RETRO, setup, skip, streamsHosts, streamsSettings, sweep, TemplateRig, UC, YT, YT_SHORTS, type Answer, type Args, type Run,
} from "./templates-streams-page-rig.ts";

const options = { skip, timeout: 180_000 }, opened: TemplateRig[] = [];
type Bot = Awaited<ReturnType<typeof pageBot>>;
const words: string[] = [];
const start = async (storage: "bot" | "server" = "server") => {
  const bot = await pageBot(storage); opened.push(bot.rig); return bot;
};
test.after(async () => { for (const rig of opened) rig.close(); await pool.close(); });
const method = (rig: TemplateRig, name: string, args: Args) => rig.pageAs("owner", "method", `streams_${name}`, args);
async function done(rig: TemplateRig, name: string, args: Args, expected: string) {
  const result = await call(rig, name, args); words.push(result.done); assert.equal(result.done, expected); return rig.runs.at(-1)!;
}
async function no(rig: TemplateRig, name: string, args: Args, expected: string) {
  const before = state(rig), result = await refused(rig, name, args);
  words.push(result); assert.equal(result, expected); assert.equal(state(rig), before, "a refusal saved nothing");
  return rig.runs.at(-1)!;
}
function state(rig: TemplateRig) {
  const hasKv = rig.queryIn(null, "select name from sqlite_schema where type = 'table' and name = 'kv'").length > 0;
  return JSON.stringify({ rows: rows(rig), settings: streamsSettings(rig), problems: problems(rig),
    kv: hasKv ? rig.queryIn(null, "select key, value from kv order by key") : [] });
}
/** Random message/role ids and wall times have the same names in each twin. */
function steady(value: unknown, names: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    if (/^\s*[[{]/.test(value)) { try { return steady(JSON.parse(value), names); } catch { /* ordinary text */ } }
    let text = value;
    for (const [id, name] of names) text = text.split(id).join(name);
    return text.replace(/<t:\d+(:[a-zA-Z])?>/g, "<t:…>");
  }
  if (typeof value === "number") return value > 1e12 ? "<time>" : value;
  if (Array.isArray(value)) return value.map(item => steady(item, names));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, steady(item, names)]));
  return value;
}
function effects({ rig, twitch, feeds }: Bot, runs: Run[]) {
  const names = new Map<string, string>();
  for (const run of runs) for (const post of sends(run)) names.set(post.id, `<message ${names.size + 1}>`);
  if (runs.some(run => run.calls.some(call => call.method === "createRole"))) names.set(String(streamsSettings(rig).pingRole), "<made role>");
  return steady({ rows: rows(rig), settings: streamsSettings(rig), problems: problems(rig),
    // The owner's-server note is bookkeeping, not what the act saved: every card button notes the server
    // (index.ts interaction), while the page notes it on Add and its settings, and a refused page call undoes its note.
    kv: rig.queryIn(null, "select key, value from kv where key not like 'streams:own:%' order by key"), follows: twitch.follows, unfollows: twitch.unfollows,
    watches: feeds.watches, unwatches: feeds.unwatches, watching: [...feeds.watching].sort(),
    discord: runs.flatMap(run => run.calls.filter(call => ["send", "createRole"].includes(call.method)).map(call => [call.method, ...call.args])),
  }, names);
}
const defaults = Object.fromEntries(Object.entries(SETTINGS).map(([key, setting]) => [key, "default" in setting ? setting.default : null]));
async function base(bot: Bot) {
  setStreams(bot.rig, { ...defaults, channel: IDS.general, pingRole: PING });
  putKv(bot.rig, "page-test:sentinel", "kept");
  bot.twitch.know("sam_plays", { name: "Sam Plays" }).know("kimcooks", { name: "Kim Cooks" });
  bot.feeds.serve(YT, [{ title: "A workshop tour", link: "https://www.youtube.com/watch?v=tour", author: "Pixel Workshop", published: new Date(Date.now() - DAY).toISOString() }]).serve(YT_SHORTS);
}
// The guest reads the real UTC clock. Keep a short sequence of calls in the same window
// when comparing counts, even if the suite starts in the last few seconds of one.
async function leaveTimeInWindow(ms: number) {
  const left = ms - Date.now() % ms;
  if (left < 5_000) await new Promise(resolve => setTimeout(resolve, left));
}
async function twins(seed: (bot: Bot) => void | Promise<void>, card: (bot: Bot) => Promise<Run | Run[]>, page: (bot: Bot) => Promise<Run | Run[]>) {
  const left = await start(), right = await start();
  await leaveTimeInWindow(60_000);
  for (const bot of [left, right]) { await base(bot); await seed(bot); }
  const runSide = async (bot: Bot, act: typeof card) => { const made = await act(bot), runs = Array.isArray(made) ? made : [made]; runs.forEach(ok); return runs; };
  const cardRuns = await runSide(left, card), pageRuns = await runSide(right, page);
  assert.deepEqual(effects(right, pageRuns), effects(left, cardRuns), "page and card saved and sent the same things");
  for (const run of pageRuns) { const said = (run.outcome.result as { done: string }).done; words.push(said); }
  return { card: left, page: right, cardRuns, pageRuns };
}

test("Add channels accepts names, links and YouTube ids exactly as the card does, including where and ping picks", options, async () => {
  for (const example of [
    { links: ["sam_plays"], done: "Following Sam Plays on Twitch. I'll post in the alerts channel when they go live." },
    { links: ["https://www.twitch.tv/kimcooks"], done: "Following Kim Cooks on Twitch. I'll post in the alerts channel when they go live." },
    { links: [UC], done: "Following Pixel Workshop on YouTube. New videos go to the alerts channel, usually within 15 minutes." },
    // Both picks are already the server's saved settings.
    { links: ["sam_plays"], where: IDS.general, ping: PING, done: "Following Sam Plays on Twitch. I'll post in the alerts channel when they go live. Their alerts ping the role you picked." },
  ]) {
    const result = await twins(() => {}, async ({ rig }) => { const { id } = await setup(rig); return addChannels(rig, example.links, { ...example, messageId: id }); },
      ({ rig }) => method(rig, "add", { links: example.links.join("\n"), ...(example.where ? { streams_where: example.where, streams_ping: example.ping } : {}) }));
    assert.equal((result.pageRuns[0]!.outcome.result as { done: string }).done, example.done);
    assert.equal(rows(result.page.rig).length, 1);
  }
});

test("adding an existing channel changes its picks, while a repeat without picks and a bad line spend nothing", options, async () => {
  const seed = ({ rig }: Bot) => { addRow(rig, { platform: "twitch", key: "sam_plays", name: "Sam Plays", added_at: 1 }); };
  const pair = await twins(seed, ({ rig }) => addChannels(rig, ["sam_plays"], { where: IDS.general, ping: PING }),
    ({ rig }) => method(rig, "add", { links: "sam_plays", streams_where: IDS.general, streams_ping: PING }));
  assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, "Sam Plays is already on the list. I changed where it posts and who it pings.");
  assert.equal(rowFor(pair.page.rig, "twitch", "sam_plays")!.post_channel, IDS.general);
  for (const [links, expected] of [["sam_plays", "Sam Plays is already on the list."],
    ["bad link!", "I can't read bad link!. Paste a Twitch name or link, or a YouTube channel link."]]) {
    const before = state(pair.card.rig); ok(await addChannels(pair.card.rig, [links!])); assert.equal(state(pair.card.rig), before);
    await no(pair.page.rig, "add", { links }, expected!);
  }
});

test("missing Twitch channels return done and keep both lookups", options, async () => {
  const { rig, twitch } = await start();
  await leaveTimeInWindow(60_000);
  await done(rig, "add", { links: "missing_one\nmissing_two" },
    "Twitch has no channel called missing_one. Check the spelling. Twitch has no channel called missing_two. Check the spelling.");
  assert.deepEqual(twitch.asked("channel"), ["channel:missing_one", "channel:missing_two"]);
  assert.equal(usage(rig)?.n, 2);
  assert.deepEqual(rows(rig), []);
});

test("Add channels takes the first ten of twelve lines and stops at the server's twenty-five-channel cap", options, async () => {
  const links = Array.from({ length: 12 }, (_, i) => `stream_${i}`);
  const pair = await twins(bot => { for (const [i, login] of links.entries()) bot.twitch.know(login, { name: String.fromCharCode(65 + i) }); },
    ({ rig }) => addChannels(rig, links), ({ rig }) => method(rig, "add", { links: links.join("\n") }));
  assert.deepEqual(rows(pair.page.rig).map(row => row.key).sort(), links.slice(0, 10).sort());
  assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done,
    "Following A, B, C, D, E, F, G, H, I and J on Twitch. I'll post in the alerts channel when they go live. I added the first 10. Add the rest in another form.");
  for (const bot of [pair.card, pair.page]) for (let i = 10; i < 25; i++) addRow(bot.rig, { platform: "twitch", key: `full_${i}`, added_at: 1 });
  const before = state(pair.card.rig); ok(await addChannels(pair.card.rig, ["kimcooks"])); assert.equal(state(pair.card.rig), before);
  await no(pair.page.rig, "add", { links: "kimcooks" }, "This server follows 25 channels, the most it can. Remove one first.");
});

test("two other servers share ten YouTube feeds and the owner's server can still add", options, async () => {
  const { rig, feeds } = await start();
  const ownerGuild = "100000000000000099";
  seedYouTubeRows(rig, 10, ownerGuild);
  await call(rig, "settings", { part: "alerts" }, "owner", { guild: ownerGuild });
  assert.ok(kv(rig, `streams:own:${ownerGuild}`));
  feeds.serve(YT).serve(feedUrl(RETRO));
  seedYouTubeRows(rig, 5);
  for (let i = 0; i < 3; i++) addRow(rig, { platform: "youtube", key: `UC${String(i).padStart(22, "b")}` }, IDS.guildB);
  // This channel is also in A. Only its first subscription uses a feed.
  addRow(rig, { platform: "youtube", key: UC }, IDS.guildB);
  rig.othersServer = true;
  await call(rig, "add", { links: UC });
  await call(rig, "add", { links: RETRO }, "otherServer");
  for (const guild of [IDS.guildA, IDS.guildB]) assert.equal(kv(rig, `streams:own:${guild}`), undefined);
  assert.equal(rows(rig).length, 6);
  assert.equal(rows(rig, IDS.guildB).length, 5);
  const next = `UC${"n".repeat(22)}`;
  for (const who of ["owner", "otherServer"] as const) {
    assert.equal(await refused(rig, "add", { links: next }, who), OVER_SHARE);
  }
  assert.deepEqual(feeds.reads, [YT, feedUrl(RETRO)]);
  rig.othersServer = false;
  feeds.serve(feedUrl(next));
  await call(rig, "add", { links: next }, "owner", { guild: ownerGuild });
  assert.equal(rows(rig, ownerGuild).length, 11);
});

test("following an already pooled channel at ten feeds uses no extra feed", options, async () => {
  const { rig, feeds } = await start();
  rig.othersServer = true;
  await setup(rig);
  feeds.serve(YT).serve(feedUrl(RETRO));
  await call(rig, "add", { links: UC });
  await call(rig, "add", { links: RETRO }, "otherServer");
  seedYouTubeRows(rig, 8);
  const before = usage(rig, "others");
  feeds.clear();
  await call(rig, "add", { links: UC }, "otherServer");
  assert.equal(rowFor(rig, "youtube", UC, IDS.guildB)?.source, "staff");
  assert.deepEqual([feeds.reads, feeds.watches], [[], []]);
  assert.deepEqual(usage(rig, "others"), before);
});

test("page settings keep the owner's note until the bot's app can read the server", options, async () => {
  const { rig } = await start();
  const note = `streams:own:${IDS.guildA}`, settings = { part: "alerts" };
  await call(rig, "settings", settings);
  const original = kv(rig, note);
  assert.ok(original);
  rig.othersServer = true;
  rig.refusals.set(`getServer:${IDS.guildA}`, "Discord refused it: 404 (10004) Unknown Guild");
  await call(rig, "settings", settings);
  assert.deepEqual(kv(rig, note), original);
  const before = state(rig), slowDown = "slow down: a bot can make 200 Discord actions per 10 s";
  rig.refusals.set(`getServer:${IDS.guildA}`, slowDown);
  const failed = await method(rig, "settings", { ...settings, streams_channel: ALERTS });
  assert.equal(failed.outcome.ok, false);
  assert.ok(failed.outcome.error?.includes(slowDown), failed.outcome.error);
  assert.equal(state(rig), before);
  rig.refusals.delete(`getServer:${IDS.guildA}`);
  await call(rig, "settings", settings);
  assert.equal(kv(rig, note), undefined);
});

test("a page Add of ten links checks the owner's note once when the app is missing", options, async () => {
  const { rig, twitch } = await start();
  const note = `streams:own:${IDS.guildA}`, original = { at: 1 };
  putKv(rig, note, original);
  rig.othersServer = true;
  rig.refusals.set(`getServer:${IDS.guildA}`, "ctx.discord.getServer reads only servers the bot is added to");
  // Adding back blocked channels checks others' share for every link without spending a lookup.
  const links = Array.from({ length: 10 }, (_, i) => `stream_${i}`);
  for (const key of links) addRow(rig, { platform: "twitch", key, source: "member", state: "blocked" });
  const run = ok(await method(rig, "add", { links: links.join("\n") }));
  assert.deepEqual(twitch.follows, links);
  assert.deepEqual(serverReads(run), [IDS.guildA]);
  assert.deepEqual(kv(rig, note), original);
});

test("a duplicate page Add after a server changes hands keeps the owner note deletion", options, async () => {
  const { rig, feeds } = await start();
  feeds.serve(YT);
  rig.othersServer = false;
  await call(rig, "add", { links: UC });
  const note = `streams:own:${IDS.guildA}`;
  assert.ok(kv(rig, note));
  const before = rows(rig);
  seedYouTubeRows(rig, 9, IDS.guildB);

  rig.othersServer = true;
  feeds.clear();
  const repeat = `${UC} is already on the list.`;
  assert.equal((await call(rig, "add", { links: UC }, "manager")).done, repeat);
  assert.equal(kv(rig, note), undefined);
  assert.deepEqual(rows(rig), before);
  assert.equal(await refused(rig, "add", { links: UC }, "manager"), repeat);
  assert.equal(await refused(rig, "add", { links: RETRO }, "otherServer"), OVER_SHARE);
  assert.equal(usage(rig, "others"), undefined);
  assert.deepEqual(feeds.calls, []);
});

test("a fresh bot can take its first page Add in someone else's server", options, async () => {
  const { rig, feeds } = await start();
  rig.othersServer = true;
  feeds.serve(YT);
  await call(rig, "add", { links: UC }, "manager");
  assert.equal(rowFor(rig, "youtube", UC)?.source, "staff");
  assert.deepEqual(feeds.reads, [YT]);
});

for (const visit of ["opens setup", "adds a channel", "turns on Shorts in Discord"]) test(`an unseen server's ten feeds count until the owner ${visit} there`, options, async () => {
  const { rig, feeds } = await start();
  seedYouTubeRows(rig, 10, IDS.guildB);
  rig.othersServer = true;
  await setup(rig);
  feeds.serve(YT).serve(feedUrl(RETRO));
  assert.equal(await refused(rig, "add", { links: UC }, "manager"), OVER_SHARE);
  assert.deepEqual(feeds.reads, []);
  assert.equal(rowFor(rig, "youtube", UC), undefined);
  assert.equal(kv(rig, `streams:own:${IDS.guildB}`), undefined);

  rig.othersServer = false;
  if (visit === "opens setup") await setup(rig, IDS.guildB);
  else if (visit === "adds a channel") {
    await call(rig, "add", { links: RETRO }, "owner", { guild: IDS.guildB });
    assert.equal(rowFor(rig, "youtube", RETRO, IDS.guildB)?.source, "staff");
  } else {
    const panel = ok(await rig.command("settings", {}, { guild: IDS.guildB }));
    ok(await rig.click("core:s:flip:streams:shorts", { guild: IDS.guildB, messageId: rig.lastMessageId(panel) }));
    assert.equal(streamsSettings(rig, IDS.guildB).shorts, true);
  }
  assert.ok(kv(rig, `streams:own:${IDS.guildB}`));
  rig.othersServer = true;
  feeds.clear();
  await call(rig, "add", { links: UC }, "manager");
  assert.equal(rowFor(rig, "youtube", UC)?.source, "staff");
  assert.equal(kv(rig, `streams:own:${IDS.guildA}`), undefined);
  assert.deepEqual(feeds.reads, [YT]);
});

test("two other servers share fifty distinct Twitch channels, excluding blocked and FEATURED rows", options, async () => {
  const { rig, twitch } = await start();
  rig.othersServer = true;
  await setup(rig);
  twitch.know("shared").know("last");
  for (const who of ["owner", "otherServer"] as const) await call(rig, "add", { links: "shared" }, who);
  for (let i = 0; i < 23; i++) addRow(rig, { platform: "twitch", key: `staff_${i}` });
  addRow(rig, { platform: "twitch", key: "active_member", source: "member", member_id: IDS.bo });
  for (let i = 0; i < 24; i++) addRow(rig, { platform: "twitch", key: `member_${i}`, source: "member",
    member_id: String(300000000000000100n + BigInt(i)) }, IDS.guildB);
  addRow(rig, { platform: "twitch", key: "removed", source: "member", member_id: IDS.cy, state: "blocked" });
  addRow(rig, { platform: "twitch", key: "featured", source: "config" }, IDS.guildB);
  await call(rig, "add", { links: "last" }, "otherServer");
  assert.equal(rowFor(rig, "twitch", "last", IDS.guildB)?.state, "on");
  twitch.clear();
  for (const who of ["owner", "otherServer"] as const) assert.equal(await refused(rig, "add", { links: "next" }, who), OVER_SHARE);
  await no(rig, "add", { links: "removed" }, OVER_SHARE);
  assert.equal(rowFor(rig, "twitch", "removed")?.state, "blocked");
  await call(rig, "add", { links: "staff_0", streams_where: ALERTS });
  assert.equal(rowFor(rig, "twitch", "staff_0")?.post_channel, ALERTS);
  await call(rig, "add", { links: "active_member" });
  const promoted = rowFor(rig, "twitch", "active_member")!;
  assert.deepEqual([promoted.source, promoted.member_id, promoted.state], ["staff", null, "on"]);
  assert.deepEqual(twitch.calls, []);
});

const lookupWait = "Wait a minute before adding more channels.";
const handlesUsed = "This server has looked up as many YouTube @names as it may today. Paste the channel's link instead, like youtube.com/channel/UC…";
const handlesUsedOthers = "Servers the bot's owner doesn't run have used today's YouTube @name lookups. Paste the channel's link instead, like youtube.com/channel/UC…";
const lookups = (rig: TemplateRig) => rig.fetches.map(fetch => new URL(fetch.url).searchParams.get("forHandle"));
const otherGuilds = [IDS.guildB, "100000000000000003", "100000000000000004"] as const;
const usageKey = (scope: string = IDS.guildA) => `streams:lookups:${scope}`;
const usage = (rig: TemplateRig, scope: string = IDS.guildA) => kv<{ minute: number; n: number; day: number; handles: number }>(rig, usageKey(scope));
// Age the saved window between events, as the cooldown tests age core_cooldowns.
function nextMinute(rig: TemplateRig, scope: string = IDS.guildA) {
  rig.execIn(null, "update kv set value = json_set(value, '$.minute', -1) where key = ?", usageKey(scope));
}

test("three other servers share five lookups a minute across card and page, while the owner's server still gets twenty", options, async () => {
  const { rig, twitch } = await start();
  await setup(rig);
  addRow(rig, { platform: "twitch", key: "existing" }, IDS.guildB);
  rig.othersServer = true;
  await leaveTimeInWindow(60_000);
  ok(await addChannels(rig, ["first", "second"], { guild: otherGuilds[0] }));
  await call(rig, "add", { links: "third" }, "otherServer", { guild: otherGuilds[1] });
  ok(await addChannels(rig, ["fourth", "fifth"], { guild: otherGuilds[2] }));
  assert.deepEqual(twitch.asked("channel"), ["channel:first", "channel:second", "channel:third", "channel:fourth", "channel:fifth"]);
  assert.equal(usage(rig, "others")?.n, 5);
  for (const guild of otherGuilds) {
    assert.equal(await refused(rig, "add", { links: "sixth" }, "otherServer", { guild }), lookupWait);
    assert.equal(usage(rig, guild), undefined);
  }
  // A repeat of an existing row would save its new pick without a lookup. It must not run after the wait.
  assert.ok(answer(await addChannels(rig, ["sixth", "existing"], { guild: IDS.guildB, where: OTHER_ALERTS })).includes(lookupWait));
  assert.equal(rowFor(rig, "twitch", "existing", IDS.guildB)?.post_channel, null);
  assert.equal(twitch.asked("channel").length, 5);

  rig.othersServer = false;
  twitch.clear();
  const links = Array.from({ length: 20 }, (_, i) => `missing_${i}`);
  for (let i = 0; i < links.length; i += 10) ok(await addChannels(rig, links.slice(i, i + 10)));
  await no(rig, "add", { links: "next" }, lookupWait);
  assert.deepEqual(twitch.asked("channel"), links.map(name => `channel:${name}`));
  assert.equal(usage(rig)?.n, 20);
  assert.equal(usage(rig, "others")?.n, 5);
  const secondOwn = "100000000000000005";
  await call(rig, "add", { links: "missing" }, "owner", { guild: secondOwn });
  assert.equal(usage(rig, secondOwn)?.n, 1);

  rig.othersServer = true;
  nextMinute(rig, "others");
  twitch.know("next");
  await call(rig, "add", { links: "next" }, "otherServer");
  assert.equal(rowFor(rig, "twitch", "next", IDS.guildB)?.source, "staff");
  assert.equal(usage(rig, "others")?.n, 1);

  rig.othersServer = false;
  nextMinute(rig);
  await call(rig, "add", { links: "next" });
  assert.equal(rowFor(rig, "twitch", "next")?.source, "staff");
  assert.equal(usage(rig)?.n, 1);
});

test("a member's Check shares the five Twitch reads with Add in another server", options, async () => {
  const { rig, twitch } = await start();
  rig.othersServer = true;
  setStreams(rig, { memberAdds: true });
  for (const [user, login] of [[bo, "bo_live"], [cy, "cy_live"]] as const) {
    ok(await rig.click("streams:link", { user }));
    const form = await rig.click("streams:linkform", { user, modal: "streams-link", fields: { link: login } });
    const code = /Add \*\*(cb-[A-Z0-9]{5})\*\*/.exec(answer(form))?.[1];
    assert.ok(code);
    twitch.know(login, { description: code });
  }
  assert.equal(usage(rig, "others"), undefined);
  assert.deepEqual(twitch.calls, []);
  await leaveTimeInWindow(60_000);
  await call(rig, "add", { links: "one\ntwo\nthree\nfour" }, "otherServer");
  assert.equal(usage(rig, "others")?.n, 4);
  twitch.clear();
  ok(await rig.click("streams:proof", { user: bo }));
  assert.equal(rowFor(rig, "twitch", "bo_live")?.member_id, IDS.bo);
  assert.deepEqual(twitch.calls, ["channel:bo_live", "follow:bo_live"]);
  const atLimit = usage(rig, "others");
  assert.equal(atLimit?.n, 5);
  twitch.clear();
  assert.equal(answer(await rig.click("streams:proof", { user: cy })), "Lots of channels are being added right now. Try again in a minute.");
  assert.deepEqual(twitch.calls, []);
  assert.equal(rowFor(rig, "twitch", "cy_live"), undefined);
  assert.deepEqual(usage(rig, "others"), atLimit);
});

for (const [others, minuteLimit, dayLimit] of [[false, 20, 100], [true, 5, 20]] as const) {
  const server = others ? "three other servers together" : "the owner's server";
  test(`Add stops before YouTube @name ${dayLimit + 1} in ${server}`, options, async () => {
    const { rig } = await start();
    rig.othersServer = others;
    await setup(rig);
    rig.secrets.add("YOUTUBE_KEY");
    await leaveTimeInWindow(DAY);
    const scope = others ? "others" : IDS.guildA, who = others ? "otherServer" : "owner";
    const batch = Array<string>(Math.min(10, minuteLimit)).fill("@missing");
    for (let i = 0; i < dayLimit; i += batch.length) {
      const guild = others ? otherGuilds[(i / batch.length) % otherGuilds.length]! : IDS.guildA;
      const result = await call(rig, "add", { links: batch.join("\n") }, who, { guild });
      assert.equal(result.done, "I can't find that YouTube channel. Paste its link, like youtube.com/channel/UC…");
      assert.equal(usage(rig, scope)?.handles, i + batch.length);
      nextMinute(rig, scope);
    }
    for (const guild of others ? otherGuilds : [IDS.guildA]) {
      assert.equal(await refused(rig, "add", { links: "@one_more" }, who, { guild }), others ? handlesUsedOthers : handlesUsed);
      assert.deepEqual(rows(rig, guild), []);
    }
    assert.deepEqual(lookups(rig), Array(dayLimit).fill("@missing"));
    rig.execIn(null, "update kv set value = json_set(value, '$.day', -1) where key = ?", usageKey(scope));
    await call(rig, "add", { links: "@tomorrow" }, who);
    assert.equal(lookups(rig).at(-1), "@tomorrow");
    assert.equal(usage(rig, scope)?.handles, 1);
  });
}

test("a new YouTube id costs one lookup, or two with a 404 fallback, and a watched id costs none", options, async () => {
  const { rig, feeds } = await start();
  feeds.serve(feedUrl(RETRO)).serve(feedUrl(UC, "all"));
  await leaveTimeInWindow(60_000);
  await call(rig, "add", { links: RETRO });
  assert.equal(usage(rig)?.n, 1);
  await call(rig, "add", { links: UC });
  assert.equal(usage(rig)?.n, 3);
  assert.deepEqual(feeds.reads, [feedUrl(RETRO), YT, feedUrl(UC, "all")]);
  feeds.clear();
  rig.othersServer = true;
  await call(rig, "add", { links: UC }, "otherServer");
  assert.equal(rowFor(rig, "youtube", UC, IDS.guildB)?.source, "staff");
  assert.equal(usage(rig, "others"), undefined);
  rig.othersServer = false;
  const before = usage(rig);
  await call(rig, "add", { links: UC, streams_where: ALERTS });
  await no(rig, "add", { links: UC }, `${UC} is already on the list.`);
  assert.deepEqual(usage(rig), before);
  assert.equal(usage(rig, IDS.guildB), undefined);
  assert.deepEqual(feeds.reads, []);
});

test("an uploads 404 on the fifth lookup keeps the count and waits before reading the channel feed", options, async () => {
  const { rig, feeds } = await start();
  rig.othersServer = true;
  await setup(rig);
  await leaveTimeInWindow(60_000);
  ok(await addChannels(rig, ["one", "two", "three", "four"]));
  feeds.serve(feedUrl(UC, "all"));
  assert.equal((await call(rig, "add", { links: UC }, "otherServer")).done, lookupWait);
  assert.equal(usage(rig, "others")?.n, 5);
  assert.equal(await refused(rig, "add", { links: UC }, "manager"), lookupWait);
  assert.deepEqual(feeds.reads, [YT]);
  assert.deepEqual(feeds.watches, []);
  assert.equal(rowFor(rig, "youtube", UC, IDS.guildB), undefined);
});

test("an @name spends nothing without a key, a free list slot and room in the shared pool", options, async () => {
  const { rig } = await start();
  assert.match((await call(rig, "add", { links: "@pixel" })).done, /For a YouTube @name, I need the channel's ID/);
  assert.ok(kv(rig, `streams:own:${IDS.guildA}`));
  rig.secrets.add("YOUTUBE_KEY");
  seedYouTubeRows(rig, 25);
  await no(rig, "add", { links: "@pixel" }, "This server follows 25 channels, the most it can. Remove one first.");
  await setup(rig);
  seedYouTubeRows(rig, 10, IDS.guildB);
  rig.othersServer = true;
  assert.equal(answer(await addChannels(rig, ["@pixel"], { guild: IDS.guildB })), OVER_SHARE);
  assert.equal(await refused(rig, "add", { links: "@pixel" }, "otherServer"), OVER_SHARE);
  assert.deepEqual(lookups(rig), []);
  for (const scope of [IDS.guildA, IDS.guildB, "others"]) assert.equal(usage(rig, scope), undefined);
});

test("consecutive @names can resolve and add channels without a wait", options, async () => {
  const { rig, feeds } = await start();
  rig.secrets.add("YOUTUBE_KEY");
  await leaveTimeInWindow(60_000);
  for (const [handle, id] of [["@pixel", UC], ["@retro", RETRO]] as const) {
    streamsHosts(rig).handles.set(handle, { id, title: handle.slice(1) });
    feeds.serve(feedUrl(id));
    await call(rig, "add", { links: handle });
    assert.equal(rowFor(rig, "youtube", id)?.name, handle.slice(1));
  }
  assert.deepEqual(lookups(rig), ["@pixel", "@retro"]);
  assert.equal(usage(rig)?.handles, 2);
  assert.equal(usage(rig)?.n, 4);
});

test("a YouTube quota 403 and a refused key give different answers on the page and card", options, async () => {
  const { rig } = await start();
  rig.secrets.add("YOUTUBE_KEY");
  const quota = "The YouTube key's lookups for today are used up. Paste the channel's link instead, like youtube.com/channel/UC…";
  const key = "The YouTube API key on this bot's page was refused. Its owner can save a new YOUTUBE_KEY, or paste the channel's ID here instead.";
  for (const [reason, expected] of [["quotaExceeded", quota], ["dailyLimitExceeded", quota], ["forbidden", key], ["dailyLimitExceededUnreg", key]]) {
    streamsHosts(rig).handleErrors.set("@pixel", ["unrelated", reason]);
    assert.equal(answer(await addChannels(rig, ["@pixel"])), expected);
    await done(rig, "add", { links: "@pixel" }, expected);
  }
  assert.deepEqual(rows(rig), []);
});

test("Remove deletes a staff channel and unfollows its last subscription, while a member's channel stays blocked", options, async () => {
  for (const member of [false, true]) {
    const pair = await twins(({ rig }) => { addRow(rig, { platform: "twitch", key: "sam_plays", name: "Sam Plays", added_at: 1,
      ...(member ? { source: "member", member_id: IDS.cy } : {}) }); },
    ({ rig }) => rig.click("streams:remove", { values: ["twitch:sam_plays"] }), ({ rig }) => method(rig, "remove", { id: "twitch:sam_plays" }));
    assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, member
      ? "Removed sam_plays. That member can't link it again unless you add it back." : "Stopped following Sam Plays.");
    assert.equal(rowFor(pair.page.rig, "twitch", "sam_plays")?.state, member ? "blocked" : undefined);
    assert.deepEqual(pair.page.twitch.unfollows, ["sam_plays"]);
    assert.equal(answer(await pair.card.rig.click("streams:remove", { values: ["twitch:sam_plays"] })), NOT_LISTED);
    await no(pair.page.rig, "remove", { id: "twitch:sam_plays" }, PAGE.notListed);
  }
  const bot = await start(); await base(bot);
  for (const guild of [IDS.guildA, IDS.guildB]) addRow(bot.rig, { platform: "twitch", key: "sam_plays" }, guild);
  await done(bot.rig, "remove", { id: "twitch:sam_plays" }, "Stopped following sam_plays.");
  assert.deepEqual(bot.twitch.unfollows, [], "the other server still follows it");
});

test("Test alert posts the same two messages as the card and explains working, missing and deleted ping roles", options, async () => {
  for (const [role, ending] of [[PING, PAGE.testedRole.ok], [null, PAGE.testedRole.none],
    ["400000000000000099", PAGE.testedRole.deleted]] as const) {
    const pair = await twins(({ rig }) => setStreams(rig, { memberAdds: true, memberChannel: MEMBERS, pingRole: role }),
      ({ rig }) => rig.click("streams:test"), ({ rig }) => method(rig, "run", { action: "test" }));
    assert.deepEqual(sends(pair.pageRuns[0]!).map(post => post.channel), [IDS.general, MEMBERS]);
    const expected = `${PAGE.tested(true)} ${ending}`;
    assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, expected);
    for (const post of sends(pair.pageRuns[0]!)) assert.deepEqual((post.message as { pingRoles?: string[] }).pingRoles ?? [], []);
  }
});

test("Test alert explains an unmentionable ping role and its notice points to Settings", options, async () => {
  const pair = await twins(({ rig }) => setStreams(rig, { memberAdds: true, memberChannel: MEMBERS, pingRole: QUIET }),
    ({ rig }) => rig.click("streams:test"), ({ rig }) => method(rig, "run", { action: "test" }));
  const result = (pair.pageRuns[0]!.outcome.result as { done: string }).done;
  assert.equal(result, `${PAGE.tested(true)} ${PAGE.testedRole.unpingable}`);
  const notices = (await read(pair.page.rig, "overview")).notices as Array<{ line: string }>;
  assert.deepEqual(notices, [{ id: "problem:ping-role", line: PAGE.pingRole }]);
});

const testAlert = { action: "test" };
const sendPermissions = "In Discord, open that channel's settings, then Permissions, and let the bot's role Send Messages and Embed Links.";
const expire = (rig: TemplateRig) =>
  rig.execIn(IDS.guildA, "update core_cooldowns set until = until - 10000 where module = 'streams' and name = 'test'");
const tested = (rig: TemplateRig) => kv<Record<string, number>>(rig, `streams:tested:${IDS.guildA}`);
function problem(rig: TemplateRig, purpose: string, channel = "", kind = "no_permission", detail = "Missing Permissions") {
  rig.execIn(IDS.guildA, "insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'streams', ?, ?, 1, ?, ?, ?)",
    IDS.guildA, purpose, channel, kind, detail, Date.now() - DAY);
}
async function failedRow(rig: TemplateRig, name: string, channel = ALERTS, own = false, why = "no_permission") {
  const row = addRow(rig, { platform: "twitch", key: name.toLowerCase(), name, post_channel: own ? channel : null });
  await logEntry(rig, IDS.guildA, { at: Date.now() - HOUR, kind: "failed", platform: "twitch", key: row.key, name, why, channel });
}

test("a failed Test alert keeps its count and wait", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS });
  rig.refuse.set(ALERTS, "Missing Permissions");
  const expected = `The test didn't post in the alerts channel. ${sendPermissions} ${PAGE.testedRole.none}`;
  for (const failures of [1, 2]) {
    await done(rig, "run", testAlert, expected);
    assert.deepEqual(rig.query("select kind, failures, channel_id from core_problems where purpose = 'test'"), [{ kind: "no_permission", failures, channel_id: ALERTS }]);
    assert.equal(tested(rig), undefined);
    await no(rig, "run", testAlert, PAGE.testWait);
    expire(rig);
  }
});

test("a test with no destination explains where to pick one", options, async () => {
  const { rig } = await start();
  rig.refusals.set("getServer", "No system channel");
  await done(rig, "run", testAlert, `${PAGE.testFailed("no_channel", false)} ${PAGE.testedRole.none}`);
});

test("Test alert explains missing access and a busy Discord", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS });
  rig.refuse.set(ALERTS, "Missing Access");
  await done(rig, "run", testAlert, "The test didn't post in the alerts channel. The bot can't see that channel. In Discord, open its settings, then Permissions, and let the bot's role View Channel.");
  expire(rig);
  rig.refuse.set(ALERTS, "Discord rate limit");
  await done(rig, "run", testAlert, `The test didn't post in the alerts channel. Discord was busy just then. Try again in a minute. ${PAGE.testedRole.none}`);
});

test("a failed members' test leaves the alerts test in place", options, async () => {
  const pair = await twins(({ rig }) => { setStreams(rig, { memberAdds: true, memberChannel: MEMBERS }); rig.refuse.set(MEMBERS, "Missing Permissions"); },
    ({ rig }) => rig.click("streams:test"), ({ rig }) => method(rig, "run", testAlert));
  assert.deepEqual(pair.pageRuns[0]!.outcome.result, { done: `${PAGE.tested(false)} The members' test didn't post. ${sendPermissions}` });
  assert.deepEqual(Object.keys(tested(pair.page.rig)!), [IDS.general]);
  assert.deepEqual((await read(pair.page.rig, "overview")).notices, [{ id: "problem:member-test", channel_id: MEMBERS, can_test: true,
    line: `The last test in the members' channel didn't post. ${sendPermissions} Then press Test alert.` }]);
  expire(pair.page.rig);
  pair.page.rig.refuse.clear();
  await done(pair.page.rig, "run", testAlert, `${PAGE.tested(true)} ${PAGE.fixed(1)} ${PAGE.testedRole.ok}`);
  assert.deepEqual((await read(pair.page.rig, "overview")).notices, []);
});

test("a working members' test counts even when the alerts test fails", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS, memberAdds: true, memberChannel: MEMBERS });
  problem(rig, "member-live", MEMBERS);
  rig.refuse.set(ALERTS, "Missing Permissions");
  const run = await done(rig, "run", testAlert, `The test posted in the members' channel, not the alerts channel. ${sendPermissions}`);
  assert.deepEqual(sends(run).map(post => post.channel), [MEMBERS]);
  assert.ok(!problems(rig).some(row => row.purpose === "member-live"));
  assert.deepEqual(Object.keys(tested(rig)!), [MEMBERS]);
  assert.deepEqual(rig.query("select purpose, kind, failures, channel_id from core_problems"),
    [{ purpose: "test", kind: "no_permission", failures: 1, channel_id: ALERTS }]);
});

test("a good test clears Nova's failed alert", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS });
  await failedRow(rig, "Nova");
  await failedRow(rig, "Kim", MEMBERS, true);
  const before = await read(rig, "overview");
  const line = (name: string, where: string, own: boolean) => ({ id: `failed:${where}:no_permission`, channel_id: where,
    line: PAGE.failed([name], 0, "no_permission", { test: !own, pick: own ? "own" : "alerts" }), ...(own ? {} : { can_test: true }) });
  assert.deepEqual(before.notices, [line("Kim", MEMBERS, true), line("Nova", ALERTS, false)]);
  assert.equal(before.own_trouble, 2);
  await done(rig, "run", testAlert, `${PAGE.tested(false)} ${PAGE.fixed(1)} ${PAGE.testedRole.none}`);
  const after = await read(rig, "overview");
  assert.deepEqual(after.notices, [line("Kim", MEMBERS, true)]);
  assert.equal(after.own_trouble, 1);
  assert.ok(tested(rig)![ALERTS]! > logs(rig).find(row => row.key === "nova")!.at);
});

test("a good test clears live problems only in its channel", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS });
  for (const channel of [ALERTS, "", MEMBERS]) {
    problem(rig, "live", channel);
    await call(rig, "run", testAlert);
    assert.equal(problems(rig).some(row => row.purpose === "live"), channel === MEMBERS);
    expire(rig);
  }
});

test("one alerts test clears members' trouble in the same channel", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS, memberAdds: true, memberChannel: null });
  problem(rig, "member-live", ALERTS);
  const run = await done(rig, "run", testAlert, `${PAGE.tested(false)} ${PAGE.fixed(1)} ${PAGE.testedRole.none}`);
  assert.deepEqual(sends(run).map(post => post.channel), [ALERTS]);
  assert.ok(!problems(rig).some(row => row.purpose === "member-live"));
});

test("video and panel problems never offer Test alert", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS });
  for (const purpose of ["video", "panel"]) problem(rig, purpose, ALERTS);
  const notices = (await read(rig, "overview")).notices as Answer[];
  assert.deepEqual(notices.map(line => line.id).sort(), ["problem:panel", "problem:video"]);
  assert.ok(notices.every(line => line.can_test === undefined));
});

test("without an alerts channel only the members' destination offers Test alert", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: null, memberAdds: true, memberChannel: MEMBERS });
  problem(rig, "test");
  await failedRow(rig, "Kim", MEMBERS, true);
  const notices = (await read(rig, "overview")).notices as Answer[];
  assert.deepEqual(notices.map(line => [line.id, line.channel_id, line.can_test]), [
    ["problem:test", undefined, undefined], [`failed:${MEMBERS}:no_permission`, MEMBERS, true],
  ]);
  rig.refusals.set("getServer", "No system channel");
  await call(rig, "run", testAlert);
  assert.deepEqual(sends(rig.runs.at(-1)!).map(post => post.channel), [MEMBERS]);
  assert.deepEqual((await read(rig, "overview")).notices.map((line: Answer) => line.id), ["problem:test"]);
});

test("moving a channel leaves its old refusal behind", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS });
  await failedRow(rig, "Nova");
  assert.equal((await read(rig, "overview")).own_trouble, 1);
  await call(rig, "edit", { id: "twitch:nova", streams_where: MEMBERS });
  assert.equal((await read(rig, "overview")).own_trouble, 0);
  assert.deepEqual((await read(rig, "channels", { scope: "server", show: "trouble" })).rows, []);
});

test("failures in the same channel share one notice", options, async () => {
  const { rig } = await start();
  setStreams(rig, { channel: ALERTS });
  await failedRow(rig, "Ari");
  await failedRow(rig, "Nova");
  for (const more of [0, 1]) {
    if (more) await failedRow(rig, "Zed");
    const overview = await read(rig, "overview");
    // One line, but the tile and the tab count each channel.
    assert.equal(overview.own_trouble, 2 + more);
    assert.deepEqual(overview.notices, [{ id: `failed:${ALERTS}:no_permission`, channel_id: ALERTS, can_test: true,
      line: PAGE.failed(["Ari", "Nova"], more, "no_permission", { test: true, pick: "alerts" }) }]);
    assert.ok(overview.notices[0].line.startsWith(`The last alerts for ${more ? "Ari, Nova and 1 more" : "Ari and Nova"} didn't post.`));
  }
  await failedRow(rig, "Bo", ALERTS, false, "no_access");
  const split = await read(rig, "overview");
  assert.equal(split.own_trouble, 4);
  assert.deepEqual(split.notices.map((line: Answer) => line.id), [`failed:${ALERTS}:no_permission`, `failed:${ALERTS}:no_access`]);
});

test("a missing alerts channel points to Settings", options, async () => {
  const { rig } = await start();
  addRow(rig, { platform: "twitch", key: "nova" });
  rig.refusals.set("getServer", "No system channel");
  ok(await rig.twitch("online", "nova", { title: "New run", game: "Celeste" }));
  assert.ok(problems(rig).some(row => row.purpose === "live" && row.detail === NO_ALERTS_CHANNEL));
  await call(rig, "remove", { id: "twitch:nova" });
  assert.deepEqual((await read(rig, "overview")).notices, [{ id: "problem:live", line: PAGE.postProblem("live", "no_channel", { test: false, pick: "alerts" }) }]);
});

test("Needs a look uses fixed words for stored Discord and host errors", options, async () => {
  const { rig } = await start();
  const detail = "Discord returned private server text from the host.";
  for (const [purpose, line] of [
    ["live", PAGE.postProblem("live", "other", { test: false, pick: "alerts" })],
    ["ping-role", PAGE.pingRole], ["notify-role", PAGE.notifyRole], ["shorts", PAGE.shortsOver],
    ["timer:fan", PAGE.otherProblem], ["timer:refresh", PAGE.otherProblem],
  ]) {
    problem(rig, purpose, "", "other", detail);
    assert.deepEqual((await read(rig, "overview")).notices, [{ id: `problem:${purpose}`, line }]);
    rig.exec("delete from core_problems where purpose = ?", purpose);
  }
});

test("Make a ping role matches the card, refuses an existing made role, replaces a deleted role and explains a refusal", options, async () => {
  const pair = await twins(() => {}, ({ rig }) => rig.click("streams:role"), ({ rig }) => method(rig, "run", { action: "make_role" }));
  assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, PAGE.roleMade);
  const made = String(streamsSettings(pair.page.rig).pingRole);
  assert.equal(kv(pair.page.rig, `streams:join:${IDS.guildA}`), made);
  const roles = streamsHosts(pair.page.rig).servers.get(IDS.guildA)!.roles;
  roles.push({ ...roles[0]!, id: made, name: "Stream pings" });
  await no(pair.page.rig, "run", { action: "make_role" }, PAGE.roleThere("Stream pings"));
  pair.page.rig.refusals.set("listRoles", "Discord rate limit");
  const busy = await no(pair.page.rig, "run", { action: "make_role" }, PAGE.roleFailed.busy);
  assert.deepEqual(busy.calls.filter(call => ["listRoles", "createRole"].includes(call.method)).map(call => call.method), ["listRoles"]);
  assert.equal(kv(pair.page.rig, `streams:join:${IDS.guildA}`), made);
  pair.page.rig.refusals.delete("listRoles");
  roles.pop();
  await done(pair.page.rig, "run", { action: "make_role" }, PAGE.roleMade);
  assert.notEqual(streamsSettings(pair.page.rig).pingRole, made);
  for (const [cause, error] of [
    ["busy", "Discord rate limit"], ["consent", "This server hasn't allowed the bot to manage roles."],
    ["limit", "A bot may only keep so many roles it made in a server."], ["permission", "Discord refused (50013)"],
    ["permission", "Missing Manage Roles"], ["other", "Unexpected Discord response"],
  ]) {
    pair.page.rig.refusals.set("createRole", error);
    await no(pair.page.rig, "run", { action: "make_role" }, PAGE.roleFailed[cause]);
  }
});

test("Alerts settings match the setup selects and Shorts matches the settings flip, watching its feed once", options, async () => {
  const pair = await twins(({ rig }) => setStreams(rig, { channel: ALERTS }), async ({ rig }) => {
    const { id } = await setup(rig);
    return [await rig.click("streams:where", { messageId: id, values: [IDS.general] }), await rig.click("streams:who", { messageId: id, values: [QUIET] })];
  }, ({ rig }) => method(rig, "settings", { part: "alerts", pingMode: "role", streams_channel: IDS.general, streams_ping_role: QUIET }));
  assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, PAGE.saved);
  assert.ok(problems(pair.page.rig).some(problem => problem.purpose === "ping-role"));
  const shorts = await twins(async ({ rig }) => { ok(await addChannels(rig, [UC])); }, async ({ rig }) => {
    const panel = ok(await rig.command("settings")); return rig.click("core:s:flip:streams:shorts", { messageId: rig.lastMessageId(panel) });
  }, ({ rig }) => method(rig, "settings", { part: "alerts", pingMode: "role", streams_channel: IDS.general, streams_ping_role: PING, shorts: true }));
  assert.equal(rowFor(shorts.page.rig, "youtube", UC)!.shorts, 1);
  assert.equal(shorts.page.feeds.watches.filter(url => url === YT_SHORTS).length, 1);
  await done(shorts.page.rig, "settings", { part: "alerts", pingMode: "role", streams_channel: IDS.general, streams_ping_role: PING, shorts: true }, PAGE.saved);
  assert.equal(shorts.page.feeds.watches.filter(url => url === YT_SHORTS).length, 1);
});

test("only the person who changed Shorts waits thirty seconds, and can still save other settings", options, async () => {
  const { rig, feeds } = await start();
  feeds.serve(YT);
  await call(rig, "add", { links: UC });
  const on = { part: "alerts", shorts: true }, off = { part: "alerts", shorts: false };
  const before = Date.now();
  await done(rig, "settings", on, PAGE.saved);
  const [wait] = rig.query<{ until: number }>("select until from core_cooldowns where guild = ? and module = 'streams' and name = 'shorts' and user_id = ?", IDS.guildA, IDS.ada);
  assert.ok(wait && wait.until >= before + 30_000 && wait.until <= Date.now() + 30_000);
  await no(rig, "settings", { ...off, liveMessage: "Too soon" }, "You just changed YouTube Shorts. Try again in half a minute.");
  assert.deepEqual(feeds.unwatches, []);
  await done(rig, "settings", { ...on, liveMessage: "A new line" }, PAGE.saved);
  assert.equal(streamsSettings(rig).liveMessage, "A new line");
  assert.deepEqual(feeds.watches, [YT, YT_SHORTS]);

  assert.equal((await call(rig, "settings", off, "manager")).done, PAGE.saved);
  assert.deepEqual(feeds.unwatches, [YT_SHORTS]);
  assert.equal(await refused(rig, "settings", on, "manager"), PAGE.shortsWait);
  await no(rig, "settings", on, PAGE.shortsWait);
  rig.exec("update core_cooldowns set until = until - 30000 where guild = ? and module = 'streams' and name = 'shorts' and user_id = ?", IDS.guildA, IDS.ada);
  await done(rig, "settings", on, PAGE.saved);
  assert.equal(rowFor(rig, "youtube", UC)?.shorts, 1);
  assert.deepEqual(feeds.watches, [YT, YT_SHORTS, YT_SHORTS]);
});

test("Shorts count across servers on the page and the settings card after a server changes hands", options, async () => {
  const { rig, feeds } = await start();
  rig.othersServer = false;
  await setup(rig);
  const channels = Array.from({ length: 8 }, (_, i) => `UC${String(i).padStart(22, "x")}`);
  const here = channels.slice(0, 3), there = channels.slice(3);
  for (const id of channels) feeds.serve(feedUrl(id));
  await call(rig, "add", { links: here.join("\n") });
  assert.ok(kv(rig, `streams:own:${IDS.guildA}`));
  rig.othersServer = true;
  await call(rig, "add", { links: there.join("\n") }, "otherServer");
  const shorts = { part: "alerts", shorts: true };
  const before = streamsSettings(rig);
  // The first save after the handover takes the owner note back: the no comes in words, so that stays, and nothing saves.
  assert.equal((await call(rig, "settings", { ...shorts, liveMessage: "A new line" })).done, PAGE.shortsOver);
  assert.deepEqual(streamsSettings(rig), before);
  assert.equal(kv(rig, `streams:own:${IDS.guildA}`), undefined);
  assert.equal(await refused(rig, "settings", { ...shorts, liveMessage: "A new line" }), PAGE.shortsOver);
  const panel = ok(await rig.command("settings"));
  const flip = () => rig.click("core:s:flip:streams:shorts", { messageId: rig.lastMessageId(panel) });
  ok(await flip());
  assert.equal(kv(rig, `streams:own:${IDS.guildA}`), undefined);
  assert.equal(streamsSettings(rig).shorts, true);
  assert.deepEqual(rows(rig).map(row => row.shorts), [0, 0, 0]);
  assert.deepEqual(feeds.watches, channels.map(id => feedUrl(id)));
  assert.ok(problems(rig).some(p => p.purpose === "shorts" && p.detail === SHORTS_OVER));
  assert.deepEqual((await read(rig, "overview")).notices, [{ id: "problem:shorts", line: PAGE.shortsOver }]);
  ok(await flip());
  assert.equal(streamsSettings(rig).shorts, false);
  assert.ok(!problems(rig).some(p => p.purpose === "shorts"));
  assert.deepEqual((await read(rig, "overview")).notices, []);

  await call(rig, "remove", { id: `youtube:${there[0]}` }, "otherServer");
  await done(rig, "settings", shorts, PAGE.saved);
  assert.deepEqual(rows(rig).map(row => row.shorts), [1, 1, 1]);
  assert.deepEqual(rows(rig, IDS.guildB).map(row => row.shorts), [0, 0, 0, 0]);
  for (const id of here) assert.ok(feeds.watching.has(feedUrl(id, "shorts")));
  await call(rig, "remove", { id: `youtube:${there[1]}` }, "otherServer");
  // Now there's room for a single feed. A channel with Shorts needs two.
  feeds.serve(YT);
  nextMinute(rig, "others");
  await no(rig, "add", { links: UC }, OVER_SHARE);
  await call(rig, "add", { links: UC }, "otherServer");
  assert.equal(rowFor(rig, "youtube", UC, IDS.guildB)?.shorts, 0);
});

test("two servers watching the same Shorts use one Shorts feed", options, async () => {
  const { rig, feeds } = await start();
  rig.othersServer = true;
  await setup(rig);
  const ids = Array.from({ length: 5 }, (_, i) => `UC${String(i).padStart(22, "c")}`);
  for (const id of ids) feeds.serve(feedUrl(id));
  for (const who of ["owner", "otherServer"] as const) {
    await call(rig, "settings", { part: "alerts", shorts: true }, who);
    await call(rig, "add", { links: ids[0] }, who);
  }
  await call(rig, "add", { links: ids.slice(1, 4).join("\n") });
  await call(rig, "add", { links: ids[4] }, "otherServer");
  assert.deepEqual(feeds.watches, ids.flatMap(id => [feedUrl(id), feedUrl(id, "shorts")]));
  assert.equal(rowFor(rig, "youtube", ids[4], IDS.guildB)?.shorts, 1);
  await no(rig, "add", { links: UC }, OVER_SHARE);
});

test("FEATURED uploads use no shared feed and each distinct FEATURED Shorts feed uses one", options, async () => {
  const { rig, feeds } = await start();
  rig.othersServer = true;
  await setup(rig);
  for (const key of [UC, RETRO]) addRow(rig, { platform: "youtube", key, source: "config" });
  addRow(rig, { platform: "youtube", key: UC, source: "config", shorts: 1 }, IDS.guildB);
  seedYouTubeRows(rig, 8, IDS.guildB);
  // Eight uploads and UC's Shorts leave one feed for another upload.
  const last = `UC${"n".repeat(22)}`, next = `UC${"z".repeat(22)}`;
  feeds.serve(feedUrl(last)).serve(feedUrl(next));
  await call(rig, "add", { links: last }, "otherServer");
  assert.equal(rowFor(rig, "youtube", last, IDS.guildB)?.source, "staff");
  await no(rig, "add", { links: next }, OVER_SHARE);
  const shorts = { part: "alerts", shorts: true };
  await no(rig, "settings", shorts, PAGE.shortsOver);
  // UC's Shorts are already pooled. Freeing one feed lets A add RETRO's Shorts.
  await call(rig, "remove", { id: `youtube:${last}` }, "otherServer");
  await done(rig, "settings", shorts, PAGE.saved);
  for (const key of [UC, RETRO]) assert.equal(rowFor(rig, "youtube", key)?.shorts, 1);
  assert.equal(await refused(rig, "add", { links: next }, "otherServer"), OVER_SHARE);
  assert.deepEqual(feeds.reads, [feedUrl(last)]);
});

test("Settings resets empty and whitespace messages and clears emptied channels", options, async () => {
  const bot = await start(); await base(bot);
  for (const empty of ["", " \t\n "]) {
    setStreams(bot.rig, { liveMessage: "custom", videoMessage: "custom" });
    await done(bot.rig, "settings", { part: "alerts", liveMessage: empty, videoMessage: empty, streams_channel: "" }, PAGE.saved);
    assert.equal(streamsSettings(bot.rig).liveMessage, SETTINGS.liveMessage.default);
    assert.equal(streamsSettings(bot.rig).videoMessage, SETTINGS.videoMessage.default);
    assert.equal(streamsSettings(bot.rig).channel, null);
  }
});

test("the members form saves its four fields and preserves the managed role picked in Discord", options, async () => {
  const { rig } = await start();
  const form = { part: "members", memberAdds: true, streams_member_channel: MEMBERS, memberTopic: "Minecraft", memberMature: true };
  await done(rig, "settings", form, PAGE.saved);
  const members = { memberAdds: true, memberChannel: MEMBERS, memberTopic: "Minecraft", memberMature: true };
  assert.deepEqual(streamsSettings(rig), members);
  const anyone = await read(rig, "overview");
  assert.equal(anyone.member_role_anyone, true);
  assert.equal(anyone.member_role, undefined);

  const panel = ok(await rig.command("settings"));
  ok(await rig.click("core:s:set:streams:memberRole", { messageId: rig.lastMessageId(panel), values: [MANAGED] }));
  await done(rig, "settings", { ...form, memberTopic: "Celeste" }, PAGE.saved);
  assert.deepEqual(streamsSettings(rig), { ...members, memberTopic: "Celeste", memberRole: MANAGED });
  const gated = await read(rig, "overview");
  assert.equal(gated.member_role, MANAGED);
  assert.equal(gated.member_role_anyone, undefined);

  await done(rig, "settings", { part: "members", memberAdds: false }, PAGE.saved);
  assert.deepEqual(streamsSettings(rig), { ...members, memberAdds: false, memberTopic: "Celeste", memberRole: MANAGED });
  const off = await read(rig, "overview");
  assert.equal(off.member_role, undefined);
  assert.equal(off.member_role_anyone, undefined);
});

test("a hand-made call with Who may link their own, or Edit's old form flag, is refused whole by the closed input", options, async () => {
  const { rig } = await start();
  setStreams(rig, { memberAdds: false, memberRole: MANAGED, memberChannel: ALERTS, memberTopic: "Minecraft", memberMature: false });
  addRow(rig, { platform: "twitch", key: "nova", message: "Old line" });
  for (const [name, args] of [
    ["settings", { part: "members", memberAdds: true, streams_member_role: PING, streams_member_channel: MEMBERS, memberTopic: "Celeste", memberMature: true }],
    ["settings", { part: "alerts", streams_channel: MEMBERS, streams_member_role: PING }],
    ["edit", { id: "twitch:nova", form: true, message: "New line" }],
  ] as Array<[string, Args]>) {
    const before = state(rig), run = await method(rig, name, args);
    assert.equal(run.outcome.ok, false, `${name} ${JSON.stringify(args)}`);
    assert.equal(run.outcome.reason, "request", run.outcome.error);
    assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
    assert.equal(state(rig), before, "nothing saved");
  }
});

test("Add, Edit and Settings refuse foreign picks", options, async () => {
  const bot = await start(); await base(bot); const { rig } = bot;
  addRow(rig, { platform: "twitch", key: "kimcooks", post_channel: MEMBERS, ping_role: QUIET });
  await no(rig, "edit", { id: "twitch:kimcooks", streams_ping: MEMBERS }, PAGE.pickRole);
  await no(rig, "edit", { id: "twitch:kimcooks", streams_where: QUIET }, PAGE.pickChannel);
  const forms: Array<[string, Args]> = [["add", { links: "sam_plays" }], ["edit", { id: "twitch:kimcooks" }]];
  for (const [method, args] of forms) {
    for (const channel of [OTHER_ALERTS, IDS.lounge]) await no(rig, method, { ...args, streams_where: channel }, PAGE.pickChannel);
    for (const role of [OTHER_PING, IDS.guildA, MANAGED]) await no(rig, method, { ...args, streams_ping: role }, PAGE.pickRole);
  }
  for (const channel of [OTHER_ALERTS, IDS.lounge]) {
    await no(rig, "settings", { part: "alerts", streams_channel: channel }, "Alerts channel takes a channel of this server that the bot can see (text or announcement), or none.");
  }
  for (const role of [OTHER_PING, IDS.guildA, MANAGED]) {
    await no(rig, "settings", { part: "alerts", pingMode: "role", streams_ping_role: role }, "Ping role takes a role of this server, or none.");
  }
  await no(rig, "settings", { part: "alerts", streams_channel: "abc" }, "Alerts channel takes a channel, or none.");
  await no(rig, "settings", { part: "members", memberAdds: true, streams_member_channel: "abc" }, "Members' alerts channel takes a channel, or none.");
  const managed = streamsHosts(rig).servers.get(IDS.guildA)!.roles.find(role => role.id === MANAGED)!;
  managed.managed = false;
  await call(rig, "edit", { id: "twitch:kimcooks", streams_ping: MANAGED });
  assert.equal(rowFor(rig, "twitch", "kimcooks")!.ping_role, MANAGED);
});

test("saved picks cost no reads and Settings checks a new ping role twice", options, async () => {
  const bot = await start(); await base(bot); const { rig } = bot;
  setStreams(rig, { channel: ALERTS });
  const reads = () => rig.runs.at(-1)!.calls.map(call => call.method).filter(name => ["listChannels", "getChannel", "listRoles", "getRole"].includes(name));
  await call(rig, "add", { links: "sam_plays", streams_where: ALERTS, streams_ping: PING });
  assert.deepEqual(reads(), []);
  await call(rig, "edit", { id: "twitch:sam_plays", streams_where: ALERTS, streams_ping: PING });
  assert.deepEqual(reads(), []);
  await call(rig, "settings", { part: "alerts", pingMode: "role", streams_channel: ALERTS, streams_ping_role: PING });
  assert.deepEqual(reads(), []);
  await call(rig, "add", { links: "kimcooks", streams_where: MEMBERS });
  assert.deepEqual(reads(), ["listChannels"]);
  await call(rig, "edit", { id: "twitch:sam_plays", streams_ping: QUIET });
  assert.deepEqual(reads(), ["listRoles"]);
  await call(rig, "settings", { part: "alerts", pingMode: "role", streams_channel: MEMBERS, streams_ping_role: PING });
  assert.deepEqual(reads(), ["listChannels"]);
  await call(rig, "settings", { part: "alerts", pingMode: "role", streams_channel: MEMBERS, streams_ping_role: QUIET });
  assert.deepEqual(reads(), ["listRoles", "listRoles"]);
});

test("No role clears the ping in Settings and its preview", options, async () => {
  const bot = await start(); await base(bot); const { rig } = bot;
  await no(rig, "settings", { part: "alerts", pingMode: "role" }, PAGE.pickPingRole);
  const args = { part: "alerts", pingMode: "none", streams_ping_role: PING, liveMessage: "{ping} Preview" };
  const { preview } = await read(rig, "preview", args);
  assert.equal(preview.layout[0].content, "Preview");
  assert.deepEqual(preview.pingRoles ?? [], []);
  await done(rig, "settings", args, PAGE.saved);
  assert.equal(streamsSettings(rig).pingRole, null);
  const overview = await read(rig, "overview");
  assert.equal(overview.ping_mode, "none");
  assert.equal(overview.role_line, PAGE.noPing(false, true));
});

test("Edit keeps following the server's message", options, async () => {
  const { rig } = await start();
  for (const [platform, key, setting] of [["twitch", "nova", "liveMessage"], ["youtube", UC, "videoMessage"]] as const) {
    setStreams(rig, { [setting]: "{name} from the server" });
    addRow(rig, { platform, key, message: "Old line" });
    const args = { id: `${platform}:${key}` };
    await call(rig, "edit", { ...args, message: "{name} from the server" });
    assert.equal(rowFor(rig, platform, key)!.message, null);
    setStreams(rig, { [setting]: "Updated server line" });
    assert.equal((await read(rig, "preview", args)).message, "Updated server line");
    await call(rig, "edit", { ...args, message: "Own line" });
    assert.equal(rowFor(rig, platform, key)!.message, "Own line");
  }
});

test("Remove keeps underscores in a channel name", options, async () => {
  const { rig } = await start();
  addRow(rig, { platform: "twitch", key: "xx__gamer" });
  await done(rig, "remove", { id: "twitch:xx__gamer" }, "Stopped following xx__gamer.");
});

test("Edit previews Kim's next real alert and saves its destination, role and line, with clear refusals for rows it cannot edit", options, async () => {
  const bot = await start(), { rig, twitch } = bot; const seed = await seedServer(rig);
  const args = { id: seed.ids.kim, streams_where: IDS.general, streams_ping: PING, message: "{ping} {name}: {title}" };
  const preview = await read(rig, "preview", args);
  await done(rig, "edit", args, PAGE.savedChannel("Kim Cooks"));
  twitch.know("kimcooks", { name: "Kim Cooks" }).goLive("kimcooks", { title: "Sunday pasta from scratch", game: "Food & Drink" });
  const posted = ok(await rig.twitch("online", "kimcooks", { name: "Kim Cooks" }));
  assert.equal(sends(posted)[0]!.channel, IDS.general);
  assert.equal((sends(posted)[0]!.message as { layout: Array<{ content?: string }> }).layout[0]!.content, preview.preview.layout[0].content);
  assert.match(sent(posted, IDS.general), new RegExp(`<@&${PING}> Kim Cooks: Sunday pasta from scratch`));
  await no(rig, "edit", { id: seed.ids.cy }, PAGE.memberRow);
  addRow(rig, { platform: "twitch", key: "b_only" }, IDS.guildB);
  for (const id of ["twitch:b_only", "twitch:unknown"]) await no(rig, "edit", { id }, PAGE.notListed);
  const before = state(rig), tooLong = await method(rig, "edit", { id: seed.ids.kim, message: "x".repeat(301) });
  assert.equal(tooLong.outcome.reason, "request", "301 characters are rejected by the input schema before PAGE.messageLong");
  assert.deepEqual([tooLong.sql, tooLong.calls], [[], []]); assert.equal(state(rig), before);
  await done(rig, "edit", { id: seed.ids.kim, streams_ping: QUIET }, PAGE.savedChannel("Kim Cooks"));
});

test("real live, ended, failed, held, renamed, gone, back and video events write the server's History", options, async () => {
  const bot = await start(), { rig, twitch, feeds } = bot; await base(bot);
  addRow(rig, { platform: "twitch", key: "sam_plays", name: "Sam Plays", added_at: Date.now() - DAY });
  const began = Date.now() - HOUR;
  twitch.goLive("sam_plays", { startedAt: began, title: "Community games", game: "Minecraft" });
  ok(await rig.twitch("online", "sam_plays", { startedAt: began, title: "Community games", game: "Minecraft" }));
  let latest = logs(rig)[0]!; assert.equal(latest.kind, "live"); assert.equal(latest.channel, IDS.general); assert.ok(latest.alert);
  assert.equal((await read(rig, "history")).rows[0].id, latest.id);
  twitch.offline("sam_plays"); ok(await rig.twitch("offline", "sam_plays"));
  latest = logs(rig).find(entry => entry.kind === "ended")!; assert.ok(latest.ms! >= HOUR && latest.ms! < HOUR + 60_000);
  addRow(rig, { platform: "twitch", key: "kimcooks", name: "Kim Cooks" });
  rig.refuse.set(IDS.general, "Missing Permissions"); twitch.goLive("kimcooks"); ok(await rig.twitch("online", "kimcooks")); rig.refuse.clear();
  assert.ok(logs(rig).some(entry => entry.kind === "failed" && entry.key === "kimcooks" && entry.why === "no_permission"));
  assert.ok((await read(rig, "history", { show: "problems" })).rows.some((row: { line: string }) => row.line === PAGE.failedEntry("no_permission")));
  setStreams(rig, { memberAdds: true, memberMature: false });
  addRow(rig, { platform: "twitch", key: "cy_mines", source: "member", member_id: IDS.cy });
  twitch.know("cy_mines").goLive("cy_mines", { mature: true, title: "Late game", game: "Minecraft" }); ok(await rig.twitch("online", "cy_mines"));
  assert.ok(logs(rig).some(entry => entry.kind === "held" && entry.why === "mature" && entry.member && entry.title === undefined && entry.game === "Minecraft"));
  // The harness derives the streamer's stable Twitch id from the event's login. Give Sam that id before the rename.
  rig.execIn(null, "update streams_channels set ext_id = 'tw-sam_new' where key = 'sam_plays'");
  twitch.know("sam_new", { name: "Sam New" }).goLive("sam_new");
  ok(await rig.twitch("online", "sam_new", { name: "Sam New" }));
  assert.ok(logs(rig).some(entry => entry.kind === "renamed" && entry.from === "sam_plays" && entry.key === "sam_new"));
  twitch.hear("sam_new", "not_found", "follow"); await sweep(rig);
  assert.ok(logs(rig).some(entry => entry.kind === "gone" && entry.key === "sam_new"));
  twitch.hear("sam_new", "listening", "follow"); await sweep(rig);
  assert.ok(logs(rig).some(entry => entry.kind === "back" && entry.key === "sam_new"));
  feeds.serve(YT); ok(await addChannels(rig, [UC]));
  rig.execIn(null, "update streams_channels set added_at = ? where platform = 'youtube'", Date.now() - DAY);
  ok(await rig.feed(YT, { id: "yt:video:repair", title: "Repair day", link: "https://www.youtube.com/watch?v=repair", author: "Pixel Workshop" }));
  assert.ok(logs(rig).some(entry => entry.kind === "video" && entry.key === UC && entry.title === "Repair day"));
});

test("a throwing fan part keeps its problem and no history", options, async () => {
  const bot = await start(); await base(bot); const { rig, twitch } = bot;
  ok(await rig.command("help", {}, { guild: IDS.guildB })); setStreams(rig, { channel: MEMBERS }, IDS.guildB);
  for (const guild of [IDS.guildA, IDS.guildB]) addRow(rig, { platform: "twitch", key: "sam_plays" }, guild);
  // A database trigger fails exactly the first server's save inside deliver.inServer's savepoint, after its post.
  rig.execIn(null, `create trigger fail_page_fan before update on streams_channels when new.guild_id = '${IDS.guildA}' and new.live = 1
    begin select raise(abort, 'fan part test failure'); end`);
  twitch.goLive("sam_plays"); const run = ok(await rig.twitch("online", "sam_plays"));
  assert.ok(run.logs.some(line => line.includes("fan part test failure")));
  assert.equal(rowFor(rig, "twitch", "sam_plays")!.live, 0);
  assert.deepEqual(logs(rig), []);
  assert.ok(problems(rig).some(row => row.purpose === "live" && row.detail === ALERT_FAILED));
  assert.deepEqual((await read(rig, "overview")).notices, [
    { id: "problem:live", line: PAGE.postProblem("live", "error", { test: false, pick: "alerts" }) },
  ]);
  assert.ok(logs(rig, IDS.guildB).some(entry => entry.kind === "live"));
  assert.equal(rowFor(rig, "twitch", "sam_plays", IDS.guildB)!.live, 1);
});

test("a rolled back rename leaves neither login in history", options, async () => {
  const bot = await start(); await base(bot); const { rig } = bot;
  addRow(rig, { platform: "twitch", key: "old_name", ext_id: "tw-new_name" });
  rig.execIn(null, `create trigger fail_rename before insert on streams_channels when new.key = 'new_name'
    begin select raise(abort, 'save after rename failed'); end`);
  ok(await rig.twitch("online", "new_name", { title: "New run", game: "Celeste" }));
  assert.equal(rowFor(rig, "twitch", "old_name")?.live, 0);
  assert.equal(rowFor(rig, "twitch", "new_name"), undefined);
  assert.deepEqual(logs(rig), []);
  assert.ok(problems(rig).some(row => row.purpose === "live" && row.detail === ALERT_FAILED));
});

test("Twitch logs gone and back in every following server", options, async () => {
  const { rig, twitch } = await start();
  // More subscriptions than the old one-kv-write-per-server loop could record within its 1,000 calls.
  const guilds = Array.from({ length: 1_001 }, (_, n) => String(BigInt(IDS.guildA) + BigInt(n)));
  rig.execIn(null, `insert into streams_channels (guild_id, platform, key, name, source)
    select value, 'twitch', 'nova', 'Nova', case when key % 2 = 0 then 'staff' else 'member' end from json_each(?)`, JSON.stringify(guilds));
  for (const [status, kind] of [["not_found", "gone"], ["listening", "back"]] as const) {
    twitch.hear("nova", status, "follow");
    await sweep(rig);
    const entries = rig.queryIn<{ key: string; value: string }>(null,
      "select key, value from kv where key like 'streams:log:%' and json_extract(value, '$.kind') = ? order by key", kind);
    assert.equal(entries.length, guilds.length);
    for (const [i, saved] of entries.entries()) {
      const { at, ...entry } = JSON.parse(saved.value);
      assert.ok(Number.isSafeInteger(at));
      assert.ok(saved.key.startsWith(logPrefix(guilds[i]!)));
      assert.deepEqual(entry, { kind, platform: "twitch", key: "nova", name: "Nova", ...(i % 2 ? { member: true } : {}) });
    }
  }
});

test("a failed history prune keeps the daily checks", options, async () => {
  const { rig, twitch } = await start();
  addRow(rig, { platform: "twitch", key: "nova" });
  addRow(rig, { platform: "youtube", key: UC });
  twitch.hear("nova", "not_found");
  const now = Date.now(), entry = { kind: "live", platform: "twitch", key: "nova", name: "Nova" } as const;
  const old = await logEntry(rig, IDS.guildA, { ...entry, at: now - 31 * DAY });
  const recent = await logRows(IDS.guildA, Array.from({ length: LOG_KEEP + 1 }, (_, i) => ({ ...entry, at: now - DAY - i })));
  rig.execIn(null, "insert into kv (key, value) select json_extract(value, '$.key'), json_extract(value, '$.value') from json_each(?)", JSON.stringify(recent));
  // The age cut has already deleted the oldest row when the count cut reaches this one.
  rig.execIn(null, `create trigger fail_prune before delete on kv when old.key = '${recent.at(-1)!.key}'
    begin select case when (select state from streams_channels where key = 'nova') = 'gone'
      and (select json_extract(value, '$.fails') from kv where key = 'streams:yt:${UC}') = 1
      then raise(abort, 'prune after both daily checks') else raise(abort, 'pruned too early') end; end`);
  const run = await sweep(rig);
  assert.ok(run.logs.some(line => line.includes("prune after both daily checks")), run.logs.join("\n"));
  assert.equal(rowFor(rig, "twitch", "nova")?.state, "gone");
  assert.ok(logs(rig).some(entry => entry.kind === "gone"));
  assert.ok(logs(rig).some(entry => entry.id === old));
  assert.equal(kv<{ fails: number }>(rig, `streams:yt:${UC}`)?.fails, 1);
  rig.execIn(null, "drop trigger fail_prune");
  await sweep(rig);
  assert.ok(!logs(rig).some(entry => entry.id === old));
});

test("new YouTube channels have separate feed states", async () => {
  const ctx = { shared: { kv: { get: async () => null } } } as unknown as Parameters<typeof feedState>[0];
  const first = await feedState(ctx, UC), second = await feedState(ctx, RETRO);
  first.fails++;
  assert.equal(second.fails, 0);
});

test("a third failed feed check keeps the problem's date", options, async () => {
  const { rig } = await start();
  addRow(rig, { platform: "youtube", key: UC });
  const purpose = `youtube ${UC}`;
  const dates = () => rig.queryIn<{ at: number }>(null,
    "select at from core_problems where guild = ? and module = 'streams' and purpose = ?", IDS.guildA, purpose);
  await sweep(rig);
  assert.deepEqual(dates(), []);
  await sweep(rig);
  assert.equal(dates().length, 1);
  const secondDay = Date.now() - DAY;
  rig.execIn(null, "update core_problems set at = ? where guild = ? and purpose = ?", secondDay, IDS.guildA, purpose);
  await sweep(rig);
  assert.equal(kv<{ fails: number }>(rig, `streams:yt:${UC}`)?.fails, 3);
  assert.deepEqual(dates(), [{ at: secondDay }]);
});

for (const storage of ["server", "bot"] as const) test(`only the shared sweep checks follows, clears expired rows and prunes history with ${storage} storage`, options, async () => {
  const { rig, feeds, twitch } = await start(storage), now = Date.now();
  ok(await rig.command("help", {}, { guild: IDS.guildB }));
  putKv(rig, "page-test:unrelated", { keep: true });
  const proof = `streams:proof:${IDS.guildA}:${IDS.bo}`, expired = { login: "bo_live", code: "cb-ABCDE", at: now - 2 * DAY };
  putKv(rig, proof, expired);
  addRow(rig, { platform: "twitch", key: "bo_live", state: "blocked", source: "member", member_id: IDS.bo, added_at: now - 91 * DAY });
  addRow(rig, { platform: "youtube", key: UC });
  feeds.serve(YT);
  const entries: LogEntry[] = Array.from({ length: 600 }, (_, i) => ({ kind: "live", at: now - i * 60_000, platform: "twitch", key: "sam_plays", name: `Stream ${i}` }));
  const saved = await logRows(IDS.guildA, entries);
  rig.execIn(null, "insert into kv (key, value) select json_extract(value, '$.key'), json_extract(value, '$.value') from json_each(?)", JSON.stringify(saved));
  await logEntry(rig, IDS.guildB, { ...entries[0]!, at: now - DAY, name: "Only B" });
  const before = logs(rig), other = logs(rig, IDS.guildB);
  if (storage === "server") {
    for (const guild of [IDS.guildA, IDS.guildB]) {
      rig.execIn(guild, "delete from core_state where name = 'sweep_day'");
      ok(await rig.schedule("core:server-sweep", guild));
    }
    assert.deepEqual(twitch.asked("following"), []);
    assert.deepEqual(feeds.calls, []);
    assert.equal(rowFor(rig, "twitch", "bo_live")?.state, "blocked");
    assert.deepEqual(kv(rig, proof), expired);
    assert.deepEqual(logs(rig), before, "both server sweeps leave all 600 shared entries alone");
  }
  await logEntry(rig, IDS.guildA, { ...entries[0]!, at: now - 31 * DAY, name: "Too old" });
  await logEntry(rig, IDS.guildB, { ...entries[0]!, at: now - 31 * DAY, name: "Too old in B" });
  await leaveTimeInWindow(DAY);
  await sweep(rig);
  assert.equal(rowFor(rig, "twitch", "bo_live"), undefined);
  assert.equal(kv(rig, proof), undefined);
  await sweep(rig, { daily: false });
  assert.deepEqual(twitch.asked("following"), ["following"]);
  assert.deepEqual(feeds.reads, [YT]);
  assert.equal(logs(rig).length, LOG_KEEP); assert.deepEqual(logs(rig), before.slice(0, LOG_KEEP));
  assert.deepEqual(logs(rig, IDS.guildB), other, "B's retained entries are byte for byte the same");
  assert.deepEqual(kv(rig, "page-test:unrelated"), { keep: true });
  assert.equal(rig.queryIn(null, "select key from kv where key like ? and json_extract(value, '$.at') < ?", `${logPrefix(IDS.guildA)}%`, now - 30 * DAY).length, 0);
});

test("streams never sends a DM, kicks or bans across its events and every dashboard action, as Camel's app rules require", options, async () => {
  const bot = await start(); await base(bot); const { rig, twitch } = bot;
  await call(rig, "add", { links: `sam_plays\n${UC}` });
  twitch.goLive("sam_plays"); ok(await rig.twitch("online", "sam_plays"));
  twitch.offline("sam_plays"); ok(await rig.twitch("offline", "sam_plays"));
  rig.execIn(null, "update streams_channels set added_at = ? where platform = 'youtube'", Date.now() - DAY);
  ok(await rig.feed(YT, { title: "Workshop", link: "https://www.youtube.com/watch?v=rules", author: "Pixel Workshop" }));
  await call(rig, "run", { action: "test" }); await call(rig, "run", { action: "make_role" });
  await call(rig, "settings", { part: "alerts", streams_channel: IDS.general });
  await call(rig, "edit", { id: "twitch:sam_plays", message: "{name} is live" });
  await call(rig, "remove", { id: "twitch:sam_plays" });
  assert.deepEqual(rig.runs.flatMap(run => run.calls.filter(call => ["dm", "kick", "ban"].includes(call.method))), []);
});

/** The moderation suite's refusal sweep, restricted to the stream page's plain sentences. */
function wordProblems(text: string): string[] {
  const found: string[] = [];
  if (!text.trim()) found.push("no words");
  if (!/[.…]$/.test(text.trimEnd())) found.push("no sentence ending");
  if (text.length > 200) found.push("over 200 characters");
  if (/<@|<#|<t:|\*\*|\d{15,}/.test(text)) found.push("Discord markup or an id");
  return found;
}
test("every done and refusal met by the action tests is a short, complete sentence without Discord markup or ids", options, () => {
  const encountered = new Set([...words, ...opened.flatMap(rig => rig.runs.flatMap(run => {
    const done = (run.outcome.result as { done?: string } | undefined)?.done;
    return done ? [done] : run.outcome.reason === "refused" && run.outcome.error ? [run.outcome.error] : [];
  }))]);
  assert.ok(encountered.size >= 20);
  for (const text of encountered) assert.deepEqual(wordProblems(text), [], text);
});
