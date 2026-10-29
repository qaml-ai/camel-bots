// Section 9 changes made the way camel-builder would, on a scratch copy of the assembled bot, guided by the README.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a3fb922212ee316df";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, checkBot, textOf, components } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const edit = (files: Record<string, string>, path: string, from: string | RegExp, to: string) => {
  const before = files[path]!;
  const after = before.replace(from, to);
  assert.notEqual(after, before, `${path}: ${from}`);
  files[path] = after;
};
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };

test("1. an Order type with its own form; 2. a different staff role per type; 3. the AI off", { timeout: 240_000 }, async () => {
  const { files } = await assembleTemplate(["tickets"]);
  // 1. An Order ticket that asks for the item and the payment method (README: TICKET_TYPES in config.ts).
  edit(files, "lib/tickets/config.ts", `  {
    id: "appeal",`, `  {
    id: "order", name: "Order", emoji: "🛒", description: "Buy something from our shop.", ai: false, rating: false,
    questions: [
      { id: "item", label: "What do you want to buy?", max: 100, placeholder: "VIP rank" },
      { id: "pay", type: "select", label: "How will you pay?", options: [{ label: "PayPal", value: "PayPal" }, { label: "Pix", value: "Pix" }] },
    ],
  },
  {
    id: "appeal",`);
  edit(files, "lib/tickets/config.ts", `types: ["support", "report", "appeal"]`, `types: ["support", "order", "report", "appeal"]`);
  // 3. The AI off by default (README: settings.ts holds the defaults).
  edit(files, "lib/tickets/settings.ts", `kind: "choice", label: "AI", default: "answer"`, `kind: "choice", label: "AI", default: "off"`);
  const checked = await checkBot(files, { pool });
  console.log(JSON.stringify({ problems: checked.problems, warnings: checked.warnings, typecheckMs: checked.typecheckMs }));

  const rig = await TemplateRig.start(files, pool);
  try {
    let decided = 0, ai = 0;
    rig.decide = async () => { decided++; return { answers: {} } as never; };
    rig.ai = async () => { ai++; return { text: "" }; };
    const p = await rig.command("ticket panel", {}, { channel: IDS.general });
    const panel = p.actions.find((a: any) => a.type === "send") as any;
    console.log("panel buttons:", JSON.stringify(components(panel.message).map((c: any) => [c.customId, c.modal])));
    console.log("setup card AI line:", textOf((p.actions.find((a: any) => a.type === "reply") as any).message).split("\n").at(-1));
    // 2. The Order team: the owner sets "Order team" in /settings (no code). Cy has roleB only.
    rig.exec("insert into core_settings (guild, module, value) values (?, 'tickets', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA], team_order: [IDS.roleB], logChannel: "200000000000000041" }));
    rig.roles.set(IDS.cy, new Set([IDS.roleB]));
    const o = await rig.click("tickets:open:order", { messageId: panel.id, modal: "tickets-order", fields: { item: "VIP rank" }, selected: { pay: ["Pix"] }, user: bo });
    console.log("order opened:", o.outcome.ok, o.outcome.error ?? "", "| welcome:", textOf((o.actions.find((a: any) => a.type === "send") as any)?.message ?? "").replace(/\n/g, " / "));
    const row = rig.query("select type, ai_state, answers from tickets_tickets")[0];
    console.log("row:", JSON.stringify(row));
    const join = await rig.click("tickets:join:1", { channel: "200000000000000041", user: cy });
    console.log("Cy (Order team) joins:", textOf((join.actions.find((a: any) => a.type === "reply") as any)?.message ?? ""));
    rig.exec("delete from core_cooldowns");
    const s = await rig.click("tickets:open:support", { messageId: panel.id, modal: "tickets-support", fields: { need: "My role is missing please help" }, user: bo });
    const join2 = await rig.click("tickets:join:2", { channel: "200000000000000041", user: cy });
    console.log("Cy (Order team) joins a Support ticket:", textOf((join2.actions.find((a: any) => a.type === "reply") as any)?.message ?? ""));
    const close = await rig.click("tickets:sclose:1", { channel: "200000000000000041", modal: "tickets-staff-close", fields: { reason: "Delivered", when: "now" }, user: cy });
    console.log("order closed card:", textOf((close.actions.find((a: any) => a.type === "send") as any)?.message ?? "").replace(/\n/g, " / "));
    console.log("AI calls with AI off:", { decided, ai });
  } finally { rig.close(); }
});
