// Welcome, round 1 of the critic's review (docs/templates/work/findings.md, "welcome: round 1"): the 12 probes it wrote,
// then each fix's own tests. The theme is "wait" (isBusy): when Discord or camel says wait, a name is never posted
// unchecked, a join is never lost, and Discord and the database never end up out of step. Each test names the finding it
// covers (B1-B3 blockers, S1-S10 should-fixes, N1-N6 nice-to-haves). The test server is "Server A" as in the main file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { GuildMember, ServerInfo } from "../src/types.ts";
import { checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const A = IDS.guildA;
const WELCOME = "200000000000000041", LOG = "200000000000000045";
const SLOW = "slow down: a bot can make 30 moderation actions per 60 s";
const BACKLOG = "rate limited by Discord for 2000 ms (try it again later)";
const AI_BUSY = "The AI service is busy; try again in a moment";
const DAY = 86_400_000;

type Who = { id: string; name: string };
const who = (n: number, name: string): Who => ({ id: `3000000000000002${String(n).padStart(2, "0")}`, name });
const cy: Who = { id: IDS.cy, name: "Cy" }, bo: Who = { id: IDS.bo, name: "Bo" };

// ---- The test server, as each test sets it ----

const world = { members: 300, systemChannel: WELCOME as string | null, joinedAt: new Map<string, number>() };
{
  const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
  const original = { getServer: host.getServer!, fetchMember: host.fetchMember! };
  host.getServer = async function (this: unknown, ...args: never[]) {
    const server = await original.getServer.apply(this, args) as ServerInfo;
    return { ...server, name: "Server A", members: world.members, systemChannel: world.systemChannel, icon: null };
  };
  host.fetchMember = async function (this: unknown, ...args: never[]) {
    const member = await original.fetchMember.apply(this, args) as GuildMember;
    return { ...member, joinedAt: world.joinedAt.get(member.id) ?? member.joinedAt };
  };
}

// ---- Reading what happened ----

const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const sent = (run: Run, channel?: string) => called(run, "send").filter(call => channel === undefined || call.args[0] === channel).map(call => call.args[1]);
const sentIds = (run: Run, channel: string) => run.actions.flatMap(action => (action.type === "send" && action.channel === channel ? [action.id] : []));
const deleted = (run: Run) => called(run, "delete").map(call => call.args[1] as string);
const roleCalls = (run: Run) => run.calls.filter(call => call.method === "addRole" || call.method === "removeRole").map(call => `${call.method} ${call.args[1]} ${call.args[2]}`);
const lastReplyId = (run: Run) => [...run.actions].reverse().find(action => action.type === "reply") as { id: string } | undefined;
const stateOf = (rig: TemplateRig) => JSON.parse(rig.query<{ data: string }>("select data from welcome_state where guild_id = ?", A)[0]?.data ?? "{}");
function patchState(rig: TemplateRig, change: Record<string, unknown>) {
  rig.exec("insert into welcome_state (guild_id, data) values (?, ?) on conflict (guild_id) do update set data = excluded.data", A, JSON.stringify({ ...stateOf(rig), ...change }));
}
const quiet = (rig: TemplateRig) => patchState(rig, { lastCard: 0, batchDue: null, waveUntil: 0 });
const busyBatch = (rig: TemplateRig) => patchState(rig, { lastCard: Date.now() - 5_000 });
function setWelcome(rig: TemplateRig, values: Record<string, unknown>) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'welcome'", A);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'welcome', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify({ ...(row ? JSON.parse(row.value) : {}), ...values }));
}
const joinRow = (rig: TemplateRig, user: string) => rig.query<Record<string, unknown>>("select * from welcome_joins where guild_id = ? and user_id = ?", A, user)[0];
const timers = (rig: TemplateRig, kind: string) => rig.query<{ key: string; due: number; data: string | null }>("select key, due, data from core_timers where module = 'welcome' and kind = ?", kind);
const timerKinds = (rig: TemplateRig) => rig.query<{ kind: string }>("select kind from core_timers where module = 'welcome' order by kind").map(row => row.kind);
/** Bring these kinds of welcome's timers due now, and fire core's alarm. */
async function fire(rig: TemplateRig, ...kinds: string[]): Promise<Run> {
  for (const kind of kinds) rig.exec("update core_timers set due = ? where module = 'welcome' and kind = ?", Date.now() - 1, kind);
  rig.alarms.set("core:timer", Date.now());
  const run = await rig.alarm();
  assert.ok(run, "the timer alarm was set");
  return run;
}
/** Welcome alone, or with the modules given, in a fresh rig whose tables exist. */
async function open(from: string[] | Record<string, string> = ["welcome"]): Promise<TemplateRig> {
  Object.assign(world, { members: 300, systemChannel: WELCOME });
  world.joinedAt.clear();
  const rig = await TemplateRig.start(from, pool);
  assert.equal((await rig.command("help")).outcome.ok, true);
  return rig;
}
/** Welcome with switches flipped in its config.ts (ROLE_PINGS, say). */
async function withConfig(change: Record<string, string>): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["welcome"]);
  let config = files["lib/welcome/config.ts"]!;
  for (const [from, to] of Object.entries(change)) {
    assert.ok(config.includes(from), from);
    config = config.replace(from, to);
  }
  return { ...files, "lib/welcome/config.ts": config };
}
const ok = (run: Run | undefined) => assert.equal(run?.outcome.ok, true, run?.outcome.error);

// ---- B1: Ping a role is off in code ----

test("B1: Ping a role is off (ROLE_PINGS = false): no mentionRoles, no setting, no ping on the card; turned on, it all comes back", { skip, timeout: 120_000 }, async () => {
  const alone = await checkBot((await assembleTemplate(["welcome"])).files, { pool });
  const composed = await checkBot((await assembleTemplate(["tickets", "welcome"])).files, { pool });
  assert.deepEqual(alone.problems, []);
  assert.deepEqual(alone.warnings, []);
  assert.ok(!alone.manifest?.mentionRoles, "welcome alone asks for no role pings");
  assert.ok(!composed.manifest?.mentionRoles, "nor does tickets with welcome");

  // A role stored by a bot that had the setting on is not mentioned either, and setup says nothing about it.
  const rig = await open();
  try {
    setWelcome(rig, { pingRole: IDS.roleA });
    const card = sent(await rig.member("join", { user: cy }), WELCOME)[0];
    assert.doesNotMatch(JSON.stringify(card), /<@&/, "no role mention on the card");
    const panel = textOf(lastMessage(await rig.command("welcome setup")));
    assert.doesNotMatch(panel, /Allow anyone to @mention/);
    const settingsPage = await rig.command("settings");
    const page = await rig.click("core:s:go:welcome:0", { messageId: lastReplyId(settingsPage)!.id });
    assert.doesNotMatch(textOf(lastMessage(page)), /Ping a role/);
  } finally { rig.close(); }

  const files = await withConfig({ "export const ROLE_PINGS: boolean = false;": "export const ROLE_PINGS: boolean = true;" });
  const on = await checkBot(files, { pool });
  assert.deepEqual(on.problems, []);
  assert.equal(on.manifest?.mentionRoles, true);
  const rigOn = await open(files);
  try {
    setWelcome(rigOn, { pingRole: IDS.roleA });
    assert.match(JSON.stringify(sent(await rigOn.member("join", { user: cy }), WELCOME)[0]), new RegExp(`<@&${IDS.roleA}>, come say hi!`));
  } finally { rigOn.close(); }
});

// ---- After merging the templates branch: core's isBusy and classifyRefusal ----

test("every kind of wait queues a role change: a 5xx, a timeout, a failed fetch, an event's action cap; a refusal doesn't", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { autoRoles: [IDS.roleA] });
    const queued = () => rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'welcome' and kind = 'role'")[0]!.n;
    let person = 0;
    const joinWith = async (said: string) => {
      rig.exec("delete from core_queue");
      rig.refuseRoles.set(IDS.roleA, said);
      quiet(rig);
      const run = await rig.member("join", { user: who(++person, `Person ${person}`) });
      ok(run);
      assert.equal(called(run, "addRole").length, 1, "the role is tried once");
      assert.equal(sent(run, WELCOME).length, 1, "and the card still goes");
      return queued();
    };
    for (const said of ["Discord API request failed: 503", "The request timed out", "fetch failed", "an event may make 200 Discord actions per event", SLOW]) {
      assert.equal(await joinWith(said), 1, `"${said}" is a wait: the role is queued`);
    }
    assert.equal(await joinWith("Missing Permissions (50013)"), 0, "a refusal is not a wait: nothing is queued");
    assert.equal(stateOf(rig).roleProblem, IDS.roleA);
  } finally { rig.close(); }
});
