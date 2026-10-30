// Round 2: section 9 changes the README's way, on a scratch copy of the assembled bot; and a persona release mid-conversation.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-aa745ef6f24026dc7";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, checkBot, textOf } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const edit = (files: Record<string, string>, path: string, from: string | RegExp, to: string) => {
  const before = files[path]!;
  const after = before.replace(from, to);
  assert.notEqual(after, before, `${path}: ${from}`);
  files[path] = after;
};
const alex = { id: IDS.bo, name: "Alex" };

test("README rows: a grumpy wizard (+ a release mid-conversation), longer replies, Spanish only, only when @mentioned, only its channel", { timeout: 240_000 }, async () => {
  const { files } = await assembleTemplate(["character"]);
  const original = { ...files };
  const p = "lib/character/persona.ts", c = "lib/character/config.ts";
  edit(files, p, `name: "Mochi"`, `name: "Thornwick"`);
  edit(files, p, `names: ["mochi"]`, `names: ["thornwick"]`);
  edit(files, p, /oneLine: "[^"]*"/, `oneLine: "a grumpy old wizard who lives in the tower and hates being disturbed"`);
  edit(files, p, `emoji: "😸"`, `emoji: "🧙"`);
  edit(files, p, /length: "[^"]*"/, `length: "A full paragraph, like an old storyteller."`);
  edit(files, p, `language: ""`, `language: "Spanish"`);
  edit(files, c, "NAME_ANYWHERE: boolean = true", "NAME_ANYWHERE: boolean = false");
  edit(files, c, "FOLLOW_UPS: boolean = true", "FOLLOW_UPS: boolean = false");
  edit(files, c, `JOIN_IN_DEFAULT = "rarely"`, `JOIN_IN_DEFAULT = "off"`);
  edit(files, c, "ONLY_CHAT_CHANNELS: boolean = false", "ONLY_CHAT_CHANNELS: boolean = true");
  const checked = await checkBot(files, { pool });
  console.log(JSON.stringify({ problems: checked.problems, warnings: checked.warnings, typecheckMs: checked.typecheckMs }));

  // A release mid-conversation: Mochi first, then Thornwick.
  const rig = await TemplateRig.start(original, pool);
  try {
    rig.decide = async (request: any) => ({ answers: Object.fromEntries(Object.keys(request.questions ?? {}).map(id => [id, { type: "noul", noul: 0.01 }])) });
    await rig.message("mochi, hi", { user: alex, channel: IDS.general, mentionsBot: true });
    await rig.agent({ text: "hi alex" });
    await rig.update(files);
    const after = await rig.message("thornwick, hello", { user: alex, channel: IDS.general, mentionsBot: true });
    console.log("after release:", JSON.stringify({ sends: after.agentSends.length, logs: after.logs.filter((l: string) => /over/.test(l)) }));
    const instructions: string = rig.version.manifest.agents.character.instructions;
    console.log("instructions:", /full paragraph, like an old storyteller/.test(instructions), /Always speak Spanish/.test(instructions), instructions.length);
    await rig.agent({ text: "hmph" });
    const named = await rig.message("what does thornwick think", { user: alex, channel: IDS.general });
    console.log("name anywhere off:", named.agentSends.length, named.actions.length);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ chatChannels: [IDS.levels] }));
    const elsewhere = await rig.message("thornwick, hi", { user: alex, channel: IDS.general, mentionsBot: true });
    const inChat = await rig.message("anyone here", { user: alex, channel: IDS.levels });
    console.log("only its channel: elsewhere", elsewhere.agentSends.length, "in chat", inChat.agentSends.length);
    const intro = await rig.command("chat intro", {}, { channel: IDS.levels });
    console.log("intro:", intro.actions.filter((a: any) => a.type === "send").map((a: any) => textOf(a.message)));
  } finally { rig.close(); }
});
