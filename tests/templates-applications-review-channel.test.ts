// The review channel the bot made (#staff-applications) follows who reviews, wherever reviews go (ruling 54), in both
// storage modes: a busy Discord after the setup card changed Discord undoes nothing, a sync cut short forgets no role it
// let in, a refusal is a problem line, and a channel made before the update keeps the roles a manager let in by hand.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { IDS, type TemplateRig, type Run } from "./template-harness.ts";
import { COPY, PAGE } from "../templates/lib/applications/copy.ts";
import { G, MEMBER, MODERATOR, ada, answerAll, apply, appRow, discordDirectory, fire, ok, pageAs, read, said, sendIt, server, skip } from "./templates-applications-rig.ts";

const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";
/** The made channel as the bot left it: @everyone denied View, and the staff role (roleA) it let in. */
const AS_LEFT = [{ role: G, allow: [], deny: ["view"] }, { role: IDS.roleA, allow: ["view", "send", "history"], deny: [] }];
const options = { skip, timeout: 240_000 };
const KEY = `applications:review-roles:${G}`;
const STORAGES = ["server", "bot"] as const;

const perms = (run: Run) => run.calls.filter(call => call.method === "setPermissions").map(call => [(call.args[1] as { role?: string }).role, call.args[2] === null ? "out" : "in"]);
const settings = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'applications'", G)[0]?.value ?? "{}");
const record = (rig: TemplateRig) => {
  const row = rig.query<{ value: string }>("select value from kv where key = ?", KEY)[0];
  return row ? [...(JSON.parse(row.value) as string[])].sort() : null;
};
const madeChannel = (rig: TemplateRig) => rig.query<{ made_channel: string }>("select made_channel from applications_state where guild_id = ?", G)[0]?.made_channel ?? "";
const syncTimers = (rig: TemplateRig) => rig.query("select key from core_timers where module = 'applications' and kind = 'sync'").length;
const problems = async (rig: TemplateRig) => (await read(rig, "overview")).problems as Array<{ id: string; text: string; channel?: string }>;

/** A server in this storage mode with the panel posted: the bot made the review channel for General's staff role (roleA). */
async function start(t: TestContext, storage: "server" | "bot") {
  const { files, modules } = await assembleTemplate(["applications"]);
  files["bot.ts"] = botTs(modules, true, storage);
  const made = await server({ files });
  discordDirectory(t, [made.review]);
  const card = made.rig.lastMessageId(made.posted);
  const pick = (values: string[]) => made.rig.click("applications:setup-reviewers", { messageId: card, values, user: ada });
  const where = (channel: string) => made.rig.click("applications:setup-review", { messageId: card, values: [channel], user: ada });
  return { ...made, card, pick, where };
}

for (const storage of STORAGES) test(`Who reviews on the setup card: a busy redraw after the channel changed keeps the change, so a later pick takes the role out (${storage})`, options, async t => {
  const { rig, pick } = await start(t, storage);
  try {
    rig.refusals.set("edit", BUSY);
    const member = await pick([MEMBER]);
    rig.refusals.delete("edit");
    ok(member);
    assert.deepEqual(perms(member), [[MEMBER, "in"], [IDS.roleA, "out"]]);
    assert.deepEqual([settings(rig).reviewerRoles, record(rig)], [[MEMBER], [MEMBER]]);
    const moderator = await pick([MODERATOR]);
    ok(moderator);
    assert.deepEqual(perms(moderator), [[MODERATOR, "in"], [MEMBER, "out"]]);
  } finally { rig.close(); }
});

for (const storage of STORAGES) test(`apply post-panel: a busy first answer after the channel was made keeps it, its record and the review channel (${storage})`, options, async t => {
  const { files, modules } = await assembleTemplate(["applications"]);
  files["bot.ts"] = botTs(modules, true, storage);
  const { rig } = await server({ files });
  discordDirectory(t);
  try {
    rig.exec("update core_settings set value = json_remove(value, '$.reviewChannel') where guild = ? and module = 'applications'", G);
    rig.exec("delete from applications_state");
    rig.exec("delete from kv where key = ?", KEY);
    rig.refusals.set("reply", BUSY);
    const again = await rig.command("apply post-panel", {}, { user: ada, permissions: ["manageServer"] });
    rig.refusals.delete("reply");
    ok(again);
    assert.equal(again.calls.filter(call => call.method === "createChannel").length, 1);
    const made = madeChannel(rig);
    assert.ok(made);
    assert.deepEqual([settings(rig).reviewChannel, record(rig)], [made, [IDS.roleA]]);
  } finally { rig.close(); }
});

for (const storage of STORAGES) test(`The made channel follows who reviews while reviews go elsewhere, on the card and the page (${storage})`, options, async t => {
  const { rig, pick, where, review } = await start(t, storage);
  try {
    const away = await where(IDS.levels);
    ok(away);
    assert.deepEqual([settings(rig).reviewChannel, perms(away)], [IDS.levels, []]);
    const moderator = await pick([MODERATOR]);
    ok(moderator);
    assert.deepEqual(perms(moderator), [[MODERATOR, "in"], [IDS.roleA, "out"]]);
    const back = await where(review);
    ok(back);
    assert.deepEqual([settings(rig).reviewChannel, perms(back)], [review, []]);
    // The page's Reviewing part: the same away and back.
    const part = (channel: string, roles: string[]) => pageAs(rig, "owner", "method", "settings", { part: "reviewing", applications_reviewChannel: channel, applications_reviewerRoles: roles });
    const p1 = await part(IDS.levels, [MODERATOR]), p2 = await part(IDS.levels, [MEMBER]), p3 = await part(review, [MEMBER]);
    assert.deepEqual([perms(p1), perms(p2), perms(p3)], [[], [[MEMBER, "in"], [MODERATOR, "out"]], []]);
    assert.deepEqual(record(rig), [MEMBER]);
  } finally { rig.close(); }
});

for (const storage of STORAGES) test(`A sync cut short by a busy Discord forgets no role it let in: the next change takes it out (${storage})`, options, async t => {
  const { rig, pick } = await start(t, storage);
  try {
    const real = rig.refusals.get.bind(rig.refusals);
    let n = 0;
    (rig.refusals as unknown as { get: (key: string) => string | Error | undefined }).get = (key: string) => (key === "setPermissions" && ++n === 2 ? BUSY : real(key));
    const member = await pick([MEMBER]);
    delete (rig.refusals as unknown as { get?: unknown }).get;
    ok(member);
    // Member went in; taking roleA out was busy: both on record, and the timer set.
    assert.deepEqual(perms(member), [[MEMBER, "in"], [IDS.roleA, "out"]]);
    assert.deepEqual([record(rig), syncTimers(rig)], [[IDS.roleA, MEMBER].sort(), 1]);
    const moderator = await pick([MODERATOR]);
    ok(moderator);
    assert.deepEqual(perms(moderator), [[MODERATOR, "in"], [IDS.roleA, "out"], [MEMBER, "out"]]);
    assert.deepEqual(record(rig), [MODERATOR]);
    // The timer after it lets in every role wanted again, and takes nothing else out.
    const later = await fire(rig, "sync");
    assert.deepEqual([perms(later), record(rig)], [[[MODERATOR, "in"]], [MODERATOR]]);
  } finally { rig.close(); }
});

for (const storage of STORAGES) test(`A refused change is a problem line on the page, cleared by the next whole sync (${storage})`, options, async t => {
  const { rig, pick, review } = await start(t, storage);
  try {
    ok(await pick([MEMBER]));
    assert.deepEqual((await problems(rig)).filter(problem => problem.id === "review-access"), []);
    rig.refusals.set("setPermissions", "Missing Permissions (50013)");
    const refused = await pick([MODERATOR]);
    rig.refusals.delete("setPermissions");
    ok(refused);
    // Moderator couldn't be let in; Member couldn't be taken out, so it stays on record and is tried again.
    assert.deepEqual(record(rig), [MEMBER]);
    // The page's words carry the names from when it was raised: the overview reads no Discord (ruling 67).
    const overview = await pageAs(rig, "owner", "data", "overview");
    ok(overview);
    assert.deepEqual(overview.calls.map(call => call.method), []);
    const line = (overview.outcome.result as { problems: Array<{ id: string; text: string; channel?: string }> }).problems.find(problem => problem.id === "review-access");
    assert.deepEqual(line && { text: line.text, channel: line.channel }, { text: PAGE.problem.reviewAccess("Moderator", "Member"), channel: review });
    const again = await pick([MODERATOR]);
    ok(again);
    assert.deepEqual(perms(again), [[MODERATOR, "in"], [MEMBER, "out"]]);
    assert.deepEqual([record(rig), (await problems(rig)).filter(problem => problem.id === "review-access")], [[MODERATOR], []]);
  } finally { rig.close(); }
});

for (const storage of STORAGES) test(`Recheck on the review channel's line runs the sync again: the line comes back while Discord refuses, and goes once it's whole (${storage})`, options, async t => {
  const { rig, pick, card } = await start(t, storage);
  try {
    const recheck = () => rig.click("core:s:recheck:applications:review-access", { messageId: card, user: ada, permissions: ["manageServer"] });
    const line = async () => (await problems(rig)).some(problem => problem.id === "review-access");
    ok(await pick([MEMBER]));
    rig.refusals.set("setPermissions", "Missing Permissions (50013)");
    ok(await pick([MODERATOR]));
    assert.equal(await line(), true);
    // Still refused: tried again, and the line is back.
    const still = await recheck();
    rig.refusals.delete("setPermissions");
    ok(still);
    assert.ok(said(still).includes(COPY.reviewAccessStill), said(still));
    assert.deepEqual([perms(still), await line(), record(rig)], [[[MODERATOR, "in"], [MEMBER, "out"]], true, [MEMBER]]);
    // The bot's role fixed: the sync is whole, Member is out, and the line goes.
    const fixed = await recheck();
    ok(fixed);
    assert.ok(said(fixed).includes(COPY.reviewAccessFixed), said(fixed));
    assert.deepEqual([perms(fixed), await line(), record(rig)], [[[MODERATOR, "in"], [MEMBER, "out"]], false, [MODERATOR]]);
  } finally { rig.close(); }
});

/** The made channel as `overwrites` say it is now (a later preview event can't read it otherwise). */
function madeChannelIs(t: TestContext, made: string, overwrites: unknown[]) {
  const host = RecordingDiscordHost.prototype, get = host.getChannel;
  t.mock.method(host, "getChannel", async function (this: RecordingDiscordHost, channel: string) {
    if (channel !== made) return get.call(this, channel);
    return { id: channel, guild: G, name: "staff-applications", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 9, overwrites };
  });
}

for (const door of ["command", "page"] as const) test(`post-panel takes back the made channel only while it's as the bot left it: opened to everyone, or a role let in by hand, makes a new private one (${door})`, options, async t => {
  const { rig, review, panel, where } = await start(t, "server");
  try {
    ok(await where(IDS.levels));
    const again = () => door === "command"
      ? rig.command("apply post-panel", {}, { user: ada, permissions: ["manageServer"] })
      : pageAs(rig, "owner", "method", "position", { action: "panel", applications_panelChannel: IDS.general });
    const clear = () => rig.exec("update core_settings set value = json_remove(value, '$.reviewChannel') where guild = ? and module = 'applications'", G);
    // Opened to everyone (no @everyone deny), and an application waits with nowhere for its card.
    madeChannelIs(t, review, []);
    clear();
    const { thread } = await apply(rig, panel);
    await answerAll(rig, thread);
    await sendIt(rig, thread);
    assert.equal(appRow(rig).review_message_id, "");
    const opened = await again();
    ok(opened);
    const fresh = madeChannel(rig);
    assert.deepEqual([opened.calls.filter(call => call.method === "createChannel").length, settings(rig).reviewChannel === review, fresh === review], [1, false, false]);
    // The waiting card never went into the opened channel, and the record is the new channel's.
    assert.deepEqual([appRow(rig).review_channel === review, record(rig)], [false, [IDS.roleA]]);
    // Still private, but a role the bot never let in sees it now: a new one again.
    t.mock.restoreAll();
    discordDirectory(t, [review, fresh]);
    madeChannelIs(t, fresh, [{ role: G, allow: [], deny: ["view"] }, { role: IDS.roleA, allow: ["view", "send", "history"], deny: [] }, { role: IDS.roleB, allow: ["view"], deny: [] }]);
    clear();
    const handAdded = await again();
    ok(handAdded);
    assert.equal(handAdded.calls.filter(call => call.method === "createChannel").length, 1);
    assert.notEqual(madeChannel(rig), fresh);
  } finally { rig.close(); }
});

for (const storage of STORAGES) test(`A channel made before the update (no record) starts from who reviewed, of the roles that see it: a hand-added role stays (${storage})`, options, async t => {
  const { rig, pick, review, card } = await start(t, storage);
  const host = RecordingDiscordHost.prototype, get = host.getChannel;
  t.mock.method(host, "getChannel", async function (this: RecordingDiscordHost, channel: string) {
    if (channel !== review) return get.call(this, channel);
    return {
      id: channel, guild: G, name: "staff-applications", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 9,
      overwrites: [
        { role: G, allow: [], deny: ["view"] }, { user: "999999999999999999", allow: ["view", "send", "history"], deny: [] },
        { role: IDS.roleA, allow: ["view", "send", "history"], deny: [] }, { role: IDS.roleB, allow: ["view"], deny: [] },
        { role: MEMBER, allow: [], deny: ["view"] },
      ],
    };
  });
  try {
    rig.exec("delete from kv where key = ?", KEY);
    const moderator = await pick([MODERATOR]);
    ok(moderator);
    // roleA reviewed (General's staff role) and sees it: out. roleB, let in by hand, and Member, denied, stay as they are.
    assert.deepEqual(perms(moderator), [[MODERATOR, "in"], [IDS.roleA, "out"]]);
    assert.deepEqual(record(rig), [MODERATOR]);
    // With no record and the read busy: nothing changes, the change is kept, and the timer follows from who reviewed.
    rig.exec("delete from kv where key = ?", KEY);
    rig.refusals.set("getChannel", BUSY);
    const busy = await pick([MEMBER]);
    rig.refusals.delete("getChannel");
    ok(busy);
    assert.deepEqual([perms(busy), settings(rig).reviewerRoles, syncTimers(rig)], [[], [MEMBER], 1]);
    const later = await fire(rig, "sync");
    assert.deepEqual([perms(later), record(rig)], [[[MEMBER, "in"], [MODERATOR, "out"]], [MEMBER]]);
    // From /settings, which can't say who reviewed before: the roles let in as the bot lets them in (roleA), never
    // roleB's View alone.
    rig.exec("delete from kv where key = ?", KEY);
    const fromSettings = await rig.click("core:s:set:applications:reviewerRoles", { messageId: card, values: [MODERATOR], user: ada });
    ok(fromSettings);
    assert.deepEqual([perms(fromSettings), record(rig)], [[[MODERATOR, "in"], [IDS.roleA, "out"]], [MODERATOR]]);
  } finally { rig.close(); }
});

for (const storage of STORAGES) test(`post-panel with no review channel set takes the made channel again, never a second; once it's deleted, it makes another (${storage})`, options, async t => {
  const { rig, review } = await start(t, storage);
  // As live reads it: a preview's later event can't read a channel an earlier one made.
  const host = RecordingDiscordHost.prototype, get = host.getChannel;
  t.mock.method(host, "getChannel", async function (this: RecordingDiscordHost, channel: string) {
    if (channel !== review) return get.call(this, channel);
    return { id: channel, guild: G, name: "staff-applications", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 9, overwrites: AS_LEFT };
  });
  try {
    const clear = () => rig.exec("update core_settings set value = json_remove(value, '$.reviewChannel') where guild = ? and module = 'applications'", G);
    clear();
    const again = await rig.command("apply post-panel", {}, { user: ada, permissions: ["manageServer"] });
    ok(again);
    assert.deepEqual([again.calls.filter(call => call.method === "createChannel").length, settings(rig).reviewChannel, madeChannel(rig)], [0, review, review]);
    // Deleted in Discord: a sync forgets it (no problem line), and post-panel makes a new one.
    rig.refusals.set("setPermissions", "Unknown Channel (10003)");
    rig.refusals.set(`getChannel:${review}`, "Unknown Channel (10003)");
    ok(await rig.click("applications:setup-reviewers", { messageId: rig.lastMessageId(again), values: [MEMBER], user: ada }));
    rig.refusals.delete("setPermissions");
    assert.deepEqual([madeChannel(rig), record(rig), (await problems(rig)).filter(problem => problem.id === "review-access")], ["", null, []]);
    clear();
    const third = await rig.command("apply post-panel", {}, { user: ada, permissions: ["manageServer"] });
    rig.refusals.delete(`getChannel:${review}`);
    ok(third);
    assert.equal(third.calls.filter(call => call.method === "createChannel").length, 1);
    assert.notEqual(madeChannel(rig), review);
    assert.deepEqual([settings(rig).reviewChannel, record(rig)], [madeChannel(rig), [MEMBER]]);
  } finally { rig.close(); }
});
