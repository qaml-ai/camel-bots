// The caller brings their server and identity. Check the same inputs with both database layouts.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import type { CommandPermission } from "../src/types.ts";
import { PAGE } from "../templates/lib/welcome/copy.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, textOf, type PagePerson } from "./template-harness.ts";
import { act, card, discord, done, guide, hiddenJoin, ok, open, options, read, refused, settings,
  setWelcome, snapshot, welcomeFiles, type Args } from "./templates-welcome-page-rig.ts";

const A = IDS.guildA, B = IDS.guildB;
const reads: [string, Args][] = [["overview", {}], ["preview", { kind: "welcome" }], ["preview", { kind: "goodbye" }], ["start_preview", {}], ["people", {}]];
const writes: [string, Args][] = [
  ["save", { ...card, welcome_channel: IDS.general }], ["save", { part: "when", when: "join" }],
  ["save", { part: "sayHi", on: false }], ["save", { part: "checkNames", on: false }],
  ["save", { part: "roles", welcome_roles: [], welcome_bot_roles: [], welcome_delay: 1000 }],
  ["save", { part: "agree" }], ["save", { part: "goodbyeOn", on: true }],
  ["save", { part: "goodbye", welcome_goodbye_channel: IDS.general, goodbye_message: "Bye." }],
  ["save", { part: "log", welcome_log_channel: IDS.general }], ["save", { part: "dmOn", on: true }],
  ["save", { part: "dm", dm_message: "Hello." }], ["guide", guide],
  ["send", { what: "start", welcome_post_channel: IDS.general }], ["send", { what: "test" }], ["send", { what: "name", member: IDS.cy }],
];

type Storage = "bot" | "server";
async function seeded(t: TestContext, storage: Storage, permissions?: Map<string, CommandPermission[]>) {
  discord(t, IDS.general, permissions);
  const rig = await open(t, await welcomeFiles({ storage, dm: true }));
  ok(await rig.command("help", {}, { guild: B }));
  assert.equal(rig.version.manifest.storage ?? "bot", storage);
  for (const [guild, channel, user, mark] of [[A, IDS.general, IDS.cy, "First guild"], [B, IDS.otherGeneral, IDS.bo, "Second guild"]]) {
    setWelcome(rig, { title: mark, startText: mark, goodbyeMessage: mark, channel }, guild);
    hiddenJoin(rig, guild, user);
    rig.execIn(guild, "update welcome_joins set name = ? where guild_id = ?", mark, guild);
  }
  return rig;
}
async function seesServer(rig: TemplateRig, person: PagePerson) {
  const second = person === "otherServer";
  const mark = second ? "Second guild" : "First guild";
  const id = second ? IDS.bo : IDS.cy;
  for (const [short, args] of reads) {
    const answer = await read(rig, short, args, person);
    if (short === "overview") assert.deepEqual([answer.joined, answer.hidden, answer.title, answer.channel], [1, 1, mark, second ? IDS.otherGeneral : IDS.general]);
    else if (short === "people") assert.deepEqual([answer.total, answer.rows.map((r: { user_id: string; name: string }) => [r.user_id, r.name])], [1, [[id, mark]]]);
    else assert.ok(textOf(answer.card).includes(mark), short);
    assert.ok(!JSON.stringify(answer).includes(second ? "First guild" : "Second guild"));
  }
}

for (const storage of ["bot", "server"] as const) {
  test(`${storage} storage: owner, manager, staff, member and outside editor across every read and method`, options, async t => {
    for (const person of Object.keys(PAGE_PEOPLE) as PagePerson[]) {
      if (person === "otherServer") continue; // Foreign ids are exercised against a separately seeded pair below.
      await t.test(person, async sub => {
        const rig = await seeded(sub, storage);
        if (person === "staff" || person === "member") {
          for (const [op, handlers] of [["data", reads], ["method", writes]] as const) {
            for (const [name, args] of handlers) {
              const run = await rig.pageAs(person, op, `welcome_${name}`, args);
              assert.equal(run.outcome.reason, "request");
              assert.equal(run.outcome.error, `This page ${op} is for server managers only`);
              assert.deepEqual([run.actions, run.sql, run.calls], [[], [], []]);
            }
          }
          return;
        }
        await seesServer(rig, person);
        const first = snapshot(rig, A), second = snapshot(rig, B);
        for (const [name, args] of writes) {
          const run = await act(rig, name, args, person);
          if (person === "editor") {
            refused(run, "Only people in Guild A can use this.");
            assert.deepEqual(run.sql, []);
            assert.deepEqual(snapshot(rig, A), first);
          } else if (person === "manager" && (name === "send" || name === "guide" || ["card", "goodbye", "goodbyeOn", "log"].includes(String(args.part)))) {
            refused(run, name === "guide" ? PAGE.refuse.channelView : PAGE.refuse.channelSend);
            assert.ok(!run.calls.some(c => c.method === "send" || c.method === "edit"));
          } else done(run);
        }
        assert.deepEqual(snapshot(rig, B), second);
      });
    }
  });

  test(`${storage} storage: a method called by hand, with no picker, refuses another server's channel or role for each setting with core's words, saving and sending nothing`, options, async t => {
    const rig = await seeded(t, storage);
    const foreignRole = "400000000000000099";
    const cases: [string, Args, RegExp][] = [
      ["save", { ...card, welcome_channel: IDS.otherGeneral }, /^Welcome channel takes a channel of this server/],
      ["save", { part: "goodbye", goodbye_message: "Bye.", welcome_goodbye_channel: IDS.otherGeneral }, /^Goodbye channel takes a channel of this server/],
      ["save", { part: "log", welcome_log_channel: IDS.otherGeneral }, /^Join log takes a channel of this server/],
      ["guide", { ...guide, welcome_guide: [{ channel: IDS.otherGeneral, note: "Elsewhere." }] }, /^Channels to point to takes up to \d+ channels of this server/],
      ["save", { part: "roles", welcome_roles: [foreignRole], welcome_bot_roles: [], welcome_delay: 0 }, /^Roles for everyone who joins takes up to \d+ roles of this server/],
      ["save", { part: "roles", welcome_roles: [], welcome_bot_roles: [foreignRole], welcome_delay: 0 }, /^Roles for bots that join takes up to \d+ roles of this server/],
      ["save", { part: "agree", welcome_agree_role: foreignRole }, /^Role for agreeing to the rules takes a role of this server/],
    ];
    const first = snapshot(rig, A), second = snapshot(rig, B);
    for (const [name, args, words] of cases) {
      const run = await act(rig, name, args, "owner");
      assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "refused"], JSON.stringify(args));
      assert.match(String(run.outcome.error), words);
      assert.deepEqual(run.actions, []);
      assert.ok(!run.calls.some(c => ["send", "dm", "edit", "delete", "addRole", "removeRole"].includes(c.method)));
      assert.deepEqual(snapshot(rig, A), first, JSON.stringify(args));
      assert.deepEqual(snapshot(rig, B), second);
    }
  });

  test(`${storage} storage: a second server reads its own cards and cannot act on the first server's ids`, options, async t => {
    const rig = await seeded(t, storage);
    const host = RecordingDiscordHost.prototype, list = host.listRoles;
    t.mock.method(host, "listRoles", async function (this: RecordingDiscordHost, guild: string) {
      return [...await list.call(this, guild), { ...PREVIEW_ROLES[1]!, id: guild === A ? IDS.roleA : IDS.roleB, name: "Readers" }];
    });
    rig.inServer.set(`${B}:${PAGE_PEOPLE.otherServer.user.id}`, ["manageServer", "view", "send"]);
    await seesServer(rig, "otherServer");
    const first = snapshot(rig, A);
    // Settings the page saves are checked by core.checkSettingIn (its words); a post's channel is the page's own check.
    const foreign: [string, Args, string | RegExp][] = [
      ["save", { ...card, welcome_channel: IDS.general }, /^Welcome channel takes a channel of this server/],
      ["save", { part: "log", welcome_log_channel: IDS.general }, /^Join log takes a channel of this server/],
      ["save", { part: "goodbye", goodbye_message: "Bye.", welcome_goodbye_channel: IDS.general }, /^Goodbye channel takes a channel of this server/],
      ["guide", guide, /^Channels to point to takes up to \d+ channels of this server/],
      ["send", { what: "start", welcome_post_channel: IDS.general }, PAGE.refuse.channel],
      ["send", { what: "name", member: IDS.cy }, PAGE.refuse.name],
    ];
    for (const [name, args, words] of foreign) {
      const before = snapshot(rig, B);
      const run = await act(rig, name, args, "otherServer");
      if (typeof words === "string") refused(run, words);
      else {
        assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "refused"], name);
        assert.match(String(run.outcome.error), words);
        assert.deepEqual(run.actions, []);
      }
      assert.deepEqual(snapshot(rig, B), before);
      assert.ok(!run.calls.some(c => c.args.includes(A) || c.method === "send"));
    }
    // A foreign role is refused by core.checkSettingIn, and nothing is saved.
    for (const [args, words] of [
      [{ part: "roles", welcome_roles: [IDS.roleA], welcome_bot_roles: [], welcome_delay: 0 }, /^Roles for everyone who joins takes up to \d+ roles of this server/],
      [{ part: "agree", welcome_agree_role: IDS.roleA }, /^Role for agreeing to the rules takes a role of this server/],
    ] as const) {
      const before = snapshot(rig, B), run = await act(rig, "save", args, "otherServer");
      assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "refused"]);
      assert.match(String(run.outcome.error), words);
      assert.deepEqual(snapshot(rig, B), before);
    }
    assert.deepEqual(settings(rig, B).autoRoles ?? [], [], "nothing was saved");
    assert.equal(settings(rig, B).agreeRole ?? null, null);
    // This post reads its target from B's settings, so even a stale saved channel must be checked.
    setWelcome(rig, { channel: IDS.general }, B);
    refused(await act(rig, "send", { what: "test" }, "otherServer"), PAGE.refuse.channel);
    setWelcome(rig, { channel: IDS.otherGeneral }, B);
    done(await act(rig, "save", { part: "sayHi", on: false }, "otherServer"));
    done(await act(rig, "guide", { ...guide, welcome_guide: [{ channel: IDS.otherGeneral, note: "In B." }] }, "otherServer"));
    const posted = await act(rig, "send", { what: "test" }, "otherServer");
    done(posted, PAGE.done.test);
    assert.deepEqual(posted.calls.filter(c => c.method === "send").map(c => c.args[0]), [IDS.otherGeneral]);
    assert.equal(settings(rig, B).sayHi, false);
    assert.deepEqual(snapshot(rig, A), first);
  });

  test(`${storage} storage: posting as the bot requires View Channel and Send Messages on the actual target`, options, async t => {
    const permissions = new Map<string, CommandPermission[]>();
    const rig = await seeded(t, storage, permissions);
    const { user, rights } = PAGE_PEOPLE.manager;
    const key = `${A}:${user.id}:`;
    permissions.set(key, ["manageServer", "view", "send"]);
    permissions.set(key + IDS.levels, ["manageServer", "view", "send"]);
    // Supply the manager's normal page identity directly so pageAs's guild-wide fixture doesn't mask channel overwrites.
    const asManager = (name: string, args: Args) => rig.page("method", `welcome_${name}`, args, { user, rights, guild: A });
    for (const permission of ["view", "send"] as const) {
      permissions.set(key + IDS.general, ["manageServer", permission]);
      for (const [name, args] of writes.filter(([name, args]) => name === "send" || ["card", "log", "goodbye"].includes(String(args.part)))) {
        const before = snapshot(rig);
        const run = await asManager(name, args);
        refused(run, PAGE.refuse.channelSend);
        assert.ok(run.calls.some(c => c.method === "memberPermissions" && c.args[2] === IDS.general));
        assert.ok(!run.calls.some(c => c.method === "send" || c.method === "edit"));
        assert.deepEqual(snapshot(rig), before);
      }
    }
    const other = await asManager("send", { what: "start", welcome_post_channel: IDS.levels });
    done(other, PAGE.done.start);
    permissions.set(key + IDS.general, ["manageServer", "view", "send"]);
    const can = await asManager("send", { what: "test" });
    done(can, PAGE.done.test);
    assert.deepEqual(can.calls.filter(c => c.method === "send").map(c => c.args[0]), [IDS.general]);
  });

  test(`${storage} storage: unreadable server and channel permissions refuse before anything is posted or saved`, options, async t => {
    const rig = await seeded(t, storage);
    const before = snapshot(rig);
    rig.refusals.set(`memberPermissions:${IDS.bo}`, "This server hasn't allowed the bot to read roles.");
    for (const [name, args] of writes) {
      const run = await act(rig, name, args, "manager");
      refused(run, "The bot can't check your permissions in this server.");
      assert.deepEqual(run.sql, []);
    }
    rig.refusals.clear();
    for (const failure of ["listChannels", `memberPermissions:${IDS.general}`]) {
      rig.refusals.set(failure, "Discord refused it: 403 Missing Access");
      for (const [name, args] of [["send", { what: "test" }], ["send", { what: "start", welcome_post_channel: IDS.general }],
        ["send", { what: "name", member: IDS.cy }], ["guide", guide], ["save", { ...card, welcome_channel: IDS.general }]] as const) {
        const run = await act(rig, name, args, "manager");
        refused(run, PAGE.refuse.channelRead);
        assert.ok(!run.calls.some(c => c.method === "send" || c.method === "edit"));
      }
      rig.refusals.delete(failure);
    }
    assert.deepEqual(snapshot(rig), before);
  });
}
