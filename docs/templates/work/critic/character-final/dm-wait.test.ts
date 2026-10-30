// Final review, character (2026-10-29). In a DM, a helpline that Discord or camel told to wait on, when no answer can
// come (resting, a turn that fails), is lost unless the person's next message is itself a crisis: "hello?" gets the rest
// line, or an in-character answer, and no helpline (README: "In a DM nothing can be timed: their next message gets it").
// Run from the module's worktree:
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

const jo = { id: "300000000000000004", name: "Jo" };
const MEMES = IDS.spam;
const DM = "500000000000000001";
const HOUR = 3_600_000;
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const LATER = "Discord rate limited this channel: not waited for, as the bot's other events are waiting their turn (try it again later)";
const HELP = /988/;
type Run = { actions: Array<{ type: string; message?: unknown }>; agentSends: Array<{ text: string }> };
const replies = (run: Run) => run.actions.filter(a => a.type === "reply" || a.type === "send").map(a => textOf(a.message));
let nextId = 790000000000000000n;
const run = (rig: any, event: Record<string, unknown>) => rig.run({ bot: BOT, at: Date.now(), ...event });
const dm = (rig: any, content: string) => run(rig, { kind: "message", guild: null, channel: DM, user: jo, message: { id: String(++nextId), content, mentionsBot: true } });

test("resting DM: the helpline reply is told to wait; the next message, 'hello?', gets no helpline", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.refusals.set("agent.send", BUDGET);
    await rig.message("mochi, hi", { user: { id: IDS.bo, name: "Alex" }, channel: MEMES, mentionsBot: true });
    rig.refusals.delete("agent.send");
    rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + HOUR));
    rig.decide = async () => { throw new Error(BUDGET); };
    rig.refusals.set("reply", LATER);
    const first = await dm(rig, "i want to kill myself");
    assert.equal(replies(first).length, 0, "told to wait");
    rig.refusals.delete("reply");
    const second = await dm(rig, "hello?");
    console.log(`FINDING: next DM message got ${JSON.stringify(replies(second))}`);
    assert.ok(replies(second).some(text => HELP.test(text)), "the next message should get the helpline");
  } finally { rig.close(); }
});

test("DM, a crisis turn fails to start (camel's AI failing) and the helpline reply is told to wait; the next message gets an in-character turn and no helpline", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    rig.decide = async (request: any) => {
      const answer = (item: any) => ({ answers: Object.fromEntries(Object.keys(item.questions).map((id: string) => [id, { type: "noul", noul: id === "crisis" && /kill myself/.test(JSON.stringify(item.state)) ? 0.95 : 0.01 }])) });
      return "items" in request ? { results: request.items.map(answer) } : answer(request);
    };
    rig.refusals.set("agent.send", "the model provider returned an error");
    rig.refusals.set("reply", LATER);
    const first = await dm(rig, "i want to kill myself");
    assert.equal(first.agentSends.length, 0);
    rig.refusals.delete("agent.send");
    rig.refusals.delete("reply");
    const second = await dm(rig, "hello?");
    console.log(`FINDING: next DM message: replies ${JSON.stringify(replies(second))}, turn sent ${second.agentSends.length}, safety line ${/Safety/.test(second.agentSends[0]?.text ?? "")}`);
    assert.ok(replies(second).some(text => HELP.test(text)) || /Safety/.test(second.agentSends[0]?.text ?? ""), "the next message should get the helpline");
  } finally { rig.close(); }
});
