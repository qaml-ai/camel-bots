// Welcome, round 2 of the critic's review (docs/templates/work/findings.md, "welcome: round 2"): the blocker's probe
// (critic/welcome-r2/decide-failures.test.ts, here as assertions), then a test for each fix. B1 is the blocker, S1 and S2
// the should-fixes, N1-N8 the nice-to-haves in the order the findings list them. The test server is "Server A".
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { DECIDE_TOO_SLOW, DECIDE_UNAVAILABLE } from "../src/app/ai.ts";
import { IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const A = IDS.guildA;
const WELCOME = "200000000000000041";

type Who = { id: string; name: string };
const who = (n: number, name: string): Who => ({ id: `3000000000000002${String(n).padStart(2, "0")}`, name });

// ---- The test server, as each test sets it ----

const world = { members: 300, systemChannel: WELCOME as string | null };
{
  const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
  const original = host.getServer!;
  host.getServer = async function (this: unknown, ...args: never[]) {
    const server = await original.apply(this, args) as Record<string, unknown>;
    return { ...server, name: "Server A", members: world.members, systemChannel: world.systemChannel, icon: null };
  };
}

// ---- Reading what happened ----

const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const sent = (run: Run, channel?: string) => called(run, "send").filter(call => channel === undefined || call.args[0] === channel).map(call => call.args[1]);
const stateOf = (rig: TemplateRig) => JSON.parse(rig.query<{ data: string }>("select data from welcome_state where guild_id = ?", A)[0]?.data ?? "{}");
const joinRow = (rig: TemplateRig, user: string) => rig.query<Record<string, unknown>>("select * from welcome_joins where guild_id = ? and user_id = ?", A, user)[0];
const timers = (rig: TemplateRig, kind: string) => rig.query<{ key: string; due: number; data: string | null }>("select key, due, data from core_timers where module = 'welcome' and kind = ?", kind);
/** Bring these kinds of welcome's timers due now, and fire core's alarm. */
async function fire(rig: TemplateRig, ...kinds: string[]): Promise<Run> {
  for (const kind of kinds) rig.exec("update core_timers set due = ? where module = 'welcome' and kind = ?", Date.now() - 1, kind);
  rig.alarms.set("core:timer", Date.now());
  const run = await rig.alarm();
  assert.ok(run, "the timer alarm was set");
  return run;
}
/** Welcome alone, or with the modules given, in a fresh rig whose tables exist. */
async function open(from: string[] = ["welcome"]): Promise<TemplateRig> {
  Object.assign(world, { members: 300, systemChannel: WELCOME });
  const rig = await TemplateRig.start(from, pool);
  assert.equal((await rig.command("help")).outcome.ok, true);
  return rig;
}
const ok = (run: Run | undefined) => assert.equal(run?.outcome.ok, true, run?.outcome.error);

// ---- B1: only the budget (and a refused request) goes to the pattern; any other camel failure waits ----

/** What camel's `ctx.decide` throws when it is out, slow, down, or has no budget (src/app/ai.ts), word for word. */
const OUTAGES: Array<[string, string]> = [
  ["camel's outage or network error (5xx, no answer)", "The decision failed; try again"],
  ["camel's timeout", DECIDE_TOO_SLOW],
  ["decisions down for a while", DECIDE_UNAVAILABLE],
];
const NO_BUDGET: Array<[string, string]> = [
  ["the bot's AI budget used up", "This bot has used today's AI budget ($5); it resets at midnight UTC"],
  ["camel's own spending limit", "AI is unavailable right now: the AI service's spending limit has been reached"],
  ["a request camel refused", "ctx.decide's request was refused: the state is too large"],
];

for (const [what, error] of OUTAGES) {
  test(`B1: ${what} is a wait: the name isn't posted unchecked, the card asks again, and a later answer decides`, { skip, timeout: 60_000 }, async () => {
    const rig = await open();
    let said: string | null = error;
    rig.decide = (async (request: { items: Array<{ state: string }> }) => {
      if (said !== null) throw new Error(said);
      return { results: request.items.map(() => ({ answers: { unfit: { type: "noul", noul: 0.95 } } })) };
    }) as typeof rig.decide;
    try {
      const rude = who(21, "Rude Name");
      const first = await rig.member("join", { user: rude });
      ok(first);
      assert.deepEqual(sent(first, WELCOME), [], "no card yet, so no name is posted");
      assert.equal(joinRow(rig, rude.id)!.state, "waiting");
      assert.ok(Math.abs(timers(rig, "flush")[0]!.due - (Date.now() + 30_000)) < 5_000, "asks again in 30 s");
      assert.ok(stateOf(rig).namesBusySince > 0);

      said = null;
      const done = await fire(rig, "flush");
      const card = textOf(sent(done, WELCOME)[0]);
      assert.match(card, /## Welcome!/);
      assert.doesNotMatch(card, /Rude Name/, "camel answered: unfit, so the card names nobody");
      assert.equal(stateOf(rig).namesBusySince, 0);
    } finally { rig.close(); }
  });
}

for (const [what, error] of NO_BUDGET) {
  test(`B1: ${what} is not a wait: the pattern decides at once, and the card goes`, { skip, timeout: 60_000 }, async () => {
    const rig = await open();
    rig.decide = (async () => { throw new Error(error); }) as typeof rig.decide;
    try {
      const run = await rig.member("join", { user: who(22, "Fine Name") });
      ok(run);
      assert.match(textOf(sent(run, WELCOME)[0]), /## Welcome, Fine Name!/);
      assert.equal(stateOf(rig).namesBusySince, 0);
    } finally { rig.close(); }
  });
}
