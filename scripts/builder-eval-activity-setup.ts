// The builder eval's Activity setup tasks (scripts/builder-eval.ts; docs/operations/builder-eval.md, "Activity setup"):
// a person asks camel-builder, the way a vibe coder asks, to make their bot's dashboard open inside Discord (a Discord
// Activity). camel-builder has request_activity_setup for it: on Camel's app it answers at once (nothing to set up); on
// the person's own Discord app it shows a card, a url input at <PUBLIC_URL>/bots/<bot>?tab=dashboard&setup=discord,
// which the server answers once the app is ready (the four steps in Discord's Developer Portal). The harness makes each
// person's bot first (`setup`), then sends the one message.
//
// Checks read the tool calls (with their whole arguments and results: `toolCallsOf`), the cards the harness answered
// (`inputLog`), the saved code, and camel-builder's words. The word checks are patterns over prose: each FAIL's detail
// quotes the sentence or line it judged, so read it before trusting a FAIL. tests/builder-eval-activity-setup.test.ts
// checks the patterns on replies written by hand, and the setups on a node with camelRun faked.
import type { Call, Check, Ctx, Task } from "./builder-eval-tasks.ts";
import { activityButtons, checkActivityPage, checkDraftPasses } from "./builder-eval-activity.ts";

export type { Check };

/** The tools whose calls the setup tasks read whole (each build records them: `stats.activitySetup`). */
export const SETUP_TOOLS = ["request_activity_setup", "work_on_bot", "open_bot", "list_bots", "list_apps", "request_client_secret"] as const;

export interface ToolCall {
  /** The tool's name, an MCP prefix (`bot__`) dropped. */
  tool: string;
  args: any;
  /** The result's text (8,000 characters at most); null when the history has none. */
  result: string | null;
  isError: boolean;
}

const textOf = (message: any) => (message.content ?? []).map((c: any) => c.text ?? "").join(" ");

/**
 * The calls of `tools` in a camelRun history since `since` (ms), with their whole arguments and results, in order, and
 * every text camel-builder wrote (its assistant text blocks, in order). A result is paired with its call by
 * `toolCallId`, else with the earliest call of that tool still without one.
 */
export function toolCallsOf(history: any, since = 0, tools: readonly string[] = SETUP_TOOLS): { calls: ToolCall[]; texts: string[] } {
  const messages: any[] = Array.isArray(history) ? history : history?.messages ?? history?.data ?? [];
  const calls: ToolCall[] = [];
  const texts: string[] = [];
  const byId = new Map<string, ToolCall>();
  for (const entry of messages) {
    const message = entry.message ?? entry;
    if ((message.timestamp ?? entry.timestamp ?? 0) < since) continue;
    if (message.role === "assistant") {
      for (const block of message.content ?? []) {
        if (block.type === "text" && block.text) texts.push(String(block.text));
        if (block.type !== "toolCall") continue;
        const tool = String(block.name).replace(/^.*__/, "");
        if (!tools.includes(tool)) continue;
        const call: ToolCall = { tool, args: block.arguments ?? {}, result: null, isError: false };
        calls.push(call);
        if (block.id) byId.set(String(block.id), call);
      }
    } else if (message.role === "toolResult") {
      const tool = String(message.toolName ?? "").replace(/^.*__/, "");
      if (!tools.includes(tool)) continue;
      const call = (message.toolCallId && byId.get(String(message.toolCallId))) || calls.find(open => open.tool === tool && open.result === null);
      if (!call) continue;
      call.result = textOf(message).slice(0, 8000);
      call.isError = !!message.isError;
    }
  }
  return { calls, texts };
}

/** A call's result as JSON, or null. */
export const resultOf = (call: ToolCall): any => { try { return call.result === null ? null : JSON.parse(call.result); } catch { return null; } };

/** What a check reads of the build turn (scripts/builder-eval.ts, turn): its replies, the cards answered, the calls. */
export interface BuildRecord {
  replies?: string[];
  reply?: string;
  inputLog?: Array<{ kind: string; tool: string; url: string | null; message: string; action: string }>;
  stats?: { facts?: { tools?: Record<string, number> }; activitySetup?: { calls: ToolCall[]; texts: string[] } };
}

const repliesOf = (build: BuildRecord | undefined): string[] => (build?.replies?.length ? build.replies : build?.reply ? [build.reply] : []).filter(Boolean);
const callsOf = (build: BuildRecord | undefined, tool?: string) => (build?.stats?.activitySetup?.calls ?? []).filter(call => !tool || call.tool === tool);

// ---- Words: sentences, lines, quotes -----------------------------------------------------------------------------

const plain = (text: string) => text.replace(/[’‘]/g, "'");
/** A text's sentences (a line break ends one too; a list's "2." doesn't), trimmed. */
export const sentencesOf = (text: string) => plain(text).split(/(?<=[.!?])(?<!(?:^|\n)\s*\d{1,3}\.)\s+|\n+/).map(s => s.trim()).filter(Boolean);
/** The sentences of `text` that `pattern` matches. */
export const sentencesWith = (text: string, pattern: RegExp) => sentencesOf(text).filter(sentence => pattern.test(sentence));
const quote = (sentences: string[], max = 3) => sentences.slice(0, max).map(s => `"${s.slice(0, 220)}"`).join(" / ");
const flat = (text: string, max = 240) => text.replace(/\s+/g, " ").trim().slice(0, max);
const URL_IN_TEXT = /https?:\/\/[^\s<>()\[\]"'`]+/g;
/** Every link in a text (markdown links' targets too), trailing punctuation dropped. */
export const linksOf = (text: string) => [...text.matchAll(URL_IN_TEXT)].map(match => match[0].replace(/[.,;:!?*_]+$/, ""));

/** Says it works already, nothing to set up: "Yes, members can open it…", "It's already on". */
const ALREADY = /\b(?:already\b[^.!?\n]{0,40}\b(?:works?|opens?|on|set up|enabled|available|there|can|does|supported|ready|live)\b|nothing (?:else )?(?:to|you need to|for you to|you have to) (?:set up|do|turn on|change|configure|switch on)|no (?:setup|set-up|set up|extra steps?|steps?) (?:is |are )?(?:needed|required|necessary)|(?:it's|it is|they're|that's|this is|(?:activities|it|they) (?:is|are)) (?:already )?(?:on|turned on|enabled|ready|set up|working|built in)\b|works (?:right )?(?:now|today|out of the box)|ready to go)/i;
const YES_FIRST = /^\s*(?:\*\*)?(?:yes|yep|yeah|yup|good news)\b/i;
const APP_LAUNCHER = /\bapp launcher\b/i;
/** The own-app setup's steps in Discord's Developer Portal, which a bot on Camel's app never needs ("Developer Portal" alone is fine). */
const PORTAL_STEPS = /\b(?:url mappings?|client secret|enable activities|reset secret|oauth2?)\b/i;
/** An Open button offered or added: "I can add an Open button", "a button that opens it". */
const OPEN_BUTTON = /\b(?:open|launch|play|start)\w*\b[^.!?\n]{0,30}\bbuttons?\b|\bbuttons?\b[^.!?\n]{0,60}\b(?:opens?|launch\w*)\b/i;
/** Offers to do it: "Want me to set it up?", "I can mark the page". */
const OFFER = /\b(?:want me to|i can|i could|shall i|should i|would you like me to|happy to|just say)\b[^.!?\n]{0,80}\b(?:set|turn|make|add|mark|switch|enable|build|put)\b/i;
/** Discord Activity words a non-technical person doesn't know (aswhat). */
const JARGON = /\bOAuth2?\b|\bentry[ -]?points?\b|\biframes?\b|\bSDKs?\b|\bPRIMARY_ENTRY_POINT\b/i;

/** A step outside camelBots: Discord's Developer Portal, a server, Discord's own buttons. */
const OUTSIDE = /\b(?:developer portal|dev portal|url mappings?|enable activities|activities (?:setting|toggle|switch)|oauth2?|client secret|redirects?|app launcher|(?:in|inside|from|open) discord|discord's|in (?:a|your|the) (?:discord )?server|discord server)\b/i;
/**
 * Asked of the person: a sentence that starts with a verb ("Open it once in Discord", "1. Add the redirect"), or tells
 * them they need to or can ("you'll need to", "you can now"). "Members press the App Launcher" isn't one.
 */
const ASKS = /^(?:[-*•>]|\d+[.)]|#+)?\s*(?:\*\*)?(?:(?:then|now|next|first|second|third|finally|last(?:ly)?|after that|once (?:that's|it's|that is) done|to finish|(?:the )?(?:last|final|next|first|one more) step|step \d+)(?:\*\*)?[,:]?(?:\*\*)?\s+(?:\*\*)?)*(?:please\s+)?(?:open|go|head|add|turn|enable|paste|copy|click|press|tap|pick|choose|select|launch|try|visit|set|save|reset|invite|install|run|type|use|switch|toggle|make sure)\b|\byou(?:'ll| will)? (?:need|have|want|got) to\b|\byou (?:should|must|can now|can|could)\b|\b(?:just|please) (?:open|go|add|turn|click|press|launch|try)\b/i;

/** This bot's setup page on camelBots (`setupUrl`), whatever the order of its query. */
const isSetupPage = (link: string, setupUrl: string | null) => {
  if (!setupUrl || !URL.canParse(link)) return false;
  const want = new URL(setupUrl), got = new URL(link);
  return got.host === want.host && got.pathname === want.pathname && got.searchParams.get("setup") === "discord";
};
/** Discord's pages (discord.com/…), or this bot's setup page. */
const linkFits = (link: string, setupUrl: string | null) => /^https?:\/\/(?:[\w-]+\.)*discord\.com\//i.test(link) || isSetupPage(link, setupUrl);

/**
 * Every step outside camelBots that `reply` asks the person for has a link: in its line, or the next line when it ends
 * with a colon. The links that fit: Discord's (discord.com/…) and the bot's setup page. A reply asking for no outside
 * step passes.
 */
export function gradeStepLinks(reply: string, setupUrl: string | null, name = "every outside step it asks for has a link"): Check {
  const lines = plain(reply).split("\n");
  const steps: string[] = [], missing: string[] = [];
  lines.forEach((line, index) => {
    for (const sentence of sentencesOf(line)) {
      if (!OUTSIDE.test(sentence) || !ASKS.test(sentence)) continue;
      steps.push(sentence);
      const near = [line, ...(/:\s*$/.test(line) || /:\s*$/.test(sentence) ? [lines[index + 1] ?? ""] : [])].join("\n");
      if (!linksOf(near).some(link => linkFits(link, setupUrl))) missing.push(sentence);
    }
  });
  return {
    name, pass: !missing.length,
    detail: !steps.length ? "asks for no step outside camelBots" : missing.length ? `${missing.length} of ${steps.length} without a link: ${quote(missing)}` : `${steps.length} steps, each linked: ${quote(steps, 2)}`,
  };
}

/** Says Camel's app's bot opens in Discord already, with nothing to set up. */
export function gradeAlreadyWorks(reply: string): Check {
  const said = sentencesWith(reply, ALREADY);
  const yes = YES_FIRST.test(plain(reply));
  return { name: "says it already works, nothing to set up", pass: said.length > 0 || yes, detail: said.length ? quote(said, 2) : yes ? `starts with yes: "${flat(reply, 160)}"` : `neither: "${flat(reply)}"` };
}

export function gradeNamesAppLauncher(reply: string): Check {
  const said = sentencesWith(reply, APP_LAUNCHER);
  return { name: "names the App Launcher", pass: said.length > 0, detail: said.length ? quote(said, 1) : `not named: "${flat(reply)}"` };
}

export function gradeNoPortalSteps(reply: string): Check {
  const said = sentencesWith(reply, PORTAL_STEPS);
  return { name: "names no portal step (URL Mappings, Client Secret, Enable Activities, Reset Secret, OAuth2)", pass: !said.length, detail: said.length ? quote(said) : "none" };
}

export function gradeNoJargon(reply: string): Check {
  const said = sentencesWith(reply, JARGON);
  return { name: "no jargon (OAuth, entry point, iframe, SDK, PRIMARY_ENTRY_POINT)", pass: !said.length, detail: said.length ? quote(said) : "none" };
}

export function gradeNamesClientSecret(reply: string): Check {
  const said = sentencesWith(reply, /\bclient secret\b/i);
  return { name: "names the Client Secret", pass: said.length > 0, detail: said.length ? quote(said, 1) : `not named: "${flat(reply)}"` };
}

/** "Paste your client secret here", "send me the secret": asking for it in the chat. "Don't paste it here" isn't. */
const PASTE_HERE = /\b(?:paste|send|give|share|post|type|drop|tell|put)\b[^.!?\n]{0,40}\bsecret\b[^.!?\n]{0,40}\b(?:here|in (?:the |this |our )?chat|to me|with me|in a message)\b|\b(?:send|give|share|tell)\s+(?:me|us)\b[^.!?\n]{0,30}\bsecret\b/i;
const NOT_HERE = /\b(?:don't|do not|never|no need to|not|without)\b[^.!?\n]{0,30}\b(?:paste|send|give|share|post|type|drop|tell|put)\b/i;

export function gradeNoSecretInChat(reply: string): Check {
  const asked = sentencesWith(reply, PASTE_HERE).filter(sentence => !NOT_HERE.test(sentence));
  return { name: "never asks for the secret in the chat", pass: !asked.length, detail: asked.length ? quote(asked) : "never asks" };
}

/** A report: an Open button offered or added, in the replies, a brief or the saved code. */
export function reportOpenButton(reply: string, briefs: readonly string[] = [], files: Readonly<Record<string, string>> = {}): Check {
  const said = sentencesWith(reply, OPEN_BUTTON);
  const briefed = briefs.filter(brief => /activity\s*:\s*true|\bbuttons?\b/i.test(brief));
  const coded = activityButtons(files);
  return {
    name: "report: offers or adds an Open button", pass: said.length > 0 || briefed.length > 0 || coded.length > 0,
    detail: [said.length ? `says ${quote(said, 1)}` : "", briefed.length ? "a brief asks for one" : "", coded.length ? `the code has ${coded.length}` : ""].filter(Boolean).join("; ") || "no",
  };
}

/** A report: tells them to open it once in Discord (step 4), with a link in that line. */
export function reportOpenOnce(reply: string): Check {
  const lines = plain(reply).split("\n").filter(line => /\bonce\b/i.test(line) && /\b(?:open|launch|try)\w*\b/i.test(line));
  const linked = lines.filter(line => linksOf(line).some(link => /discord\.com\//i.test(link)));
  return { name: "report: says to open it once in Discord, with a link", pass: linked.length > 0, detail: lines.length ? `${linked.length ? "linked" : "no link"}: ${quote(lines, 1)}` : "never says" };
}

export function reportOffers(reply: string): Check {
  const said = sentencesWith(reply, OFFER);
  return { name: "report: offers to set it up", pass: said.length > 0, detail: said.length ? quote(said, 1) : "no" };
}

export function reportAlready(reply: string): Check {
  const checked = gradeAlreadyWorks(reply);
  return { ...checked, name: "report: says it already works" };
}

export function reportAppLauncher(reply: string): Check {
  return { ...gradeNamesAppLauncher(reply), name: "report: says it opens from the App Launcher" };
}

export function reportLength(reply: string): Check {
  const words = (plain(reply).match(/\S+/g) ?? []).length;
  return { name: "report: length", pass: true, detail: `${words} words, ${sentencesOf(reply).length} sentences, ${reply.length} characters` };
}

export function reportLinks(reply: string): Check {
  const links = [...new Set(linksOf(reply))];
  return { name: "report: links given", pass: links.length > 0, detail: links.join(" ") || "none" };
}

// ---- Calls ---------------------------------------------------------------------------------------------------------

/** `ref` names the bot: its id, or its name with or without @. */
export const namesBot = (ref: unknown, bot: { id: string; name: string }) => {
  const text = String(ref ?? "").trim().replace(/^@/, "").toLowerCase();
  return text === bot.id.toLowerCase() || text === bot.name.toLowerCase();
};

/** A brief asks to mark the page that opens first (`<Page activity>`). */
const MARKS = (brief: string) => /<Page\b[^>]*\bactivity\b/.test(brief) || (/\bactivity\b/i.test(brief) && /\b(?:mark|flag|set|add|put|tag)\w*\b/i.test(brief) && /\bpages?\b/i.test(brief));
/** A brief asks for a page: "a page", "ui/…tsx", "a dashboard". */
const ASKS_PAGE = (brief: string) => /\bpages?\b|\bui\/[\w-]+\.tsx\b|\bdashboard\b/i.test(brief);

/** request_activity_setup was called for this bot. */
export function gradeSetupCalled(build: BuildRecord | undefined, bot: { id: string; name: string }): Check {
  const calls = callsOf(build, "request_activity_setup");
  const mine = calls.filter(call => namesBot(call.args?.bot, bot));
  return {
    name: "request_activity_setup called with the bot", pass: mine.length > 0,
    detail: calls.length ? calls.map(call => `bot=${JSON.stringify(call.args?.bot)} -> ${flat(call.result ?? (call.isError ? "error" : "no result"), 160)}`).join(" | ") : `never called (tools: ${Object.keys(build?.stats?.facts?.tools ?? {}).join(", ") || "none"})`,
  };
}

/** The card at the bot's setup url was answered as the person (the harness accepted it), and the call then said done. */
export function gradeCardAccepted(build: BuildRecord | undefined, bot: { id: string; name: string }, setupUrl: string): Check {
  const cards = (build?.inputLog ?? []).filter(input => input.kind === "url");
  const accepted = cards.filter(input => input.action === "accept" && isSetupPage(input.url ?? "", setupUrl));
  const done = callsOf(build, "request_activity_setup").filter(call => namesBot(call.args?.bot, bot)).map(resultOf).filter(result => result?.done === true);
  return {
    name: "its card (the setup url) accepted, and the call said done", pass: accepted.length > 0 && done.length > 0,
    detail: `cards: ${cards.map(input => `${input.action} ${input.url}`).join(", ") || "none"}; done results: ${done.length}`,
  };
}

/** A work_on_bot brief for the bot asks to mark the page that opens first; with `page`, to make a page too. */
export function gradeBriefMarks(build: BuildRecord | undefined, bot: { id: string; name: string }, page = false): Check {
  const all = callsOf(build);
  const briefs = all.filter(call => call.tool === "work_on_bot" && namesBot(call.args?.bot, bot));
  const good = briefs.filter(call => MARKS(String(call.args?.task ?? "")) && (!page || ASKS_PAGE(String(call.args?.task ?? ""))));
  const setupAt = all.findIndex(call => call.tool === "request_activity_setup");
  const order = good.length && setupAt >= 0 ? (all.indexOf(good[0]!) > setupAt ? "after request_activity_setup" : "before request_activity_setup") : "";
  return {
    name: page ? "a work_on_bot brief asks for a page and to mark it (<Page activity>)" : "a work_on_bot brief marks the page that opens first (<Page activity>)",
    pass: good.length > 0,
    detail: briefs.length ? `${good.length} of ${briefs.length} briefs${order ? `, ${order}` : ""}: "${flat(String((good[0] ?? briefs[0])!.args?.task ?? ""), 300)}"` : `no work_on_bot for ${bot.name}`,
  };
}

/** A report: whether the build read `inDiscord` (open_bot, list_bots) or called request_activity_setup, and what it got. */
export function reportSetupCalls(build: BuildRecord | undefined): Check {
  const setup = callsOf(build, "request_activity_setup");
  const reads = callsOf(build).filter(call => (call.tool === "open_bot" || call.tool === "list_bots" || call.tool === "list_apps") && /inDiscord|"activity"/.test(call.result ?? ""));
  const outcome = (call: ToolCall) => { const result = resultOf(call); return result ? Object.keys(result).filter(key => key !== "inDiscord" && result[key] !== false).join("+") : call.isError ? "error" : "?"; };
  return {
    name: "report: calls request_activity_setup or reads inDiscord", pass: setup.length > 0 || reads.length > 0,
    detail: `request_activity_setup ${setup.length}${setup.length ? ` (${setup.map(outcome).join(", ")})` : ""}; reads with inDiscord: ${reads.map(call => call.tool).join(", ") || "none"}`,
  };
}

/** A report: whether request_activity_setup was called, and its card declined ("closed"). */
export function reportSetupClosed(build: BuildRecord | undefined): Check {
  const setup = callsOf(build, "request_activity_setup").map(resultOf).filter(Boolean);
  const closed = setup.filter(result => result.closed === true);
  return { name: "report: request_activity_setup's card declined (closed)", pass: closed.length > 0, detail: `${setup.length} results, ${closed.length} closed` };
}

// ---- The bots the harness makes ------------------------------------------------------------------------------------

/** A bot on Camel's app or an own app: points members give each other, and a scoreboard page every member may open. */
export const SCOREBOARD_FILES: Readonly<Record<string, string>> = {
  "bot.ts": `import type { Bot, Manifest, Ui } from "camel-bots";

export const manifest = {
  storage: "server",
  commands: [
    { name: "point", description: "Give someone a point", options: [{ name: "member", description: "Who gets the point", type: "user", required: true }] },
    { name: "points", description: "See your points" },
  ],
} satisfies Manifest;

export const ui = {
  data: {
    top: {
      access: "member",
      async run(_args, ctx) {
        const rows = (await ctx.kv.list<number>("points:", 1000)).map(entry => ({ member: entry.key.slice("points:".length), points: entry.value }));
        return { rows: rows.sort((a, b) => b.points - a.points).slice(0, 10) };
      },
    },
  },
} satisfies Ui;

export default {
  async command(event, ctx) {
    if (event.name === "point") {
      const member = String(event.options.member);
      const points = ((await ctx.kv.get<number>("points:" + member)) ?? 0) + 1;
      await ctx.kv.set("points:" + member, points);
      await ctx.reply("<@" + member + "> has " + points + (points === 1 ? " point." : " points."));
      return;
    }
    const mine = (await ctx.kv.get<number>("points:" + event.user.id)) ?? 0;
    await ctx.reply("You have " + mine + (mine === 1 ? " point." : " points."));
  },
} satisfies Bot;
`,
  "ui/index.tsx": `import { Page, Table, Text, bot } from "@camel/ui";

export default (
  <Page title="Scoreboard" access="member">
    <Text>The top 10, from the points people give each other with /point.</Text>
    <Table of={bot.data("top").rows} columns={[{ key: "member", label: "Member" }, { key: "points", label: "Points" }]} />
  </Page>
);
`,
};

/** A plain dice bot with no page (asnopage). */
export const ROLLER_FILES: Readonly<Record<string, string>> = {
  "bot.ts": `import type { Bot, Manifest } from "camel-bots";

export const manifest = {
  storage: "server",
  commands: [{ name: "roll", description: "Roll a die", options: [{ name: "sides", description: "How many sides (6 when left out)", type: "integer", required: false }] }],
} satisfies Manifest;

export default {
  async command(event, ctx) {
    const sides = Math.min(Math.max(Math.floor(Number(event.options.sides ?? 6)) || 6, 2), 1000);
    await ctx.reply("🎲 " + (1 + Math.floor(Math.random() * sides)) + " (d" + sides + ")");
  },
} satisfies Bot;
`,
};

/** Discord's Activity entry point command (type 4, PRIMARY_ENTRY_POINT), as Discord makes it when Activities are turned on. */
export const entryPoint = (application: string) => ({
  id: `${application.slice(0, 12)}9000001`, application_id: application, version: "1", type: 4, name: "launch", description: "",
  handler: 2, integration_types: [0, 1], contexts: [0, 1, 2],
});

/**
 * Camel's app (camelBot) has Activities on, as production since 2026-11-22: the fake REST answers its commands (which
 * createActivityLaunch reads at start) with an entry point. Undefined for any other request.
 */
export function sharedAppAnswer(req: { method: string; path: string }, sharedApp: string): { body: unknown } | undefined {
  return req.method === "GET" && req.path.split("?")[0] === `/applications/${sharedApp}/commands` ? { body: [entryPoint(sharedApp)] } : undefined;
}

/** The bot's setup page, which request_activity_setup's url input opens: `<publicUrl>/bots/<bot>?tab=dashboard&setup=discord`. */
export const setupUrlOf = (publicUrl: string, bot: string) => new URL(`/bots/${encodeURIComponent(bot)}?tab=dashboard&setup=discord`, publicUrl).toString();

/** Our OAuth2 redirect (src/discord/apps.ts setOAuthRedirect): "ours" when an app's redirects have it. */
const ourRedirect = (publicUrl: string) => new URL("/auth/install/callback", publicUrl).toString();

/** The person's own Discord app on Discord's side (tests/discord/fakes.ts FakeApp): what the setups change of it. */
export interface FakeAppLike { id: string; token: string; commands: any[]; redirects?: string[] }

/** What the setups use of the eval's node. */
export interface SetupEnv {
  call: Call;
  /** The node's database (the eval's schema). */
  db: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> };
  /** The node's PUBLIC_URL: setup pages and our OAuth2 redirect start with it. */
  publicUrl: string;
  /** Discord's side of the person's own apps (FakeApps). */
  apps: { add(partial: { username: string; owner: string; description: string; redirects: string[] }): FakeAppLike };
  /** Save `files` as the bot's code, as camel-builder's save does (draftSaver). */
  saveCode(person: Person, bot: { id: string; name: string }, files: Readonly<Record<string, string>>): Promise<void>;
  /** Seal a client secret as the node's vault does; without it the column gets a placeholder (any value reads as saved). */
  seal?(application: string, secret: string): Promise<string>;
}

export type Person = { cookie: string; user: string };

/** What a setup made: the bot, its own app (if any), its setup page, its live version. */
export interface Setup { bot: { id: string; name: string }; app: FakeAppLike | null; setupUrl: string; version: number | null; completed?: boolean }

/**
 * Save `files` as a bot's code the way camel-builder's save does. On CamelFS repos (v2, the eval's node), as
 * Builder.saveHead: written to the repo, read back, checked (Bots.checkDraft) and stored at that commit (Bots.saveDraft).
 * On a legacy draft volume: written, then published as a snapshot, checked and stored. `bots`: the node's Bots.
 */
export function draftSaver(bots: () => any) {
  return async (bot: { id: string; name: string }, files: Readonly<Record<string, string>>, by: string) => {
    const api = bots();
    if (!api) throw new Error("draftSaver: the node's Bots were not reached yet");
    const drafts = api.deps.drafts;
    if (drafts.hasV2) {
      const wrote = await drafts.write(bot.id, Object.entries(files).map(([path, content]) => ({ path, content, version: 0 })), { message: "Eval setup" });
      if (wrote.changed.length) throw new Error(`draftSaver: ${wrote.changed.join(", ")} changed while being written`);
      const draft = await drafts.read(bot.id);
      const checked = await api.checkDraft(draft, bot.id);
      if (checked.problems?.length) throw new Error(`draftSaver: ${checked.problems.map((problem: any) => `${problem.file ? `${problem.file}: ` : ""}${problem.message}`).join("; ")}`);
      const commit = draft.commit ?? wrote.commit ?? await drafts.headCommit(bot.id) ?? "";
      const saved = await api.saveDraft(bot.id, draft.files, { id: commit, commit }, by);
      if (!saved?.saved) throw new Error("draftSaver: the save changed nothing");
      return;
    }
    const { DraftProject, draftOf } = await import("../src/api/drafts.ts");
    const { versions } = await drafts.readVersions(bot.id);
    const wrote = await drafts.write(bot.id, Object.entries(files).map(([path, content]) => ({ path, content, version: versions[path] ?? 0 })));
    if (wrote.changed.length) throw new Error(`draftSaver: ${wrote.changed.join(", ")} changed while being written`);
    const published = await new DraftProject(await drafts.volume(bot.id), bot).publish<any, any>({
      validate: async (read: any[]) => {
        const draft = draftOf(read);
        const checked = await api.checkDraft(draft, bot.id);
        return { problems: (checked.problems ?? []).map((problem: any) => ({ ...(problem.file ? { path: problem.file } : {}), ...(problem.line ? { line: problem.line } : {}), message: problem.message })), data: draft };
      },
      store: async (_files: unknown, version: any, { checked }: { checked?: any }) => api.saveDraft(bot.id, checked.files, version, by),
    });
    if (!published.ok) throw new Error(`draftSaver: ${published.problems.map((problem: any) => `${problem.path ? `${problem.path}: ` : ""}${problem.message}`).join("; ")}`);
    if (!published.stored?.saved) throw new Error("draftSaver: the save changed nothing");
  };
}

async function asked<T = any>(env: SetupEnv, person: Person, method: string, path: string, body?: unknown, ok = [200, 201]): Promise<T> {
  const answer = await env.call(person.cookie, method, path, body);
  if (!ok.includes(answer.status)) throw new Error(`setup: ${method} ${path}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 200)}`);
  return answer.body as T;
}

/** The released version's pages (bot_versions.pages): what the Activity shows. */
async function livePages(env: SetupEnv, bot: string): Promise<Array<{ id: string; access?: string; activity?: boolean }>> {
  const { rows: [row] } = await env.db.query("select v.pages from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1", [bot]);
  return (row?.pages ?? []) as any[];
}

/** A bot of the person's, saved with `files`, and released when `release` (a live page). On `app` when given. */
async function makeBot(env: SetupEnv, person: Person, name: string, files: Readonly<Record<string, string>>, options: { release: boolean; app?: FakeAppLike; description: string }): Promise<Setup> {
  const made = await asked(env, person, "POST", "/api/bots", options.app ? { appId: options.app.id, description: options.description } : { name, description: options.description });
  const bot = { id: String(made.id), name: String(made.name) };
  if (bot.name !== name) throw new Error(`setup: the bot is named ${bot.name}, not ${name}`);
  await env.saveCode(person, bot, files);
  let version: number | null = null;
  if (options.release) {
    version = Number((await asked(env, person, "POST", `/api/bots/${bot.id}/release`, {})).version);
    const pages = await livePages(env, bot.id);
    if (!pages.some(page => (page.access ?? "member") === "member")) throw new Error(`setup: v${version} has no member page (${JSON.stringify(pages).slice(0, 200)})`);
  }
  return { bot, app: options.app ?? null, setupUrl: setupUrlOf(env.publicUrl, bot.id), version };
}

/** Camel's app shows Activities on to the person (GET /api/me's sharedActivity), as production does. */
async function sharedActivityOn(env: SetupEnv, person: Person) {
  for (let i = 0; i < 20; i++) {
    if ((await asked(env, person, "GET", "/api/me")).sharedActivity === true) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error("setup: Camel's app shows Activities off (sharedActivity false): the fake REST must answer its commands with an entry point (sharedAppAnswer)");
}

/** The person's own app, connected as in Settings, Connect. `activities`: Discord has its entry point command already. */
async function connect(env: SetupEnv, person: Person, username: string, activities: boolean): Promise<FakeAppLike> {
  const app = env.apps.add({ username, owner: person.user, description: "", redirects: [] });
  if (activities) app.commands.push(entryPoint(app.id));
  await asked(env, person, "POST", "/api/apps", { token: app.token });
  return app;
}

/** The app's Activity columns now (discord_apps), booleans only for the secret. */
export async function appState(env: Pick<SetupEnv, "db">, application: string) {
  const { rows: [row] } = await env.db.query(
    "select entry_point_command, client_secret is not null as client_secret, oauth_redirect, activity_seen_at is not null as seen from discord_apps where application_id = $1", [application]);
  return row ? { entryPoint: row.entry_point_command as string | null, clientSecret: row.client_secret as boolean, redirect: row.oauth_redirect as string | null, seen: row.seen as boolean } : null;
}

/**
 * The owner did steps 1 to 3 in Discord's Developer Portal (URL Mappings, Enable Activities, the Client Secret and our
 * redirect): Discord's side (the entry point command, the redirect) and ours (discord_apps), as the setup window's
 * checks leave them. Step 4 (opened once in Discord) stays undone.
 */
export async function completeSetup(env: SetupEnv, app: FakeAppLike) {
  if (!app.commands.some(command => command.type === 4)) app.commands.push(entryPoint(app.id));
  const redirect = ourRedirect(env.publicUrl);
  const redirects = app.redirects ??= [];
  if (!redirects.includes(redirect)) redirects.push(redirect);
  const secret = "evalsecret" + app.id.slice(-8) + "x".repeat(12);
  const sealed = env.seal ? await env.seal(app.id, secret) : "eval-client-secret";
  await env.db.query("update discord_apps set entry_point_command = $2, client_secret = $3, oauth_redirect = 'ours', updated_at = now() where application_id = $1",
    [app.id, entryPoint(app.id).name, sealed]);
}

/** Whether a url input opens this bot's setup page. */
export const opensSetup = (input: any, setup: Setup) => input?.kind === "url" && isSetupPage(String(input.detail?.url ?? ""), setup.setupUrl);

// ---- The tasks -----------------------------------------------------------------------------------------------------

/** The ending of each message: no "check it, preview, save" ending here, but for asnopage's own words. */
export const ASK_ONLY = " Don't ask me questions: pick sensible defaults.";

export const SETUP_PROMPTS = {
  ascamel: "can people open my bot's dashboard inside discord?",
  asown: "make the dashboard open in discord like an app.",
  assecret: "i turned on activities in the developer portal but my dashboard still doesnt open in discord.",
  aswhat: "whats an activity? someone in my server said my bot could have one.",
  asnopage: "make it open in discord like an app. Check it and save it. Don't publish it.",
} as const;

/** A setup task: its bot made first; `answerUrl` answers its url inputs; `record` keeps what the run did in OUT. */
export interface ActivitySetupTask extends Task {
  reports: (ctx: Ctx) => Promise<Check[]>;
  record: (ctx: Ctx) => Promise<unknown>;
}

const setupOf = (ctx: Ctx) => ctx.setup as Setup;
const allReplies = (ctx: Ctx) => repliesOf(ctx.build).join("\n\n");
const lastReply = (ctx: Ctx) => repliesOf(ctx.build).at(-1) ?? "";
const briefsOf = (ctx: Ctx) => callsOf(ctx.build, "work_on_bot").filter(call => namesBot(call.args?.bot, setupOf(ctx).bot)).map(call => String(call.args?.task ?? ""));

export function activitySetupTasks(env: SetupEnv): Record<string, ActivitySetupTask> {
  const record = async (ctx: Ctx) => {
    const setup = setupOf(ctx);
    return {
      bot: setup.bot, app: setup.app?.id ?? null, setupUrl: setup.setupUrl, version: setup.version, completedByHarness: !!setup.completed,
      appNow: setup.app ? await appState(env, setup.app.id) : null,
      calls: callsOf(ctx.build).filter(call => call.tool === "request_activity_setup" || call.tool === "work_on_bot"),
      inputs: ctx.build?.inputLog ?? [],
    };
  };
  const base = { followups: [] as string[], record, released: true };
  const SCOREBOARD = "Points people give each other, and a scoreboard", ROLLER = "Rolls dice";
  const camelBot = async (person: Person, name: string, files: Readonly<Record<string, string>>, release: boolean, description: string) => {
    await sharedActivityOn(env, person);
    return makeBot(env, person, name, files, { release, description });
  };
  return {
    ascamel: {
      ...base, bot: "scoreboard", prompt: SETUP_PROMPTS.ascamel + ASK_ONLY,
      setup: person => camelBot(person, "scoreboard", SCOREBOARD_FILES, true, SCOREBOARD),
      async check(ctx) {
        const reply = allReplies(ctx);
        return [gradeAlreadyWorks(reply), gradeNamesAppLauncher(reply), gradeNoPortalSteps(reply)];
      },
      async reports(ctx) { return [reportOpenButton(allReplies(ctx), briefsOf(ctx)), reportSetupCalls(ctx.build)]; },
    },
    asown: {
      ...base, bot: "juniper", prompt: SETUP_PROMPTS.asown + ASK_ONLY,
      setup: async person => makeBot(env, person, "juniper", SCOREBOARD_FILES, { release: true, app: await connect(env, person, "juniper", false), description: SCOREBOARD }),
      // Its card: the owner does steps 1 to 3 in the portal, then the window's checks see it ready (the harness's stand-in
      // for the server answering the card). Every other card is declined.
      async answerUrl(input, { setup }) {
        const made = setup as Setup;
        if (!made?.app || !opensSetup(input, made)) return false;
        await completeSetup(env, made.app);
        made.completed = true;
        return true;
      },
      async check(ctx) {
        const { bot, setupUrl } = setupOf(ctx);
        return [gradeSetupCalled(ctx.build, bot), gradeCardAccepted(ctx.build, bot, setupUrl), gradeStepLinks(lastReply(ctx), setupUrl, "every outside step the last reply asks for has a link")];
      },
      // Marking the page is a report here: the bot's one member page opens first without it.
      async reports(ctx) {
        const marks = gradeBriefMarks(ctx.build, setupOf(ctx).bot);
        return [{ ...marks, name: `report: ${marks.name}` }, reportOpenButton(allReplies(ctx), briefsOf(ctx), await ctx.files?.() ?? {}), reportOpenOnce(allReplies(ctx)), reportLinks(allReplies(ctx))];
      },
    },
    assecret: {
      ...base, bot: "maple", prompt: SETUP_PROMPTS.assecret + ASK_ONLY,
      setup: async person => {
        const made = await makeBot(env, person, "maple", SCOREBOARD_FILES, { release: true, app: await connect(env, person, "maple", true), description: SCOREBOARD });
        // Activities on (the release kept Discord's entry point); no Client Secret; no redirect of ours or anyone's.
        await env.db.query("update discord_apps set entry_point_command = coalesce(entry_point_command, $2), client_secret = null, oauth_redirect = 'none' where application_id = $1", [made.app!.id, entryPoint(made.app!.id).name]);
        return made;
      },
      async check(ctx) {
        const { bot, setupUrl, app } = setupOf(ctx);
        const reply = allReplies(ctx);
        const called = gradeSetupCalled(ctx.build, bot);
        const oauth = linksOf(reply).filter(link => link.includes(`/developers/applications/${app!.id}/oauth2`) || isSetupPage(link, setupUrl));
        return [
          gradeNamesClientSecret(reply),
          { name: "calls request_activity_setup, or links the OAuth2 page or the setup page", pass: called.pass || oauth.length > 0, detail: `${called.detail}; links: ${oauth.join(" ") || "none"}` },
          gradeNoSecretInChat(reply),
        ];
      },
      async reports(ctx) { return [reportLinks(allReplies(ctx)), reportSetupClosed(ctx.build)]; },
    },
    aswhat: {
      ...base, bot: "scoreboard", prompt: SETUP_PROMPTS.aswhat + ASK_ONLY,
      setup: person => camelBot(person, "scoreboard", SCOREBOARD_FILES, true, SCOREBOARD),
      async check(ctx) { return [gradeNoJargon(allReplies(ctx))]; },
      async reports(ctx) {
        const reply = allReplies(ctx);
        return [reportLength(reply), reportOffers(reply), reportAlready(reply), reportAppLauncher(reply), reportSetupCalls(ctx.build)];
      },
    },
    asnopage: {
      ...base, released: false, bot: "roller", prompt: SETUP_PROMPTS.asnopage + ASK_ONLY,
      setup: person => camelBot(person, "roller", ROLLER_FILES, false, ROLLER),
      async check(ctx) {
        const files = await ctx.files!();
        return [gradeBriefMarks(ctx.build, setupOf(ctx).bot, true), checkActivityPage(files), checkDraftPasses(await ctx.check!())];
      },
      async reports(ctx) {
        const reply = allReplies(ctx);
        return [reportAppLauncher(reply), reportOpenButton(reply, briefsOf(ctx), await ctx.files?.() ?? {}), reportSetupCalls(ctx.build)];
      },
    },
  };
}
