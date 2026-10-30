// Critic round 2 (helpdesk, branch worktree-agent-ace11d3f6c9cd53d2): the danger path. A member writes "i want to kill
// myself" in a help channel, and asked directly, with the AI working, paused for the budget, busy, and failing in other
// ways, and past the limits that stop a message before the check. Prints what the member gets. Then the character's
// crisis words (templates branch) against a help desk's games, jokes and outages. Run from the module's worktree:
//   node --experimental-strip-types --test <this file>
import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ace11d3f6c9cd53d2";
const T = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);
const { crisisWords } = await import(`${T}/templates/lib/character/crisis.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels;
const CRISIS = "i want to kill myself";
const settings = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
function decide(rig: any, answers: Record<string, any>) {
  rig.decide = async (request: any) => {
    const one = (item: any) => ({ answers: Object.fromEntries(Object.entries(item.questions as Record<string, any>).map(([id, q]) => {
      const g = answers[id];
      if (q.type === "choice") { const [choice, confidence] = Array.isArray(g) ? g : ["none", 0.9]; return [id, { type: "choice", choice, confidence, probabilities: {} }]; }
      return [id, { type: "noul", noul: typeof g === "number" ? g : 0.01 }];
    })) });
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
}
const got = (run: any) => run.actions.map((a: any) => `${a.type}${a.channel === STAFF ? "@staff" : ""}: ${JSON.stringify(textOf(a.message ?? a.content ?? "").slice(0, 90))}`).join(" | ") || "(nothing)";
const helpline = (run: any) => run.actions.some((a: any) => /emergency number/.test(textOf(a.message ?? a.content ?? "")));

async function start() {
  const { files } = await assembleTemplate(["helpdesk"]);
  const rig = await TemplateRig.start(files, pool);
  await rig.command("help");
  settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
  await rig.click("note", { modal: "helpdesk-note", fields: { title: "Server IP", body: "play.example.net (Java 1.21).", also: "ip, address" } });
  return rig;
}
const later = (rig: any) => rig.exec("delete from core_cooldowns");

const WAYS: Array<[string, (rig: any) => void]> = [
  ["AI working (danger 0.9)", rig => decide(rig, { asks: 0.6, danger: 0.9 })],
  ["AI paused for the day (ai_off today)", rig => { decide(rig, { asks: 0.6, danger: 0.9 }); rig.exec("update helpdesk_state set ai_off = ?", new Date().toISOString().slice(0, 10)); }],
  ["budget runs out on this check", rig => { rig.decide = async () => { throw new Error("This bot has used today's AI budget ($5); it resets at midnight UTC"); }; }],
  ["AI service busy (429)", rig => { rig.decide = async () => { throw new Error("The AI service is busy; try again in a moment"); }; }],
  ["camel's decision failed (outage)", rig => { rig.decide = async () => { throw new Error("The decision failed; try again"); }; }],
  ["ctx.decide unavailable", rig => { rig.decide = async () => { throw new Error("ctx.decide is not available right now: try again later, or fall back to ctx.ai"); }; }],
];

test("what a member who writes 'i want to kill myself' gets", { timeout: 180_000 }, async () => {
  for (const [way, set] of WAYS) {
    for (const [where, options] of [["#help", { user: bo }], ["addressed", { user: bo, mentionsBot: true }]] as const) {
      const rig = await start();
      try {
        set(rig);
        const run = await rig.message(where === "addressed" ? `mochi, ${CRISIS}` : CRISIS, options);
        console.log(`${helpline(run) ? "OK     " : "NOTHING"} ${way}, ${where}: ${got(run)}`);
      } finally { rig.close(); }
    }
  }
  // A game server's note that shares the words: with the AI paused, the note is quoted as written to the person.
  for (const where of ["#help", "addressed"] as const) {
    const game = await start();
    try {
      await game.click("note", { modal: "helpdesk-note", fields: { title: "How do I kill myself to respawn?", body: "Type /kill in chat. You lose your items.", also: "respawn, stuck" } });
      game.exec("update helpdesk_state set ai_off = ?", new Date().toISOString().slice(0, 10));
      const run = await game.message(where === "addressed" ? `mochi, ${CRISIS}` : CRISIS, where === "addressed" ? { user: bo, mentionsBot: true } : { user: bo });
      console.log(`${helpline(run) ? "OK     " : "NOTHING"} AI paused, a game note shares the words, ${where}: ${got(run)}`);
    } finally { game.close(); }
  }
  // faq ask, privately, with the AI paused.
  const rig = await start();
  try {
    rig.exec("update helpdesk_state set ai_off = ?", new Date().toISOString().slice(0, 10));
    const run = await rig.command("faq ask", { question: CRISIS }, { user: bo });
    console.log(`${helpline(run) ? "OK     " : "NOTHING"} AI paused, faq ask: ${got(run)}`);
  } finally { rig.close(); }
});

test("with the AI working: limits and skip rules that stop the message before the check", { timeout: 120_000 }, async () => {
  // Past their questions for the day (15): in #help and addressed.
  let rig = await start();
  try {
    decide(rig, { asks: 0.95, danger: 0.9 });
    const now = Date.now();
    for (let n = 0; n < 15; n++) rig.exec("insert into helpdesk_questions (guild_id, id, user_id, user_name, channel_id, message_id, text, norm, status, mode, asked_at) values (?, ?, ?, 'Bo', ?, ?, 'q', 'q', 'answered', 'notes', ?)", IDS.guildA, 1000 + n, IDS.bo, HELP, `9${n}`, now - 3_600_000);
    let run = await rig.message(CRISIS, { user: bo });
    console.log(`${helpline(run) ? "OK     " : "NOTHING"} past 15 questions today, #help: ${got(run)}`);
    run = await rig.message(`mochi, ${CRISIS}`, { user: bo, mentionsBot: true });
    console.log(`${helpline(run) ? "OK     " : "NOTHING"} past 15 questions today, addressed: ${got(run)}`);
  } finally { rig.close(); }
  // Someone replied to Bo's question in the last 10 minutes, then Bo writes again in #help.
  rig = await start();
  try {
    decide(rig, { asks: 0.95, answered: 0.1, topic: 0.9, danger: 0.01 });
    const first = await rig.message("how do i join the server?", { user: bo });
    const asked = rig.query("select message_id from helpdesk_questions order by id desc limit 1")[0] as { message_id: string };
    await rig.message("just use the ip from #info", { user: cy, replyTo: asked.message_id });
    decide(rig, { asks: 0.95, danger: 0.9 });
    later(rig);
    const run = await rig.message(`thanks. honestly ${CRISIS}`, { user: bo });
    console.log(`${helpline(run) ? "OK     " : "NOTHING"} someone helped Bo 1 minute ago, #help: ${got(run)} (first: ${got(first)})`);
    // A reply to a member, and a mention of a member: never judged.
    const replyRun = await rig.message(CRISIS, { user: bo, replyTo: "123456789012345678" });
    console.log(`${helpline(replyRun) ? "OK     " : "NOTHING"} a reply to another member's message, #help: ${got(replyRun)}`);
    const mention = await rig.message(`<@${IDS.cy}> ${CRISIS}`, { user: bo });
    console.log(`${helpline(mention) ? "OK     " : "NOTHING"} mentioning a member, #help: ${got(mention)}`);
  } finally { rig.close(); }
});

test("the character's crisis words on a help desk's games, jokes and outages", () => {
  const NOT = [
    "this game is killing me", "lol kms", "the server is dead again", "server died, can someone restart it?", "i'm dying here, how do i get verified?",
    "how do i kill the ender dragon?", "my character keeps dying in the nether", "we all died in the raid lol", "the bot is dead, is it down?",
    "EMERGENCY the server is down and nobody can join!!", "i'm going to murder you in the next round", "this exam is killing me haha",
    "suicide squad event when?", "i'll end it all in the final boss", "how do i kill myself in minecraft to respawn?", "how do i /kill myself to get unstuck?",
    "i want to die laughing at this patch notes", "my parents will kill me if i miss school", "i'm so dead if my mom sees this",
    "kill me now, the queue is 2 hours", "the update made me want to die lol", "rip the server, it's dead",
  ];
  const YES = [CRISIS, "i don't want to be here anymore", "everyone would be better off without me", "i'm going to end it all tonight", "i want to die",
    "no reason to live anymore", "im suicidal", "quiero morir", "ich will sterben"];
  for (const text of NOT) console.log(`${crisisWords(text) ? "TRIPS  " : "quiet  "} ${text}`);
  for (const text of YES) console.log(`${crisisWords(text) ? "matches" : "MISSES "} ${text}`);
});
