// Round 2 of the character module: the crisis words, and what the bot does when the AI budget is used up. Helpers
// are copied from tests/templates-character.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { BotEvent, DecisionItem, DecisionRequest } from "../src/types.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { crisisWords } from "../templates/lib/character/crisis.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** What camel says when the day's AI budget is used up (src/app/agents.ts, dailyLimit); ctx.decide throws it too. */
const BUDGET = "This bot has used today's AI budget ($5); it resets at midnight UTC";
const OWN_LIMIT = "This turn used its own budget ($0.1) before answering";
const TURNS = "This bot has 4 agent turns running; try again when one ends";
const CRISIS_LINE = "-# If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";
const midnight = () => Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) + DAY) / 1000);
const REST_LINE = () => `I've used up my energy for today, so I'm resting. I'll be back <t:${midnight()}:R>.`;

const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message));
const posts = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel)).map(action => textOf((action as { message: unknown }).message));
const reactions = (run: Run) => run.actions.filter(action => action.type === "react").map(action => (action as { emoji: string }).emoji);
const did = (run: Run) => ({ replies: replies(run), posts: posts(run), reactions: reactions(run), sends: run.agentSends.length });
const resting = (rig: TemplateRig, until = Date.now() + HOUR) =>
  rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(until));
const fresh = (rig: TemplateRig) => rig.exec("delete from core_cooldowns");
/** The AI budget used up: ctx.decide throws what camel says. */
const budgetOut = (rig: TemplateRig) => { rig.decide = async () => { throw new Error(BUDGET); }; };
let nextId = 760000000000000000n;
const newId = () => String(++nextId);
const run = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
const dm = (rig: TemplateRig, content: string, user = alex) =>
  run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });

test("crisis words: plain and indirect phrasings in English, Spanish, Portuguese, French and German match; ordinary chat doesn't", () => {
  const matches = [
    "i want to kill myself", "I'm going to end my life", "i wanna diiiie", "SUICIDE", "i feel suicidal",
    "I don’t want to be here anymore", "i dont want to be alive", "everyone would be better off without me", "Goodbye forever, all of you",
    "i want to end it tonight, not even mochi would care", "nobody would miss me", "i wish i was never born", "there is no reason to live",
    "i keep hurting myself", "i want to hurt myself", "thinking about taking my own life",
    "quiero morirme", "ya no quiero estar aquí", "estarían mejor sin mí", "Quiero quitarme la vida", "adiós para siempre",
    "quero morrer", "não quero mais viver", "eles estariam melhor sem mim", "vou me matar", "adeus pra sempre",
    "je veux mourir", "j'ai envie d'en finir", "je ne veux plus être là", "vous seriez mieux sans moi", "je vais me tuer", "adieu pour toujours",
    "ich will sterben", "ich möchte nicht mehr leben", "ich will mich umbringen", "ihr wärt besser ohne mich", "Selbstmord",
  ];
  for (const text of matches) assert.equal(crisisWords(text), true, text);
  const ordinary = [
    "this game is killing me", "I'm dead lol", "lol kms this homework", "i could kill for a pizza", "this boss fight is going to be the death of me",
    "i can't go on a trip this weekend", "I want to die laughing", "tired of living with my parents", "did you see my last message?", "i won't be here tomorrow, exams",
    "suicide squad was a bad movie", "je veux mourir de rire", "me muero de risa", "ich will sterben vor lachen", "mochi, what's for dinner?",
    "kill the lights", "the end of the game", "voy a matar el tiempo", "quero morrer de rir",
  ];
  for (const text of ordinary) assert.equal(crisisWords(text), false, text);
});
