// Critic round 1: section 9 changes, made the way camel-builder would from the README, on scratch copies.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a9fec3989ae1c0976";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate, botTs } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, textOf, checkBot } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const ada = { id: IDS.ada, name: "Ada" };
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const inCall = (rig: any) => rig.calls.set(IDS.guildA, { channel: IDS.lounge, speaks: true, since: Date.now() - 60_000 });

async function edited(ids: string[], edits: Array<[string, string, string]>) {
  const { files, modules } = await assembleTemplate(ids);
  for (const [path, from, to] of edits) {
    assert.ok(files[path]?.includes(from), `${path} has: ${from}`);
    files[path] = files[path].replace(from, to);
  }
  files["bot.ts"] = botTs(modules);
  return files;
}
async function report(label: string, files: Record<string, string>) {
  const checked = await checkBot(files, { pool });
  console.log(label, JSON.stringify({ problems: checked.problems, warnings: checked.warnings, chars: checked.commands?.characters }));
  return checked;
}

test("1. a sarcastic pirate parrot, its own hello on join, notes on by default", { timeout: 120_000 }, async () => {
  const files = await edited(["voice"], [
    ["lib/voice/persona.ts", 'name: "Mochi"', 'name: "Captain Squawk"'],
    ["lib/voice/persona.ts", 'names: ["mochi"]', 'names: ["squawk", "captain"]'],
    ["lib/voice/persona.ts", '"a cheerful cat who loves fish, naps and gossip"', '"a sarcastic pirate parrot who has sailed every sea"'],
    ["lib/voice/persona.ts", '"Bright and playful, with a soft purr now and then."', '"Gravelly and squawky, with a pirate drawl."'],
    ["lib/voice/copy.ts", "Say hello to everyone in one short sentence, in character.", "Greet the crew with a pirate ahoy, in one short sentence."],
    ["lib/voice/settings.ts", 'kind: "toggle", label: "Takes notes of calls", default: false', 'kind: "toggle", label: "Takes notes of calls", default: true'],
  ]);
  await report("1 check:", files);
  const rig = await TemplateRig.start(files, pool);
  try {
    console.log("1 manifest wakeWords:", JSON.stringify(rig.version.manifest.wakeWords));
    rig.inVoice.set(IDS.ada, IDS.lounge);
    const j = await rig.command("voice join", {}, { user: ada });
    console.log("1 join:", JSON.stringify(replies(j)), JSON.stringify(j.voice.filter((c: any) => c.method === "prompt").map((c: any) => c.args[0])));
    console.log("1 first speech:", JSON.stringify(replies(await rig.speech("ahoy squawk", { user: ada }))));
  } finally { rig.close(); }
});

test("2. flat command names beside leveling, as the README says (drop group, prefix the generic ones)", { timeout: 120_000 }, async () => {
  const { files: base } = await assembleTemplate(["voice", "leveling"]);
  const commands = base["lib/voice/commands.ts"].replace(/group: GROUP, /g, "")
    .replace('forget: "forget", notes: "notes"', 'forget: "forget-calls", notes: "call-notes"');
  const files = await edited(["voice", "leveling"], []);
  files["lib/voice/commands.ts"] = commands;
  const checked = await report("2 check:", files);
  if (!checked.ok) return;
  const rig = await TemplateRig.start(files, pool);
  try {
    console.log("2 commands:", JSON.stringify(rig.version.manifest.commands.map((c: any) => (c.group ? `${c.group} ${c.name}` : c.name))));
    inCall(rig);
    const s = await rig.speech("hi mochi", { user: ada });
    console.log("2 first speech:", JSON.stringify(replies(s)), s.outcome.ok, s.outcome.error, JSON.stringify(s.logs));
    const ig = await rig.command("ignore-me", {}, { user: ada });
    console.log("2 ignore-me:", JSON.stringify(replies(ig)), JSON.stringify(ig.logs));
  } finally { rig.close(); }
});

test("3. a listen-only note taker", { timeout: 120_000 }, async () => {
  const files = await edited(["voice"], [
    ["lib/voice/config.ts", "export const TALKS: boolean = true;", "export const TALKS: boolean = false;"],
    ["lib/voice/config.ts", "export const AUTO_JOIN: boolean | readonly string[] = true;", "export const AUTO_JOIN: boolean | readonly string[] = false;"],
    ["lib/voice/settings.ts", 'kind: "toggle", label: "Takes notes of calls", default: false', 'kind: "toggle", label: "Takes notes of calls", default: true'],
  ]);
  await report("3 check:", files);
  const rig = await TemplateRig.start(files, pool);
  try {
    const m = rig.version.manifest;
    console.log("3 manifest:", JSON.stringify({ listen: m.listen, speak: m.speak, autoJoin: m.autoJoin, wakeWords: m.wakeWords, agents: Object.keys(m.agents ?? {}) }));
    rig.inVoice.set(IDS.ada, IDS.lounge);
    console.log("3 join:", JSON.stringify(replies(await rig.command("voice join", {}, { user: ada }))));
    console.log("3 first speech:", JSON.stringify(replies(await rig.speech("ok let's start the meeting", { user: ada, addressed: false }))));
  } finally { rig.close(); }
});

test("4. only the Talk to Kai channel, always Indonesian", { timeout: 120_000 }, async () => {
  const files = await edited(["voice"], [
    ["lib/voice/config.ts", "export const AUTO_JOIN: boolean | readonly string[] = true;", `export const AUTO_JOIN: boolean | readonly string[] = ["${IDS.lounge}"];`],
    ["lib/voice/persona.ts", 'language: "",', 'language: "Indonesian",'],
  ]);
  await report("4 check:", files);
  const rig = await TemplateRig.start(files, pool);
  try {
    console.log("4 autoJoin:", JSON.stringify(rig.version.manifest.autoJoin), /Always speak Indonesian/.test(rig.version.manifest.agents.voice.instructions));
    rig.inVoice.set(IDS.ada, IDS.lounge);
    console.log("4 join:", JSON.stringify(replies(await rig.command("voice join", {}, { user: ada }))));
  } finally { rig.close(); }
});
