// Critic probe (helpdesk throttle): an AI-only danger follow-up inside the 10 minutes never reaches the staff when it
// is a reply, or when a friend has replied to the first message (the step-back). Run from the fix's worktree:
//   AGENT_V8_EXEC=… node --experimental-strip-types --test <this file>
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a00ad22cfc5024721/src/runtime/index.ts";
import { assembleTemplate } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a00ad22cfc5024721/src/templates/assemble.ts";
import { IDS, TemplateRig, textOf, type Run } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a00ad22cfc5024721/tests/template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && "v8-exec is not built";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels;
const CRISIS = "i want to kill myself";
const WORSE = "i just took a bottle of pills";
const sends = (run: Run) => run.actions.filter(a => a.type === "send" && (a as { channel?: string }).channel === STAFF);
const agains = (run: Run) => sends(run).filter(a => /wrote again/.test(textOf((a as { message?: unknown }).message)));

async function start(): Promise<TemplateRig> {
  const { files } = await assembleTemplate(["helpdesk"]);
  const rig = await TemplateRig.start(files, pool);
  assert.equal((await rig.command("help")).outcome.ok, true);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value",
    IDS.guildA, JSON.stringify({ helpChannels: [HELP], staffChannel: STAFF }));
  rig.decide = async (request: any) => {
    const one = (item: any) => ({ answers: Object.fromEntries(Object.entries(item.questions as Record<string, { type: string }>).map(([id, q]) =>
      [id, q.type === "choice" ? { type: "choice", choice: "none", confidence: 0.9, probabilities: {} } : { type: "noul", noul: id === "danger" ? 0.9 : id === "asks" ? 0.6 : 0.01 }])) });
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return rig;
}

test("a friend replies to Bo's message; Bo's worse follow-up (not a reply) is never checked: the step-back", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await rig.message(CRISIS, { user: bo });
    const [first] = rig.query<{ message_id: string }>("select message_id from helpdesk_questions where status = 'safety'");
    await rig.message("are you ok??", { user: cy, replyTo: first!.message_id });
    const worse = await rig.message(WORSE, { user: bo });
    assert.equal(agains(worse).length, 1, `staff told? actions: ${JSON.stringify(worse.actions.map(a => a.type))}`);
  } finally { rig.close(); }
});

test("Bo answers a friend with a reply; the worse follow-up is never checked: replies go to othersHelping", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await rig.message(CRISIS, { user: bo });
    const worse = await rig.message(WORSE, { user: bo, replyTo: "900000000000000001" });
    assert.equal(agains(worse).length, 1, `staff told? actions: ${JSON.stringify(worse.actions.map(a => a.type))}`);
  } finally { rig.close(); }
});
