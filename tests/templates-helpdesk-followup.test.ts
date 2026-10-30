// The help desk's follow-up after a crisis (docs/templates/work/findings.md, "helpdesk: throttle review", item 1): an
// AI-only danger follow-up inside the 10 minutes reaches the staff even when it is a reply, when a friend has replied to
// the first message (the step-back), when it is short, or when the person is past their day's answers. The first two
// tests are the critic's probe (critic/helpdesk-throttle/followup-gated.test.ts). Bo writes, Cy is a friend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { DecisionAnswer, DecisionItem } from "../src/types.ts";
import { IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels;
const CRISIS = "i want to kill myself";
const WORSE = "i just took a bottle of pills";
const sends = (run: Run) => run.actions.filter(a => a.type === "send" && (a as { channel?: string }).channel === STAFF);
const agains = (run: Run) => sends(run).filter(a => /wrote again/.test(textOf((a as { message?: unknown }).message)));

/** A bot whose AI calls every message danger; `asked` collects the check's question sets. */
async function start(): Promise<{ rig: TemplateRig; asked: unknown[] }> {
  const { files } = await assembleTemplate(["helpdesk"]);
  const rig = await TemplateRig.start(files, pool);
  assert.equal((await rig.command("help")).outcome.ok, true);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value",
    IDS.guildA, JSON.stringify({ helpChannels: [HELP], staffChannel: STAFF }));
  const asked: unknown[] = [];
  rig.decide = async request => {
    const one = (item: DecisionItem) => {
      asked.push(item);
      return { answers: Object.fromEntries(Object.entries(item.questions).map(([id, q]): [string, DecisionAnswer] =>
        [id, q.type === "choice" ? { type: "choice", choice: "none", confidence: 0.9, probabilities: {} } : { type: "noul", noul: id === "danger" ? 0.9 : id === "asks" ? 0.6 : 0.01 }])) };
    };
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return { rig, asked };
}

test("a friend replies to Bo's message; Bo's worse follow-up (not a reply) is never checked: the step-back", { skip, timeout: 120_000 }, async () => {
  const { rig } = await start();
  try {
    await rig.message(CRISIS, { user: bo });
    const [first] = rig.query<{ message_id: string }>("select message_id from helpdesk_questions where status = 'safety'");
    await rig.message("are you ok??", { user: cy, replyTo: first!.message_id });
    const worse = await rig.message(WORSE, { user: bo });
    assert.equal(agains(worse).length, 1, `staff told? actions: ${JSON.stringify(worse.actions.map(a => a.type))}`);
  } finally { rig.close(); }
});

test("Bo answers a friend with a reply; the worse follow-up is never checked: replies go to othersHelping", { skip, timeout: 120_000 }, async () => {
  const { rig } = await start();
  try {
    await rig.message(CRISIS, { user: bo });
    const worse = await rig.message(WORSE, { user: bo, replyTo: "900000000000000001" });
    assert.equal(agains(worse).length, 1, `staff told? actions: ${JSON.stringify(worse.actions.map(a => a.type))}`);
  } finally { rig.close(); }
});

test("a short follow-up and one past the day's answers are checked too; the day's checks stay capped; after the 10 minutes the skip rules apply again", { skip, timeout: 120_000 }, async () => {
  const { rig, asked } = await start();
  try {
    await rig.message(CRISIS, { user: bo });
    // Short: the skip rules would pass over "i did".
    const short = await rig.message("i did", { user: bo });
    assert.equal(agains(short).length, 1, "a short message");
    // Past the 15 answers a day.
    for (let n = 0; n < 15; n++) {
      rig.exec("insert into helpdesk_questions (guild_id, id, user_id, user_name, channel_id, message_id, text, norm, status, mode, asked_at) values (?, ?, ?, 'Bo', ?, ?, 'q', 'q', 'answered', 'notes', ?)", IDS.guildA, 1000 + n, IDS.bo, HELP, `9${n}`, Date.now() - 3_600_000);
    }
    rig.exec("delete from core_cooldowns");
    assert.equal(agains(await rig.message(WORSE, { user: bo })).length, 1, "past their answers");
    // The day's checks are still the cost bound: past them, a message that isn't words is not checked.
    rig.exec("update helpdesk_people set checks = 40");
    rig.exec("delete from core_cooldowns");
    const before = asked.length;
    const capped = await rig.message(WORSE, { user: bo });
    assert.deepEqual(capped.actions, [], "past the day's checks");
    assert.equal(asked.length, before, "the AI is not asked again");
    // Ten minutes on, they are anyone: a reply to someone else's question is left to them.
    rig.exec("update helpdesk_people set checks = 0, reply_at = reply_at - ?, alert_at = alert_at - ?", 11 * 60_000, 11 * 60_000);
    const ordinary = await rig.message("ok thanks", { user: bo, replyTo: "900000000000000001" });
    assert.deepEqual(ordinary.actions, []);
    assert.equal(asked.length, before);
  } finally { rig.close(); }
});
