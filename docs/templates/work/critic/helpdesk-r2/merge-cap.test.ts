// Critic round 2 (helpdesk, branch worktree-agent-ace11d3f6c9cd53d2), blocker B3. At the notes cap (250), a file
// imported again with one new section before its others: saveNote returns null, mergeFile `break`s (importer.ts:206),
// and the "gone" step still runs, so every note of that file after the new section is deleted as "left out". A server
// that built its FAQ from one file loses all of it. Asserts what should happen, so it fails until fixed. Run from the
// module's worktree:   node --experimental-strip-types --test <this file>
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ace11d3f6c9cd53d2";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate, botTs } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

// The rig's ctx.fetch reads nothing back, so a probe module runs the merge on text it is given (as the module's tests do).
const PROBE = `import { defineModule } from "../core/index.ts";
import { mergeFile } from "../helpdesk/importer.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [{ name: "merge", description: "mergeFile", options: [{ name: "text", description: "The file", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    const out = await mergeFile(ctx, core as never, event.guild!, String(event.options.text), "faq.md", event.user);
    await ctx.reply({ content: JSON.stringify(out), ephemeral: true });
  },
});`;

test("a file imported again at the notes cap keeps the notes it made before", { timeout: 60_000 }, async () => {
  const { files, modules } = await assembleTemplate(["helpdesk"]);
  files["lib/probe/index.ts"] = PROBE;
  files["bot.ts"] = botTs([...modules, "probe"]);
  const rig = await TemplateRig.start(files, pool);
  try {
    await rig.command("help");
    await rig.command("faq notes");
    const sections = Array.from({ length: 10 }, (_, i) => `## Topic ${i + 1}\nAnswer number ${i + 1}.`).join("\n\n");
    await rig.command("merge", { text: sections });
    // The rest of the server's 250 notes, added by staff.
    for (let i = 11; i <= 250; i++) rig.exec("insert into helpdesk_notes (guild_id, id, title, body, source, created_at, updated_at) values (?, ?, ?, 'x', 'staff', 0, 0)", IDS.guildA, 1000 + i, `Hand note ${i}`);
    rig.exec("update helpdesk_state set notes = 250 where guild_id = ?", IDS.guildA);
    const run = await rig.command("merge", { text: `## New one\nA new answer.\n\n${sections}` });
    const said = JSON.parse(textOf((run.actions[0] as any).message)).said as string;
    const left = (rig.query("select count(*) as n from helpdesk_notes where source_file = 'faq.md'")[0] as { n: number }).n;
    assert.equal(left, 10, `faq.md's notes left: ${left}. It said: ${said}`);
  } finally { rig.close(); }
});
