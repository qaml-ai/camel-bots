// The page's five methods and the setup card use the same operations. Compare their saved state and external acts,
// then exercise the page-only checks, real history writers, pruning and Camel's app rules (#819).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { SETTINGS } from "../templates/lib/streams/settings.ts";
import { logPrefix, LOG_KEEP, type LogEntry } from "../templates/lib/streams/history.ts";
import {
  addChannels, addRow, ALERTS, call, DAY, HOUR, IDS, kv, logEntry, logRows, logs, MEMBERS, ok, OTHER_ALERTS, OTHER_MEMBERS, OTHER_PING, PAGE,
  pageBot, PING, pool, problems, putKv, QUIET, read, refused, rowFor, rows, seedServer, sent, sends, setStreams,
  setup, skip, streamsSettings, sweep, TemplateRig, UC, YT, YT_SHORTS, type Args, type Run,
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
  return JSON.stringify({ rows: rows(rig), settings: streamsSettings(rig), problems: problems(rig),
    kv: rig.queryIn(null, "select key, value from kv order by key") });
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
    kv: rig.queryIn(null, "select key, value from kv order by key"), follows: twitch.follows, unfollows: twitch.unfollows,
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
async function twins(seed: (bot: Bot) => void | Promise<void>, card: (bot: Bot) => Promise<Run | Run[]>, page: (bot: Bot) => Promise<Run | Run[]>) {
  const left = await start(), right = await start();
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
    { links: ["sam_plays"], where: IDS.general, ping: PING, done: "Following Sam Plays on Twitch. I'll post in #general when they go live. Their alerts ping @Moderator." },
  ]) {
    const result = await twins(() => {}, async ({ rig }) => { const { id } = await setup(rig); return addChannels(rig, example.links, { ...example, messageId: id }); },
      ({ rig }) => method(rig, "add", { links: example.links.join("\n"), ...(example.where ? { streams_where: example.where, streams_ping: example.ping } : {}) }));
    assert.equal((result.pageRuns[0]!.outcome.result as { done: string }).done, example.done);
    assert.equal(rows(result.page.rig).length, 1);
  }
});

test("adding an existing channel changes its picks, while a repeat without picks, bad line and unknown name save nothing", options, async () => {
  const seed = ({ rig }: Bot) => { addRow(rig, { platform: "twitch", key: "sam_plays", name: "Sam Plays", added_at: 1 }); };
  const pair = await twins(seed, ({ rig }) => addChannels(rig, ["sam_plays"], { where: IDS.general, ping: PING }),
    ({ rig }) => method(rig, "add", { links: "sam_plays", streams_where: IDS.general, streams_ping: PING }));
  assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, "Sam Plays is already on the list. I changed where it posts and who it pings.");
  assert.equal(rowFor(pair.page.rig, "twitch", "sam_plays")!.post_channel, IDS.general);
  for (const [links, expected] of [["sam_plays", "Sam Plays is already on the list."],
    ["bad link!", "I can't read bad link!. Paste a Twitch name or link, or a YouTube channel link."],
    ["nobody_here", "Twitch has no channel called nobody_here. Check the spelling."]]) {
    const before = state(pair.card.rig); ok(await addChannels(pair.card.rig, [links!])); assert.equal(state(pair.card.rig), before);
    await no(pair.page.rig, "add", { links }, expected!);
  }
});

test("an Add channels call that saves nothing is refused with each line's reason, as the card says them", options, async () => {
  const bot = await start(); await base(bot);
  await no(bot.rig, "add", { links: "missing_one\nmissing_two" },
    "Twitch has no channel called missing_one. Check the spelling. Twitch has no channel called missing_two. Check the spelling.");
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

test("Remove deletes a staff channel and unfollows its last subscription, while a member's channel stays blocked", options, async () => {
  for (const member of [false, true]) {
    const pair = await twins(({ rig }) => { addRow(rig, { platform: "twitch", key: "sam_plays", name: "Sam Plays", added_at: 1,
      ...(member ? { source: "member", member_id: IDS.cy } : {}) }); },
    ({ rig }) => rig.click("streams:remove", { values: ["twitch:sam_plays"] }), ({ rig }) => method(rig, "remove", { id: "twitch:sam_plays" }));
    assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, member
      ? "Removed sam_plays. That member can't link it again unless you add it back." : "Stopped following Sam Plays.");
    assert.equal(rowFor(pair.page.rig, "twitch", "sam_plays")?.state, member ? "blocked" : undefined);
    assert.deepEqual(pair.page.twitch.unfollows, ["sam_plays"]);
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

test("Test alert says an unmentionable ping role can't be pinged yet, and Needs a look gives its whole next step", options, async () => {
  const pair = await twins(({ rig }) => setStreams(rig, { memberAdds: true, memberChannel: MEMBERS, pingRole: QUIET }),
    ({ rig }) => rig.click("streams:test"), ({ rig }) => method(rig, "run", { action: "test" }));
  const result = (pair.pageRuns[0]!.outcome.result as { done: string }).done;
  assert.equal(result, `${PAGE.tested(true)} ${PAGE.testedRole.unpingable}`);
  const notices = (await read(pair.page.rig, "overview")).notices as Array<{ line: string }>;
  assert.ok(notices.some(notice => /turn on Allow anyone to @mention this role\.$/.test(notice.line)), JSON.stringify(notices));
});

test("Test alert explains a failed members' post, refuses a failed alerts post or missing destination, and enforces ten seconds", options, async () => {
  const pair = await twins(({ rig }) => { setStreams(rig, { memberAdds: true, memberChannel: MEMBERS }); rig.refuse.set(MEMBERS, "Missing Permissions"); },
    ({ rig }) => rig.click("streams:test"), ({ rig }) => method(rig, "run", { action: "test" }));
  // plain() keeps complete sentences within 200 characters; the final role sentence fits only when there is room.
  assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done,
    `${PAGE.tested(false)} ${PAGE.membersTestFailed("no_permission")} ${PAGE.testedRole.ok}`);
  await no(pair.page.rig, "run", { action: "test" }, PAGE.testWait);
  pair.page.rig.execIn(IDS.guildA, "update core_cooldowns set until = 0 where name = 'test'");
  pair.page.rig.refuse.clear();
  await done(pair.page.rig, "run", { action: "test" }, `${PAGE.tested(true)} ${PAGE.testedRole.ok}`);
  const bad = await start(); await base(bad); bad.rig.refuse.set(IDS.general, "Missing Permissions");
  await no(bad.rig, "run", { action: "test" }, PAGE.testFailed("no_permission"));
  bad.rig.refuse.clear(); setStreams(bad.rig, { channel: null }); bad.rig.refusals.set("getServer", "No system channel");
  await no(bad.rig, "run", { action: "test" }, PAGE.testFailed("no_channel"));
});

test("Make a ping role matches the card, refuses an existing made role, replaces a deleted role and explains a refusal", options, async t => {
  const pair = await twins(() => {}, ({ rig }) => rig.click("streams:role"), ({ rig }) => method(rig, "run", { action: "make_role" }));
  assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, PAGE.roleMade);
  const made = String(streamsSettings(pair.page.rig).pingRole);
  assert.equal(kv(pair.page.rig, `streams:join:${IDS.guildA}`), made);
  const original = RecordingDiscordHost.prototype.listRoles;
  const listed = t.mock.method(RecordingDiscordHost.prototype, "listRoles", async function(this: RecordingDiscordHost, guild: string) {
    return [...await original.call(this, guild), { id: made, name: "Stream pings", color: 0, position: 1, hoist: false, mentionable: true, managed: false, permissions: [] }];
  });
  await no(pair.page.rig, "run", { action: "make_role" }, PAGE.roleThere("Stream pings"));
  listed.mock.restore();
  await done(pair.page.rig, "run", { action: "make_role" }, PAGE.roleMade);
  assert.notEqual(streamsSettings(pair.page.rig).pingRole, made);
  pair.page.rig.refusals.set("createRole", "Missing Permissions");
  await no(pair.page.rig, "run", { action: "make_role" }, PAGE.roleFailed);
});

test("Alerts settings match the setup selects and Shorts matches the settings flip, watching its feed once", options, async () => {
  const pair = await twins(({ rig }) => setStreams(rig, { channel: ALERTS }), async ({ rig }) => [await rig.click("streams:where", { values: [IDS.general] }), await rig.click("streams:who", { values: [QUIET] })],
    ({ rig }) => method(rig, "settings", { part: "alerts", streams_channel: IDS.general, streams_ping_role: QUIET }));
  assert.equal((pair.pageRuns[0]!.outcome.result as { done: string }).done, PAGE.saved);
  assert.ok(problems(pair.page.rig).some(problem => problem.purpose === "ping-role"));
  const shorts = await twins(async ({ rig }) => { ok(await addChannels(rig, [UC])); }, async ({ rig }) => {
    const panel = ok(await rig.command("settings")); return rig.click("core:s:flip:streams:shorts", { messageId: rig.lastMessageId(panel) });
  }, ({ rig }) => method(rig, "settings", { part: "alerts", streams_channel: IDS.general, streams_ping_role: PING, shorts: true }));
  assert.equal(rowFor(shorts.page.rig, "youtube", UC)!.shorts, 1);
  assert.equal(shorts.page.feeds.watches.filter(url => url === YT_SHORTS).length, 1);
  await done(shorts.page.rig, "settings", { part: "alerts", streams_channel: IDS.general, streams_ping_role: PING, shorts: true }, PAGE.saved);
  assert.equal(shorts.page.feeds.watches.filter(url => url === YT_SHORTS).length, 1);
});

test("Settings resets empty and whitespace messages, clears emptied channels and preserves disabled members' settings", options, async () => {
  const bot = await start(); await base(bot);
  for (const empty of ["", " \t\n "]) {
    setStreams(bot.rig, { liveMessage: "custom", videoMessage: "custom" });
    await done(bot.rig, "settings", { part: "alerts", liveMessage: empty, videoMessage: empty, streams_channel: "" }, PAGE.saved);
    assert.equal(streamsSettings(bot.rig).liveMessage, SETTINGS.liveMessage.default);
    assert.equal(streamsSettings(bot.rig).videoMessage, SETTINGS.videoMessage.default);
    assert.equal(streamsSettings(bot.rig).channel, null);
  }
  const members = { memberRole: PING, memberChannel: MEMBERS, memberTopic: "Minecraft", memberMature: true };
  setStreams(bot.rig, { memberAdds: true, ...members });
  await done(bot.rig, "settings", { part: "members", memberAdds: false }, PAGE.saved);
  for (const [key, value] of Object.entries(members)) assert.equal(streamsSettings(bot.rig)[key], value);
  await done(bot.rig, "settings", { part: "members", memberAdds: true, memberTopic: "Minecraft", memberMature: true }, PAGE.saved);
  assert.equal(streamsSettings(bot.rig).memberRole, null);
});

test("Settings validates a channel's value and kind and rejects everyone and managed roles before saving", options, async t => {
  const bot = await start(); await base(bot);
  await no(bot.rig, "settings", { part: "alerts", streams_channel: "abc" }, "Alerts channel takes a channel, or none.");
  const channels = RecordingDiscordHost.prototype.listChannels;
  t.mock.method(RecordingDiscordHost.prototype, "listChannels", async function(this: RecordingDiscordHost, guild: string | null) {
    return (await channels.call(this, guild)).map(channel => channel.id === IDS.general ? { ...channel, type: "voice" as const } : channel);
  });
  setStreams(bot.rig, { channel: ALERTS });
  // core.checkSettingIn's words: the server's own channels the bot can see, of the setting's kinds, and its roles.
  const inServer = (label: string, what: string) => `${label} takes ${what}, or none.`;
  const textChannel = "a channel of this server that the bot can see (text or announcement)";
  await no(bot.rig, "settings", { part: "alerts", streams_channel: IDS.general }, inServer("Alerts channel", textChannel));
  await no(bot.rig, "settings", { part: "alerts", streams_ping_role: IDS.guildA }, PAGE.pickRole);
  const roles = RecordingDiscordHost.prototype.listRoles;
  t.mock.method(RecordingDiscordHost.prototype, "listRoles", async function(this: RecordingDiscordHost, guild: string) {
    return (await roles.call(this, guild)).map(role => role.id === QUIET ? { ...role, managed: true } : role);
  });
  await no(bot.rig, "settings", { part: "alerts", streams_ping_role: QUIET }, PAGE.pickRole);
});

test("another server's channel or role is refused by every method that takes one, and nothing is saved", options, async () => {
  const bot = await start(); await base(bot); const { rig } = bot;
  setStreams(rig, { channel: ALERTS, memberAdds: true, memberChannel: MEMBERS });
  const inServer = (label: string, what: string) => `${label} takes ${what}, or none.`;
  const textChannel = "a channel of this server that the bot can see (text or announcement)";
  // OTHER_ALERTS and OTHER_MEMBERS are guild B's text channels; OTHER_PING is no role of guild A's.
  await no(rig, "settings", { part: "alerts", streams_channel: OTHER_ALERTS }, inServer("Alerts channel", textChannel));
  await no(rig, "settings", { part: "alerts", streams_channel: ALERTS, streams_ping_role: OTHER_PING }, inServer("Ping role", "a role of this server"));
  await no(rig, "settings", { part: "members", memberAdds: true, streams_member_channel: OTHER_MEMBERS }, inServer("Members' alerts channel", textChannel));
  await no(rig, "settings", { part: "members", memberAdds: true, streams_member_channel: MEMBERS, streams_member_role: OTHER_PING }, inServer("Who may link their own", "a role of this server"));
  bot.twitch.know("tess_tinkers", { name: "Tess Tinkers" });
  await no(rig, "add", { links: "tess_tinkers", streams_where: OTHER_ALERTS }, PAGE.pickChannel);
  await no(rig, "add", { links: "tess_tinkers", streams_ping: OTHER_PING }, PAGE.pickRole);
  addRow(rig, { platform: "twitch", key: "sam_plays", name: "Sam Plays" });
  await no(rig, "edit", { id: "twitch:sam_plays", streams_where: OTHER_ALERTS }, PAGE.pickChannel);
  await no(rig, "edit", { id: "twitch:sam_plays", streams_ping: OTHER_PING }, PAGE.pickRole);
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
  await done(rig, "edit", { id: seed.ids.kim, streams_ping: QUIET }, `${PAGE.savedChannel("Kim Cooks")} ${PAGE.notMentionable("Member")}`);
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
  twitch.know("cy_mines").goLive("cy_mines", { mature: true }); ok(await rig.twitch("online", "cy_mines"));
  assert.ok(logs(rig).some(entry => entry.kind === "held" && entry.why === "mature" && entry.member));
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

test("a throwing fan part rolls its row back and writes a failed error entry without losing the other server's alert", options, async () => {
  const bot = await start(); await base(bot); const { rig, twitch } = bot;
  ok(await rig.command("help", {}, { guild: IDS.guildB })); setStreams(rig, { channel: MEMBERS }, IDS.guildB);
  for (const guild of [IDS.guildA, IDS.guildB]) addRow(rig, { platform: "twitch", key: "sam_plays" }, guild);
  // A database trigger fails exactly the first server's save inside deliver.inServer's savepoint, after its post.
  rig.execIn(null, `create trigger fail_page_fan before update on streams_channels when new.guild_id = '${IDS.guildA}' and new.live = 1
    begin select raise(abort, 'fan part test failure'); end`);
  twitch.goLive("sam_plays"); const run = ok(await rig.twitch("online", "sam_plays"));
  assert.ok(run.logs.some(line => line.includes("fan part test failure")));
  assert.equal(rowFor(rig, "twitch", "sam_plays")!.live, 0);
  assert.ok(logs(rig).some(entry => entry.kind === "failed" && entry.why === "error"));
  assert.ok(logs(rig, IDS.guildB).some(entry => entry.kind === "live"));
  assert.equal(rowFor(rig, "twitch", "sam_plays", IDS.guildB)!.live, 1);
});

for (const storage of ["server", "bot"] as const) test(`only the shared daily sweep prunes history to five hundred and thirty days with ${storage} storage`, options, async () => {
  const { rig } = await start(storage), now = Date.now();
  ok(await rig.command("help", {}, { guild: IDS.guildB })); putKv(rig, "page-test:unrelated", { keep: true });
  const entries: LogEntry[] = Array.from({ length: 600 }, (_, i) => ({ kind: "live", at: now - i * 60_000, platform: "twitch", key: "sam_plays", name: `Stream ${i}` }));
  const saved = await logRows(IDS.guildA, entries);
  rig.execIn(null, "insert into kv (key, value) select json_extract(value, '$.key'), json_extract(value, '$.value') from json_each(?)", JSON.stringify(saved));
  await logEntry(rig, IDS.guildB, { ...entries[0]!, at: now - DAY, name: "Only B" });
  const before = logs(rig), other = logs(rig, IDS.guildB);
  if (storage === "server") {
    rig.execIn(IDS.guildA, "delete from core_state where name = 'sweep_day'");
    ok(await rig.schedule("core:server-sweep", IDS.guildA));
    assert.deepEqual(logs(rig), before, "a server sweep leaves all 600 shared entries alone");
  }
  await logEntry(rig, IDS.guildA, { ...entries[0]!, at: now - 31 * DAY, name: "Too old" });
  await logEntry(rig, IDS.guildB, { ...entries[0]!, at: now - 31 * DAY, name: "Too old in B" });
  await sweep(rig);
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
  if (!text.endsWith(".")) found.push("no full stop");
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
