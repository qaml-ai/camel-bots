// Drive both entry points against separate databases. Compare the Discord payloads and the rows people rely on.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import { avatarUrl } from "../src/discord/api.ts";
import { toDiscordMessage } from "../src/discord/validate.ts";
import type { OutgoingMessage } from "../src/types.ts";
import { PAGE } from "../templates/lib/welcome/copy.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { act, card, DAY, discord, done, guide, hiddenJoin, ok, open, options, plain, read, refused,
  settings, setWelcome, snapshot, state, welcomeFiles, type Args } from "./templates-welcome-page-rig.ts";

async function twins(t: TestContext, from: string[] = ["welcome"]) {
  discord(t);
  const page = await open(t, from), chat = await open(t, from);
  const setup = await chat.command("welcome setup");
  ok(setup);
  return { page, chat, panel: chat.lastMessageId(setup) };
}
function sent(run: Run, channel: string = IDS.general) {
  const posts = run.calls.filter(c => c.method === "send");
  assert.deepEqual(posts.map(c => c.args[0]), [channel]);
  return posts[0]!.args[1] as OutgoingMessage;
}
function postedId(run: Run) {
  const posted = run.actions.find(a => a.type === "send");
  assert.ok(posted && typeof posted.id === "string");
  return posted.id;
}
async function fire(rig: TemplateRig, kind: string) {
  rig.exec("update core_timers set due = ? where module = 'welcome' and kind = ?", Date.now() - 1, kind);
  rig.alarms.set("core:timer", Date.now());
  const run = await rig.alarm();
  assert.ok(run);
  ok(run);
  return run;
}
async function unchanged(rig: TemplateRig, method: string, args: Args, words: string) {
  const before = snapshot(rig);
  const run = await act(rig, method, args);
  refused(run, words);
  assert.deepEqual(snapshot(rig), before);
  return run;
}

test("Send a test matches setup's default card byte for byte and deletes that post after 60 seconds", options, async t => {
  const { page, chat, panel } = await twins(t);
  // The real component interaction and the page's member lookup describe the same person.
  const user = { id: IDS.ada, name: "Ada", avatar: avatarUrl({ id: IDS.ada }) };
  const before = Date.now();
  const fromPage = await act(page, "send", { what: "test" });
  done(fromPage, PAGE.done.test);
  const fromSetup = await chat.click("welcome:su:test", { messageId: panel, user });
  ok(fromSetup);
  assert.deepEqual(settings(page), {});
  const oldTest = { layout: [{ type: "container", accentColor: 0x5865f2, components: [
    { type: "section", text: ["## Welcome, Ada!", `Hi <@${IDS.ada}>, make yourself at home in **Guild A**. We're glad you're here!`],
      accessory: { type: "thumbnail", url: user.avatar } },
    { type: "text", content: "-# A test from the welcome setup." },
  ] }] };
  for (const [rig, run] of [[page, fromPage], [chat, fromSetup]] as const) {
    assert.equal(JSON.stringify(sent(run)), JSON.stringify(oldTest));
    const id = postedId(run);
    const [timer] = rig.query<{ key: string; due: number; data: string }>("select key, due, data from core_timers where guild = ? and module = 'welcome' and kind = 'delete'", IDS.guildA);
    assert.ok(timer);
    assert.equal(timer.key, id);
    assert.equal(JSON.parse(timer.data).channel, IDS.general);
    assert.ok(timer.due >= before + 60_000 && timer.due <= Date.now() + 60_000);
    const alarm = await fire(rig, "delete");
    assert.deepEqual(alarm.calls.filter(c => c.method === "delete").map(c => c.args.slice(0, 2)), [[IDS.general, id]]);
  }
  await unchanged(page, "send", { what: "test" }, "Wait a few seconds before the next test.");
});

test("Post Start here matches setup's default card and replaces the previous post", options, async t => {
  const { page, chat, panel } = await twins(t);
  const previous = new Map<TemplateRig, string>();
  for (const channel of [IDS.general, IDS.levels]) {
    const fromPage = await act(page, "send", { what: "start", welcome_post_channel: channel });
    done(fromPage, previous.size ? PAGE.done.replaced : PAGE.done.start);
    const fromSetup = await chat.click("welcome:su:start", { messageId: panel, channel });
    ok(fromSetup);
    assert.equal(JSON.stringify(sent(fromPage, channel)), JSON.stringify(sent(fromSetup, channel)));
    for (const [rig, run] of [[page, fromPage], [chat, fromSetup]] as const) {
      assert.deepEqual(run.calls.filter(c => c.method === "delete").map(c => c.args[1]), previous.has(rig) ? [previous.get(rig)] : []);
      if (!previous.has(rig)) assert.equal(JSON.stringify(sent(run, channel)), JSON.stringify({ layout: [
        { type: "container", accentColor: 0x5865f2, components: [{ type: "text", content: "## 👋 Start here\nWelcome to **Guild A**! Here's where to begin." }] },
      ] }));
      const message = postedId(run);
      assert.deepEqual(state(rig).start, { channel, message, ok: true });
      previous.set(rig, message);
    }
  }
});

test("Welcome them by name matches the join-log button and a second press cannot welcome them again", options, async t => {
  const { page, chat } = await twins(t);
  const joined = { id: IDS.cy, name: "discord.gg/example" };
  let logButton: string | undefined, logMessage: string | undefined;
  for (const rig of [page, chat]) {
    setWelcome(rig, { logChannel: IDS.levels });
    ok(await rig.member("join", { user: joined }));
    const logged = await fire(rig, "log");
    const button = components(sent(logged, IDS.levels)).find(c => c.label === "Welcome them by name");
    assert.equal(button?.customId, `welcome:log:name:${joined.id}`);
    logButton = String(button!.customId);
    logMessage = postedId(logged);
    // A quiet spell lets the test compare the posts themselves, without a batch timer.
    rig.exec("update welcome_state set data = json_set(data, '$.lastCard', 0) where guild_id = ?", IDS.guildA);
  }
  const fromPage = await act(page, "send", { what: "name", member: joined.id });
  done(fromPage, PAGE.done.name);
  const fromLog = await chat.click(logButton!, { messageId: logMessage, channel: IDS.levels });
  ok(fromLog);
  assert.equal(JSON.stringify(sent(fromPage)), JSON.stringify(sent(fromLog)));
  assert.ok(textOf(sent(fromPage)).includes(`<@${joined.id}>`));
  for (const rig of [page, chat]) {
    assert.deepEqual(rig.query("select state, named from welcome_joins where guild_id = ? and user_id = ?", IDS.guildA, joined.id).map(r => [r.state, r.named]), [["welcomed", 1]]);
  }
  const stale = await unchanged(page, "send", { what: "name", member: joined.id }, PAGE.refuse.name);
  assert.ok(!stale.calls.some(c => c.method === "send"));
});

test("naming a hidden join during a batch queues one welcome and refuses a stale press", options, async t => {
  discord(t);
  const rig = await open(t);
  hiddenJoin(rig);
  rig.exec("insert into welcome_state (guild_id, data) values (?, ?) on conflict (guild_id) do update set data = excluded.data",
    IDS.guildA, JSON.stringify({ lastCard: Date.now() }));
  const args = { what: "name", member: IDS.cy };
  const queued = await act(rig, "send", args);
  done(queued, PAGE.done.nameWaiting);
  assert.ok(!queued.calls.some(c => c.method === "send"));
  await unchanged(rig, "send", args, PAGE.refuse.name);
  const flushed = await fire(rig, "flush");
  assert.ok(textOf(sent(flushed)).includes(`<@${IDS.cy}>`));
});

test("the roles form and setup's pickers keep the same roles and name the roles left out", options, async t => {
  const { page, chat, panel } = await twins(t);
  const [moderator, member] = PREVIEW_ROLES;
  const picks = [member!.id, moderator!.id, IDS.guildA];
  const saved = await act(page, "save", { part: "roles", welcome_roles: picks, welcome_bot_roles: [member!.id], welcome_delay: 600_000 });
  done(saved, [PAGE.done.roles, PAGE.roleCut.powers("Moderator"), PAGE.roleCut.everyone].join(" "));
  const picked = await chat.click("welcome:su:roles", { messageId: panel, values: picks });
  ok(picked);
  assert.match(textOf(lastMessage(picked)), /can moderate or change the server/);
  const settingsPanel = await chat.command("settings");
  ok(settingsPanel);
  const messageId = chat.lastMessageId(settingsPanel);
  ok(await chat.click("core:s:set:welcome:botRoles", { messageId, values: [member!.id] }));
  ok(await chat.click("core:s:ask:welcome:roleDelay", { messageId, modal: "core-value", fields: { value: "10m" } }));
  for (const rig of [page, chat]) {
    const s = settings(rig);
    assert.deepEqual([s.autoRoles, s.botRoles, s.roleDelay], [[member!.id], [member!.id], 600_000]);
  }
  for (const id of [member!.id, ""]) {
    done(await act(page, "save", { part: "agree", welcome_agree_role: id }), id ? PAGE.done.agree : PAGE.done.noAgree);
    ok(await chat.click("welcome:ru:role", { messageId: panel, values: id ? [id] : [] }));
    assert.equal(settings(page).agreeRole, settings(chat).agreeRole);
    assert.equal((await read(page, "overview")).agree_role, id);
  }
});

test("join-role pickers exclude staff, managed, reward and verification roles on both surfaces", options, async t => {
  const { page, chat, panel } = await twins(t, ["welcome", "verification", "leveling"]);
  const [staff, managed, reward, verified] = ["Staff", "Integration", "Level ten", "Verified"].map((name, i) => ({
    ...PREVIEW_ROLES[1]!, id: String(400000000000000010n + BigInt(i)), name, managed: i === 1,
  }));
  const host = RecordingDiscordHost.prototype, list = host.listRoles;
  t.mock.method(host, "listRoles", async function (this: RecordingDiscordHost, guild: string) {
    return [...await list.call(this, guild), staff, managed, reward, verified];
  });
  for (const rig of [chat, page]) {
    for (const [module, value] of [["core", { staffRoles: [staff.id] }], ["verification", { verifiedRole: verified.id }]] as const) {
      rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value",
        IDS.guildA, module, JSON.stringify(value));
    }
    const added = await rig.command("level level-reward", { level: 10, role: reward.id });
    ok(added);
    assert.ok(textOf(lastMessage(added)).includes(`<@&${reward.id}>`));
  }
  const member = PREVIEW_ROLES[1]!.id;
  const picks = [staff.id, managed.id, reward.id, verified.id, member];
  const botPicks = [staff.id, member];
  const reply = await chat.click("welcome:su:roles", { messageId: panel, values: picks });
  ok(reply);
  assert.deepEqual(settings(chat).autoRoles, [member]);
  const saved = await act(page, "save", { part: "roles", welcome_roles: picks, welcome_bot_roles: botPicks, welcome_delay: 0 });
  done(saved, [PAGE.done.roles, PAGE.roleCut.staff(staff.name), PAGE.roleCut.managed(managed.name), PAGE.roleCut.reward(reward.name),
    PAGE.roleCut.verification(verified.name)].join(" "));
  // Bots' roles are checked as /settings checks them, so any role of this server stays (the owner's order is exempt)...
  assert.deepEqual([settings(page).autoRoles, settings(page).botRoles], [[member], botPicks]);
  // ...except one Discord or a bot owns: nobody can give it, so core refuses it.
  const before = settings(page);
  refused(await act(page, "save", { part: "roles", welcome_roles: [], welcome_bot_roles: [managed.id], welcome_delay: 0 }), PAGE.roleCut.managed(managed.name));
  assert.deepEqual(settings(page), before);
});

test("the guide form and setup save the same ordered channels, notes and rules and refresh the posted card", options, async t => {
  const { page, chat, panel } = await twins(t);
  const channels = [{ channel: IDS.levels, note: "Earn levels." }, { channel: IDS.general, note: "Chat here." }];
  const rules = ["Be kind.", "Keep it short."];
  const posted = await act(page, "send", { what: "start", welcome_post_channel: IDS.general });
  done(posted);
  const fromPage = await act(page, "guide", { ...guide, welcome_guide: channels, welcome_rules: rules.map(text => ({ text })) });
  done(fromPage, PAGE.done.guide);
  const edits = fromPage.calls.filter(c => c.method === "edit");
  assert.deepEqual(edits.map(c => c.args[1]), [postedId(posted)]);
  ok(await chat.click("welcome:su:guide", { messageId: panel, values: channels.map(c => c.channel) }));
  ok(await chat.click("welcome:su:notes", { messageId: panel, modal: "welcome-notes", fields: { note1: channels[0]!.note, note2: channels[1]!.note } }));
  ok(await chat.click("welcome:su:message", { messageId: panel, modal: "welcome-message", fields: { start: guide.start_text } }));
  for (const rule of rules) ok(await chat.click("welcome:ru:add", { messageId: panel, modal: "welcome-rule", fields: { rule } }));
  const fromSetup = await chat.click("welcome:su:start", { messageId: panel, channel: IDS.general });
  ok(fromSetup);
  assert.deepEqual(edits[0]!.args[2], sent(fromSetup));
  for (const rig of [page, chat]) {
    assert.deepEqual(settings(rig).guide, channels.map(c => c.channel));
    assert.equal(settings(rig).startText, guide.start_text);
    assert.deepEqual(state(rig).rules, rules);
    assert.deepEqual(state(rig).notes, {
      [IDS.levels]: { name: "levels", note: "Earn levels." }, [IDS.general]: { name: "general", note: "Chat here." },
    });
  }
});

test("card, timing, switches, goodbye, log and DM saves persist their values on Camel's app", options, async t => {
  discord(t);
  const rig = await open(t, await welcomeFiles({ dm: true }));
  rig.commandPrefix = "greetings";
  // Keep DMs enabled during the page methods which actually post to Discord.
  done(await act(rig, "save", { part: "dmOn", on: true }), PAGE.done.dmOn(true));
  done(await act(rig, "save", { part: "dm", dm_message: "Hello privately." }), PAGE.done.dm);
  const picture = "https://images.example.com/welcome.png";
  done(await act(rig, "save", { ...card, welcome_channel: IDS.general, welcome_emoji: "🌵", picture }), PAGE.done.card);
  done(await act(rig, "save", { part: "when", when: "rules" }), "Saved.");
  for (const [part, on] of [["sayHi", false], ["checkNames", false], ["goodbyeOn", true]] as const) {
    done(await act(rig, "save", { part, on }), PAGE.done[part](on));
  }
  done(await act(rig, "save", { part: "goodbye", welcome_goodbye_channel: IDS.levels, goodbye_message: "Goodbye {name}." }), PAGE.done.goodbye);
  done(await act(rig, "save", { part: "log", welcome_log_channel: IDS.levels }), PAGE.done.log);
  const o = await read(rig, "overview");
  assert.deepEqual([o.channel, o.title, o.message, o.emoji, o.color, o.picture, o.when, o.say_hi, o.check_names, o.goodbye,
    o.goodbye_channel, o.goodbye_message, o.log_channel, o.dm, o.dm_message],
    [IDS.general, card.title, card.message, "🌵", card.welcome_color, picture, "rules", false, false, true, IDS.levels, "Goodbye {name}.", IDS.levels, true, "Hello privately."]);
  hiddenJoin(rig);
  for (const [method, args] of [["send", { what: "test" }], ["send", { what: "start", welcome_post_channel: IDS.levels }],
    ["guide", guide], ["send", { what: "name", member: IDS.cy }]] as const) done(await act(rig, method, args));
  done(await act(rig, "save", { ...card, welcome_color: 0 }), PAGE.done.card);
  done(await act(rig, "save", { part: "log" }), PAGE.done.noLog);
  done(await act(rig, "save", { part: "dmOn", on: false }), PAGE.done.dmOn(false));
  const cleared = await read(rig, "overview");
  assert.deepEqual([cleared.channel, cleared.emoji, cleared.picture, cleared.color, cleared.log_channel, cleared.dm], ["", "", "", 0, "", false]);
});

test("invalid saves and guides refuse in the page's words and leave all rows unchanged", options, async t => {
  discord(t);
  const rig = await open(t);
  const invalid: [string, Args, string][] = [
    ["save", { ...card, picture: "http://example.com/file.png" }, PAGE.refuse.picture],
    ["save", { ...card, picture: "https://cdn.discordapp.com/attachments/1/2/file.png" }, PAGE.refuse.discordPicture],
    ["save", { ...card, picture: "x".repeat(301) }, PAGE.refuse.pictureLength],
    ["save", { ...card, welcome_color: -1 }, PAGE.refuse.color],
    ["save", { ...card, welcome_color: 0x1000000 }, PAGE.refuse.color],
    ["save", { ...card, welcome_emoji: "🐪🐪" }, PAGE.refuse.emoji],
    ["save", { ...card, title: "   " }, PAGE.refuse.text(PAGE.field.title, 100)],
    ["save", { ...card, title: "x".repeat(101) }, PAGE.refuse.text(PAGE.field.title, 100)],
    ["save", { ...card, message: "x".repeat(1001) }, PAGE.refuse.text(PAGE.field.message, 1000)],
    ["save", { ...card, welcome_channel: "wrong" }, PAGE.refuse.channel],
    ["save", { part: "when", when: "verified" }, PAGE.refuse.when],
    ["save", { part: "sayHi" }, PAGE.refuse.reload],
    ["save", { part: "roles", welcome_roles: [IDS.roleA, IDS.roleA], welcome_bot_roles: [], welcome_delay: 0 }, PAGE.refuse.roles(5)],
    ["save", { part: "roles", welcome_roles: [], welcome_bot_roles: [IDS.roleA, IDS.roleA], welcome_delay: 0 }, PAGE.refuse.roles(3)],
    ["save", { part: "roles", welcome_roles: [], welcome_bot_roles: [], welcome_delay: 7 * DAY + 1 }, PAGE.refuse.delay],
    ["save", { part: "agree", welcome_agree_role: "unknown" }, PAGE.refuse.roles(1)],
    ["save", { part: "goodbye", goodbye_message: "x".repeat(301) }, PAGE.refuse.text(PAGE.field.goodbye, 300)],
    ["save", { part: "dmOn", on: true }, PAGE.refuse.dmOff], ["save", { part: "dm", dm_message: "hello" }, PAGE.refuse.dmOff],
    ["guide", { ...guide, start_text: "" }, PAGE.refuse.text(PAGE.field.start, 500)],
    ["guide", { ...guide, welcome_guide: [...guide.welcome_guide, ...guide.welcome_guide] }, PAGE.refuse.guide],
    ["guide", { ...guide, welcome_guide: [{ channel: IDS.general, note: "x".repeat(81) }] }, PAGE.refuse.note],
    ["guide", { ...guide, welcome_rules: [{ text: "x".repeat(201) }] }, PAGE.refuse.rules],
    ["guide", { ...guide, welcome_rules: [{ text: " " }] }, PAGE.refuse.rules],
  ];
  for (const [method, args, words] of invalid) await unchanged(rig, method, args, words);
  const dm = await open(t, await welcomeFiles({ dm: true }));
  await unchanged(dm, "save", { part: "dm", dm_message: "" }, PAGE.refuse.text(PAGE.field.dm, 1000));
  const verifies = await open(t, ["welcome", "verification"]);
  await unchanged(verifies, "save", { part: "agree", welcome_agree_role: PREVIEW_ROLES[1]!.id }, PAGE.refuse.agree);
});

test("a module setting refused by /settings stops the page save with the same words and rolls back earlier fields", options, async t => {
  discord(t);
  // A configured bot tightens its registered setting. The draft still fits the dashboard's own form.
  const files = await welcomeFiles();
  const path = "lib/welcome/index.ts";
  assert.ok(files[path]!.includes("settings: SETTINGS,"));
  files[path] = files[path]!.replace("settings: SETTINGS,", 'settings: { ...SETTINGS, message: { ...SETTINGS.message, default: "Hello", max: 12 } },');
  const rig = await open(t, files);
  // core says what the setting takes in one sentence, on the page and in /settings' text modal.
  const words = "Welcome message takes text, 12 characters at most.", chatWords = words;
  const message = "This is over twelve.";
  const panel = await rig.command("settings");
  ok(panel);
  const inChat = await rig.click("core:s:ask:welcome:message", { modal: "core-text", fields: { value: message }, messageId: rig.lastMessageId(panel) });
  ok(inChat);
  assert.ok(textOf(lastMessage(inChat)).includes(chatWords));
  await unchanged(rig, "save", { ...card, welcome_channel: IDS.levels, message }, words);
  assert.deepEqual(settings(rig), {});
});

test("no welcome channel, a departed or expired hidden join, and an unreadable member each give a plain refusal", options, async t => {
  discord(t, null);
  const rig = await open(t);
  hiddenJoin(rig);
  await unchanged(rig, "send", { what: "test" }, PAGE.refuse.noChannel);
  const name = { what: "name", member: IDS.cy };
  await unchanged(rig, "send", name, PAGE.refuse.noChannel);
  setWelcome(rig, { channel: IDS.general });
  rig.refusals.set(`fetchMember:${IDS.cy}`, "Discord refused it: 403 Missing Access");
  await unchanged(rig, "send", name, PAGE.refuse.memberRead);
  rig.refusals.clear();
  rig.inServer.set(`${IDS.guildA}:${IDS.cy}`, null);
  await unchanged(rig, "send", name, PAGE.refuse.name);
  rig.inServer.delete(`${IDS.guildA}:${IDS.cy}`);
  rig.exec("update welcome_joins set left_at = ? where guild_id = ? and user_id = ?", Date.now(), IDS.guildA, IDS.cy);
  await unchanged(rig, "send", name, PAGE.refuse.name);
  rig.exec("update welcome_joins set left_at = null, joined_at = ? where guild_id = ? and user_id = ?", Date.now() - 8 * DAY, IDS.guildA, IDS.cy);
  await unchanged(rig, "send", name, PAGE.refuse.name);
  await unchanged(rig, "send", { what: "name", member: IDS.bo }, PAGE.refuse.name);
});

const failures = [
  ["refused send", "Discord refused it: 403 (50001) Missing Access"],
  ["missing permission", "the bot's Discord app lacks the Send Messages permission here (Missing Permissions)"],
  ["deleted channel", "Discord refused it: 404 (10003) Unknown Channel"],
  ["slow down", "slow down: a bot can send only so many messages per minute"],
] as const;

// Some of these operations share Discord helpers that can defer a retry or log a problem.
// A page caller needs the refusal now, with the previous settings, card and join still intact.
for (const [method, operation] of [["send", "test"], ["send", "start"], ["send", "name"], ["save", "card edit"], ["guide", "guide edit"]] as const) {
  test(`${method} (${operation}) returns a plain refusal and keeps its state when Discord refuses`, options, async t => {
    discord(t);
    const files = await welcomeFiles();
    const editing = method !== "send";
    const args = method === "guide" ? guide : method === "save" ? card :
      operation === "start" ? { what: "start", welcome_post_channel: IDS.general } :
      operation === "name" ? { what: "name", member: IDS.cy } : { what: "test" };
    for (const [cause, error] of failures) {
      await t.test(cause, async sub => {
        const target = await open(sub, files);
        hiddenJoin(target);
        if (editing || operation === "start") done(await act(target, "send", { what: "start", welcome_post_channel: IDS.general }));
        if (editing) target.refusals.set("edit", error);
        else target.refuse.set(IDS.general, error);
        const before = snapshot(target);
        const run = await act(target, method, args);
        assert.ok(run.calls.some(c => c.method === (editing ? "edit" : "send")), "Discord received the attempt");
        // "Slow down" is Discord saying wait: a card edit or a queued welcome is tried again in a moment (a timer), so
        // the press worked. A test or Start here post has no later try and says so.
        if (cause === "slow down" && (editing || operation === "name")) { done(run); return; }
        // A card whose channel was deleted is the "not posted" state, not a refusal: the save stands.
        if (cause === "deleted channel" && editing) { done(run); assert.deepEqual([state(target).start.ok, state(target).start.gone], [false, true]); return; }
        assert.deepEqual({ reason: run.outcome.reason, actions: run.actions, unchanged: JSON.stringify(before) === JSON.stringify(snapshot(target)) },
          { reason: "refused", actions: [], unchanged: true }, JSON.stringify(run.outcome));
        // The catalog has a specific refusal for the test and Start here posts. For the remaining
        // operations accept a complete PAGE refusal, so new operation-specific wording can be added there.
        const words = operation === "test" ? PAGE.refuse.test : operation === "start" ? PAGE.refuse.start : run.outcome.error;
        plain(words);
        assert.ok(Object.values(PAGE.refuse).some(value => value === words), "the refusal uses PAGE words");
        refused(run, words);
      });
    }
  });
}
