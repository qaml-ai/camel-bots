import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { IDS, TemplateRig, textOf, checkBot } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate } = await import(W + "/src/templates/assemble.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
test("ROLE_PINGS off: what a host sees", { timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["giveaways"]);
  files["lib/giveaways/config.ts"] = files["lib/giveaways/config.ts"].replace("export const ROLE_PINGS: boolean = true;", "export const ROLE_PINGS: boolean = false;");
  const c = await checkBot(files, { pool });
  console.log("check:", JSON.stringify([c.problems, c.warnings]));
  const rig = await TemplateRig.start(files, pool);
  try {
    console.log("mentionRoles:", rig.version.manifest.mentionRoles);
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    console.log("start reply:", s.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message)).join(" | "));
  } finally { rig.close(); }
});
