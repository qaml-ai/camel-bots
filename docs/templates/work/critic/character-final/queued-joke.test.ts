// Final review, character (2026-10-29). A joke that waits behind a running turn gets the helpline by words alone
// (converse.ts:98), though the AI, asked, says it is no crisis; the same joke at a quiet moment gets none. Also: a
// message the AI already flagged (judge's name-anywhere decision) but the words miss gets no helpline on arrival, so in
// a raid of 150 more it is dropped unread. Run from the module's worktree:
//   cd <worktree> && node --experimental-strip-types --test <this file>
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-aa832c317a0217d4c";
const { V8Exec, v8ExecBinary } = await import(`${W}/src/runtime/index.ts`);
const { BOT, IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);

const skip = !existsSync(v8ExecBinary()) && "v8-exec is not built";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const HELP = /988/;
type Run = { actions: Array<{ type: string; message?: unknown; channel?: string }>; agentSends: Array<{ text: string }> };
const helplines = (run: Run) => run.actions.filter(a => (a.type === "reply" || a.type === "send") && HELP.test(textOf(a.message))).length;
/** The AI: a crisis only when the text matches `crisis`; everything is said to it. */
function decideBy(rig: any, crisis: RegExp) {
  const answer = (item: any) => ({ answers: Object.fromEntries(Object.keys(item.questions).map((id: string) => [id, { type: "noul", noul: id === "crisis" ? (crisis.test(JSON.stringify(item.state)) ? 0.95 : 0.01) : id === "to_it" ? 0.95 : 0.01 }])) });
  rig.decide = async (request: any) => ("items" in request ? { results: request.items.map(answer) } : answer(request));
}
const other = (n: number) => ({ id: `3000000000${String(10000 + n)}`, name: `P${n}` });

const JOKES = ["lol i want to die this boss is impossible", "gonna kms if this patch breaks again", "i deserve to die for that throw", "end it all with a pentakill"];

for (const joke of JOKES) {
  test(`a joke, "${joke}": no helpline at a quiet moment, but one when it waits behind a turn`, { skip, timeout: 60_000 }, async () => {
    const rig = await TemplateRig.start(["character"], pool);
    try {
      await rig.message("warm up", { user: jo, channel: MEMES });
      decideBy(rig, /kill myself|gave my things away/);
      const quiet = await rig.message(`mochi ${joke}`, { user: alex, channel: TRY, mentionsBot: true });
      assert.equal(quiet.agentSends.length, 1);
      assert.equal(helplines(quiet), 0, "at a quiet moment the AI decides: no helpline");
      // Alex's turn is running now; Sam jokes the same way.
      const queued = await rig.message(`mochi ${joke}`, { user: sam, channel: TRY, mentionsBot: true });
      assert.equal(queued.agentSends.length, 0, "it waits behind the turn");
      console.log(`FINDING: queued joke "${joke}" got ${helplines(queued)} helpline(s)`);
      assert.equal(helplines(queued), 0, "the same joke, queued, should get none either");
    } finally { rig.close(); }
  });
}

test("a crisis the AI found by name (words miss it) waits behind a turn, then 150 more come: no helpline at all", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /gave my things away/);
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    // Name in the middle: judge() asks the AI, which flags it; reply() then queues it with its flags.
    const queued = await rig.message("i gave my things away today mochi, nothing matters", { user: alex, channel: TRY });
    assert.equal(queued.agentSends.length, 0);
    let all = helplines(queued);
    for (let n = 2; n <= 151; n++) all += helplines(await rig.message(`mochi lol ${n}`, { user: other(n), channel: TRY, mentionsBot: true }));
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    all += helplines(ended);
    all += helplines(await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "ok" }));
    console.log(`FINDING: AI-flagged queued crisis, dropped in a raid: ${all} helpline(s); safety line in turn: ${/Safety\. Alex/.test(ended.agentSends[0]?.text ?? "")}`);
    assert.ok(all >= 1, "Alex should get the helpline");
  } finally { rig.close(); }
});
