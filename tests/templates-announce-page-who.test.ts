import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { CommandPermission } from "../src/types.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const options = { skip, timeout: 180_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const A = IDS.guildA, B = IDS.guildB, channel = IDS.general, second = IDS.otherGeneral;
const host = RecordingDiscordHost.prototype;
const realPermissions = host.memberPermissions;
const manager: CommandPermission[] = ["manageServer", "manageMessages", "view", "send"];
const actions = [
  ["save", { announce_channel: channel, when: "now", text: "Written on the page" }],
  ["act", { post: 17, what: "now" }], ["settings", { key: "pingList", on: false }],
] as const;
const reads = [["overview", {}], ["posts", { view: "coming" }], ["post", { post: 17 }], ["preview", { post: 17 }]] as const;
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error ?? run.logs.join("\n"));
const gone = "That post isn't here any more.";
const rights = "You need View Channel and Send Messages in that channel to post there.";

// A rig has no channel labels on web calls. Give each server its own known channels. Keep the host's
// caller check and rig.refusals; Bo's channel overwrites in the posting test differ from his server roles.
let missing: CommandPermission | undefined;
test.before(() => {
  host.memberPermissions = async function (guild, user, target) {
    const ownChannel = guild === A ? target === channel || target === IDS.levels : guild === B && target === second;
    const base = await realPermissions.call(this, guild, user, ownChannel ? null : target);
    if (missing && guild === A && user === PAGE_PEOPLE.manager.user.id) {
      return manager.filter(p => target !== channel || p !== missing);
    }
    return base;
  };
});
test.after(() => { host.memberPermissions = realPermissions; });
// ...and lists none of them, so core.checkSettingIn would refuse every channel: each server lists its own.
const realList = host.listChannels;
host.listChannels = async function (guild) {
  const server = String(guild ?? A);
  return (server === A ? [channel, IDS.levels] : server === B ? [second] : []).map((id, position) => ({ id, guild: server, name: `c${position}`, type: "text" as const, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
};
test.after(() => { host.listChannels = realList; });

function snapshot(rig: TemplateRig, guild: string) {
  return ["announce_posts", "announce_checks", "core_timers", "core_queue", "core_problems", "core_settings"].map(table =>
    rig.queryIn(guild, `select * from ${table} order by rowid`));
}
function refused(run: Run, words: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]);
  assert.deepEqual(run.actions, []);
  assert.ok(!run.calls.some(call => ["send", "dm", "edit", "delete"].includes(call.method)));
}

for (const storage of ["bot", "server"] as const) describe(`Announcements permissions with ${storage} storage`, () => {
  async function start() {
    const { files, modules } = await assembleTemplate(["announce"]);
    files["bot.ts"] = botTs(modules, true, storage);
    const rig = await TemplateRig.start(files, pool);
    for (const [guild, where] of [[A, channel], [B, second]]) ok(await rig.command("help", {}, { guild, channel: where }));
    rig.exec(`insert into announce_posts
      (guild_id,id,channel_id,home_channel_id,author_id,title,body,zone,rule,next_at,state,created_at,updated_at)
      values (?,17,?,?,?,'First server only','Secret bulletin','UTC',?,?,'scheduled',1,1)`,
      A, channel, channel, IDS.ada, JSON.stringify({ kind: "daily", time: "09:00" }), Date.now() + 86_400_000);
    return rig;
  }

  test("the owner reads all four handlers and can save, post now and change settings without the roles flag", options, async () => {
    const rig = await start();
    try {
      assert.ok(!rig.version.manifest.roles && !rig.version.manifest.moderation);
      for (const [name, args] of reads) ok(await rig.pageAs("owner", "data", `announce_${name}`, args));
      for (const [name, args] of actions) {
        const run = await rig.pageAs("owner", "method", `announce_${name}`, args);
        ok(run);
        assert.ok(run.calls.some(c => c.method === "memberPermissions" && c.args[0] === A && c.args[1] === IDS.ada && c.args[2] == null));
        if (name !== "settings") {
          assert.ok(run.calls.some(c => c.method === "memberPermissions" && c.args[2] === channel));
          assert.equal(run.actions.filter(a => a.type === "send" && a.channel === channel).length, 1);
        }
      }
    } finally { rig.close(); }
  });

  test("Manage Server alone reads everything, and every action asks for Manage Messages before touching storage", options, async () => {
    const rig = await start();
    try {
      const before = snapshot(rig, A);
      for (const [name, args] of reads) {
        const run = await rig.pageAs("manager", "data", `announce_${name}`, args);
        ok(run);
        assert.deepEqual(run.calls, []);
      }
      for (const [name, args] of actions) {
        const run = await rig.pageAs("manager", "method", `announce_${name}`, args);
        refused(run, "You need Manage Messages in this server to do that.");
        assert.deepEqual(run.sql, []);
        assert.deepEqual(run.calls.map(c => c.method), ["memberPermissions"]);
      }
      assert.deepEqual(snapshot(rig, A), before);
    } finally { rig.close(); }
  });

  test("staff and ordinary members cannot open the page or call any handler", options, async () => {
    const rig = await start();
    try {
      for (const person of ["staff", "member"] as const) {
        for (const op of ["data", "method"] as const) for (const [name, args] of op === "data" ? reads : actions) {
          const run = await rig.pageAs(person, op, `announce_${name}`, args);
          assert.deepEqual([run.outcome.reason, run.calls, run.actions, run.sql], ["request", [], [], []]);
          assert.match(run.outcome.error ?? "", /server managers only/);
        }
      }
    } finally { rig.close(); }
  });

  test("an editor outside the server may read its bot data and cannot act with the owner's page rights", options, async () => {
    const rig = await start();
    try {
      for (const [name, args] of reads) ok(await rig.pageAs("editor", "data", `announce_${name}`, args));
      const before = snapshot(rig, A);
      for (const [name, args] of actions) {
        const run = await rig.pageAs("editor", "method", `announce_${name}`, args);
        refused(run, "Only people in Guild A can use this.");
        assert.deepEqual(run.sql, []);
      }
      assert.deepEqual(snapshot(rig, A), before);
    } finally { rig.close(); }
  });

  test("a second server cannot fetch, preview, edit, deliver or delete the first server's post or use its channels", options, async () => {
    const rig = await start();
    try {
      rig.inServer.set(`${B}:${PAGE_PEOPLE.otherServer.user.id}`, manager);
      rig.execIn(B, `insert into announce_posts (guild_id,id,channel_id,home_channel_id,author_id,body,zone,next_at,state,created_at,updated_at)
        values (?,23,?,?,?,'Second server bulletin','UTC',?,'scheduled',1,1)`, B, second, second, PAGE_PEOPLE.otherServer.user.id, Date.now() + 86_400_000);
      const beforeA = snapshot(rig, A), beforeB = snapshot(rig, B);
      let preview: unknown;
      for (const [name, args] of reads) {
        const run = await rig.pageAs("otherServer", "data", `announce_${name}`, args);
        ok(run);
        assert.doesNotMatch(JSON.stringify(run.outcome.result), /Secret bulletin|First server only|200000000000000001/);
        if (name === "post") assert.deepEqual(run.outcome.result, {});
        if (name === "posts") {
          const list = run.outcome.result as { rows: { id: number; name: string }[]; total: number };
          assert.deepEqual([list.total, list.rows.map(r => [r.id, r.name])], [1, [[23, "Second server bulletin"]]]);
        }
        if (name === "overview") assert.equal((run.outcome.result as { scheduled: number }).scheduled, 1);
        if (name === "preview") preview = run.outcome.result;
      }
      for (const what of ["now", "delete", "unsend", "resume", "on"]) {
        refused(await rig.pageAs("otherServer", "method", "announce_act", { post: 17, what, on: false }), gone);
      }
      refused(await rig.pageAs("otherServer", "method", "announce_save", { post: 17, announce_channel: second, text: "Overwrite", when: "now" }), gone);
      // A hand-made settings call with another server's channel is refused by core.checkSettingIn (a later test); a
      // post's own channel is the composer's check.
      assert.deepEqual(snapshot(rig, A), beforeA);
      assert.deepEqual(snapshot(rig, B), beforeB);
      const own = await rig.pageAs("otherServer", "method", "announce_act", { post: 23, what: "now" });
      ok(own);
      assert.deepEqual(own.actions.filter(a => a.type === "send").map(a => a.channel), [second]);
      assert.deepEqual(rig.queryIn(A, "select state, posts from announce_posts where guild_id = ? and id = 17", A), [{ state: "scheduled", posts: 0 }]);
      assert.deepEqual(preview, { card: { content: "That post isn't here." } });
    } finally { rig.close(); }
  });

  test("a method called by hand, with no picker, refuses another server's channel for each channel setting with core's words, and saves and sends nothing", options, async () => {
    const rig = await start();
    try {
      const beforeA = snapshot(rig, A), beforeB = snapshot(rig, B);
      for (const [field, label] of [["announce_post_channel", "Posts channel"], ["announce_alert_channel", "Staff alerts"], ["announce_reminder_channel", "Reminders channel"]] as const) {
        for (const foreign of [second, "200000000000000077"]) {
          const run = await rig.pageAs("owner", "method", "announce_settings", { key: "form", [field]: foreign });
          assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "refused"], `${field}: ${foreign}`);
          assert.match(String(run.outcome.error), new RegExp(`^${label} takes a channel of this server that the bot can see`));
          assert.deepEqual(run.actions, []);
          assert.ok(!run.calls.some(call => ["send", "dm", "edit", "delete"].includes(call.method)));
          assert.deepEqual(snapshot(rig, A), beforeA);
          assert.deepEqual(snapshot(rig, B), beforeB);
        }
      }
    } finally { rig.close(); }
  });

  test("missing View Channel or Send Messages refuses save, post now, resume and each settings channel", options, async () => {
    const rig = await start();
    try {
      // pageAs would install a single permission list for all of Bo's channels. Use his exact page identity with the channel overwrites above.
      const as = { rights: PAGE_PEOPLE.manager.rights, user: PAGE_PEOPLE.manager.user, guild: A };
      const tryPage = (name: string, args: Record<string, unknown>) => rig.page("method", `announce_${name}`, args, as);
      for (const permission of ["view", "send"] as const) {
        missing = permission;
        const positive = await tryPage("save", { announce_channel: IDS.levels, text: "Other channel", when: "now" });
        ok(positive);
        assert.equal(positive.actions.filter(a => a.type === "send" && a.channel === IDS.levels).length, 1);
        for (const [name, args, state] of [
          ["save", actions[0][1], "scheduled"], ["save", { ...actions[0][1], post: 17, when: "once", announce_at: new Date(Date.now() + 86_400_000).toISOString() }, "scheduled"],
          ["act", { post: 17, what: "now" }, "scheduled"], ["act", { post: 17, what: "resume" }, "paused"],
          ["act", { post: 17, what: "on", on: true }, "paused"],
          ...["announce_post_channel", "announce_alert_channel", "announce_reminder_channel"].map(key => ["settings", { key: "form", [key]: channel }, "paused"] as const),
        ] as const) {
          // For the edit, move a post from a channel Bo can use into the restricted one.
          const original = name === "save" && "post" in args ? IDS.levels : channel;
          rig.exec("update announce_posts set state = ?, channel_id = ? where id = 17", state, original);
          const before = snapshot(rig, A);
          const run = await tryPage(name, args);
          refused(run, rights);
          assert.deepEqual(run.calls.filter(c => c.method === "memberPermissions").map(c => c.args.slice(0, 3)),
            [[A, IDS.bo, null], [A, IDS.bo, channel]]);
          assert.deepEqual(snapshot(rig, A), before);
        }
      }
    } finally { missing = undefined; rig.close(); }
  });

  for (const [cause, raw] of [
    ["the server withholding permission data", "This server hasn't allowed the bot to read roles"],
  ]) test(`${cause} refuses every action before its first write`, options, async () => {
    const rig = await start();
    try {
      rig.refusals.set(`memberPermissions:${IDS.bo}`, raw);
      for (const [name, args] of actions) {
        const run = await rig.pageAs("manager", "method", `announce_${name}`, args);
        refused(run, "The bot can't check your permissions in this server.");
        assert.deepEqual(run.sql, []);
      }
    } finally { rig.close(); }
  });
});
