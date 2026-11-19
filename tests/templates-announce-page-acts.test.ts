// Compare page methods with Discord actions on twin bots, then exercise refused calls on the normal page entry point.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { RecordingDiscordHost, PREVIEW_ROLES } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { components, IDS, lastMessage, PAGE_PEOPLE, TemplateRig, textOf, type PagePerson, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const options = { skip, timeout: 180_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const opened = new Set<TemplateRig>();
let sharedRefusals: TemplateRig | undefined;
test.afterEach(() => {
  for (const rig of opened) {
    if (rig === sharedRefusals) continue;
    rig.close();
    opened.delete(rig);
  }
});
test.after(async () => { for (const rig of opened) rig.close(); await pool.close(); });
const G = IDS.guildA, channel = IDS.general, alerts = IDS.spam, zone = "America/New_York";
const DAY = 86_400_000;
const channels = new Set<string>([channel, alerts, IDS.levels]);
// Threads the bot can post in: the caller has rights there, but a channel listing never shows them.
const thread = "123456789012345679", threads = new Set<string>([thread]);
const base = { announce_channel: channel, text: "Club news", title: "Bulletin", when: "now" };
type Args = Record<string, unknown>;
type Row = Record<string, number | string | null>;
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error ?? run.logs.join("\n"));
const realPermissions = RecordingDiscordHost.prototype.memberPermissions;
test.before(() => {
  // The rig supplies no channel labels on a web event. These three channels inherit guild permissions.
  RecordingDiscordHost.prototype.memberPermissions = function (guild, user, target) {
    return realPermissions.call(this, guild, user, guild === G && target && (channels.has(target) || threads.has(target)) ? null : target);
  };
});
test.after(() => { RecordingDiscordHost.prototype.memberPermissions = realPermissions; });
// A page call's host lists none of the rig's channels, so core.checkSettingIn would refuse them: list the three.
const realList = RecordingDiscordHost.prototype.listChannels;
RecordingDiscordHost.prototype.listChannels = async function (guild) {
  const server = String(guild ?? G);
  return server !== G ? [] : [...channels].map((id, position) => ({ id, guild: server, name: `c${position}`, type: "text" as const, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
};
test.after(() => { RecordingDiscordHost.prototype.listChannels = realList; });

async function start(files?: Record<string, string>) {
  const rig = await TemplateRig.start(files ?? ["announce"], pool);
  opened.add(rig);
  ok(await rig.command("help"));
  setSettings(rig, "core", { timezone: zone });
  return rig;
}
function setSettings(rig: TemplateRig, module: string, value: Args) {
  rig.exec("insert or replace into core_settings (guild,module,value) values (?,?,?)", G, module, JSON.stringify(value));
}
function settings(rig: TemplateRig, module: string) {
  return JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = ?", G, module)[0].value) as Args;
}
const post = (rig: TemplateRig, id = 1) => rig.query<Row>("select * from announce_posts where guild_id = ? and id = ?", G, id)[0];
const postTimers = (rig: TemplateRig) => rig.query<Row>("select * from core_timers where module = 'announce' order by kind,key");
async function compose(rig: TemplateRig, when = "") {
  const draft = await rig.click("post", { channel, modal: "announce-post", fields: { title: base.title, text: base.text, when, picture: "" } });
  ok(draft);
  const button = components(lastMessage(draft)).find(c => c.label === (when ? "Schedule it" : "Post now"));
  assert.ok(button, textOf(lastMessage(draft)));
  const id = rig.lastMessageId(draft);
  const run = await rig.click(String(button.customId), { messageId: id, channel });
  ok(run);
  return { run, privateMessage: id };
}
async function card(rig: TemplateRig, postId = 1) {
  const list = await rig.command("announce posts");
  ok(list);
  const messageId = rig.lastMessageId(list);
  const picked = await rig.click("announce:pick", { messageId, values: [String(postId)] });
  ok(picked);
  return { messageId, picked };
}

function pageWords(words: unknown): asserts words is string {
  assert.ok(typeof words === "string" && words.trim());
  assert.doesNotMatch(words, /<@|<#|<t:|<\/|\d{15,}|HOST_DETAIL|Missing (?:Access|Permissions)|Unknown (?:Channel|Message)|\(\d{5}\)/);
  assert.match(words, /[.?!]$/);
  for (const sentence of words.split(/(?<=[.?!])\s+/)) assert.match(sentence, /[\p{L}\p{N}]/u, words);
}
async function method(rig: TemplateRig, short: string, args: Args, person: PagePerson = "owner") {
  const name = `announce_${short}`;
  const run = await rig.pageAs(person, "method", name, args);
  assert.ok(!run.calls.some(c => c.method === "dm"), "the page never calls dm");
  for (const call of run.calls.filter(c => c.method === "send")) assert.ok(channels.has(String(call.args[0])), "only server channels");
  for (const action of run.actions) {
    if (action.type === "send") assert.ok(channels.has(action.channel), "a server channel, including for ping-list members");
    if (action.type === "discord") assert.doesNotMatch(action.note, /\bDM\b/i);
  }
  if (run.outcome.ok) {
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.methods[name]!.output!, run.outcome.result), null);
    pageWords((run.outcome.result as Args).done);
  } else if (run.outcome.reason === "refused") pageWords(run.outcome.error);
  return run;
}
function done(run: Run, words: string) {
  ok(run);
  assert.deepEqual(run.outcome.result, { done: words });
}
function dateWords(at: number) {
  const date = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", month: "long", day: "numeric" }).format(at);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(at);
  return `${date} at ${time} New York time`;
}

function stableId(rig: TemplateRig, id: unknown) {
  if (!id) return id;
  const index = rig.runs.flatMap(r => r.actions).filter(a => a.type === "send").findIndex(a => a.id === id);
  assert.ok(index >= 0, `expected a recorded channel message for ${id}`);
  return `public message ${index + 1}`;
}
function equivalentPost(rig: TemplateRig, p: Row) {
  const row = { ...p };
  for (const key of ["created_at", "updated_at", "last_at"]) {
    if (row[key] !== null) {
      assert.ok(typeof row[key] === "number" && Math.abs(Date.now() - Number(row[key])) < 180_000, key);
      row[key] = "during the test";
    }
  }
  const rule = p.rule ? JSON.parse(String(p.rule)) as Args : null;
  return { ...row, rule, last_message_id: stableId(rig, p.last_message_id), alert_id: stableId(rig, p.alert_id) };
}
function publicActions(rig: TemplateRig, run: Run, privateMessage?: string) {
  return run.actions.flatMap((a): unknown[] => {
    if (a.type === "send") return [{ type: a.type, channel: a.channel, id: stableId(rig, a.id), message: a.message }];
    if ((a.type === "edit" || a.type === "delete") && a.messageId !== privateMessage) {
      return [{ ...a, messageId: stableId(rig, a.messageId) }];
    }
    return [];
  });
}
function compare(cardRig: TemplateRig, pageRig: TemplateRig, cardRun: Run, pageRun: Run, privateMessage?: string) {
  const posts = (rig: TemplateRig) => rig.query<Row>("select * from announce_posts order by id").map(row => equivalentPost(rig, row));
  assert.deepEqual(posts(pageRig), posts(cardRig));
  const problems = (rig: TemplateRig) => rig.query("select guild,module,purpose,channel_id,failures,kind,detail from core_problems order by guild,module,purpose");
  assert.deepEqual(problems(pageRig), problems(cardRig));
  assert.deepEqual(postTimers(pageRig), postTimers(cardRig));
  assert.deepEqual(publicActions(pageRig, pageRun), publicActions(cardRig, cardRun, privateMessage));
}
const words = {
  gone: "That post isn't here any more.", off: "Off. It won't go out until you switch it on.", offOnce: "Off. Pick a new time or post it now.",
  alreadyOff: "It's already off.", alreadyOn: "It's already on.", noMessage: "There's no sent message to delete.",
  notRepeating: "This post doesn't repeat. Pick a new time or post it now.",
  sent: "This post was sent already. Write a new post to change its words or time.",
  code: "This post is set in the bot's code. The bot's owner changes its words and time with camel-builder.",
  custom: "This schedule has an interval the form doesn't offer. Change this post with the posts command in Discord.",
  past: "That time has already passed. Pick a future date and time.", far: "Posts can be scheduled up to a year ahead.",
  often: "A repeating post can go out once an hour at most.", full: "This server has 100 posts already. Delete one first.",
  picture: "The picture link must be a web address that starts with https.", text: "Write a message with 1 to 3,000 characters.",
  longTitle: "Keep the title to 200 characters.", longPicture: "Keep the picture link to 500 characters.",
  channel: "Pick a channel to post in.", at: "Pick a date and time.", time: "Pick a time in hours and minutes.",
  days: "Pick at least one day of the week.", day: "Pick a day from 1 to 31.", hours: "Pick how many hours between posts.",
  zone: "Pick a time zone from the list.", reload: "This page changed. Reload it and try again.",
  busy: "Discord is busy. Try again in a minute.", checkBusy: "The bot couldn't check that channel just now. Try again in a minute.",
  notAdded: "The bot isn't in that channel any more. Add it there, then try again.",
  noAccess: "The bot can't see that channel. Give the bot's role View Channel in that channel, then try again.",
  noPermission: "The bot's role needs Send Messages and Embed Links there. Change the bot's permissions, then try again.",
  deletedChannel: "That channel was deleted. Pick another channel.", other: "Discord said no without saying why. Try again in a minute.",
  invalid: "Discord refused the message as written. Change the words or picture, then try again.",
  channelRead: "The bot couldn't check your permissions in that channel. Try again in a minute.",
  channelRights: "You need View Channel and Send Messages in that channel to post there.",
  channelSee: "You need View Channel in that channel to delete its message.",
  everyone: "You need Mention Everyone in that channel to post words that ping everyone or here.",
  roleRead: "The bot couldn't check that role. Try again in a minute.",
  roleRights: "That role isn't mentionable. You need Mention Everyone in that channel, or staff must make the role mentionable.",
  roleGone: "That role isn't in this server any more. Remove its mention or pick another role in Settings.",
  otherServer: "Pick a channel in this server.",
  restoredLongText: "With its mentions and times this is over 3,000 characters. Shorten it.",
  timesTooLong: "With its times this is too long to change here. Shorten it in Discord first.",
};
const tables = ["announce_posts", "announce_drafts", "announce_reminders", "announce_people", "announce_checks", "core_settings",
  "core_problems", "core_timers", "core_queue", "core_lanes", "core_failures", "core_state", "core_cooldowns"];
function snapshot(rig: TemplateRig) {
  const kv = rig.query("select name from sqlite_schema where name = 'kv' and type = 'table'").length
    ? rig.query("select key,value from kv order by key") : null;
  return { kv, guild: tables.map(table => rig.query(`select * from ${table} order by rowid`)),
    shared: ["core_settings", "core_problems"].map(table => rig.queryIn(null, `select * from ${table} order by rowid`)) };
}
async function refused(rig: TemplateRig, name: string, args: Args, expected: string, person: PagePerson = "owner") {
  const before = snapshot(rig);
  const run = await method(rig, name, args, person);
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", expected]);
  assert.deepEqual(run.actions, [], "no successful Discord write");
  assert.deepEqual(snapshot(rig), before, "the refusal rolls every write back");
  return run;
}

describe("Announcements dashboard actions and their Discord twins", () => {
  for (const [when, typed] of [["now", ""], ["once", "tomorrow 9am"], ["weekly", "every monday 9am"]]) {
    test(`save ${when} matches the composer's ${when === "now" ? "Post now" : "Schedule it"} button`, options, async () => {
      const discord = await start(), page = await start();
      const { run, privateMessage } = await compose(discord, typed);
      const row = post(discord);
      assert.equal(row.state, when === "now" ? "sent" : "scheduled");
      const at = Number(row.next_at);
      const result = await method(page, "save", { ...base, when, ping_list: when !== "weekly", ...(when === "once" ? { announce_at: new Date(at).toISOString() }
        : when === "weekly" ? { announce_time: "09:00", announce_days: ["1"], zone } : {}) });
      done(result, when === "now" ? "Posted." : `Scheduled for ${dateWords(at)}.`);
      compare(discord, page, run, result, privateMessage);
      assert.equal(result.actions.filter(a => a.type === "send").length, when === "now" ? 1 : 0);
      assert.equal(postTimers(page).length, when === "now" ? 0 : 1);
    });
  }

  for (const what of ["pause", "resume", "now", "delete", "unsend", "change"] as const) {
    test(`${what} matches the post card's button, including the saved row, public messages and post timer`, options, async () => {
      const discord = await start(), page = await start();
      for (const rig of [discord, page]) {
        setSettings(rig, "announce", { alertChannel: alerts });
        await compose(rig, what === "unsend" ? "" : "every monday 9am");
        if (what === "pause" || what === "delete" || what === "resume") {
          // Open an actual staff alert so this comparison includes its public edit. Gone pauses the repeat at once.
          rig.refuse.set(channel, what === "resume" ? "Unknown Channel (10003)" : "Missing Permissions (50013)");
          rig.exec("update core_timers set due = ? where module = 'announce' and kind = 'post'", Date.now() - 1);
          ok(await rig.schedule("core:timer"));
          rig.refuse.clear();
          assert.ok(post(rig).alert_id);
        }
      }
      const { messageId, picked } = await card(discord);
      const action = what === "unsend" ? "unpost" : what;
      assert.ok(components(lastMessage(picked)).some(c => c.customId === `announce:p:1:${action}`), action);
      if (what === "delete") {
        const confirm = await discord.click("announce:p:1:delete", { messageId });
        ok(confirm);
        assert.ok(components(lastMessage(confirm)).some(c => c.customId === "announce:p:1:delete-yes"));
      }
      const run = await discord.click(`announce:p:1:${what === "delete" ? "delete-yes" : action}`, { messageId,
        ...(what === "change" ? { modal: "announce-edit", fields: { title: "Revised", text: "Updated", when: "every monday 9am" } } : {}) });
      ok(run);
      const result = what === "change"
        ? await method(page, "save", { ...base, post: 1, title: "Revised", text: "Updated", when: "weekly", announce_days: ["1"], announce_time: "09:00", zone })
        : await method(page, "act", { post: 1, what: what === "pause" ? "on" : what, ...(what === "pause" ? { on: false } : {}) });
      const response = what === "pause" ? words.off : what === "now" ? "Posted." : what === "resume"
        ? `Resumed. Next post ${dateWords(Number(post(discord).next_at))}.` : what === "change" ? "Saved." : "Deleted.";
      done(result, response);
      compare(discord, page, run, result, messageId);
      if (what === "delete") assert.equal(post(page), undefined);
      if (what === "unsend") assert.deepEqual([post(page).state, post(page).last_message_id], ["sent", null]);
      if (what === "pause" || what === "delete") assert.equal(postTimers(page).length, 0);
      if (what === "resume") assert.equal(post(page).state, "scheduled");
      if (what === "now") assert.equal(post(page).posts, 1);
    });
  }

  test("turning reminders off matches /settings, ends a repeat and preserves a pending one-off and its timer", options, async () => {
    const discord = await start(), page = await start(), at = Date.now() + DAY;
    for (const rig of [discord, page]) {
      for (const id of [1, 2]) {
        const rule = id === 1 ? JSON.stringify({ kind: "daily", time: "09:00" }) : null;
        rig.exec(`insert into announce_reminders (guild_id,id,user_id,channel_id,text,zone,rule,due_at,state,created_at)
          values (?,?,?,?,?,?,?,?,'pending',?)`, G, id, IDS.cy, channel, `Reminder ${id}`, zone, rule, at, at - DAY);
        rig.exec("insert into core_timers (module,guild,kind,key,due,data) values ('announce',?,'remind',?,?,?)", G, String(id), at, JSON.stringify({ at }));
      }
    }
    const root = await discord.command("settings");
    ok(root);
    const id = discord.lastMessageId(root), panel = await discord.click("core:s:go", { messageId: id, values: ["announce"] });
    ok(panel);
    const off = components(lastMessage(panel)).find(c => String(c.customId).endsWith(":reminders"));
    assert.ok(off);
    const run = await discord.click(String(off.customId), { messageId: id });
    ok(run);
    const result = await method(page, "settings", { key: "reminders", on: false });
    done(result, "Saved.");
    compare(discord, page, run, result, id);
    const rows = (rig: TemplateRig) => rig.query<Row>("select * from announce_reminders order by id").map(r => ({ ...r, state: r.state, rule: r.rule, done_at: r.done_at !== null }));
    assert.deepEqual(rows(page), rows(discord));
    assert.deepEqual(rows(page).map(r => [r.state, r.rule, r.done_at]), [["done", null, true], ["pending", null, false]]);
    assert.deepEqual(settings(page, "announce"), settings(discord, "announce"));
    const once = postTimers(page).find(timer => timer.kind === "remind" && timer.key === "2");
    assert.equal(once?.due, at);
    assert.equal(settings(page, "announce").reminders, false);
    const overview = await page.page("data", "announce_overview");
    ok(overview);
    assert.equal((overview.outcome.result as Args).reminders_hint, "New reminders are off. Repeating reminders have ended. 1 one-off is waiting.");
  });

  test("the page posts once and delivers the same ping-list notification as the composer, all in the selected channel", options, async () => {
    const discord = await start(), page = await start();
    for (const rig of [discord, page]) {
      ok(await rig.click("announce:bell", { user: PAGE_PEOPLE.member.user }));
      assert.deepEqual(rig.query("select user_id from announce_people where pings = 1"), [{ user_id: IDS.cy }]);
    }
    const { run, privateMessage } = await compose(discord);
    const result = await method(page, "save", { ...base, ping_list: true });
    done(result, "Posted.");
    assert.equal(result.actions.filter(a => a.type === "send").length, 1, "one irreversible write in the page call");
    assert.deepEqual(page.query("select kind from core_queue where module = 'announce'"), [{ kind: "send" }]);
    page.exec("update core_queue set not_before = 0");
    page.exec("update core_timers set due = 0 where module = 'core' and kind = 'queue'");
    const retry = await page.schedule("core:timer");
    ok(retry);
    assert.deepEqual([...publicActions(page, result), ...publicActions(page, retry)], publicActions(discord, run, privateMessage));
    const notice = retry.actions.filter(a => a.type === "send");
    assert.deepEqual(notice.map(a => [a.channel, textOf(a.message)]), [[channel, `-# 🔔 <@${IDS.cy}>`]]);
    assert.equal(post(page).posts, 1);
    assert.deepEqual(page.query("select kind from core_queue where module = 'announce'"), []);
  });

  test("the buttons can switch a repeat off and on, and switching a one-off off gives its own instructions", options, async () => {
    const rig = await start();
    await compose(rig, "every monday 9am");
    done(await method(rig, "act", { post: 1, what: "on", on: false }), words.off);
    const resumed = await method(rig, "act", { post: 1, what: "on", on: true });
    done(resumed, `Resumed. Next post ${dateWords(Number(post(rig).next_at))}.`);
    await compose(rig, "tomorrow 9am");
    done(await method(rig, "act", { post: 2, what: "on", on: false }), words.offOnce);
    assert.deepEqual(postTimers(rig).map(r => r.key), ["1"]);
  });
});

async function refusalBoard() {
  const rig = await start();
  sharedRefusals = rig;
  const seeds = [
    ["scheduled", { kind: "daily", time: "09:00" }], ["paused", { kind: "daily", time: "09:00" }],
    ["paused", null], ["sent", null], ["scheduled", { kind: "hours", every: 1, anchor: Date.now() }],
    ["scheduled", { kind: "daily", time: "07:00" }], ["deleted", null],
  ] as const;
  for (const [i, [state, rule]] of seeds.entries()) {
    rig.exec(`insert into announce_posts (id,guild_id,channel_id,home_channel_id,author_id,title,body,zone,rule,next_at,state,
      created_at,updated_at,code_key,last_channel_id,last_message_id) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      i + 1, G, channel, channel, IDS.ada, "Seed", "Original words", zone, rule ? JSON.stringify(rule) : null,
      Date.now() + DAY, state, 1, 1, i === 5 ? "morning" : null, state === "sent" ? channel : null,
      state === "sent" ? "700000000000000001" : null);
  }
  return rig;
}
let refusalSeed: ReturnType<typeof refusalBoard>;
const board = () => refusalSeed ??= refusalBoard();

describe("Announce refusals preserve the saved state", () => {
  const validation: Array<[string, Args, string]> = [
    ["a post that disappeared", { post: 999 }, words.gone],
    ["a deleted code post", { post: 7 }, words.gone],
    ["changing a sent post", { post: 4 }, words.sent],
    ["changing a post from code", { post: 6 }, words.code],
    ["changing a custom schedule", { post: 5 }, words.custom],
    ["blank text", { text: "  \n " }, words.text],
    ["a non-web picture", { picture: "file:///photo.png" }, words.picture],
    ["no channel", { announce_channel: "" }, words.channel],
    ["no date", { when: "once" }, words.at],
    ["an invalid time of day", { when: "daily", announce_time: "25:00" }, words.time],
    ["no weekly days", { when: "weekly", announce_time: "09:00", announce_days: [] }, words.days],
    ["duplicate fortnightly days", { when: "fortnightly", announce_time: "09:00", announce_days: ["1", "1"] }, words.days],
    ["a zone outside the choices", { when: "daily", announce_time: "09:00", zone: "Mars/Olympus" }, words.zone],
    ["day 32 of a month", { when: "monthly", announce_time: "09:00", day: 32 }, words.day],
    ["an interval outside the choices", { when: "hours", hours: "5" }, words.hours],
    ["an interval under one hour", { when: "hours", hours: "0.5" }, words.often],
    ["a date in the past", { when: "once", announce_at: "2000-01-01T00:00:00Z" }, words.past],
    ["a date more than a year ahead", { when: "once", announce_at: new Date(Date.now() + 400 * DAY).toISOString() }, words.far],
  ];
  for (const [label, fields, expected] of validation) {
    test(`save refuses ${label} with its page sentence`, options, async () => {
      await refused(await board(), "save", { ...base, ...fields }, expected);
    });
  }

  test("state refusals distinguish gone, already off, already on, missing message and a nonrepeating post", options, async () => {
    const rig = await board();
    for (const [args, expected] of [
      [{ post: 999, what: "now" }, words.gone], [{ post: 7, what: "delete" }, words.gone],
      [{ post: 2, what: "on", on: false }, words.alreadyOff], [{ post: 1, what: "resume" }, words.alreadyOn],
      [{ post: 1, what: "on", on: true }, words.alreadyOn], [{ post: 1, what: "unsend" }, words.noMessage],
      [{ post: 3, what: "resume" }, words.notRepeating], [{ post: 1, what: "on" }, words.reload],
    ] as const) await refused(rig, "act", args, expected);
  });

  test("at 100 active posts neither a new schedule nor reactivating a failed one adds another", options, async () => {
    const rig = await start();
    const at = Date.now() + DAY;
    rig.exec(`with recursive n(i) as (values(1) union all select i+1 from n where i<101)
      insert into announce_posts (guild_id,id,author_id,channel_id,home_channel_id,body,zone,state,next_at,created_at,updated_at)
      select ?,i,?,?,?,'Full',?,case when i=101 then 'failed' when i%2=0 then 'paused' else 'scheduled' end,?,1,1 from n`,
      G, IDS.ada, channel, channel, zone, at);
    const once = { ...base, when: "once", announce_at: new Date(at).toISOString() };
    await refused(rig, "save", once, words.full);
    await refused(rig, "save", { ...once, post: 101 }, words.full);
  });

  test("an invalid setting uses core.checkSetting's words and rolls back a preceding valid setting", options, async () => {
    const rig = await board();
    await refused(rig, "settings", { key: "form", announce_post_channel: channel, announce_alert_channel: "not a channel" }, "Staff alerts takes a channel, or none.");
    await refused(rig, "settings", { key: "form", zone: "Mars/Olympus" }, words.zone);
    for (const key of ["pingList", "reminders"]) await refused(rig, "settings", { key }, words.reload);
  });

  // The method's input schema answers these before any handler runs (the form's own limits stop them first).
  for (const [label, name, args] of [
    ["a text over 3,000 characters", "save", { announce_channel: "1", text: "x".repeat(3001), when: "now" }],
    ["a title over 200 characters", "save", { announce_channel: "1", text: "x", title: "x".repeat(201), when: "now" }],
    ["a picture link over 500 characters", "save", { announce_channel: "1", text: "x", picture: "x".repeat(501), when: "now" }],
    ["an unknown look", "settings", { key: "form", style: "unknown" }],
    ["a colour below zero", "settings", { key: "form", announce_color: -1 }],
  ] as const) {
    test(`${label} is stopped by the input schema before any write`, options, async () => {
      const rig = await board();
      const run = await rig.pageAs("owner", "method", `announce_${name}`, args);
      assert.equal(run.outcome.ok, false);
      assert.equal(run.outcome.reason, "request");
      assert.deepEqual(run.sql, []);
    });
  }

  test("a caller without View or Send cannot post or set a channel, even with both server management permissions", options, async () => {
    const rig = await board(), key = `${G}:${IDS.bo}`;
    try {
      for (const just of ["send", "view"] as const) {
        rig.inServer.set(key, ["manageServer", "manageMessages", just]);
        await refused(rig, "save", base, words.channelRights, "manager");
        await refused(rig, "settings", { key: "form", announce_post_channel: channel }, words.channelRights, "manager");
      }
    } finally { rig.inServer.delete(key); }
  });

  // Try each route which can make this Discord call. A refused check must also discard a cache write,
  // sent-message id, queued retry, timer, closed alert or earlier setting in the same submission.
  const tomorrow = () => new Date(Date.now() + DAY).toISOString();
  const channelChecks = (): Array<[string, Args]> => [
    ["save", base], ["save", { ...base, when: "once", announce_at: tomorrow() }],
    ["save", { ...base, post: 1, when: "once", announce_at: tomorrow() }], ["save", { ...base, post: 2, when: "once", announce_at: tomorrow() }],
    ["act", { post: 1, what: "now" }], ["act", { post: 2, what: "resume" }], ["act", { post: 2, what: "on", on: true }],
    ...["announce_post_channel", "announce_alert_channel", "announce_reminder_channel"].map((key): [string, Args] =>
      ["settings", { key: "form", ...(key === "announce_post_channel" ? {} : { announce_post_channel: IDS.levels }), [key]: channel }]),
  ];
  for (const [failure, raw, expected] of [
    ["memberPermissions", "HOST_DETAIL about the caller", words.channelRead],
    ["fetchMessages", `this bot isn't added to channel ${channel}: HOST_DETAIL`, words.notAdded],
    ["fetchMessages", "Unknown Channel (10003) HOST_DETAIL", words.deletedChannel],
    ["fetchMessages", "Missing Access (50001) HOST_DETAIL", words.noAccess],
    ["fetchMessages", "slow down: HOST_DETAIL", words.checkBusy],
  ]) {
    test(`every posting or channel-setting route translates ${failure} to “${expected}”`, options, async () => {
      const rig = await board(), key = `${failure}:${channel}`;
      rig.refusals.set(key, raw);
      try {
        for (const [name, args] of channelChecks()) {
          const run = await refused(rig, name, args, expected);
          assert.ok(run.calls.some(c => c.method === failure && c.args.includes(channel)), `${name} checked the actual channel`);
        }
      } finally { rig.refusals.delete(key); }
    });
  }

  for (const [raw, expected] of [
    ["Missing Permissions (50013) HOST_DETAIL", words.noPermission], ["Unknown Channel (10003) HOST_DETAIL", words.deletedChannel],
    ["Missing Access (50001) HOST_DETAIL", words.noAccess], ["invalid message: HOST_DETAIL", words.invalid],
    ["HOST_DETAIL", words.other], ["slow down: HOST_DETAIL", words.busy],
  ]) {
    test(`failed sends on create and Post now answer “${expected}” without saving or queuing a retry`, options, async () => {
      const rig = await board();
      rig.refuse.set(channel, raw);
      try {
        for (const [name, args] of [["save", base], ["act", { post: 1, what: "now" }]] as const) {
          const run = await refused(rig, name, args, expected);
          assert.ok(run.calls.some(c => c.method === "send" && c.args[0] === channel));
        }
      } finally { rig.refuse.delete(channel); }
    });
  }

  test("a refused immediate send leaves the old public alert intact for Post now", options, async () => {
    const rig = await start();
    setSettings(rig, "announce", { alertChannel: alerts });
    await compose(rig, "every monday 9am");
    rig.refuse.set(channel, "Missing Permissions (50013)");
    rig.exec("update core_timers set due = ? where module = 'announce' and kind = 'post'", Date.now() - 1);
    ok(await rig.schedule("core:timer"));
    assert.ok(post(rig).alert_id);
    for (const [name, args] of [["act", { post: 1, what: "now" }]] as const) {
      const run = await refused(rig, name, args, words.noPermission);
      assert.deepEqual(run.calls.filter(c => ["edit", "send", "delete"].includes(c.method)).map(c => c.method), ["send"]);
    }
  });

  // Only a busy alert edit stops the action; any other alert edit failure is best effort (see "Announce fix round 1").
  for (const [raw, expected] of [["slow down: HOST_DETAIL", words.busy]]) {
    test(`refused staff-alert edits on Save, Pause, Resume and Delete answer “${expected}” and retain the alert`, options, async () => {
      const rig = await start();
      setSettings(rig, "announce", { alertChannel: alerts });
      await compose(rig, "every monday 9am");
      rig.refuse.set(channel, "Missing Permissions (50013)");
      rig.exec("update core_timers set due = ? where module = 'announce' and kind = 'post'", Date.now() - 1);
      ok(await rig.schedule("core:timer"));
      rig.refuse.clear();
      const id = post(rig).alert_id;
      assert.ok(typeof id === "string");
      rig.refusals.set(`edit:${id}`, raw);
      for (const [name, args] of [
        ["save", { ...base, post: 1, when: "once", announce_at: tomorrow() }], ["act", { post: 1, what: "on", on: false }],
        ["act", { post: 1, what: "delete" }], ["act", { post: 1, what: "resume" }], ["act", { post: 1, what: "on", on: true }],
      ] as const) {
        if ("what" in args && (args.what === "resume" || ("on" in args && args.on))) rig.exec("update announce_posts set state = 'paused' where id = 1");
        const run = await refused(rig, name, args, expected);
        assert.ok(run.calls.some(c => c.method === "edit" && c.args.includes(id)));
      }
    });
  }

  for (const [raw, expected] of [
    ["Missing Permissions (50013) HOST_DETAIL", words.other], ["slow down: HOST_DETAIL", words.busy],
  ]) {
    test(`a refused sent-message deletion answers “${expected}” and keeps the message link`, options, async () => {
      const rig = await board();
      const id = post(rig, 4).last_message_id;
      rig.refusals.set(`delete:${id}`, raw);
      try {
        const run = await refused(rig, "act", { post: 4, what: "unsend" }, expected);
        assert.ok(run.calls.some(c => c.method === "delete" && c.args[0] === channel && c.args[1] === id));
      } finally { rig.refusals.delete(`delete:${id}`); }
    });
  }
});

async function withSwitch(flag: "EVERYONE" | "ROLE_PINGS") {
  const { files } = await assembleTemplate(["announce"]);
  const path = "lib/announce/config.ts", search = `${flag} = false`;
  assert.ok(files[path].includes(search));
  files[path] = files[path].replace(search, `${flag} = true`);
  // The page reads the server's roles to check a mention, so a bot with role pings on takes `roles: true` (README).
  if (flag === "ROLE_PINGS") files["lib/announce/index.ts"] = files["lib/announce/index.ts"].replace("history: true,", "history: true, roles: true,");
  return start(files);
}
describe("Page settings and mention permissions", () => {
  test("each settings change calls settingsChanged with the written keys after core has stored the values", options, async () => {
    const { files } = await assembleTemplate(["announce"]);
    // Observe the shared hook in this test bundle. Keep its actual implementation and the normal /settings and page wiring.
    const path = "lib/announce/settings.ts", declaration = "export async function settingsChanged(";
    assert.ok(files[path].includes(declaration));
    files[path] = files[path].replace(declaration, "async function applySettingsChanged(") + `
      export async function settingsChanged(...args: Parameters<typeof applySettingsChanged>) {
        const [guild, changed, , core] = args;
        const values = await core.settings(guild);
        core.log("announce hook " + JSON.stringify(changed.map(k => [k, values[k as keyof typeof values]])));
        await applySettingsChanged(...args);
      }`;
    const rig = await start(files);
    const write = async (args: Args, entries: Array<[string, unknown]>) => {
      const run = await method(rig, "settings", args);
      done(run, "Saved.");
      const prefix = "announce hook ";
      const calls = run.logs.filter(line => line.includes(prefix));
      assert.equal(calls.length, 1, "one hook call for the whole submission");
      const received = JSON.parse(calls[0].slice(calls[0].indexOf(prefix) + prefix.length)) as Array<[string, unknown]>;
      const byKey = (a: [string, unknown], b: [string, unknown]) => a[0].localeCompare(b[0]);
      assert.deepEqual(received.sort(byKey), entries.sort(byKey));
    };
    await write({ key: "pingList", on: false }, [["pingList", false]]);
    await write({ key: "reminders", on: false }, [["reminders", false]]);
    await write({ key: "form", announce_post_channel: channel, announce_alert_channel: alerts, announce_reminder_channel: IDS.levels,
      style: "plain", announce_color: 0x123abc, zone: "UTC" }, [
      ["postChannel", channel], ["alertChannel", alerts], ["reminderChannel", IDS.levels], ["postStyle", "plain"], ["postColor", 0x123abc],
    ]);
    assert.equal(settings(rig, "core").timezone, "UTC");
    const [general] = rig.queryIn<{ value: string }>(null, "select value from core_settings where guild = ? and module = 'core'", G);
    assert.equal(JSON.parse(general.value).timezone, "UTC");
    assert.deepEqual(rig.query("select value from kv where key = ?", `announce:utc:${G}`), [{ value: "true" }]);
    const overview = await rig.page("data", "announce_overview");
    ok(overview);
    assert.match(String((overview.outcome.result as Args).zone_line), /server's time zone \(UTC\)\./);
    await write({ key: "form", announce_post_channel: "", announce_alert_channel: "", announce_reminder_channel: "" },
      [["postChannel", null], ["alertChannel", null], ["reminderChannel", null]]);
    await write({ key: "form", style: "card" }, [["postStyle", "card"]]);
    const posted = await method(rig, "save", base);
    done(posted, "Posted.");
    const container = posted.actions.find(a => a.type === "send")?.message.layout?.[0];
    assert.ok(container?.type === "container");
    assert.equal(container.accentColor, 0x123abc);
    assert.deepEqual(components(container), []);
  });

  test("the default sender quiets everyone and here, including when the caller can mention everyone", options, async () => {
    const rig = await start();
    const run = await method(rig, "save", { ...base, text: "@everyone and @here" });
    done(run, "Posted.");
    const sent = run.actions.find(a => a.type === "send");
    assert.ok(sent);
    assert.match(textOf(sent.message), /@\u200beveryone and @\u200bhere/);
  });

  test("with EVERYONE on a manager needs Mention Everyone for a new, existing or resumed post that pings", options, async () => {
    const rig = await withSwitch("EVERYONE");
    assert.equal(rig.version.manifest.mentionEveryone, true);
    rig.inServer.set(`${G}:${IDS.bo}`, ["manageServer", "manageMessages", "view", "send"]);
    for (const text of ["@everyone", "@here"]) await refused(rig, "save", { ...base, text }, words.everyone, "manager");
    await compose(rig, "every monday 9am");
    rig.exec("update announce_posts set title = '@here', state = 'paused' where id = 1");
    for (const what of ["now", "resume"]) await refused(rig, "act", { post: 1, what }, words.everyone, "manager");
    const allowed = await method(rig, "act", { post: 1, what: "now" });
    done(allowed, "Posted.");
    assert.match(textOf(allowed.actions.find(a => a.type === "send")?.message), /@here/);
  });

  test("with ROLE_PINGS on, saving ping_role sends the selected role only when the field is on", options, async () => {
    const rig = await withSwitch("ROLE_PINGS");
    assert.equal(rig.version.manifest.mentionRoles, true);
    const role = PREVIEW_ROLES.find(r => r.mentionable)!.id;
    setSettings(rig, "announce", { pingRole: role });
    for (const ping_role of [false, true]) {
      const run = await method(rig, "save", { ...base, ping_role });
      done(run, "Posted.");
      assert.equal(post(rig, ping_role ? 2 : 1).ping_role, Number(ping_role));
      assert.equal(textOf(run.actions.find(a => a.type === "send")?.message).includes(`<@&${role}>`), ping_role);
    }
  });

  test("a refused role read on Save, Post now or Resume answers in PAGE words, leaving no Discord write", options, async () => {
    const rig = await withSwitch("ROLE_PINGS");
    const role = PREVIEW_ROLES[0].id;
    setSettings(rig, "announce", { pingRole: role });
    await compose(rig, "every monday 9am");
    rig.exec("update announce_posts set state = 'paused', ping_role = 1 where id = 1");
    rig.refusals.set("listRoles", "HOST_DETAIL for role list");
    rig.refusals.set("getRole", "HOST_DETAIL for role lookup");
    for (const [name, args] of [
      ["save", { ...base, ping_role: true }], ["act", { post: 1, what: "now" }], ["act", { post: 1, what: "resume" }],
    ] as const) {
      const run = await refused(rig, name, args, words.roleRead);
      assert.ok(run.calls.some(c => c.method === "listRoles" || c.method === "getRole"));
    }
  });

  for (const [role, expected] of [[PREVIEW_ROLES.find(r => !r.mentionable)!.id, words.roleRights], [IDS.roleC, words.roleGone]]) {
    test(`a manager's explicit role mention is refused with “${expected}”`, options, async () => {
      const rig = await withSwitch("ROLE_PINGS");
      rig.inServer.set(`${G}:${PAGE_PEOPLE.manager.user.id}`, ["manageServer", "manageMessages", "view", "send"]);
      await refused(rig, "save", { ...base, text: `News for <@&${role}>`, ping_role: false }, expected, "manager");
    });
  }
});

describe("Announce fix round 1", () => {
  const tomorrow = () => new Date(Date.now() + DAY).toISOString();
  const weekly = { when: "weekly", announce_days: ["1"], announce_time: "09:00", zone };

  // A repeating post that failed once: it has a staff alert, which the test then makes unreachable.
  async function withAlert(raw: string) {
    const rig = await start();
    setSettings(rig, "announce", { alertChannel: alerts });
    await compose(rig, "every monday 9am");
    rig.refuse.set(channel, "Missing Permissions (50013)");
    rig.exec("update core_timers set due = ? where module = 'announce' and kind = 'post'", Date.now() - 1);
    ok(await rig.schedule("core:timer"));
    rig.refuse.clear();
    const { alert_id, alert_channel_id } = post(rig);
    assert.ok(typeof alert_id === "string");
    rig.refusals.set(`edit:${alert_id}`, raw);
    const reopen = (state: string) => rig.exec("update announce_posts set alert_id = ?, alert_channel_id = ?, state = ? where id = 1", alert_id, alert_channel_id, state);
    return { rig, reopen };
  }

  for (const raw of ["Unknown Message (10008) HOST_DETAIL", "Missing Access (50001) HOST_DETAIL", "Unknown Channel (10003) HOST_DETAIL", "HOST_DETAIL"]) {
    test(`a staff alert that can't be edited (${raw.split(" ")[0]}) doesn't block Try again, Pause, Delete or Save`, options, async () => {
      const { rig, reopen } = await withAlert(raw);
      for (const [name, args, response, state] of [
        ["act", { post: 1, what: "resume" }, "Resumed.", "paused"], ["act", { post: 1, what: "on", on: false }, words.off, "scheduled"],
        ["save", { ...base, post: 1, when: "once", announce_at: tomorrow() }, "Saved.", "scheduled"], ["act", { post: 1, what: "delete" }, "Deleted.", "scheduled"],
      ] as const) {
        reopen(state);
        const run = await method(rig, name, args);
        ok(run);
        const text = String((run.outcome.result as Args).done);
        assert.ok(text.startsWith(response), text);
        assert.ok(run.calls.some(c => c.method === "edit"), "the alert edit was tried");
        assert.equal(post(rig)?.alert_id ?? null, null);
        if (name === "act" && args.what === "delete") break;
      }
    });
  }

  test("saving a post's words keeps the stored mentions when the text is the page's cleaned form, even cut at 3,000 characters", options, async () => {
    const rig = await start();
    await compose(rig, "every monday 9am");
    const kept = "<#" + channel + "> news, <@&" + IDS.roleC + "> pinged";
    rig.exec("update announce_posts set title = ?, body = ? where id = 1", "<@1> title", kept);
    const detail = async () => (await rig.pageAs("owner", "data", "announce_post", { post: 1 })).outcome.result as Args;
    const shown = await detail();
    assert.doesNotMatch(String(shown.body), /<#|<@/);
    done(await method(rig, "save", { announce_channel: channel, post: 1, title: shown.title, text: shown.body, ...weekly }), "Saved.");
    assert.deepEqual([post(rig).title, post(rig).body], ["<@1> title", kept]);
    // `<@1>` is shorter than its page word, so a long body is cut by the page and still counts as unchanged.
    const long = "<@1>".repeat(750);
    rig.exec("update announce_posts set body = ? where id = 1", long);
    const cut = await detail();
    assert.equal(String(cut.body).length, 3000);
    done(await method(rig, "save", { announce_channel: channel, post: 1, title: "Changed", text: cut.body, ...weekly }), "Saved.");
    assert.deepEqual([post(rig).title, post(rig).body], ["Changed", long]);
    // A real change saves what was typed. (A body the page showed cut can't be edited here: fix round 5.)
    rig.exec("update announce_posts set body = ? where id = 1", kept);
    done(await method(rig, "save", { announce_channel: channel, post: 1, text: "New words", ...weekly }), "Saved.");
    assert.equal(post(rig).body, "New words");
  });

  test("the window's edit form has no Post it now choice, and a sent one-off's button says Post it again", options, async () => {
    const { files } = await assembleTemplate(["announce"]);
    const source = files["ui/announce.tsx"], window = source.slice(source.indexOf("<Window"));
    const form = window.slice(window.indexOf("<Form"), window.indexOf("</Form>"));
    assert.match(form, /label: "Once, later"/);
    assert.doesNotMatch(form, /Post it now|value: "now"/);
    assert.match(source.slice(0, source.indexOf("<Window")), /label: "Post it now", value: "now"/, "the new-post form keeps it");
    assert.match(window, /label="Post it again" when=\{row\.can_again\}/);
    const rig = await board();
    rig.exec("update announce_posts set last_at = ? where id = 4", Date.now());
    const rows = async (view: string) => ((await rig.pageAs("owner", "data", "announce_posts", { view })).outcome.result as { rows: Row[] }).rows;
    assert.deepEqual((await rows("sent")).filter(r => r.id === 4).map(r => [r.can_now, r.can_again]), [[false, true]]);
    assert.deepEqual((await rows("coming")).filter(r => r.id === 1).map(r => [r.can_now, r.can_again]), [[true, false]]);
  });

  test("Every other week starts on its first Monday, as the Discord composer does", options, async () => {
    const discord = await start(), page = await start();
    await compose(discord, "every 2 weeks monday 9am");
    done(await method(page, "save", { ...base, ...weekly, when: "fortnightly" }), `Scheduled for ${dateWords(Number(post(discord).next_at))}.`);
    const rule = (rig: TemplateRig) => ({ next_at: post(rig).next_at, rule: JSON.parse(String(post(rig).rule)) as Args });
    assert.deepEqual(rule(page), rule(discord));
    assert.equal(rule(page).rule.anchor, rule(page).next_at);
  });

  describe("the server time zone", () => {
    async function unset() {
      const rig = await start();
      rig.exec("delete from core_settings where guild = ? and module = 'core'", G);
      return rig;
    }
    const flag = (rig: TemplateRig) => rig.query("select name from sqlite_schema where name = 'kv' and type = 'table'").length
      ? rig.query("select value from kv where key = ?", `announce:utc:${G}`) : [];
    const overview = async (rig: TemplateRig) => (await rig.page("data", "announce_overview")).outcome.result as Args;

    test("an unset zone starts on 'Not set (UTC)', and saving anything else writes no zone", options, async () => {
      const rig = await unset();
      const before = await overview(rig);
      assert.equal(before.setup_zone, "");
      assert.deepEqual((before.setup_zone_choices as Array<Args>)[0], { value: "", label: "Not set (UTC)" });
      assert.equal(before.zone, "UTC");
      done(await method(rig, "settings", { key: "form", announce_alert_channel: alerts, zone: "" }), "Saved.");
      assert.deepEqual(flag(rig), []);
      assert.deepEqual(rig.query("select * from core_settings where guild = ? and module = 'core'", G), []);
      assert.match(String((await overview(rig)).zone_line), /isn't set/);
      // Choosing UTC is a choice.
      done(await method(rig, "settings", { key: "form", zone: "UTC" }), "Saved.");
      assert.deepEqual(flag(rig), [{ value: "true" }]);
      const after = await overview(rig);
      assert.equal(after.setup_zone, "UTC");
      assert.doesNotMatch(JSON.stringify(after.setup_zone_choices), /Not set/);
    });

    test("saving the form without changing the set zone doesn't call setGeneral, and changing it does", options, async () => {
      const { files } = await assembleTemplate(["announce"]);
      const path = "lib/announce/settings.ts", declaration = "export async function settingsChanged(";
      assert.ok(files[path].includes(declaration));
      files[path] = files[path].replace(declaration, "async function applySettingsChanged(") + `
        export async function settingsChanged(...args: Parameters<typeof applySettingsChanged>) {
          args[3].log("announce hook " + JSON.stringify(args[1]));
          await applySettingsChanged(...args);
        }`;
      const rig = await start(files);
      const hooks = (run: Run) => run.logs.filter(line => line.includes("announce hook ")).map(line => JSON.parse(line.slice(line.indexOf("announce hook ") + 14)) as string[]);
      const without = await method(rig, "settings", { key: "form", announce_alert_channel: alerts });
      const same = await method(rig, "settings", { key: "form", announce_alert_channel: alerts, zone });
      done(same, "Saved.");
      assert.deepEqual(hooks(same), [["alertChannel"]]);
      const writes = (run: Run) => run.sql.filter(sql => /core_settings/.test(sql)).length;
      assert.equal(writes(same), writes(without), "an unchanged zone writes no setting");
      const changed = await method(rig, "settings", { key: "form", zone: "Europe/London" });
      done(changed, "Saved.");
      assert.ok(writes(changed) > writes(same), "a changed zone writes the setting");
      assert.equal(settings(rig, "core").timezone, "Europe/London");
    });
  });

  test("Delete the sent message on a message that is already gone clears it and says so", options, async () => {
    const rig = await board();
    const id = post(rig, 4).last_message_id;
    rig.refusals.set(`delete:${id}`, "Unknown Message (10008) HOST_DETAIL");
    try {
      done(await method(rig, "act", { post: 4, what: "unsend" }), "It was already deleted.");
      assert.equal(post(rig, 4).last_message_id, null);
      await refused(rig, "act", { post: 4, what: "unsend" }, words.noMessage);
    } finally {
      rig.refusals.delete(`delete:${id}`);
      rig.exec("update announce_posts set last_message_id = ? where id = 4", id);
    }
  });

  test("a saved post's channel the bot can't read is answered in the words of what is wrong, never as another server's", options, async () => {
    const rig = await board(), gone = "123456789012345678";
    rig.exec("update announce_posts set channel_id = ? where id = 2", gone);
    rig.refusals.set(`memberPermissions:${gone}`, "Unknown Channel (10003)");
    rig.refusals.set(`fetchMessages:${gone}`, "Unknown Channel (10003) HOST_DETAIL");
    try {
      await refused(rig, "act", { post: 2, what: "resume" }, words.deletedChannel);
    } finally {
      rig.refusals.delete(`memberPermissions:${gone}`);
      rig.refusals.delete(`fetchMessages:${gone}`);
      rig.exec("update announce_posts set channel_id = ? where id = 2", channel);
    }
  });

  test("design round 1: the page's words and columns", options, async () => {
    const { files } = await assembleTemplate(["announce"]);
    const source = files["ui/announce.tsx"];
    for (const words of [
      'empty="Nothing scheduled yet. Write one in the Write a post tab."', 'submit="Post or schedule it"',
      'hint="Post it now sends it as soon as you press the button."', '{ key: "next_at", label: "Next", format: "datetime", zone: bot.data("announce_posts", { view: "coming" }).zone }', 'label="Ping people who asked"',
      '{ key: "last_channel_id", label: "Channel", format: "channel" }',
      '{ key: "repeat_short", label: "Repeats" }', 'hint="Pressed Ping me."',
    ]) assert.ok(source.includes(words), words);
    assert.ok(!source.includes("Ping the ping list"));
    assert.ok(!source.includes('label: "Open"'));
    assert.ok(source.includes('<List of={bot.data("announce_overview").attention_rows} opens="post" when={bot.data("announce_overview").attention_rows}>'));
    // Core's problems are not posts: their List opens nothing (fix round 5).
    assert.ok(source.includes('<List of={bot.data("announce_overview").problem_rows} when={bot.data("announce_overview").problem_count}>'));
  });

  test("kit 5 zones: staff pick and read times on the server's clock, a post's window on its own", options, async () => {
    const { files } = await assembleTemplate(["announce"]);
    const source = files["ui/announce.tsx"];
    for (const words of [
      // The new post's one-off is picked in the server's zone (UTC while unset), which the field names.
      'zone={bot.data("announce_overview").zone} hint="It posts at that moment."',
      // The window shows and picks a post's time in that post's zone.
      '<Text format="datetime" zone={row.zone}>{row.next_at}</Text>',
      'zone={bot.data("announce_post", { post: row.id }).zone} />',
    ]) assert.ok(source.includes(words), words);
    assert.doesNotMatch(source, /your time|your own time/i);
    // The Time zone select (the new post's and the window's) shows for clock repeats only: a one-off's time is absolute.
    const selects = source.match(/<Field name="zone" label="Time zone"[^>]*>/g) ?? [];
    assert.equal(selects.length, 2);
    for (const select of selects) assert.ok(select.includes('showIf={{ key: "when", equals: ["daily", "weekdays", "weekly", "fortnightly", "monthly"] }}'), select);
    // The line under the window's Next names the post's zone, only while there is one.
    assert.ok(source.includes('<Text size="sm" tone="muted" when={row.zone_label}>{row.zone_label}</Text>'));
    // The rows a window opens carry their post's zone; the answer carries the server's for the Next column (UTC while unset).
    const rig = await start();
    rig.exec(`insert into announce_posts (id,guild_id,channel_id,home_channel_id,author_id,title,body,zone,rule,next_at,state,created_at,updated_at)
      values (1,?,?,?,?,'Paris','Words','Europe/Paris',?,?,'scheduled',1,1)`, G, channel, channel, IDS.ada, JSON.stringify({ kind: "daily", time: "09:00" }), Date.now() + DAY);
    const posts = async () => (await rig.pageAs("owner", "data", "announce_posts", { view: "coming" })).outcome.result as { rows: Row[]; zone: string };
    assert.deepEqual([(await posts()).zone, (await posts()).rows.map(row => row.zone)], [zone, ["Europe/Paris"]]);
    assert.deepEqual((await posts()).rows.map(row => row.zone_label), ["Paris time"]);
    rig.exec("delete from core_settings where module = 'core'");
    assert.deepEqual([(await posts()).zone, (await posts()).rows.map(row => row.zone)], ["UTC", ["Europe/Paris"]]);
  });

  test("the table's short repeat words fit one line", options, async () => {
    const rig = await start();
    for (const [typed, short] of [["every monday 9am", "Mon 9:00 AM"], ["every weekday 6pm", "Weekdays 6:00 PM"], ["every 6 hours", "Every 6 hours"],
      ["every day 8am", "Daily 8:00 AM"], ["every 2 weeks monday 9am", "Every other Mon 9:00 AM"]]) {
      await compose(rig, typed);
      const rows = ((await rig.pageAs("owner", "data", "announce_posts", { view: "coming" })).outcome.result as { rows: Row[] }).rows;
      assert.equal(rows.at(-1)!.repeat_short, short);
      rig.exec("delete from announce_posts");
    }
  });
});

describe("Announce fix round 2", () => {
  const weekly = { when: "weekly", announce_days: ["1"], announce_time: "09:00", zone };

  test("a post in a thread the channel list doesn't show still resumes and posts now", options, async () => {
    const rig = await start();
    await compose(rig, "every monday 9am");
    rig.exec("update announce_posts set channel_id = ?, state = 'paused' where id = 1", thread);
    const resumed = await rig.pageAs("owner", "method", "announce_act", { post: 1, what: "resume" });
    ok(resumed);
    assert.equal(post(rig).state, "scheduled");
    const now = await rig.pageAs("owner", "method", "announce_act", { post: 1, what: "now" });
    ok(now);
    assert.deepEqual(now.actions.filter(a => a.type === "send").map(a => a.channel), [thread]);
  });

  test("fixing a typo keeps a post's channel, role and time mentions and its line breaks", options, async () => {
    const rig = await start();
    await compose(rig, "every monday 9am");
    const body = `Meet in <#${channel}> with <@&${IDS.roleC}> at <t:1700000000:t>.\nBring snaks\n\nThird line`;
    rig.exec("update announce_posts set title = ?, body = ? where id = 1", `News in <#${channel}> tonite`, body);
    const shown = (await rig.pageAs("owner", "data", "announce_post", { post: 1 })).outcome.result as Args;
    assert.doesNotMatch(String(shown.body), /<#|<@|<t:/);
    assert.equal(String(shown.body).split("\n").length, 4, "the form's default keeps the line breaks");
    done(await method(rig, "save", { announce_channel: channel, post: 1, title: String(shown.title).replace("tonite", "tonight"),
      text: String(shown.body).replace("snaks", "snacks"), ...weekly }), "Saved.");
    assert.deepEqual([post(rig).title, post(rig).body], [`News in <#${channel}> tonight`, body.replace("snaks", "snacks")]);
  });

  test("a save with a saved post and Post it now (an old tab) is refused and never ends the repeat", options, async () => {
    const rig = await board();
    await refused(rig, "save", { ...base, post: 1 }, words.reload);
    assert.ok(post(rig).rule, "the repeat is kept");
  });

  test("Delete the sent message needs the caller's View Channel in that channel first", options, async () => {
    const rig = await board(), key = `${G}:${IDS.bo}`;
    rig.inServer.set(key, ["manageServer", "manageMessages", "send"]);
    try {
      const run = await refused(rig, "act", { post: 4, what: "unsend" }, words.channelSee, "manager");
      assert.ok(!run.calls.some(c => c.method === "delete"), "nothing was deleted");
    } finally { rig.inServer.delete(key); }
  });
});

describe("Announce fix round 3b: restoring markup on edit", () => {
  const weekly = { when: "weekly", announce_days: ["1"], announce_time: "09:00", zone };
  const when = "2023-11-14 22:13 UTC";
  async function edit(stored: string, change: (shown: string) => string, title = "News") {
    const rig = await start();
    await compose(rig, "every monday 9am");
    rig.exec("update announce_posts set title = ?, body = ? where id = 1", title, stored);
    const shown = String(((await rig.pageAs("owner", "data", "announce_post", { post: 1 })).outcome.result as Args).body);
    done(await method(rig, "save", { announce_channel: channel, post: 1, title, text: change(shown), ...weekly }), "Saved.");
    return String(post(rig).body);
  }

  test("a time stays put when an ordinary word that is also the page's word for it is edited", options, async () => {
    const body = "It's time to vote! Polls close <t:1700000000:R>.";
    assert.equal(await edit(body, shown => { assert.equal(shown, `It's time to vote! Polls close ${when}.`); return shown.replace("vote", "vote now"); }),
      "It's time to vote now! Polls close <t:1700000000:R>.");
    assert.equal(await edit("Sometimes we stream at <t:1700000000:t>.", shown => shown.replace("stream", "play")),
      "Sometimes we play at <t:1700000000:t>.");
  });

  test("a time the person removed is not invented back", options, async () => {
    assert.equal(await edit("Join us <t:1700000000:F>. Free time after.", () => "Join us soon. Free time after."), "Join us soon. Free time after.");
  });

  test("reworded text puts each mention back where its page word now stands", options, async () => {
    const body = `Ping <@&${IDS.roleC}> then read <#${channel}>.`;
    assert.equal(await edit(body, () => "Read #… first, then ping @role."), `Read <#${channel}> first, then ping <@&${IDS.roleC}>.`);
  });

  test("an id, the words 'an ID' and a web address with an id survive an edit beside them", options, async () => {
    const id = "123456789012345678", link = "https://x.com/camel/status/1857000000000000000";
    const body = `Bring an ID. Server ${id} only. ${link}`;
    assert.equal(await edit(body, shown => shown.replace("Bring", "Take")), body.replace("Bring", "Take"));
    assert.equal(await edit(body, shown => shown.replace("only", "alone")), body.replace("only", "alone"));
  });

  test("a restored text longer than 3,000 characters is refused, never cut", options, async () => {
    const rig = await start();
    await compose(rig, "every monday 9am");
    const body = `${"a".repeat(2900)} ${`<#${channel}>`.repeat(4)}`;
    assert.ok(body.length <= 3000);
    rig.exec("update announce_posts set body = ? where id = 1", body);
    const shown = String(((await rig.pageAs("owner", "data", "announce_post", { post: 1 })).outcome.result as Args).body);
    await refused(rig, "save", { announce_channel: channel, post: 1, title: "News", text: `${"x".repeat(60)}${shown}`, ...weekly }, words.restoredLongText);
    assert.equal(post(rig).body, body, "nothing was saved");
  });

  test("a new post can't go to a thread or another server's channel, but a saved post in a thread still saves", options, async () => {
    const rig = await start();
    await refused(rig, "save", { ...base, announce_channel: thread }, words.otherServer);
    await refused(rig, "save", { ...base, announce_channel: "999999999999999999" }, words.otherServer);
    await compose(rig, "every monday 9am");
    rig.exec("update announce_posts set channel_id = ? where id = 1", thread);
    done(await method(rig, "save", { announce_channel: thread, post: 1, title: "News", text: "Club news edited", ...weekly }), "Saved.");
    await refused(rig, "save", { announce_channel: "999999999999999999", post: 1, title: "News", text: "Club news", ...weekly }, words.otherServer);
  });
});

describe("Announce fix round 5: words the page showed cut, a bare id, a refused channel listing", () => {
  const weekly = { when: "weekly", announce_days: ["1"], announce_time: "09:00", zone };
  const TIME = "<t:1700000000:R>";
  const shown = async (rig: TemplateRig) => ((await rig.pageAs("owner", "data", "announce_post", { post: 1 })).outcome.result as { title: string; body: string });

  test("an edit to words the page showed cut (their times read longer) is refused; left as shown they save whole", options, async () => {
    const rig = await start();
    await compose(rig, "every monday 9am");
    // The reviewer's case: 2,979 characters with ten times is 3,019 on the page, shown cut at 3,000.
    const body = `${"a".repeat(2800)} ${Array.from({ length: 10 }, () => TIME).join(" ")} The end.`;
    const title = `${"x".repeat(166)} ${TIME} ${TIME}`;
    assert.deepEqual([body.length, title.length], [2979, 200]);
    rig.exec("update announce_posts set title = ?, body = ? where id = 1", title, body);
    const page = await shown(rig);
    assert.deepEqual([page.body.length, page.title.length], [3000, 200]);
    await refused(rig, "save", { announce_channel: channel, post: 1, title: page.title, text: page.body.replace("a", "b"), ...weekly }, words.timesTooLong);
    await refused(rig, "save", { announce_channel: channel, post: 1, title: page.title.replace("x", "y"), text: page.body, ...weekly }, words.timesTooLong);
    assert.deepEqual([post(rig).title, post(rig).body], [title, body]);
    done(await method(rig, "save", { announce_channel: channel, post: 1, title: page.title, text: page.body, ...weekly }), "Saved.");
    assert.deepEqual([post(rig).title, post(rig).body], [title, body]);
  });

  test("a bare id shows as [an ID], so the ordinary words 'an ID' never stand for it", options, async () => {
    const rig = await start();
    await compose(rig, "every monday 9am");
    const id = "123456789012345678", stored = `Server ${id} only. Bring an ID.`;
    rig.exec("update announce_posts set body = ? where id = 1", stored);
    assert.equal((await shown(rig)).body, "Server [an ID] only. Bring an ID.");
    done(await method(rig, "save", { announce_channel: channel, post: 1, title: "News", text: "Bring an ID. Then join server [an ID] only.", ...weekly }), "Saved.");
    assert.equal(post(rig).body, `Bring an ID. Then join server ${id} only.`);
    // The reviewer's words: "an ID" is only words now, so the id isn't put back in the wrong place.
    rig.exec("update announce_posts set body = ? where id = 1", stored);
    done(await method(rig, "save", { announce_channel: channel, post: 1, title: "News", text: "Bring an ID. Then join server an ID only.", ...weekly }), "Saved.");
    assert.equal(post(rig).body, "Bring an ID. Then join server an ID only.");
  });

  test("a channel listing Discord refuses is told in words, in a save and in settings; a busy one stays Discord's wait", options, async () => {
    const rig = await start();
    rig.refusals.set("listChannels", "Missing Access (50001)");
    await refused(rig, "save", { ...base, announce_channel: IDS.levels }, words.channelRead);
    await refused(rig, "settings", { key: "form", announce_post_channel: IDS.levels }, words.channelRead);
    rig.refusals.set("listChannels", "slow down: Discord rate limited this request");
    const run = await method(rig, "save", { ...base, announce_channel: IDS.levels });
    assert.deepEqual([run.outcome.ok, run.outcome.reason === "refused"], [false, false]);
    rig.refusals.delete("listChannels");
  });
});
