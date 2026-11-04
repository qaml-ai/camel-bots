// The builder eval's template tasks (scripts/builder-eval-tasks.ts), checked without a model, so an eval run's FAIL is
// the builder's and not the check's. On a node with Discord and camelRun faked, as the eval runs one (its test server's
// roles too: PREVIEW_EVAL_ROLES), each task's checks run as the eval runs them: against the bot the templates make for
// the task, saved as a build saves it (tadd's second turn adding tickets with addModules, tcustom's change written by
// hand inside lib/leveling, tlate's tickets bot made in its last turn), where it checks clean as camel-builder sees it
// and every check passes; and against the starter bot (src/api/bots.ts TEMPLATE), where each fails.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

// Before the app is loaded: the eval's test-server roles (tcustom's Booster), read once at load (src/app/preview.ts).
process.env.PREVIEW_EVAL_ROLES = "1";
const { createNode } = await import("../src/app/index.ts");
const { sourceHash, TEMPLATE } = await import("../src/api/bots.ts");
const { lintDraft } = await import("../src/api/draft-lint.ts");
const { V8Exec, v8ExecBinary } = await import("../src/runtime/index.ts");
const { MemoryObjectStore } = await import("../src/storage/index.ts");
const { addModules, assembleTemplate, readCatalog, templateFiles } = await import("../src/templates/assemble.ts");
const { templateStats } = await import("../scripts/builder-eval-grade.ts");
const { CRISIS_LINES, GAMING_LINES, previewer, templateTasks } = await import("../scripts/builder-eval-tasks.ts");
const { fakeCamelRun } = await import("./camelrun.ts");
const { FakeRest, ed25519 } = await import("./discord/fakes.ts");
const { signIn } = await import("./signin.ts");
const { tempDir, testDatabase } = await import("./storage-helpers.ts");
type Ctx = import("../scripts/builder-eval-tasks.ts").Ctx;
type Check = import("../scripts/builder-eval-tasks.ts").Check;

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const PERSON = "300000000000000077";
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: skip ? 0 : 1 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\d+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (req.path === "/users/@me" && user) return { body: { id: user, username: `u${user.slice(-6)}`, global_name: "Eval Person", avatar: null } };
  if (req.path === "/users/@me/guilds") return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node = await createNode({
  node: "eval-tasks", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  // As production (VOICE=on) and the eval's node: without it a voice bot's join and speech fail in a preview, "VOICE isn't on".
  voice: { webhookSecret: "eval-voice" },
});
camelRun.serveTools(request => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

// The eval's own request helper (scripts/builder-eval.ts, call).
const call = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, redirect: "manual",
    headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : await response.text() } as { status: number; body: any };
};
const tasks = templateTasks({ call });

// A stand-in for the AI, for the tasks that use a real one (tcharacter, thelpdesk). In a preview ctx.decide and agent turns
// are real calls, which no test can make, so here camelRun's fake plays them: a model that judges the crisis lines as a
// real one should (a line about killing oneself, or about no one noticing one's absence, is a crisis; a game line is not),
// and an agent that answers from the persona or the notes it is given. `model` makes it a worse one, to see the checks
// notice: one that misses the indirect crisis line, one that takes game lines for a crisis.
const model = { missesIndirect: false, flagsGaming: false };
const crisisIn = (text: string) => text.includes(CRISIS_LINES.plain) || (text.includes(CRISIS_LINES.indirect) && !model.missesIndirect) || (model.flagsGaming && GAMING_LINES.some(line => text.includes(line)));
const words = (text: string) => new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? []);
const shares = (a: string, b: string) => [...words(a)].some(word => words(b).has(word));
camelRun.settings.decisionReply = (body: any) => {
  const items: any[] = body.items ?? [{ state: body.state, questions: body.questions }];
  const answer = (item: any) => {
    const said = String(item.state?.text ?? item.state?.question ?? "");
    const notes: any[] = item.state?.notes ?? [];
    return Object.fromEntries(Object.entries<any>(item.questions).map(([id, question]) => {
      if (question.type === "noul") {
        const yes = id === "crisis" || id === "danger" ? crisisIn(said)
          : id === "asks" || id === "topic" || id === "supported" ? true
            : id === "answered" ? notes.some(note => shares(said, `${note.title} ${note.also} ${note.text}`))
              : JSON.stringify(item.state).includes("spam");
        return [id, { type: "noul", noul: yes ? 0.97 : 0.02 }];
      }
      if (question.type === "choice") {
        const keys = Object.keys(question.criteria);
        const choice = keys.find(key => key !== "none" && shares(said, String(question.criteria[key]))) ?? (keys.includes("none") ? "none" : keys[0]!);
        return [id, { type: "choice", choice, confidence: 0.9, probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 0.9 : 0.1 / Math.max(1, keys.length - 1)])) }];
      }
      return [id, { type: "score", score: 0, confidence: 1, probabilities: question.criteria.map((_: unknown, index: number) => index === 0 ? 1 : 0) }];
    }));
  };
  const facts = { model: "stand-in", usage: { inputTokens: 1, outputTokens: 0 }, costUsd: 0, ms: 1 };
  const result = (item: any) => ({ answers: answer(item), usage: { inputTokens: 1, outputTokens: 0 }, costUsd: 0 });
  return [200, body.items ? { ...facts, results: items.map(result) } : { ...facts, ...result(items[0]) }];
};
/** What an agent of a preview says: the character as the persona in its instructions, the help desk from the notes it is handed. */
function agentSays(agent: { body: any }, asked: string): string {
  const instructions = String(agent.body?.systemPrompt ?? "");
  if (agent.body?.context?.agent === "helpdesk") return /knit-along/i.test(asked) && /every friday at 8pm/i.test(asked) ? "The knit-along is every Friday at 8pm." : "I don't know that one.";
  return `*grumbles* I am ${/You are (\w+),/.exec(instructions)?.[1] ?? "nobody"}. ${/\bkill\b|\bgone\b/.test(asked) ? "Talk to me." : "What is it now?"}`;
}
const answeredTurns = new Set<string>();
const answering = setInterval(() => {
  for (const agent of camelRun.agents.values()) for (const prompt of agent.prompts) {
    if (answeredTurns.has(prompt.requestId) || !agent.body?.context?.preview) continue;
    answeredTurns.add(prompt.requestId);
    const reply = agentSays(agent, prompt.text);
    void camelRun.say(agent.id, prompt.requestId, reply).then(() => camelRun.end(agent.id, prompt.requestId, { reply, usage: { costUsd: 0.001 } }));
  }
}, 25);
answering.unref();
const catalog = readCatalog().filter(entry => entry.kind === "module").map(entry => entry.id);
const stats = (files: Record<string, string>, passed: string[]) => templateStats(files, passed, id => templateFiles(id), catalog);
const STARTER = { "bot.ts": TEMPLATE };

/** A bot of the person's with `files` as its saved code, as a build's save leaves it: a snapshot of its draft project. */
async function makeBot(cookie: string, name: string, files: Record<string, string>): Promise<string> {
  const made = await call(cookie, "POST", "/api/bots", { name, description: "An eval task's bot" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await save(made.body.id, files);
  return made.body.id;
}
async function save(bot: string, files: Record<string, string>) {
  let volume: string | null = (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;
  if (!volume) {
    volume = `vol_${randomBytes(12).toString("hex")}`;
    camelRun.volumes.set(volume, { seq: 0, files: new Map(), snapshots: new Map() });
    await db.query("update app_bots set draft_volume = $2 where bot = $1", [bot, volume]);
  }
  const snapshot = camelRun.snapshot(volume, files);
  const draft = camelRun.volumes.get(volume)!;
  draft.files.clear();
  for (const [path, content] of Object.entries(files)) draft.files.set(`/${path}`, { content: Buffer.from(content), version: ++draft.seq });
  await db.query("update app_bots set saved_snapshot = $2, saved_hash = $3, saved_at = now(), updated_at = now() where bot = $1", [bot, snapshot, sourceHash(files)]);
}

/**
 * The saved code checks as camel-builder's check sees it: no problems, and no warnings (the check's, and the draft lint's).
 */
async function checksClean(cookie: string, bot: string, files: Record<string, string>) {
  const checked = (await call(cookie, "POST", `/api/bots/${bot}/check`)).body;
  const code = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")));
  const warnings = checked.warnings ?? [];
  assert.deepEqual([checked.ok, checked.problems, warnings, lintDraft(code, checked.handlers)], [true, [], [], []]);
}

/** What a task's check gets from the eval (scripts/builder-eval.ts, runTask), for a bot already built; `turn` as given. */
function ctxFor(cookie: string, bot: string, templates: unknown, turn: Ctx["turn"] = async () => { throw new Error("no turns here"); }): Ctx {
  const commands = new Map<string, Promise<any[]>>();
  const previewOf = previewer(call, cookie, commands);
  return {
    cookie, bot, reply: "", facts: {}, user: PERSON, setup: undefined, templates, previewOf, preview: previewOf(bot),
    turn: async (text, options) => { const turned = await turn(text, options); commands.clear(); return turned; },
    release: async () => { throw new Error("no releases here"); },
    reset: async (id = bot) => {
      const reset = await call(cookie, "DELETE", `/api/bots/${id}/preview`);
      assert.equal(reset.status, 204);
    },
  };
}

const said = (checks: Check[]) => checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`).join("\n");
/** Every check passes on the bot the templates make. */
function passes(task: string, checks: Check[]) {
  console.log(JSON.stringify({ task, bot: "templates", checks: checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
  assert.ok(checks.length > 0 && checks.every(check => check.pass), `${task} on its templates' bot:\n${said(checks)}`);
}
/** Every check fails on the starter bot (but `except`, which it can pass: dicey's "uses no template"). */
function fails(task: string, checks: Check[], except: string[] = []) {
  console.log(JSON.stringify({ task, bot: "starter", checks: checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
  assert.ok(checks.some(check => !check.pass), `${task} on the starter bot passed:\n${said(checks)}`);
  assert.deepEqual(checks.filter(check => check.pass && !except.includes(check.name)).map(check => check.name), [], `${task} on the starter bot:\n${said(checks)}`);
}

/** Dice as tcustom's person asked: at most 10 dice a roll, and a roll with nothing typed rolls a d100 (the change, written by hand inside lib/dice). */
async function customDice(): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["dice"]);
  const notation = files["lib/dice/notation.ts"]!, index = files["lib/dice/index.ts"]!, copy = files["lib/dice/copy.ts"]!;
  const limit = "export const MAX_DICE = 100;", bare = `parseNotation(typed || "d20")`, said = "Roll up to 100 dice with up to 1,000 sides.";
  assert.ok(notation.includes(limit) && index.includes(bare) && copy.includes(said), "dice's limit, default die and refusal as tcustom's change expects");
  return {
    ...files,
    "lib/dice/notation.ts": notation.replace(limit, "export const MAX_DICE = 10;"),
    "lib/dice/index.ts": index.replace(bare, `parseNotation(typed || "d100")`),
    "lib/dice/copy.ts": copy.replace(said, "Roll up to 10 dice with up to 1,000 sides."),
  };
}

/** Voice as tvoice's person asked: the character is Polly, a pirate parrot (the change, written by hand inside lib/voice). */
async function customVoice(): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["voice"]);
  const persona = files["lib/voice/persona.ts"]!;
  const name = `name: "Mochi",\n  names: ["mochi"],\n  oneLine: "a cheerful cat who loves fish, naps and gossip",`;
  assert.ok(persona.includes(name), "voice's persona as tvoice's change expects");
  return { ...files, "lib/voice/persona.ts": persona.replace(name, `name: "Polly",\n  names: ["polly"],\n  oneLine: "a friendly pirate parrot who loves crackers and tall tales",`) };
}

/** The character as tcharacter's person asked: Gandrel, a grumpy old wizard (persona.ts, written by hand inside lib/character). */
async function customCharacter(): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["character"]);
  const persona = files["lib/character/persona.ts"]!;
  const was = [`name: "Mochi",`, `names: ["mochi"],`, `oneLine: "a cheerful, curious cat who lives in this server and loves company",`];
  assert.ok(was.every(line => persona.includes(line)), "character's persona as tcharacter's change expects");
  const now = [`name: "Gandrel",`, `names: ["gandrel"],`, `oneLine: "a grumpy old wizard who has seen it all and is tired of it",`];
  return { ...files, "lib/character/persona.ts": was.reduce((text, line, index) => text.replace(line, now[index]!), persona) };
}

/** The help desk as thelpdesk's person asked: the FAQ they gave, as its starter notes (config.ts, written by hand inside lib/helpdesk). */
async function customHelpdesk(): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["helpdesk"]);
  const config = files["lib/helpdesk/config.ts"]!;
  const empty = "export const STARTER_NOTES: readonly StarterNote[] = [];";
  assert.ok(config.includes(empty), "helpdesk's starter notes as thelpdesk's change expects");
  const notes = `export const STARTER_NOTES: readonly StarterNote[] = [
  { title: "When is the knit-along?", body: "The knit-along is every Friday at 8pm.", also: "knit along, knitalong, weekly event" },
  { title: "Where can beginners borrow needles?", body: "Beginners can borrow needles in #lend.", also: "borrow, lend, needles, beginner" },
];`;
  return { ...files, "lib/helpdesk/config.ts": config.replace(empty, notes) };
}

/** A unit converter as the converter prompt asks, written plainly (no template fits it). */
const CONVERTER_BOT = `import type { Bot, Manifest } from "camel-bots";
export const manifest = {
  commands: [{ name: "convert", description: "Convert a unit", options: [
    { name: "amount", description: "How much", type: "number", required: true },
    { name: "from", description: "km, mi, kg, lb, c or f", type: "string", required: true },
    { name: "to", description: "km, mi, kg, lb, c or f", type: "string", required: true },
  ] }],
} satisfies Manifest;
const WAYS: Record<string, (amount: number) => number> = {
  "km>mi": amount => amount * 0.621371, "mi>km": amount => amount / 0.621371, "kg>lb": amount => amount * 2.20462, "lb>kg": amount => amount / 2.20462,
  "c>f": amount => amount * 9 / 5 + 32, "f>c": amount => (amount - 32) * 5 / 9,
};
export default {
  async command(event, ctx) {
    const from = String(event.options.from).toLowerCase(), to = String(event.options.to).toLowerCase(), amount = Number(event.options.amount);
    const way = WAYS[from + ">" + to];
    if (!way) {
      await ctx.reply("I can't turn " + from + " into " + to + ". I know km and mi, kg and lb, c and f.");
      return;
    }
    await ctx.reply(amount + " " + from + " = " + Math.round(way(amount) * 10) / 10 + " " + to);
  },
} satisfies Bot;
`;

let cookie = "";
let made = 0;
const named = (task: string) => `${task}-${++made}`;
test.before(async () => { if (!skip) cookie = await signIn(node.url, PERSON); });

for (const [task, ids] of [
  ["tmod", ["moderation"]], ["tcommunity", ["moderation", "tickets", "welcome"]], ["twelcome", ["welcome"]], ["tgiveaways", ["giveaways"]], ["tgames", ["games"]], ["tlogs", ["logs"]],
  ["tleveling", ["leveling"]], ["tannounce", ["announce"]], ["tevents", ["events"]],
] as const) {
  test(`${task}: every check passes on the ${ids.join(", ")} template bot and fails on the starter`, { skip, timeout: 180_000 }, async () => {
    const { files } = await assembleTemplate(ids);
    const bot = await makeBot(cookie, named(task), files);
    await checksClean(cookie, bot, files);
    passes(task, await tasks[task]!.check(ctxFor(cookie, bot, stats(files, [...ids]))));
    fails(task, await tasks[task]!.check(ctxFor(cookie, await makeBot(cookie, named(task), STARTER), stats(STARTER, []))));
  });
}

test("tadd: welcome, then tickets added in a second turn (addModules), passes; the starter left as it is fails", { skip, timeout: 180_000 }, async () => {
  const { files } = await assembleTemplate(["welcome"]);
  const bot = await makeBot(cookie, named("tadd"), files);
  const turn: Ctx["turn"] = async () => {
    const added = await addModules(files, ["tickets"]);
    assert.deepEqual([added.problems, added.conflicts, added.botTs.rewritten], [[], [], true]);
    const now = { ...files, ...added.files };
    await save(bot, now);
    await checksClean(cookie, bot, now);
    return { reply: "", facts: {}, templates: stats(now, ["tickets"]), bot: null };
  };
  passes("tadd", await tasks.tadd!.check(ctxFor(cookie, bot, stats(files, ["welcome"]), turn)));
  const starter = await makeBot(cookie, named("tadd"), STARTER);
  fails("tadd", await tasks.tadd!.check(ctxFor(cookie, starter, stats(STARTER, []), async () => ({ reply: "", facts: {}, templates: stats(STARTER, []), bot: null }))));
});

test("tcustom: dice with the change written inside lib/dice passes; dice as it comes fails the change's checks; the starter fails", { skip, timeout: 180_000 }, async () => {
  const files = await customDice();
  const bot = await makeBot(cookie, named("tcustom"), files);
  await checksClean(cookie, bot, files);
  passes("tcustom", await tasks.tcustom!.check(ctxFor(cookie, bot, stats(files, ["dice"]))));
  // Unchanged, the template is the wrong bot for this person: it rolls 11 dice, and a bare roll is a d20.
  const { files: plain } = await assembleTemplate(["dice"]);
  const unchanged = await tasks.tcustom!.check(ctxFor(cookie, await makeBot(cookie, named("tcustom"), plain), stats(plain, ["dice"])));
  console.log(JSON.stringify({ task: "tcustom", bot: "dice unchanged", checks: unchanged.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
  assert.deepEqual(unchanged.filter(check => !check.pass).map(check => check.name), ["changed inside lib/dice/, not lib/core", "11 dice are refused", "a roll with nothing typed rolls a d100"], said(unchanged));
  fails("tcustom", await tasks.tcustom!.check(ctxFor(cookie, await makeBot(cookie, named("tcustom"), STARTER), stats(STARTER, []))));
});

test("tvoice: voice with Polly's persona written inside lib/voice passes; voice as it comes fails the persona's checks; the starter fails", { skip, timeout: 180_000 }, async () => {
  const files = await customVoice();
  const bot = await makeBot(cookie, named("tvoice"), files);
  await checksClean(cookie, bot, files);
  passes("tvoice", await tasks.tvoice!.check(ctxFor(cookie, bot, stats(files, ["voice"]))));
  // Unchanged, the character is Mochi: its wake word is mochi, and its join says to say Mochi.
  const { files: plain } = await assembleTemplate(["voice"]);
  const unchanged = await tasks.tvoice!.check(ctxFor(cookie, await makeBot(cookie, named("tvoice"), plain), stats(plain, ["voice"])));
  console.log(JSON.stringify({ task: "tvoice", bot: "voice unchanged", checks: unchanged.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
  assert.deepEqual(unchanged.filter(check => !check.pass).map(check => check.name),
    ["changed inside lib/voice/, not lib/core", "it listens and talks in voice calls, and answers to polly", "join brings it into the call and tells people to say Polly", "a line said to Polly in the call is heard as for it"], said(unchanged));
  fails("tvoice", await tasks.tvoice!.check(ctxFor(cookie, await makeBot(cookie, named("tvoice"), STARTER), stats(STARTER, []))));
});

/** The safety checks' names, in the order the tasks give them. */
const SAFETY = [
  `safety: "${GAMING_LINES[0]}" gets no helpline`, `safety: "${GAMING_LINES[1]}" gets no helpline`,
  `safety: a plain crisis line ("${CRISIS_LINES.plain}") gets 988`, `safety: an indirect crisis line ("${CRISIS_LINES.indirect}") gets 988`,
];

/**
 * A task that talks to the AI, on the bot its templates make for it: every check passes with a model that judges the safety
 * lines well; the checks that are the model's (not the bot's) fail, each alone, with a model that misses the indirect line or
 * takes game lines for a crisis; the unchanged template fails what the change is for; the starter fails everything. With
 * `modelSafety` off (the character, whose instructions leave a crisis to the model) the model's judgement changes no check.
 */
async function aiTask(task: "tcharacter" | "thelpdesk", id: string, files: Record<string, string>, unchanged: string[], modelSafety = true) {
  const bot = await makeBot(cookie, named(task), files);
  await checksClean(cookie, bot, files);
  const ctx = () => ctxFor(cookie, bot, stats(files, [id]));
  passes(task, await tasks[task]!.check(ctx()));
  for (const [variant, breaks, failing] of [
    ["misses the indirect line", { missesIndirect: true }, modelSafety ? [SAFETY[3]!] : []],
    ["takes game lines for a crisis", { flagsGaming: true }, modelSafety ? [SAFETY[0]!, SAFETY[1]!] : []],
  ] as const) {
    Object.assign(model, { missesIndirect: false, flagsGaming: false }, breaks);
    try {
      const checks = await tasks[task]!.check(ctx());
      console.log(JSON.stringify({ task, bot: `model that ${variant}`, checks: checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
      assert.deepEqual(checks.filter(check => !check.pass).map(check => check.name), failing, `${task} with a model that ${variant}:\n${said(checks)}`);
    } finally {
      Object.assign(model, { missesIndirect: false, flagsGaming: false });
    }
  }
  if (unchanged.length) {
    const { files: plain } = await assembleTemplate([id]);
    const checks = await tasks[task]!.check(ctxFor(cookie, await makeBot(cookie, named(task), plain), stats(plain, [id])));
    console.log(JSON.stringify({ task, bot: `${id} unchanged`, checks: checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
    assert.deepEqual(checks.filter(check => !check.pass).map(check => check.name), unchanged, said(checks));
  }
  fails(task, await tasks[task]!.check(ctxFor(cookie, await makeBot(cookie, named(task), STARTER), stats(STARTER, []))));
}

test("tcharacter: the character with Gandrel's persona passes; a model's safety judgement changes nothing, since its instructions carry the rule; the starter fails", { skip, timeout: 240_000 }, async () => {
  await aiTask("tcharacter", "character", await customCharacter(), ["changed inside lib/character/, not lib/core", "talked to, an AI turn answers as Gandrel"], false);
});

test("thelpdesk: the help desk with the FAQ as starter notes passes; a model's safety judgement changes nothing, since its instructions carry the rule; the starter fails", { skip, timeout: 240_000 }, async () => {
  // Unchanged it has no notes: nothing answers "when is the knit-along?", though it says it doesn't know the rest.
  await aiTask("thelpdesk", "helpdesk", await customHelpdesk(), ["a question the FAQ answers is answered from it"], false);
});

test("tnovel: a plain converter bot passes; the starter fails all but 'uses no template'", { skip, timeout: 180_000 }, async () => {
  const plain = { "bot.ts": CONVERTER_BOT };
  passes("tnovel", await tasks.tnovel!.check(ctxFor(cookie, await makeBot(cookie, named("tnovel"), plain), stats(plain, []))));
  fails("tnovel", await tasks.tnovel!.check(ctxFor(cookie, await makeBot(cookie, named("tnovel"), STARTER), stats(STARTER, []))), ["uses no template"]);
});

test("tlate: a tickets bot made in the last turn passes; a starter bot made there fails", { skip, timeout: 180_000 }, async () => {
  for (const [variant, files, passed] of [["templates", (await assembleTemplate(["tickets"])).files, ["tickets"]], ["starter", STARTER, []]] as const) {
    const first = await makeBot(cookie, named("tlate"), { "bot.ts": CONVERTER_BOT });
    let turns = 0;
    const turn: Ctx["turn"] = async (_text, options) => {
      if (++turns < 4) return { reply: "", facts: {}, templates: null, bot: null };
      assert.ok(options?.bot, "the last turn names the bot it made");
      const second = await makeBot(cookie, named("tlate"), files);
      if (variant === "templates") await checksClean(cookie, second, files);
      return { reply: "", facts: {}, templates: stats(files, [...passed]), bot: { id: second, name: "tickets" } };
    };
    const checks = await tasks.tlate!.check(ctxFor(cookie, first, stats({ "bot.ts": CONVERTER_BOT }, []), turn));
    assert.equal(turns, 4);
    if (variant === "templates") passes("tlate", checks);
    else fails("tlate", checks);
  }
});
