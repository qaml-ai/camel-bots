import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a3fb922212ee316df";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { checkBot } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
test("typecheck experiments", { timeout: 200_000 }, async () => {
  const variants: Record<string, (f: Record<string, string>) => void> = {
    base: () => {},
    textNotConst: f => { f["lib/tickets/config.ts"] = f["lib/tickets/config.ts"]!.replace(/\n\} as const;\n\n\/\*\* Tickets' own forms/, "\n};\n\n/** Tickets' own forms"); },
    settingsLoose: f => { f["lib/tickets/settings.ts"] = f["lib/tickets/settings.ts"]!.replace("as Record<`team_${string}`, Team>", "as Record<string, Team>"); },
  };
  for (const [name, change] of Object.entries(variants)) {
    const { files } = await assembleTemplate(["tickets"]);
    change(files);
    const a = await checkBot(files, { pool });
    const b = await checkBot(files, { pool });
    console.log(JSON.stringify({ name, problems: a.problems.length, warm: [a.typecheckMs.warm, b.typecheckMs.warm] }));
  }
});
