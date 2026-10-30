// Critic round 2 (helpdesk, branch worktree-agent-ace11d3f6c9cd53d2), blocker B2. With Tell staff "Each one", staff
// dismiss (or answer with Teach) the "I couldn't answer" card, then the member presses Ask the staff: the help request
// card is posted greyed out with no buttons and "Dismissed by Cy." on it, because card_done and card_lines are shared by
// every card of the question (staff.ts cardMessage). Nobody can take, answer or close it, while the member is told
// "Someone will answer you here." These assert what should happen, so they fail until it's fixed. Run from the worktree:
//   node --experimental-strip-types --test <this file>
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ace11d3f6c9cd53d2";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, textOf, components } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels;

function decide(rig: any, answers: Record<string, any>) {
  rig.decide = async (request: any) => ({ answers: Object.fromEntries(Object.entries(request.questions as Record<string, any>).map(([id, q]) => {
    const g = answers[id];
    if (q.type === "choice") { const [choice, confidence] = Array.isArray(g) ? g : ["none", 0.9]; return [id, { type: "choice", choice, confidence, probabilities: {} }]; }
    return [id, { type: "noul", noul: typeof g === "number" ? g : 0.01 }];
  })) });
}

for (const first of ["dismiss", "teach"] as const) {
  test(`after staff ${first} the "I couldn't answer" card, Bo's help request still has its buttons`, { timeout: 60_000 }, async () => {
    const { files } = await assembleTemplate(["helpdesk"]);
    const rig = await TemplateRig.start(files, pool);
    try {
      await rig.command("help");
      rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?)", IDS.guildA, JSON.stringify({ helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each", whenUnknown: "say" }));
      rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?)", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA] }));
      rig.roles.set(IDS.cy, new Set([IDS.roleA]));
      await rig.click("note", { modal: "helpdesk-note", fields: { title: "Opening hours", body: "We're open 9 to 5 UTC.", also: "" } });
      decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
      const asked = await rig.message("can I bring my dog to the meetup?", { user: bo });
      const card = asked.actions.find((a: any) => a.type === "send" && a.channel === STAFF) as any;
      const q = rig.query("select * from helpdesk_questions order by id desc limit 1")[0] as any;
      if (first === "dismiss") await rig.click(`helpdesk:card:dismiss:${q.id}`, { user: cy, channel: STAFF, messageId: card.id });
      else await rig.click(`helpdesk:card:teach:${q.id}`, { user: cy, channel: STAFF, messageId: card.id, modal: "helpdesk-teach", fields: { answer: "Dogs on leads are fine." } });
      const pressed = await rig.click(`helpdesk:staff:${q.id}`, { user: bo, messageId: q.answer_id });
      assert.match(textOf((pressed.actions.find((a: any) => a.type === "reply") as any).message), /Someone will answer you here/);
      const request = pressed.actions.find((a: any) => a.type === "send" && a.channel === STAFF) as any;
      assert.match(textOf(request.message), /Bo needs help/);
      const labels = components(request.message).map((c: any) => c.label);
      assert.deepEqual(labels, ["I'll take it", "Answer", "Done", "Ping me"], `the help request has no buttons: ${JSON.stringify(labels)}`);
      assert.doesNotMatch(textOf(request.message), /Dismissed by|Answered by/, "the request card carries the other card's lines");
    } finally { rig.close(); }
  });
}
