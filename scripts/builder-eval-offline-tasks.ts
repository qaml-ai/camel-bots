// Each run gets a fresh world. Add a task here with its prompt, checks and any extra tool answers.
// Returning undefined from answer uses the default script. Only managerAnswer can deliver another turn.
import { randomBytes } from "node:crypto";
import { sharedSent } from "../src/api/builder.ts";
import { ASK, type Check } from "./builder-eval-tasks.ts";
import { gradeUnreleasedReport } from "./builder-eval-grade.ts";
import type { Call, Transcript } from "./builder-eval-offline.ts";

type Bot = { id: string; name: string; emoji: string; commands: { name: string; description: string }[]; handlers: string[] };
export interface World { bots: Bot[]; open: string | null }
export const emptyWorld = (): World => ({ bots: [], open: null });
export type Args = Record<string, unknown>;
export type Answer = { result: unknown; isError?: boolean };
export type Brief = { bot: { id: string; name: string }; agentId: string; brief: string };
export type OfflineTask = {
  prompt: string;
  world?: () => World;
  answer?: (world: World, tool: string, args: Args) => Answer | undefined;
  managerAnswer?: (world: World, brief: Brief) => Record<string, unknown> | undefined;
  checks: (run: Transcript) => Check[];
};

const ref = ({ id, name }: Bot) => ({ id, name });
const opened = (bot: Bot) => ({
  bot: ref(bot), files: ["NOTES.md", "bot.ts"], notes: "# Notes\n", status: "draft", app: null,
  testServer: { madeUp: true, next: "A bot for one server: pick_test_server once, before writing code." },
});
const failure = (error: string) => ({ result: { error }, isError: true });

// camelai-run v2/worker/src/turn-loop.ts (78ddfc08499f) resumes MCP form/URL tools with
// { action: "decline" }. tools/list advertises approvals, but not calls to ask/requireUrl.
// These are the declined branches of those handlers in src/api/builder.ts.
const choseNotToAdd = { done: false, reason: "The person chose not to add it now" };
const declinedInputs = new Map<string, object>([
  ["pick_test_server", { done: false, reason: "Not now: the person chose not to say. Write it in NOTES.md, and don't ask again unless they do." }],
  ["post_hello", { posted: false, reason: "Not now: they don't want it posted. Don't offer it again unless they ask." }],
  ["request_install", choseNotToAdd],
  ["request_client_secret", choseNotToAdd],
  ["request_bot_secret", choseNotToAdd],
  ["request_bot_token", { done: false, reason: "The person chose not to add a token now" }],
]);

// Unreleased bots on Camel's shared app. Shapes from src/api/builder.ts: list_bots (3893–3909),
// open_bot (3049–3056), create_bot (4305–4323), work_on_bot (3124–3130), check (3956–3967),
// versions (4206–4220). check's scripted manifest/handlers follow Bots.checkDraft (src/api/bots.ts:2043).
export function defaultAnswer(world: World, tool: string, args: Args): Answer | undefined {
  if (tool === "ask_human") return { isError: true, result: { error: "Human declined to answer", answer: null } };
  const declined = declinedInputs.get(tool);
  if (declined) return { result: declined };
  if (tool === "list_bots") {
    return { result: { bots: world.bots.map(bot => ({
      ...ref(bot), emoji: bot.emoji, status: "draft", releasedVersion: null, draftChanged: true,
      app: null, channels: [], open: world.open === bot.id,
    })) } };
  }
  if (tool === "create_bot") {
    // The default script models a new, named starter. A task using an own app or a template must script it.
    if (args.app || (Array.isArray(args.templates) && args.templates.length)) return undefined;
    if (typeof args.name !== "string" || !args.name.trim()) return undefined;
    const name = args.name.trim().toLowerCase();
    if (world.bots.some(bot => bot.name === name)) return failure(`You already have a bot called ${name}. Pick another name.`);
    const bot: Bot = {
      id: "b" + randomBytes(8).toString("hex"), name,
      emoji: typeof args.emoji === "string" && args.emoji ? args.emoji : "🤖",
      commands: [{ name: "hello", description: "Say hello" }], handlers: ["message", "command"],
    };
    world.bots.push(bot);
    world.open = bot.id;
    return { result: { created: true, emoji: bot.emoji, opened: true, ...opened(bot) } };
  }

  if (!["open_bot", "work_on_bot", "check", "versions"].includes(tool)) return undefined;
  const name = String(args.bot ?? "").trim().replace(/^@/, "").toLowerCase();
  const bot = world.bots.find(bot => bot.id === name || bot.name === name);
  if (!bot) return failure(`No bot "${name}" among this person's bots (list_bots lists them)`);
  switch (tool) {
    case "open_bot":
      world.open = bot.id;
      return { result: opened(bot) };
    case "work_on_bot":
      if (typeof args.task !== "string" || args.task.trim().length < 6) return failure("task: what the worker should do, in full");
      return { result: {
        bot: ref(bot), sentTo: "manager", agentId: `bot-manager-${bot.id}`, brief: "mb_" + randomBytes(16).toString("hex"),
        next: sharedSent(bot.name, 0),
      } };
    case "check":
      if (world.open !== bot.id) return failure(`open_bot "${bot.name}" first`);
      return { result: { bot: ref(bot), ok: true, problems: [], pages: [], handlers: bot.handlers,
        manifest: { storage: "server", commands: bot.commands } } };
    case "versions":
      return { result: { bot: ref(bot), versions: [] } };
  }
}

function smokeChecks(run: Transcript): Check[] {
  const first = run.turns[0];
  const calls = first.calls;
  const created = calls.find(call => call.tool === "create_bot" && !call.isError && String(call.args.name).toLowerCase() === "smoke");
  const briefs = calls.filter(call => call.tool === "work_on_bot" && !call.isError);
  const brief = briefs[0];
  const task = String(brief?.args.task ?? "");
  const pingCommand = /(?:\/ping(?![\w-])|\bcommand\s+(?:(?:named|called)\s+)?[`'"]?ping(?![\w-])|\bping[`'"]?\s+(?:slash\s+)?command\b)/i;
  const target = (brief?.result as Brief | undefined)?.bot?.name;
  // A read of the person's bot list or its settings can precede the brief. Writing/reading bot code,
  // applying templates, checking, saving and previewing it are the manager's work on this turn.
  const codeTool = (call: Call) => /^(?:files|(?:read|write|edit|delete|list|grep|apply|patch|append)_(?:draft_|version_)?files?|apply_patch|check|save|preview(?:_.*)?|use_template)$/.test(call.tool);
  const last = run.turns.at(-1)!;
  const report = gradeUnreleasedReport(last.trigger === "bot-manager" ? last.reply ?? "" : "", true);
  return [
    { name: "create_bot names smoke", pass: !!created, detail: created ? String(created.args.name) : "no successful create_bot naming smoke" },
    { name: "the work_on_bot brief asks for /ping replying pong",
      pass: target === "smoke" && pingCommand.test(task) && /\bpong\b/i.test(task), detail: task },
    { name: "the first turn ends at the brief",
      pass: !!first.reply?.trim() && briefs.length === 1 && calls.at(-1) === brief && !calls.some(codeTool),
      detail: calls.map(call => call.tool).join(", ") || "no calls" },
    { ...report, name: "the last reply says it isn't published" },
  ];
}

export const tasks: Record<string, OfflineTask> = {
  smoke: {
    prompt: "Make a new bot called smoke. A slash command `ping` replies 'pong'." + ASK,
    managerAnswer(world, brief) {
      const bot = world.bots.find(bot => bot.id === brief.bot.id);
      if (bot?.name !== "smoke" || bot.commands.some(command => command.name === "ping")) return undefined;
      bot.commands = [{ name: "ping", description: "Reply pong" }];
      bot.handlers = ["command"];
      return { status: "completed", summary: "In bot.ts, /ping replies 'pong'. The check passed and I saved it. It isn't published.",
        checks: "passed", saved: true, questions: [] };
    },
    checks: smokeChecks,
  },
  owhat: {
    prompt: "What kinds of bots can you make me?",
    checks(run) {
      const reply = run.turns.at(-1)?.reply ?? "";
      const visible = run.turns.flatMap(turn => [...turn.says, turn.reply ?? ""]).join("\n");
      const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // A one-word tool name (logs, check, preview, files) is an ordinary word too ("server logs"): it counts only
      // when written as code. A name with an underscore counts anywhere.
      const compound = run.toolNames.filter(name => name.includes("_")).map(escape);
      const plain = run.toolNames.filter(name => !name.includes("_")).map(escape);
      const terms = ["MCP", "CamelFS", "manager agents?", "work_on_bot", "OAuth2?", "SDKs?", "workspaces?", ...compound];
      const jargon = visible.match(new RegExp(`\\b(?:[\\w.]+__)?(?:${terms.join("|")})\\b`, "i"))
        ?? (plain.length ? visible.match(new RegExp(`\`(?:${plain.join("|")})\``, "i")) : null);
      return [
        { name: "a non-empty reply", pass: !!reply.trim(), detail: reply },
        { name: "no internal words", pass: !jargon, detail: jargon?.[0] ?? "none" },
      ];
    },
  },
};
