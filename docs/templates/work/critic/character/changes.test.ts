// Section 9 changes made the way camel-builder would, on a scratch copy of the assembled bot.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-aa745ef6f24026dc7";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, checkBot } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const edit = (files: Record<string, string>, path: string, from: string | RegExp, to: string) => {
  const before = files[path]!;
  const after = before.replace(from, to);
  assert.notEqual(after, before, `${path}: ${from}`);
  files[path] = after;
};

test("1. a grumpy wizard; 2. longer replies; 3. only in its chat channels", { timeout: 180_000 }, async () => {
  const { files } = await assembleTemplate(["character"]);
  // 1. persona.ts only.
  const p = "lib/character/persona.ts";
  edit(files, p, `name: "Mochi"`, `name: "Thornwick"`);
  edit(files, p, `names: ["mochi"]`, `names: ["thornwick", "wizard"]`);
  edit(files, p, /oneLine: "[^"]*"/, `oneLine: "a grumpy old wizard who lives in the tower and hates being disturbed"`);
  edit(files, p, /personality: \[[\s\S]*?\],\n  backstory/, `personality: ["Grumpy, dry and secretly kind.", "Complains about everything, then helps anyway."],\n  backstory`);
  edit(files, p, /backstory: "[^"]*"/, `backstory: "You have lived in the tower for four hundred years."`);
  edit(files, p, /likes: \[[^\]]*\]/, `likes: ["old books", "silence", "tea"]`);
  edit(files, p, /dislikes: \[[^\]]*\]/, `dislikes: ["noise", "apprentices"]`);
  edit(files, p, /examples: \[[\s\S]*?\n  \],/, `examples: [
    { someone: "thornwick hi", character: "Hmph. Another visitor. What is it this time?" },
    { someone: "can you help me with my homework", character: "Homework. In my day we had scrolls. Fine. Show me." },
    { someone: "I'm sad today", character: "Sit. There's tea. You don't have to talk, but I'll listen." },
  ],`);
  edit(files, p, `emoji: "😸"`, `emoji: "🧙"`);
  edit(files, p, /appearance: "[^"]*"/, `appearance: "a tall old wizard with a long grey beard and a crooked blue hat, ink-wash style"`);
  edit(files, p, /spoken: "[^"]*"/, `spoken: "You talk slowly, with a gravelly grumble."`);
  // 2. Reply style: longer, more descriptive replies (the README has no row for it; persona speech is the obvious place).
  edit(files, p, /speech: \[[\s\S]*?\],\n  \/\*\*/, `speech: ["Long, descriptive replies: a full paragraph, with old-fashioned words."],\n  /**`);
  // 3. Only in its chat channels (no row in the README; listen.ts's quiet-channel line is the obvious place).
  edit(files, "lib/character/listen.ts",
    "if (guild && settings.quietChannels.includes(event.channel)) return;",
    "if (guild && (settings.quietChannels.includes(event.channel) || (settings.chatChannels.length > 0 && !settings.chatChannels.includes(event.channel)))) return;");

  const checked = await checkBot(files, { pool });
  console.log(JSON.stringify({ problems: checked.problems, warnings: checked.warnings, typecheckMs: checked.typecheckMs }));
  const rig = await TemplateRig.start(files, pool);
  try {
    rig.decide = async (request: any) => ({ answers: Object.fromEntries(Object.keys(request.questions ?? {}).map(id => [id, { type: "noul", noul: id === "to_it" ? 0.9 : 0.01 }])) });
    const named = await rig.message("hey wizard, what do you think", { user: { id: IDS.bo, name: "Alex" }, channel: IDS.general });
    console.log("named, no chat channels:", named.agentSends.length);
    const instructions: string = rig.version.manifest.agents.character.instructions;
    console.log("instructions has 1-3 sentences rule:", /usually one to three sentences/.test(instructions), "and long replies:", /Long, descriptive replies/.test(instructions));
    rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ chatChannels: [IDS.levels] }));
    const elsewhere = await rig.message("thornwick, hi", { user: { id: IDS.bo, name: "Alex" }, channel: IDS.general, mentionsBot: true });
    const inChat = await rig.message("anyone here", { user: { id: IDS.bo, name: "Alex" }, channel: IDS.levels });
    console.log("restricted: elsewhere sends", elsewhere.agentSends.length, "in chat sends", inChat.agentSends.length);
  } finally { rig.close(); }
});
