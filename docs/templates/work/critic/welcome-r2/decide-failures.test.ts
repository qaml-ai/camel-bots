// Critic round 2 (welcome, branch worktree-agent-af2c10de4455741f8): the one blocker's probe. names.ts treats every
// ctx.decide error that isn't isBusy as "the AI budget is used up", so the pattern alone decides and the name goes on
// the card at once. camel's other transient failures are not isBusy: its outage or network error ("The decision failed;
// try again", src/app/ai.ts:454), its timeout (DECIDE_TOO_SLOW) and decisions being down (DECIDE_UNAVAILABLE). Each
// test prints FINDING when a rude name is posted unchecked. Run from the module's worktree:
//   node --experimental-strip-types --test <this file>
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-af2c10de4455741f8";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { RecordingDiscordHost } = await import(`${W}/src/app/preview.ts`);
const { DECIDE_TOO_SLOW, DECIDE_UNAVAILABLE } = await import(`${W}/src/app/ai.ts`);
const { TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const WELCOME = "200000000000000041";
{
  const host = RecordingDiscordHost.prototype as any;
  const original = host.getServer;
  host.getServer = async function (this: unknown, ...args: unknown[]) {
    const server = await original.apply(this, args);
    return { ...server, name: "Server A", members: 300, systemChannel: WELCOME, icon: null };
  };
}
const sent = (run: any) => run.calls.filter((c: any) => c.method === "send" && c.args[0] === WELCOME).map((c: any) => c.args[1]);

const FAILURES: Array<[string, string]> = [
  ["camel's outage or network error (5xx, no answer)", "The decision failed; try again"],
  ["camel's timeout", DECIDE_TOO_SLOW],
  ["decisions down for a while", DECIDE_UNAVAILABLE],
  // The control: the budget used up is the one error the spec sends to the pattern (scenario 17).
  ["the AI budget used up (spec: the pattern decides)", "This bot has used today's AI budget ($5); it resets at midnight UTC"],
];

for (const [what, error] of FAILURES) {
  test(`a join when ctx.decide throws: ${what}`, { timeout: 60_000 }, async () => {
    const rig = await TemplateRig.start(["welcome"], pool);
    try {
      await rig.command("help");
      rig.decide = (async () => { throw new Error(error); }) as typeof rig.decide;
      const run = await rig.member("join", { user: { id: "300000000000000221", name: "Rude Name" } });
      const card = textOf(sent(run)[0] ?? "");
      console.log(`SEE ${what}: ${card.split("\n")[0] || "(no card yet: it waits)"}`);
      if (/Welcome, Rude Name!/.test(card) && !/budget/.test(error)) {
        console.log(`FINDING names.ts:47-51: "${error.slice(0, 40)}…" isn't isBusy, so it counts as no budget: the name is posted unchecked, with a ping. Only the budget (and a refused request) should go to the pattern; anything else waits like a 429.`);
      }
      assert.equal(run.outcome.ok, true);
    } finally { rig.close(); }
  });
}
