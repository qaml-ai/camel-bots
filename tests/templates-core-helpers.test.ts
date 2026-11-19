// Core's helpers for module dashboards (lib/core version 6, and 7's checkIdsIn): core.checkSetting (/settings' own
// checks for one of a module's settings, templates/lib/core/settings.ts), checkSettingIn and checkIdsIn (ids read in the
// server) and core.problems (a module's problems in a server in plain words, post.ts), on their own and through a
// test-only module's page in both storage modes. That a module's `needs` takes no manifest flag is in
// tests/templates-pages.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { checkIdsIn, checkSetting, parseTyped } from "../templates/lib/core/settings.ts";
import type { Scope } from "../templates/lib/core/scope.ts";
import { plainText } from "../templates/lib/core/post.ts";
import type { AnyModule, Setting } from "../templates/lib/core/module.ts";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import { requireCapability } from "../src/discord/manage.ts";
import { checkBotClean, IDS, TemplateRig, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 120_000 };

const A = "200000000000000001", B = "200000000000000002", C = "200000000000000003", D = "200000000000000004";

const MODULE: AnyModule = {
  id: "kinds", title: "Kinds",
  settings: {
    alerts: { kind: "channel", label: "Alerts channel" },
    rooms: { kind: "channels", label: "Rooms", max: 3 },
    helper: { kind: "role", label: "Helper role" },
    helpers: { kind: "roles", label: "Helper roles" },
    on: { kind: "toggle", label: "Switched on", default: true },
    limit: { kind: "number", label: "Daily limit", default: 5, min: 1, max: 10, integer: true },
    greeting: { kind: "text", label: "Greeting", default: "Hi!", max: 20 },
    speed: { kind: "choice", label: "Speed", default: "slow", choices: { slow: "Slow and steady", fast: "Fast" } },
    wait: { kind: "duration", label: "Wait", default: 600_000, min: 60_000, max: 86_400_000 },
    zone: { kind: "timezone", label: "Time zone", default: "UTC" },
  },
};
const check = (key: string, value: unknown) => checkSetting(MODULE, key, value);
const no = (words: string) => ({ ok: false, words });
const yes = (value: unknown) => ({ ok: true, value });

test("checkSetting: each kind of setting, clean and refused, as /settings checks it; an unknown key is a no", () => {
  // Pickers: ids, none, and a list up to the picker's most (repeats are one).
  assert.deepEqual(check("alerts", A), yes(A));
  assert.deepEqual(check("alerts", null), yes(null));
  assert.deepEqual(check("alerts", ""), yes(null), "empty is the default, as the form has it");
  for (const bad of ["general", `<#${A}>`, 5, [A]]) assert.deepEqual(check("alerts", bad), no("Alerts channel takes a channel, or none."), String(bad));
  assert.deepEqual(check("rooms", [A, B, A]), yes([A, B]));
  assert.deepEqual(check("rooms", []), yes([]));
  assert.deepEqual(check("rooms", [A, B, C, D]), no("Rooms takes up to 3 channels."));
  assert.deepEqual(check("rooms", ["general"]), no("Rooms takes up to 3 channels."));
  assert.deepEqual(check("rooms", A), no("Rooms takes up to 3 channels."));
  assert.deepEqual(check("helper", B), yes(B));
  assert.deepEqual(check("helper", "Mods"), no("Helper role takes a role, or none."));
  assert.deepEqual(check("helpers", [A, B]), yes([A, B]));
  assert.deepEqual(check("helpers", Array.from({ length: 26 }, (_, i) => `2000000000000001${String(i).padStart(2, "0")}`)), no("Helper roles takes up to 25 roles."));
  // A switch.
  assert.deepEqual(check("on", false), yes(false));
  assert.deepEqual(check("on", "yes"), no("Switched on takes on or off."));
  assert.deepEqual(check("on", ""), yes(true));
  // Typed kinds: a value as it is, or a string as the form reads it.
  assert.deepEqual(check("limit", 7), yes(7));
  assert.deepEqual(check("limit", "7"), yes(7));
  assert.deepEqual(check("limit", ""), yes(5));
  assert.deepEqual(check("limit", 11), no("Daily limit takes a whole number from 1 to 10."));
  assert.deepEqual(check("limit", 2.5), no("Daily limit takes a whole number from 1 to 10."));
  assert.deepEqual(check("limit", "lots"), no("Daily limit takes a whole number from 1 to 10."));
  assert.deepEqual(check("limit", true), no("Daily limit takes a whole number from 1 to 10."));
  assert.deepEqual(check("greeting", "  Hello there  "), yes("Hello there"));
  assert.deepEqual(check("greeting", ""), yes("Hi!"));
  assert.deepEqual(check("greeting", "x".repeat(21)), no("Greeting takes text, 20 characters at most."));
  assert.deepEqual(check("greeting", 5), no("Greeting takes text, 20 characters at most."));
  assert.deepEqual(check("speed", "fast"), yes("fast"));
  assert.deepEqual(check("speed", "Fast"), no("Speed takes one of slow, fast."));
  assert.deepEqual(check("speed", ""), yes("slow"));
  assert.deepEqual(check("wait", 120_000), yes(120_000));
  assert.deepEqual(check("wait", "10m"), yes(600_000));
  assert.deepEqual(check("wait", 1_000), no("Wait takes a time like 30s, 5m, 2h or 1d (1m to 1d)."));
  assert.deepEqual(check("wait", "soon"), no("Wait takes a time like 30s, 5m, 2h or 1d (1m to 1d)."));
  assert.deepEqual(check("zone", "london"), yes("Europe/London"));
  assert.deepEqual(check("zone", "America/New_York"), yes("America/New_York"));
  assert.deepEqual(check("zone", "Atlantis"), no("Time zone takes a time zone like Europe/London or America/New_York, or a big city near you."));
  assert.deepEqual(check("zone", 5), no("Time zone takes a time zone like Europe/London or America/New_York, or a big city near you."));
  // A key the module doesn't have: a no, never a throw, whatever the key.
  for (const key of ["nope", "toString", "__proto__", ""]) assert.deepEqual(check(key, 1), no("That setting is gone."), key);
  assert.deepEqual(checkSetting({ id: "bare", title: "Bare" }, "alerts", A), no("That setting is gone."));
  // /settings' own form (parseTyped) refuses a typed value in the same sentence, so Discord and a page say one thing.
  for (const [key, typed] of [["limit", "lots"], ["limit", "11"], ["greeting", "x".repeat(21)], ["wait", "soon"], ["zone", "Atlantis"]] as const) {
    const said = check(key, typed);
    assert.ok(!said.ok);
    assert.deepEqual(parseTyped((MODULE.settings as Record<string, Setting>)[key]!, typed), { error: said.words }, key);
  }
  // Every refusal is one sentence ending with a period.
  for (const [key, value] of [["alerts", 5], ["rooms", 5], ["limit", 0], ["greeting", 1], ["speed", 1], ["wait", 0], ["zone", 1], ["on", 1]] as const) {
    const said = check(key, value);
    assert.ok(!said.ok && /^[A-Z][^\n]*\.$/.test(said.words), `${key}: ${JSON.stringify(said)}`);
  }
});

test("checkIdsIn: only `everyone: true` lets @everyone in, and more than 25 different ids are refused, both before any read", async () => {
  // A server that answers nothing: any read here would throw.
  const unread = new Proxy({}, { get: (_, name) => () => { throw new Error(`read ${String(name)}`); } });
  const scope = { ctx: { discord: unread } } as unknown as Scope;
  const guild = IDS.guildA, everyone = { ok: false, words: "@everyone can't be picked here." };
  for (const value of [1, "yes", "false", {}, null]) assert.deepEqual(await checkIdsIn(scope, guild, "role", [guild], { everyone: value as never }), everyone, JSON.stringify(value));
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `4000000000000001${String(i).padStart(2, "0")}`);
  assert.deepEqual(await checkIdsIn(scope, guild, "role", ids(26)), { ok: false, words: "Pick at most 25 roles." });
  assert.deepEqual(await checkIdsIn(scope, guild, "channel", ids(30)), { ok: false, words: "Pick at most 25 channels." });
  // Different ids count: 25 and their repeats are taken (here @everyone among them, refused with no read).
  assert.deepEqual(await checkIdsIn(scope, guild, "role", [...ids(24), guild, ...ids(24), guild]), everyone);
});

test("plainText: a problem's words with no Discord markup, and a channel always \"the channel\", never its name", () => {
  assert.equal(plainText(`<#${B}> was deleted. Pick another channel.`), "The channel was deleted. Pick another channel.");
  assert.equal(plainText(`The bot can't see <#${B}>. Its role needs View Channel there.`), "The bot can't see the channel. Its role needs View Channel there.");
  // The host's "channel <id>", even with the name it gave (which may be another server's channel).
  assert.equal(plainText(`Discord refused it in <#${A}>: this bot isn't added to channel ${C} (#spam): it can only use the channels it is added to`),
    "Discord refused it in the channel: this bot isn't added to the channel: it can only use the channels it is added to");
  assert.equal(plainText(`Channel ${B} is gone and channel ${D} (#\u202eslevel) too.`), "The channel is gone and the channel too.");
  // A name with ")" in it (a thread's, a voice channel's) is read up to the host's own words after it, all of it.
  assert.equal(plainText(`Discord refused it: this bot isn't added to channel ${C} (#ops (staff) log): it can only use the channels it is added to`),
    "Discord refused it: this bot isn't added to the channel: it can only use the channels it is added to");
  assert.equal(plainText(`this bot isn't added to channel ${C} (#a): it can only use b): it can only use the channels it is added to (and the ones it made)`),
    "this bot isn't added to the channel: it can only use the channels it is added to (and the ones it made)", "even one that holds the host's words");
  // Roles, people, commands, times, emoji, bare ids, bold, code, spoilers and escapes.
  assert.equal(
    plainText(`Couldn't give <@&400000000000000001> to <@300000000000000002> or <@!300000000000000003> by <t:1700000000:R>: see </probs setup:900000000000000001> in <#${B}>, **now** \`ok\` ||hush||. Discord said 123456789012345678.`),
    "Couldn't give the role to someone or someone by 2023-11-14 22:13 UTC: see /probs setup in the channel, now ok hush. Discord said.",
  );
  assert.equal(plainText("<@&400000000000000001> was deleted. <@300000000000000002> left."), "The role was deleted. Someone left.");
  assert.equal(plainText("The role of \\*Gold\\* <:camel:123456789012345678> was deleted at <t:9999999999999>."), "The role of *Gold* :camel: was deleted at a time.");
  assert.equal(plainText("Bad\u202ename\nhere\u0000 now"), "Bad name here now");
  assert.equal(plainText("Pick an Alerts channel on this page."), "Pick an Alerts channel on this page.");
});

/**
 * A test-only module with a page's handlers and no roles or moderation: it posts (a page method, and on Twitch, an
 * event with no server, whose problems the shared store keeps under server storage), notes problems of its own, reads
 * them with core.problems, changes a setting through core.checkSetting, and checks ids of its own with core.checkIdsIn.
 */
const PROBS = `import { defineModule } from "../core/index.ts";

export default defineModule({
  id: "probs", title: "Probs",
  manifest: { twitch: { channels: ["somechan"] } },
  settings: {
    limit: { kind: "number", label: "Daily limit", default: 5, min: 1, max: 10, integer: true },
    alerts: { kind: "channel", label: "Alerts channel", channelTypes: ["text", "announcement"] },
    rooms: { kind: "channels", label: "Rooms", max: 3 },
    helper: { kind: "role", label: "Helper role" },
    helpers: { kind: "roles", label: "Helper roles", max: 2 },
    chats: { kind: "channels", label: "Chat channels", max: 10, channelTypes: ["text", "thread", "voice"] },
  },
  async twitch(event, ctx, core) {
    await core.post({ guild: "${IDS.guildA}", channel: "${IDS.general}", purpose: "live" }, "Live now: " + event.streamer.login);
  },
  ui: {
    data: {
      problems: {
        needs: ["manageServer"],
        empty: { rows: [] },
        async run(_args, who, _ctx, core) {
          return { rows: await core.problems(who.guild.id) };
        },
      },
    },
    methods: {
      post: {
        needs: ["manageServer"],
        input: { type: "object", properties: { purpose: { type: "string" } }, required: ["purpose"], additionalProperties: false },
        async run(args, who, _ctx, core) {
          const sent = await core.post({ guild: who.guild.id, channel: "${IDS.general}", purpose: String(args.purpose) }, "Hello.");
          return { sent: sent.ok };
        },
      },
      note: {
        needs: ["manageServer"],
        input: { type: "object", properties: { purpose: { type: "string" }, text: { type: "string" } }, required: ["purpose"], additionalProperties: false },
        async run(args, who, _ctx, core) {
          await core.problem(who.guild.id, String(args.purpose), typeof args.text === "string" ? args.text : null);
          return { done: "Noted." };
        },
      },
      ids: {
        needs: ["manageServer"],
        input: {
          type: "object", additionalProperties: false, required: ["kind", "ids"],
          properties: { kind: { type: "string" }, ids: { type: "array", items: { type: "string" } }, types: { type: "array", items: { type: "string" } }, everyone: { type: "boolean" }, managed: { type: "string" } },
        },
        async run(args, who, _ctx, core) {
          const ids = args.ids as string[];
          const checked = args.kind === "channel"
            ? await core.checkIdsIn(who.guild.id, "channel", ids, args.types ? { channelTypes: args.types as never } : {})
            : await core.checkIdsIn(who.guild.id, "role", ids, { ...(args.everyone === true ? { everyone: true } : {}), ...(args.managed === "allow" ? { managed: "allow" as const } : {}) });
          return checked.ok ? { ok: true } : who.refuse(checked.words);
        },
      },
      limit: {
        needs: ["manageServer"],
        input: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
        async run(args, who, _ctx, core) {
          const checked = core.checkSetting("limit", args.value);
          if (!checked.ok) return who.refuse(checked.words);
          const limit: number = checked.value;
          await core.setSetting(who.guild.id, "limit", limit);
          return { limit: (await core.settings(who.guild.id)).limit };
        },
      },
      save: {
        needs: ["manageServer"],
        input: { type: "object", properties: { key: { type: "string" }, id: { type: "string" }, ids: { type: "array", items: { type: "string" } } }, required: ["key"], additionalProperties: false },
        async run(args, who, _ctx, core) {
          if (args.key === "alerts") {
            const checked = await core.checkSettingIn(who.guild.id, "alerts", args.id ?? null);
            if (!checked.ok) return who.refuse(checked.words);
            const alerts: string | null = checked.value;
            await core.setSetting(who.guild.id, "alerts", alerts);
            return { value: (await core.settings(who.guild.id)).alerts };
          }
          const key = args.key === "rooms" ? "rooms" : args.key === "helper" ? "helper" : args.key === "helpers" ? "helpers" : args.key === "chats" ? "chats" : null;
          if (!key) return who.refuse("No such setting.");
          const checked = await core.checkSettingIn(who.guild.id, key, key === "helper" ? args.id ?? null : args.ids ?? []);
          if (!checked.ok) return who.refuse(checked.words);
          await core.setSetting(who.guild.id, key, checked.value as never);
          return { value: (await core.settings(who.guild.id))[key] };
        },
      },
    },
  },
});
`;
/**
 * Another module that notes a problem of its own: never among probs'. `flags`: it takes roles: true and channels: true,
 * so the bot may list roles and read a channel or thread (getChannel).
 */
const other = (flags = false) => `import { defineModule } from "../core/index.ts";

export default defineModule({
  id: "other", title: "Other",${flags ? "\n  manifest: { roles: true, channels: true }," : ""}
  ui: { methods: { note: { needs: ["manageServer"], async run(_args, who, _ctx, core) { await core.problem(who.guild.id, "role", "Other's own."); return {}; } } } },
});
`;

async function probsBot(storage: "server" | "bot", flags = false): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate([]);
  return { ...files, "bot.ts": botTs([...modules, "probs", "other"], true, storage), "lib/probs/index.ts": PROBS, "lib/other/index.ts": other(flags) };
}

function ok<T = any>(run: Run): T {
  assert.equal(run.outcome.ok, true, run.outcome.error);
  return run.outcome.result as T;
}
const discord = (run: Run) => run.calls.map(call => call.method);
type Row = { purpose: string; kind: string; text: string; at: number; channel?: string };
/** probs' problems as the owner reads them on its page, checked for markup and order. */
async function problems(rig: TemplateRig): Promise<{ rows: Row[]; run: Run }> {
  const run = await rig.pageAs("owner", "data", "probs_problems");
  const { rows } = ok<{ rows: Row[] }>(run);
  for (const row of rows) {
    // No markup, no Discord id, and no channel's name ("#general" is the host's words for the channel).
    assert.doesNotMatch(row.text, /<[@#:/t]|\d{15}|#\w/, row.text);
    assert.ok(row.channel === undefined || /^\d{17,20}$/.test(row.channel), JSON.stringify(row));
    assert.ok(Number.isInteger(row.at) && row.at > 0, JSON.stringify(row));
  }
  assert.deepEqual(rows.map(row => row.at), [...rows.map(row => row.at)].sort((a, b) => b - a), "newest first");
  assert.equal(new Set(rows.map(row => row.purpose)).size, rows.length, "one per purpose");
  return { rows, run };
}
const byPurpose = (rows: Row[]) => Object.fromEntries(rows.map(row => [row.purpose, [row.kind, row.text, row.channel]]));

/** What the host says when the bot isn't added to #general (src/discord/manage.ts, notAddedMessage). */
const NOT_ADDED = `this bot isn't added to channel ${IDS.general} (#general): it can only use the channels it is added to (and the ones it made, and the event's own). Add it to that channel, or post in one of its own`;
const NOT_ADDED_PLAIN = "The bot isn't added to the channel. Add it there, or pick another channel.";
const MARKUP = `Couldn't give <@&${IDS.roleA}> to <@${IDS.bo}> by <t:1700000000:R>. Fix it in <#${IDS.levels}>.`;
const MARKUP_PLAIN = "Couldn't give the role to someone by 2023-11-14 22:13 UTC. Fix it in the channel.";

for (const storage of ["server", "bot"] as const) {
  test(`core.problems in ${storage} storage: post()'s refusals and core.problem's, the module's own only, one per purpose, plain words, cleared ones gone`, options, async () => {
    const rig = await TemplateRig.start(await probsBot(storage), pool);
    try {
      assert.equal(rig.version.manifest.storage, storage === "server" ? "server" : undefined);
      // Before the module's tables are there: the page's empty answer.
      assert.deepEqual(ok((await rig.pageAs("owner", "data", "probs_problems"))), { rows: [] });

      // A post a method makes, a post a Twitch event makes (no server: the shared store under server storage), a
      // problem the module notes, and another module's.
      rig.refuse.set(IDS.general, NOT_ADDED);
      assert.deepEqual(ok(await rig.pageAs("owner", "method", "probs_post", { purpose: "alerts" })), { sent: false });
      ok(await rig.twitch("online", "somechan"));
      ok(await rig.pageAs("owner", "method", "probs_note", { purpose: "role", text: MARKUP }));
      ok(await rig.pageAs("owner", "method", "other_note"));
      const stored = (guild: string | null) => rig.queryIn<{ purpose: string }>(guild, "select purpose from core_problems where guild = ? and module = 'probs' order by purpose", IDS.guildA).map(row => row.purpose);
      if (storage === "server") {
        assert.deepEqual(stored(IDS.guildA), ["alerts", "role"]);
        assert.deepEqual(stored(null), ["live"], "the Twitch event's problem is in the shared store");
      } else {
        assert.deepEqual(stored(IDS.guildA), ["alerts", "live", "role"]);
      }
      let read = await problems(rig);
      // Each row carries the id of its channel (the post's, or the first its text names) for the page to name.
      assert.deepEqual(byPurpose(read.rows), {
        alerts: ["not_added", NOT_ADDED_PLAIN, IDS.general], live: ["not_added", NOT_ADDED_PLAIN, IDS.general], role: ["other", MARKUP_PLAIN, IDS.levels],
      });
      assert.deepEqual(discord(read.run), [], "no Discord call, though the texts name channels");

      // The same purpose in the server's store too (a page's post, refused another way): still one row, the newer.
      rig.refuse.set(IDS.general, "the bot's Discord app lacks the Send Messages permission here (in this server, or this channel's permissions deny it)");
      ok(await rig.pageAs("owner", "method", "probs_post", { purpose: "live" }));
      if (storage === "server") assert.deepEqual([stored(IDS.guildA), stored(null)], [["alerts", "live", "role"], ["live"]]);
      read = await problems(rig);
      assert.deepEqual(read.rows.map(row => row.purpose).sort(), ["alerts", "live", "role"]);
      assert.deepEqual(byPurpose(read.rows).live, ["no_permission", "The bot can't post in the channel. Its role needs Send Messages and Embed Links there.", IDS.general], "the newer");
      rig.refuse.set(IDS.general, NOT_ADDED);

      // The host's words kept as they are (as helpdesk's core.problem keeps them): its "channel <id> (#general)" is
      // "the channel" too, and the row has the id.
      ok(await rig.pageAs("owner", "method", "probs_note", { purpose: "words", text: `Discord refused it: ${NOT_ADDED}` }));
      read = await problems(rig);
      assert.deepEqual(byPurpose(read.rows).words, ["other", "Discord refused it: this bot isn't added to the channel: it can only use the channels it is added to (and the ones it made, and the event's own). Add it to that channel, or post in one of its own", IDS.general]);
      assert.deepEqual(discord(read.run), []);
      ok(await rig.pageAs("owner", "method", "probs_note", { purpose: "words" }));

      // Cleared: core.problem's null, and a post that goes through (in both stores).
      ok(await rig.pageAs("owner", "method", "probs_note", { purpose: "role" }));
      rig.refuse.delete(IDS.general);
      assert.deepEqual(ok(await rig.pageAs("owner", "method", "probs_post", { purpose: "alerts" })), { sent: true });
      assert.deepEqual(ok(await rig.pageAs("owner", "method", "probs_post", { purpose: "live" })), { sent: true });
      assert.deepEqual([stored(IDS.guildA), stored(null)], [[], []]);
      read = await problems(rig);
      assert.deepEqual(read.rows, []);
      assert.deepEqual(discord(read.run), [], "nothing to name: no Discord call");

      // A problem that names no channel costs no Discord call either.
      ok(await rig.pageAs("owner", "method", "probs_note", { purpose: "plain", text: "Pick an **Alerts** channel on this page." }));
      read = await problems(rig);
      assert.deepEqual(byPurpose(read.rows), { plain: ["other", "Pick an Alerts channel on this page.", undefined] });
      assert.ok(!("channel" in read.rows[0]!), "no channel, no field");
      assert.deepEqual(discord(read.run), []);
      // Another module's problem was never among them, and is still there.
      assert.equal(rig.queryIn<{ n: number }>(IDS.guildA, "select count(*) as n from core_problems where module = 'other'")[0]!.n, 1);

      // The second server sees none of the first's.
      const elsewhere = await rig.pageAs("otherServer", "data", "probs_problems");
      assert.deepEqual(ok(elsewhere), { rows: [] });
    } finally { rig.close(); }
  });
}

test("core.checkSetting on a page: the module's method takes a typed value as /settings would, saves it, and refuses with the words", options, async () => {
  const files = await probsBot("server");
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, [], "the module typechecks: checkSetting's value is the setting's own type, ready for setSetting");
  const rig = await TemplateRig.start(files, pool);
  try {
    assert.deepEqual(ok(await rig.pageAs("manager", "method", "probs_limit", { value: "7" })), { limit: 7 });
    for (const [value, words] of [["11", "Daily limit takes a whole number from 1 to 10."], ["many", "Daily limit takes a whole number from 1 to 10."]] as const) {
      const run = await rig.pageAs("manager", "method", "probs_limit", { value });
      assert.equal(run.outcome.ok, false);
      assert.equal(run.outcome.reason, "refused", run.outcome.error);
      assert.equal(run.outcome.error, words);
    }
    assert.deepEqual(ok(await rig.pageAs("manager", "method", "probs_limit", { value: "" })), { limit: 5 }, "empty is the default");
  } finally { rig.close(); }
});

// The server's channels, as listChannels gives them (the rig's test server lists none of its own): two text channels
// and a voice one, and no threads (Discord's listing has none). Threads are getChannel's: one of this server's, and
// another server's. Roles are the preview's (PREVIEW_ROLES).
const VOICE = "200000000000000005", FOREIGN = "200000000000000099", FOREIGN2 = "200000000000000098";
const LISTED = [[IDS.general, "text"], [IDS.levels, "announcement"], [VOICE, "voice"]] as const;
const THREAD = "200000000000000031", ELSEWHERE = "200000000000000032", STORED = "200000000000000033";
const THREADS: Record<string, string> = { [THREAD]: IDS.guildA, [ELSEWHERE]: "100000000000000099" };
const MODERATOR = PREVIEW_ROLES[0]!.id, MEMBER = PREVIEW_ROLES[1]!.id, MISSING = "400000000000000099", MISSING2 = "400000000000000098";
/**
 * A bot's own role in the server (Discord marks it managed): listRoles lists it, getRole finds it (managed), and the
 * role picker never offers it.
 */
const BOTS = "100000000000000019";

/** The rig's server read as above (its listing, its threads, BOTS), for one test: undo with what it gives back. */
function serverReads(): () => void {
  const { listChannels, getChannel, listRoles, getRole } = RecordingDiscordHost.prototype;
  RecordingDiscordHost.prototype.listRoles = async function (guild) {
    return [...await listRoles.call(this, guild), { id: BOTS, name: "Other bot", color: 0, position: 3, hoist: false, mentionable: false, managed: true, permissions: [] }];
  };
  RecordingDiscordHost.prototype.getRole = async function (guild, role) {
    return role === BOTS ? { id: BOTS, name: "Other bot", mentionable: false, managed: true } : getRole.call(this, guild, role);
  };
  RecordingDiscordHost.prototype.listChannels = async function (guild) {
    return LISTED.map(([id, type], position) => ({ id, guild: String(guild ?? IDS.guildA), name: `c${position}`, type, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  };
  RecordingDiscordHost.prototype.getChannel = async function (channel) {
    const guild = THREADS[channel];
    if (!guild) return getChannel.call(this, channel);
    // As getChannel asks of the bot first: `channels` or `manageChannels`.
    requireCapability((this as unknown as { manifest: Record<string, boolean> }).manifest, ["channels", "manageChannels"], "getChannel");
    return { id: channel, guild, name: "ops (staff) log", type: "thread", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] };
  };
  return () => Object.assign(RecordingDiscordHost.prototype, { listChannels, getChannel, listRoles, getRole });
}

test("core.checkSettingIn on a page: a channel or role is saved only when it is the server's (a channel the bot can see, of the setting's types); what the setting holds is taken without a read, a new id one listing, and one not listed (a thread) is read alone, stopping at the first miss", options, async () => {
  const restore = serverReads();
  try {
    for (const flags of [false, true]) {
      const files = await probsBot("server", flags);
      if (!flags) assert.deepEqual((await checkBotClean(files, { pool })).problems, [], "checkSettingIn's value is the setting's own type");
      const rig = await TemplateRig.start(files, pool);
      try {
        const save = (key: string, value: { id?: string; ids?: string[] } = {}) => rig.pageAs("manager", "method", "probs_save", { key, ...value });
        // The server's channels and roles it read (the gate's own read of the manager's permissions left out; without
        // the flag, the listRoles that is refused too).
        const reads = (run: Run) => discord(run).filter(method => ["listChannels", "getChannel", "getRole", ...(flags ? ["listRoles"] : [])].includes(method));
        const yes = async (key: string, value: { id?: string; ids?: string[] }, saved: unknown, calls: string[]) => {
          const run = await save(key, value);
          assert.deepEqual(ok(run), { value: saved }, `${key} ${JSON.stringify(value)}`);
          assert.deepEqual(reads(run), calls, `${key} ${JSON.stringify(value)}: its reads`);
        };
        const no = async (key: string, value: { id?: string; ids?: string[] }, words: string, calls: string[]) => {
          const run = await save(key, value);
          assert.equal(run.outcome.reason, "refused", run.outcome.error);
          assert.equal(run.outcome.error, words);
          assert.deepEqual(reads(run), calls, `${key} ${JSON.stringify(value)}: its reads`);
        };
        const alerts = "Alerts channel takes a channel of this server that the bot can see (text or announcement), or none.";
        await yes("alerts", { id: IDS.general }, IDS.general, ["listChannels"]);
        await yes("alerts", { id: IDS.general }, IDS.general, []);
        await yes("alerts", { id: IDS.levels }, IDS.levels, ["listChannels"]);
        await no("alerts", { id: VOICE }, alerts, ["listChannels"]);
        // Not listed: read alone. Not a channel here, a thread where the setting takes none, another server's thread.
        await no("alerts", { id: FOREIGN }, alerts, ["listChannels", "getChannel"]);
        await no("alerts", { id: THREAD }, alerts, ["listChannels", "getChannel"]);
        await no("alerts", { id: "general" }, "Alerts channel takes a channel, or none.", []);
        await yes("alerts", {}, null, []);
        await yes("rooms", { ids: [IDS.general, VOICE] }, [IDS.general, VOICE], ["listChannels"]);
        // Two that aren't the server's: one read, then no.
        await no("rooms", { ids: [IDS.general, FOREIGN, FOREIGN2] }, "Rooms takes up to 3 channels of this server that the bot can see.", ["listChannels", "getChannel"]);
        await yes("rooms", { ids: [] }, [], []);

        // Threads. One /settings saved (its picker offers threads; this one is archived or hidden since, so no read
        // finds it): a page adds a channel beside it, or takes the channel out again, with no read of the thread.
        const row = () => JSON.parse(rig.queryIn<{ value: string }>(IDS.guildA, "select value from core_settings where guild = ? and module = 'probs'", IDS.guildA)[0]!.value);
        rig.execIn(IDS.guildA, "update core_settings set value = ? where guild = ? and module = 'probs'", JSON.stringify({ ...row(), chats: [STORED] }), IDS.guildA);
        await yes("chats", { ids: [STORED, IDS.general] }, [STORED, IDS.general], ["listChannels"]);
        await yes("chats", { ids: [STORED] }, [STORED], []);
        // A new thread of this server: read on its own, which takes channels (or manageChannels).
        const chats = "Chat channels takes up to 10 channels of this server that the bot can see (text, thread or voice).";
        if (flags) await yes("chats", { ids: [STORED, THREAD] }, [STORED, THREAD], ["listChannels", "getChannel"]);
        else await no("chats", { ids: [STORED, THREAD] }, chats, ["listChannels", "getChannel"]);
        await no("chats", { ids: [STORED, ELSEWHERE] }, chats, ["listChannels", "getChannel"]);

        // Roles: one listRoles read; without roles or moderation in the bot, one getRole each, stopping at the first miss.
        const roleReads = (n: number) => flags ? ["listRoles"] : Array.from({ length: n }, () => "getRole");
        await yes("helper", { id: MODERATOR }, MODERATOR, roleReads(1));
        await yes("helper", { id: MODERATOR }, MODERATOR, []);
        await no("helper", { id: MISSING }, "Helper role takes a role of this server, or none.", roleReads(1));
        await yes("helpers", { ids: [MODERATOR, MEMBER] }, [MODERATOR, MEMBER], roleReads(2));
        await no("helpers", { ids: [MEMBER, MISSING] }, "Helper roles takes up to 2 roles of this server.", roleReads(1));
        await no("helpers", { ids: [MISSING, MISSING2] }, "Helper roles takes up to 2 roles of this server.", roleReads(1));
        await no("helpers", { ids: [MODERATOR, MEMBER, IDS.guildA] }, "Helper roles takes up to 2 roles.", []);
        // Never @everyone (the server's id), with no read; nor a role Discord marks managed, which listRoles says, and
        // getRole too where listRoles is refused. The same words.
        await no("helper", { id: IDS.guildA }, "Helper role takes a role of this server, or none.", []);
        await no("helpers", { ids: [MODERATOR, IDS.guildA] }, "Helper roles takes up to 2 roles of this server.", []);
        await no("helper", { id: BOTS }, "Helper role takes a role of this server, or none.", roleReads(1));
        await no("helpers", { ids: [MODERATOR, BOTS] }, "Helper roles takes up to 2 roles of this server.", roleReads(1));
        assert.deepEqual(row(), { alerts: null, rooms: [], helper: MODERATOR, helpers: [MODERATOR, MEMBER], chats: flags ? [STORED, THREAD] : [STORED] }, "only what passed was saved");
      } finally { rig.close(); }
    }
  } finally { restore(); }
});

test("core.checkIdsIn on a page: a module's own ids (no setting's) checked with checkSettingIn's reads and rules, every one read: one listing, then each it lacks alone, stopping at the first miss; never @everyone nor a managed role unless the options allow them; one sentence saying why", options, async () => {
  const restore = serverReads();
  try {
    for (const flags of [false, true]) {
      const rig = await TemplateRig.start(await probsBot("server", flags), pool);
      try {
        type Args = { kind: string; ids: string[]; types?: string[]; everyone?: boolean; managed?: string };
        const check = (args: Args) => rig.pageAs("manager", "method", "probs_ids", args);
        const reads = (run: Run) => discord(run).filter(method => ["listChannels", "getChannel", "getRole", ...(flags ? ["listRoles"] : [])].includes(method));
        const yes = async (args: Args, calls: string[]) => {
          const run = await check(args);
          assert.deepEqual(ok(run), { ok: true }, JSON.stringify(args));
          assert.deepEqual(reads(run), calls, `${JSON.stringify(args)}: its reads`);
        };
        const no = async (args: Args, words: string, calls: string[]) => {
          const run = await check(args);
          assert.equal(run.outcome.reason, "refused", run.outcome.error);
          assert.equal(run.outcome.error, words, JSON.stringify(args));
          assert.deepEqual(reads(run), calls, `${JSON.stringify(args)}: its reads`);
        };
        // Channels: none is nothing to read; the same ids again are read again (nothing is held).
        await yes({ kind: "channel", ids: [] }, []);
        await yes({ kind: "channel", ids: [IDS.general, VOICE] }, ["listChannels"]);
        await yes({ kind: "channel", ids: [IDS.general, VOICE] }, ["listChannels"]);
        await no({ kind: "channel", ids: [VOICE], types: ["text", "announcement"] }, "That channel isn't a text or announcement channel.", ["listChannels"]);
        await no({ kind: "channel", ids: [IDS.general, VOICE], types: ["announcement"] }, "One of those channels isn't an announcement channel.", ["listChannels"]);
        // Not listed: read alone, stopping at the first miss. A thread of this server needs channels or manageChannels.
        await no({ kind: "channel", ids: [FOREIGN, FOREIGN2] }, "One of those channels isn't in this server, or the bot can't see it.", ["listChannels", "getChannel"]);
        if (flags) await yes({ kind: "channel", ids: [IDS.levels, THREAD], types: ["announcement", "thread"] }, ["listChannels", "getChannel"]);
        else await no({ kind: "channel", ids: [THREAD] }, "That channel isn't in this server, or the bot can't see it.", ["listChannels", "getChannel"]);
        await no({ kind: "channel", ids: [ELSEWHERE] }, "That channel isn't in this server, or the bot can't see it.", ["listChannels", "getChannel"]);
        await no({ kind: "channel", ids: ["general"] }, "That channel isn't in this server, or the bot can't see it.", []);

        // Roles: one listRoles; without roles or moderation in the bot, one getRole each, stopping at the first miss.
        const roleReads = (n: number) => flags ? ["listRoles"] : Array.from({ length: n }, () => "getRole");
        await yes({ kind: "role", ids: [MODERATOR, MEMBER] }, roleReads(2));
        await yes({ kind: "role", ids: [MODERATOR, MEMBER] }, roleReads(2));
        await no({ kind: "role", ids: [MEMBER, MISSING, MISSING2] }, "One of those roles isn't in this server.", roleReads(2));
        // @everyone: refused with no read, unless `everyone: true`.
        await no({ kind: "role", ids: [MODERATOR, IDS.guildA] }, "@everyone can't be picked here.", []);
        await yes({ kind: "role", ids: [MODERATOR, IDS.guildA], everyone: true }, roleReads(2));
        // A bot's or an integration's own: refused (listRoles and getRole both say managed), unless `managed: "allow"`.
        await no({ kind: "role", ids: [BOTS] }, "That role belongs to a bot or an integration, so it can't be picked here.", roleReads(1));
        await no({ kind: "role", ids: [MEMBER, BOTS], everyone: true }, "One of those roles belongs to a bot or an integration, so it can't be picked here.", roleReads(2));
        await yes({ kind: "role", ids: [MEMBER, BOTS], managed: "allow" }, roleReads(2));
        await no({ kind: "role", ids: [BOTS, IDS.guildA], managed: "allow" }, "@everyone can't be picked here.", []);
      } finally { rig.close(); }
    }
  } finally { restore(); }
});

/**
 * Test-only modules that save the server's General settings from a page: `staffy` (staff: true, timezone: true)
 * checks staff roles with checkSettingIn and a time zone with checkSetting, then saves them with setGeneral; `nostaff`
 * asks the same without the flags; `desk` (staff: true) has its own staffRoles, which is checked instead of General's.
 */
const general = (id: string, flags: string, settings = "") => {
  const save = id === "desk"
    ? `await core.setSetting(who.guild.id, "staffRoles", checked.value as never);
          return { saved: (await core.settings(who.guild.id)).staffRoles, staff: await core.staffRoles(who.guild.id) };`
    : `await core.setGeneral(who.guild.id, "staffRoles", checked.value as never);
          return { staff: await core.staffRoles(who.guild.id) };`;
  return `import { defineModule } from "../core/index.ts";

export default defineModule({
  id: "${id}", title: "${id}", manifest: { roles: true },${flags}${settings}
  ui: {
    methods: {
      staff: {
        needs: ["manageServer"],
        input: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"], additionalProperties: false },
        async run(args, who, _ctx, core) {
          const checked = await core.checkSettingIn(who.guild.id, "staffRoles", args.ids);
          if (!checked.ok) return who.refuse(checked.words);
          ${save}
        },
      },
      zone: {
        needs: ["manageServer"],
        input: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
        async run(args, who, _ctx, core) {
          const checked = core.checkSetting("timezone", args.value);
          if (!checked.ok) return who.refuse(checked.words);
          await core.setGeneral(who.guild.id, "timezone", checked.value as never);
          return { zone: await core.timezone(who.guild.id) };
        },
      },
    },
  },
});
`;
};
const STAFFY = general("staffy", "\n  staff: true, timezone: true,");
const NOSTAFF = general("nostaff", "");
const DESK = general("desk", "\n  staff: true,", '\n  settings: { staffRoles: { kind: "roles", label: "Desk staff", max: 1 } },');
/** A role that isn't this server's (another server's): the rig's server has only PREVIEW_ROLES and @everyone. */
const ELSEWHERE_ROLE = "400000000000000077";

test("core.checkSettingIn takes General's staff roles and time zone for a module with staff: true or timezone: true: this server's roles pass, another server's and @everyone don't; without the flag it's an unknown key; a module's own staffRoles is checked instead", options, async () => {
  const { files, modules } = await assembleTemplate([]);
  const bot = { ...files, "bot.ts": botTs([...modules, "staffy", "nostaff", "desk"], true, "server"), "lib/staffy/index.ts": STAFFY, "lib/nostaff/index.ts": NOSTAFF, "lib/desk/index.ts": DESK };
  assert.deepEqual((await checkBotClean(bot, { pool })).problems, []);
  const rig = await TemplateRig.start(bot, pool);
  try {
    const call = (name: string, args: Record<string, unknown>) => rig.pageAs("manager", "method", name, args);
    const no = async (name: string, args: Record<string, unknown>, words: string) => {
      const run = await call(name, args);
      assert.equal(run.outcome.reason, "refused", run.outcome.error);
      assert.equal(run.outcome.error, words, `${name} ${JSON.stringify(args)}`);
    };
    const staffWords = "Staff roles takes up to 25 roles of this server.";
    // This server's roles: checked against General's Staff roles, then saved with setGeneral.
    assert.deepEqual(ok(await call("staffy_staff", { ids: [MODERATOR, MEMBER] })), { staff: [MODERATOR, MEMBER] });
    // Another server's role, and @everyone (the server's id): no, and what was saved stays.
    await no("staffy_staff", { ids: [MODERATOR, ELSEWHERE_ROLE] }, staffWords);
    await no("staffy_staff", { ids: [MODERATOR, IDS.guildA] }, staffWords);
    assert.deepEqual(ok(await call("staffy_staff", { ids: [MODERATOR, MEMBER] })), { staff: [MODERATOR, MEMBER] }, "unchanged by the refusals");
    // A time zone, typed as the General page takes it.
    assert.deepEqual(ok(await call("staffy_zone", { value: "Europe/London" })), { zone: "Europe/London" });
    await no("staffy_zone", { value: "Nowhere/Atlantis" }, "Time zone takes a time zone like Europe/London or America/New_York, or a big city near you.");
    // Without staff: true or timezone: true, they aren't the module's: the usual unknown-key no.
    await no("nostaff_staff", { ids: [MODERATOR] }, "That setting is gone.");
    await no("nostaff_zone", { value: "Europe/London" }, "That setting is gone.");
    // A module's own staffRoles wins: its own label and most, saved as its own, and General's stays as it was.
    await no("desk_staff", { ids: [MODERATOR, MEMBER] }, "Desk staff takes up to 1 roles.");
    assert.deepEqual(ok(await call("desk_staff", { ids: [MEMBER] })), { saved: [MEMBER], staff: [MODERATOR, MEMBER] });
  } finally { rig.close(); }
});
