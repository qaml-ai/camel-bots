// Critic scratch: section 9 changes made the way camel-builder would, guided by the README; each checked and exercised.
import { test } from "node:test";
import assert from "node:assert/strict";
import { V8Exec } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/src/runtime/index.ts";
import { assembleTemplate } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/src/templates/assemble.ts";
import { checkBot, IDS, TemplateRig, textOf, type Run } from "./harness.ts";

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const bo = { id: IDS.bo, name: "Bo" };
const HELP = IDS.general;
type Edit = [path: string, from: string, to: string];
const CHANGES: Record<string, Edit[]> = {
  starter: [["lib/helpdesk/config.ts", "export const STARTER_NOTES: readonly StarterNote[] = [];",
    `export const STARTER_NOTES: readonly StarterNote[] = [
  { title: "Opening hours", body: "We're open 9 to 5 UTC, Monday to Friday.", also: "hours, open, schedule" },
  { title: "Server IP", body: "play.example.net (Java 1.21).", also: "ip, address, join" },
];`]],
  addressedOnly: [["lib/helpdesk/config.ts", "export const ADDRESSED_ONLY = false;", "export const ADDRESSED_ONLY = true;"]],
  general: [["lib/helpdesk/config.ts", 'export const SOURCE: "notes" | "general" = "notes";', 'export const SOURCE: "notes" | "general" = "general";']],
  persona: [["lib/helpdesk/config.ts", 'export const PERSONA = "";', 'export const PERSONA = "Speak as Mochi, a cheerful cat. Short and warm.";']],
  verified: [
    ["lib/helpdesk/ask.ts", 'import { STOP, channelMention,', 'import { STOP, hasAnyRole, channelMention,'],
    ["lib/helpdesk/ask.ts", "  const state = await ensureState(ctx, core, q.guild);\n",
      `  const verified = "${IDS.roleB}";\n  if (!hasAnyRole((await core.member(q.guild, q.user.id))?.roles ?? [], [verified])) return false;\n  const state = await ensureState(ctx, core, q.guild);\n`],
  ],
};

async function build(name: string) {
  const { files } = await assembleTemplate(["helpdesk"]);
  for (const [path, from, to] of CHANGES[name]!) {
    assert.ok(files[path]!.includes(from), `${name}: ${from}`);
    files[path] = files[path]!.replace(from, to);
  }
  return files;
}
function decide(rig: TemplateRig, answers: Record<string, number | [string, number]>) {
  rig.decide = async (request: any) => {
    const one = (item: any) => ({ answers: Object.fromEntries(Object.entries(item.questions as Record<string, any>).map(([id, q]) => {
      const g = answers[id];
      if (q.type === "choice") { const [choice, confidence] = Array.isArray(g) ? g : ["none", 0.9]; return [id, { type: "choice", choice, confidence, probabilities: {} }]; }
      return [id, { type: "noul", noul: typeof g === "number" ? g : 0.01 }];
    })) });
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
}
const shown = (run: Run) => run.actions.map(a => `${a.type}: ${JSON.stringify(textOf((a as any).message ?? ""))}`).join(" | ") || "(nothing)";

for (const name of Object.keys(CHANGES)) {
  test(name, { timeout: 120_000 }, async () => {
    const files = await build(name);
    const checked = await checkBot(files, { pool } as any);
    console.log(name, "check:", checked.ok, JSON.stringify(checked.problems), JSON.stringify(checked.warnings), checked.typecheckMs);
    const rig = await TemplateRig.start(files, pool);
    try {
      await rig.command("help");
      rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ helpChannels: [HELP] }));
      if (name !== "starter") await rig.click("note", { modal: "helpdesk-note", fields: { title: "Opening hours", body: "We're open 9 to 5 UTC, Monday to Friday.", also: "" } });
      decide(rig, { asks: 0.95, answered: name === "general" ? 0.1 : 0.9, best: name === "general" ? ["none", 0.9] : ["n1", 0.9], topic: 0.9, supported: 0.9, refuses: 0.05 });
      const inHelp = await rig.message("when are you open?", { user: bo });
      console.log(name, "#help:", inHelp.outcome.reason ?? "", shown(inHelp), "turn:", JSON.stringify(inHelp.agentSends[0]?.text?.slice(0, 120) ?? ""));
      rig.exec("delete from core_cooldowns");
      const addressed = await rig.message("mochi, what's the capital of France?", { user: bo, mentionsBot: true });
      console.log(name, "addressed:", shown(addressed));
      if (addressed.agentSends.length) {
        const end = await rig.agent({ text: "Paris.\nNotes: none" });
        console.log(name, "end:", shown(end));
      }
      if (name === "persona") console.log("agent instructions tail:", JSON.stringify(String((rig.version.manifest.agents as any)?.helpdesk?.instructions).slice(-120)));
      if (name === "addressedOnly") console.log("messageEvents:", rig.version.manifest.messageEvents);
    } finally { rig.close(); }
  });
}
