import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AgentInput } from "@camelai/run";
import type { Db } from "../db.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { TOKEN_IN_MESSAGE, containsToken } from "../discord/apps.ts";
import { resumeId } from "../app/builder-dm.ts";
import { REFUSAL_MESSAGE, providerRefusal } from "../app/refusal.ts";
import { MAX_MESSAGE, TURN_LIMIT_REPLY, dailyBuilderLimit, led, type Builder } from "./builder.ts";
import { creditRefused } from "../app/credits.ts";
import { maskSecrets, secretsHiddenNotice } from "../shared/secrets.ts";
import { ownWords, releaseTeamMessages, type TeamMessage } from "./team-messages.ts";
import type { Bots } from "./bots.ts";
import { ApiError } from "./http.ts";
import { nameFromApp, nameFromWords, uniqueName } from "./names.ts";
import type { FirstBuild, OAuth } from "./oauth.ts";
import { WIDGET_HTML } from "./mcp-widget.ts";
import { failureGroups } from "../ops/heal.ts";
import { errorLine } from "../ops/queries.ts";
import { scrub } from "../ops/events.ts";

/**
 * camel bots as an MCP server at /mcp, for apps that build Discord bots from a conversation (the ChatGPT app,
 * plugins/chatgpt): describe a bot, and camel-builder builds it; publish it; get its link to add it to Discord. Callers
 * sign in with OAuth (src/api/oauth.ts) and act as that person, on their own bots only, through the same code as the
 * web app: Bots for bots, Builder for camel-builder (its budget, its rate, its one conversation per person, which the
 * web chat shows whatever started a turn), and the same install link.
 *
 * Stateless JSON-RPC over HTTP POST (Streamable HTTP without sessions or streams): any node answers any request.
 * camel-builder's turns take minutes, longer than a tool call may: a tool that starts one waits up to `turnWaitMs` for
 * it, then answers with its request id, and get_builder_reply waits again. A turn that asks the person something ends
 * there: a question is answered by the next message (message_builder), a publish by publish_bot, anything else on the
 * bot's page in the web app.
 *
 * One widget, the bot card (src/api/mcp-widget.ts): get_bot and publish_bot show it.
 *
 * A first bot can start before any tool is called: on the consent page (src/api/oauth.ts), someone with no bots may say
 * what it should do, and Allow starts camel-builder on it (`startFirstBuild`, one per account ever: mcp_first_builds).
 * The first tool call from any of their grants then answers `building` with the bot and the turn to follow.
 */
export interface McpConfig {
  db: Db;
  oauth: OAuth;
  bots: Bots;
  builder: Builder;
  camelRun: CamelRun;
  publicUrl: string;
  /** The link to Discord's one screen for a bot (src/api/api.ts installLink): valid INSTALL_MINUTES. */
  installLink(user: string, bot: string, guild?: string): Promise<string>;
  /** How long a tool waits for camel-builder's turn before answering that it is still working (40 s). */
  turnWaitMs?: number;
}

/** The tools, in the order tools/list gives them (plugins/chatgpt/build.ts checks the review cases name only these). */
export const TOOL_NAMES = ["list_bots", "get_bot", "create_bot", "message_builder", "get_builder_reply", "publish_bot", "get_install_link"] as const;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const WIDGET_URI = "ui://widget/bot-card-v1.html";
const WIDGET_MIME = "text/html;profile=mcp-app";
const INSTALL_MINUTES = 30;
/** Lines of a bot's test channel a card shows. */
const TRANSCRIPT_LINES = 6;
const TRANSCRIPT_CHARS = 240;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,120}$/;
/**
 * Three first bots that reach a server's members, each built from one create_bot call: list_bots offers them to someone
 * with no bots, and the consent page as one-click choices.
 */
export const STARTERS = [
  { label: "An AI character", description: "An AI character with its own personality that chats with people when they mention it or reply to it" },
  { label: "A trivia game", description: "A trivia game: /trivia asks a question with answer buttons, and it keeps a leaderboard for the server" },
  { label: "A welcome bot", description: "Welcomes each new member in the server's welcome channel with a friendly message and a tip about the server" },
] as const;
/** How far back get_bot looks for a live bot's failures. */
const FAILING_HOURS = 24;
/** Files of one reply given links (present_file), and how long a link works: a day, camelRun's longest. */
const PRESENTED_FILES = 10;
const PRESENTED_LINK_SECONDS = 86_400;
const CORS = {
  "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "access-control-expose-headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
};

const INSTRUCTIONS = `camelBots builds, hosts and installs Discord bots. camel-builder, camelBots' own builder agent, writes each bot's code, tries it in a test channel and saves it; the person publishes it and adds it to a Discord server with its install link.
- To make a bot, call create_bot with what it should do, in the person's words. To change or ask about a bot, call message_builder.
- camel-builder's turns take a minute or more. When a tool answers status "working", call get_builder_reply with its requestId until it is done; tell the person it is still building meanwhile.
- Show camel-builder's reply as it wrote it; don't invent what the bot does. A reply's files (pictures it drew, files it made) come with links: give the person each one's link.
- When camel-builder asks a question, ask the person, then send their answer with message_builder. When it asks to publish, call publish_bot only if the person wants it live.
- Never ask for or pass on Discord bot tokens, client secrets or other credentials: camelBots asks for them on its own pages.
- Adding a bot to a server happens on Discord's own screen: give the person the install link (get_install_link).
- An answer with \`building\` means camel-builder is already building the person's first bot from what they wrote when they connected camelBots: tell them, and call get_builder_reply with building.requestId. Don't create that bot again.
- When get_bot shows failingLately, tell the person what is failing and offer to have camel-builder fix it (message_builder, with the bot).`;

type Owner = { id: string; name: string };
type Annotations = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
interface ToolDef<S extends z.ZodType> {
  name: string; title: string; description: string; input: S; annotations: Annotations; widget?: boolean;
  invoking: string; invoked: string;
  run(owner: Owner, args: z.infer<S>): Promise<{ text?: string; structured: Record<string, unknown> }>;
}

/** An error the tool answers with, as text for the model (not a protocol error). */
class ToolError extends Error {}

const botArg = z.string().trim().min(1).max(64).describe("The bot's name (as list_bots shows it, with or without @) or id");
const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;

export function createMcp(config: McpConfig): (request: Request) => Promise<Response> {
  const { db, oauth, bots, builder, camelRun, publicUrl } = config;
  const turnWaitMs = config.turnWaitMs ?? 40_000;
  const origin = new URL(publicUrl).origin;

  /** The person's bot named `ref` (its id, or its name with or without @). */
  const botOf = async (owner: Owner, ref: string) => {
    const name = ref.replace(/^@/, "").toLowerCase();
    const found = (await bots.list(owner.id)).find(bot => bot.id === ref || bot.name.toLowerCase() === name);
    if (!found) throw new ToolError(`You have no bot called ${ref}. list_bots lists them.`);
    return found;
  };
  type Bot = Awaited<ReturnType<Bots["list"]>>[number];

  /** A bot as tools show it. */
  const view = (bot: Bot) => ({
    id: bot.id, name: bot.name, emoji: bot.avatarEmoji, description: bot.description,
    status: bot.status, publishedVersion: bot.releasedVersion,
    unpublishedChanges: bot.releasedVersion === null ? true : bot.draftChanged,
    app: bot.app ? `its own Discord app, ${bot.app.name}` : "the shared camel app",
    installedIn: bot.bindings.map(binding => ({ server: binding.guildName ?? binding.guildId, channel: binding.allChannels ? "every channel" : binding.channelName ? `#${binding.channelName}` : binding.channelId })),
    page: `${origin}/bots/${bot.id}`,
  });

  /**
   * The bot's install link: Discord's one screen; or, for a bot under its own app that screen can't take (no client
   * secret, or no redirect of ours: Discord would refuse it), its page's link, which invites the app with its plain
   * invite link and picks the channel (GET /bots/:id/add, through sign-in).
   */
  const install = async (owner: Owner, bot: Bot, guild?: string) => {
    try { return { url: await config.installLink(owner.id, bot.id, guild), expiresInMinutes: INSTALL_MINUTES }; }
    catch (error) {
      if (error instanceof ApiError && (error.code === "needs_client_secret" || error.code === "needs_redirect")) {
        return { url: `${origin}/bots/${bot.id}/add`, why: `${bot.name} runs under its own Discord app: the link opens its page on camelBots, which invites ${bot.app?.name ?? "the app"} to a server and picks the channel.` };
      }
      throw error;
    }
  };

  /** The bot card's data: the bot, its install link, and its test channel's last lines. */
  const card = async (owner: Owner, bot: Bot) => {
    const [link, transcript] = await Promise.all([install(owner, bot), bots.runs.transcript(bot.id, TRANSCRIPT_LINES).catch(() => ({ lines: [] as string[] }))]);
    return { bot: view(bot), install: link, testChannel: transcript.lines.map(line => clip(line, TRANSCRIPT_CHARS)) };
  };

  /**
   * How the live version failed in the last FAILING_HOURS, from the `failures` view camel-builder reads (failureGroups):
   * how many, the most common kind (the event and its cause) and its latest error line as `blockers` keeps it (secrets
   * removed, quoted spans emptied, ids folded). No inputs: never what a message said or who sent it. Null when none failed.
   */
  const failingLately = async (bot: Bot) => {
    if (bot.releasedVersion === null) return null;
    const live = (await failureGroups(db, bot.id, FAILING_HOURS, 50)).groups.filter(group => group.live);
    if (!live.length) return null;
    const [top] = live;
    const count = live.reduce((sum, group) => sum + group.count, 0);
    return {
      hours: FAILING_HOURS, count, lastAt: live.map(group => group.lastAt).sort().at(-1),
      kind: top.name ? `${top.event} ${top.name}` : top.event, cause: top.class, latestLine: errorLine(top.error, scrub),
      next: `@${bot.name} failed ${count} time${count === 1 ? "" : "s"} in the last ${FAILING_HOURS} hours. Tell the person, and offer to have camel-builder fix it: message_builder with bot ${bot.name}.`,
    };
  };

  // --- camel-builder's turns ---

  /** What an input asks, for the model to relay. */
  const asked = async (owner: Owner, input: AgentInput) => {
    const detail = input.detail as Record<string, any>;
    if (input.kind === "approval") {
      const tool = String(detail.tool ?? "").replace(/^bot__/, "");
      const bot = typeof detail.arguments?.bot === "string" ? (await bots.list(owner.id)).find(entry => entry.id === detail.arguments.bot) : undefined;
      const named = bot ? `@${bot.name}` : "a bot";
      if (tool === "publish_bot") return { kind: "approval", action: "publish", bot: bot?.name ?? null, message: `camel-builder asks to publish ${named}. If the person wants it live, call publish_bot.` };
      const verb = ({ rollback_bot: "roll back", delete_bot: "delete", uninstall: "remove from a channel", add_all_channels: "add to every channel of a server" } as Record<string, string>)[tool] ?? tool;
      return { kind: "approval", action: verb, bot: bot?.name ?? null, message: `camel-builder asks to ${verb} ${named}. That is confirmed on the bot's page: ${bot ? `${origin}/bots/${bot.id}` : origin}.` };
    }
    if (input.kind === "question") {
      const questions = (detail.questions ?? []) as Array<{ question: string; options?: Array<{ label: string }>; allowOther?: boolean }>;
      return {
        kind: "question", message: input.message || "camel-builder has a question",
        questions: questions.map(question => ({ question: question.question, options: (question.options ?? []).map(option => option.label), ownWords: question.allowOther !== false })),
        next: "Ask the person, then send their answer with message_builder.",
      };
    }
    if (input.kind === "url") return { kind: "link", message: input.message, url: String(detail.url ?? ""), next: "Give the person this link; it opens in their browser." };
    return { kind: input.kind, message: input.message, next: `Answer it in camelBots: ${origin}` };
  };

  /**
   * The files a run presented (present_file: its result's `presented`), each with a link the person can open for a day.
   * The web chat and DMs show them; an MCP client got only the reply, which said a file was there (#349).
   */
  const presentedFiles = async (agent: string, result: unknown): Promise<{ files?: Array<Record<string, unknown>> }> => {
    const list = (result as { presented?: unknown } | null | undefined)?.presented;
    const files = (Array.isArray(list) ? list : []).filter((file): file is Record<string, unknown> => typeof file?.path === "string").slice(0, PRESENTED_FILES);
    if (!files.length) return {};
    return {
      files: await Promise.all(files.map(async file => {
        const path = file.path as string;
        const link = await camelRun.link(agent, path, PRESENTED_LINK_SECONDS).catch(error => {
          console.error(JSON.stringify({ type: "mcp_file_link_failed", agent, error: (error as Error).message }));
          return null;
        });
        return {
          name: path.split("/").pop(), ...(typeof file.contentType === "string" ? { contentType: file.contentType } : {}), ...(typeof file.size === "number" ? { size: file.size } : {}),
          ...(typeof file.caption === "string" && file.caption ? { caption: file.caption } : {}),
          ...(link ? { url: link.url, ...(link.expiresAt ? { expiresAt: new Date(link.expiresAt).toISOString() } : {}) } : { note: `Its link couldn't be made: it is in camel-builder's chat at ${origin}` }),
        };
      })),
    };
  };

  /** Follow a turn (and the runs that resume it) until it ends, asks the person, or `deadline` passes. */
  const follow = async (owner: Owner, agent: string, requestId: string, deadline: number) => {
    let current = requestId;
    for (;;) {
      const left = deadline - Date.now();
      const record = await camelRun.request(agent, current, Math.max(0, Math.min(25, Math.floor(left / 1000))));
      const reply = typeof record.outcome?.result?.reply === "string" && record.outcome.result.reply.trim() ? record.outcome.result.reply : undefined;
      if (record.state === "running") {
        if (deadline - Date.now() < 1000) return { requestId, status: "working", next: "camel-builder is still working: call get_builder_reply with this requestId." };
        continue;
      }
      if (record.status === "input_required") {
        const all = (await builder.pendingInputs(agent)).filter(input => input.requestId === current);
        // An approval about a bot the person doesn't have is declined, not relayed: camel-builder looks again.
        const pending = [];
        for (const input of all) if (!await builder.declineUnknownBot(owner.id, input)) pending.push(input);
        if (all.length && !pending.length) {
          // The run that resumes it, once camelRun has made it (a moment after the answer).
          for (let tries = 0; tries < 20 && deadline - Date.now() > 1000; tries++) {
            const resumed = await camelRun.requestOrNull(agent, resumeId(current));
            if (resumed) { current = resumed.id; break; }
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          continue;
        }
        if (pending.length) return { requestId, status: "needs_you", ...(reply ? { reply } : {}), ...await presentedFiles(agent, record.outcome?.result), asks: await Promise.all(pending.map(input => asked(owner, input))) };
        const resumed = await camelRun.requestOrNull(agent, resumeId(current));
        if (resumed) { current = resumed.id; continue; }
        return { requestId, status: "done", ...(reply ? { reply } : {}), note: "What camel-builder asked was closed unanswered." };
      }
      const failed = record.status === "failed" || record.outcome?.error || record.outcome?.result?.error;
      if (failed && providerRefusal(record.outcome?.result?.error)) return { requestId, status: "failed", ...(reply ? { reply } : {}), error: REFUSAL_MESSAGE };
      if (failed) return { requestId, status: "failed", ...(reply ? { reply } : {}), error: String(record.outcome?.result?.error ?? record.outcome?.error ?? record.error ?? "camel-builder's turn failed") };
      // Out of time (BUILDER_TURN_SECONDS): what it wrote, or that it stopped, and how to go on.
      if ((record.outcome?.result?.stopped ?? record.stopped) === "turn_limit" || record.outcome?.result?.code === "turn_limit") {
        return { requestId, status: "done", reply: reply ?? TURN_LIMIT_REPLY, ...await presentedFiles(agent, record.outcome?.result), note: "camel-builder reached its time limit for one answer. To go on, send it \"continue\" with message_builder." };
      }
      return { requestId, status: "done", reply: reply ?? "", ...await presentedFiles(agent, record.outcome?.result) };
    }
  };

  /** A message to the person's camel-builder, as the web chat and DMs send one: within their limits. */
  const send = async (owner: Owner, raw: string) => {
    // A bot token never goes to the model (it keeps what it's sent).
    if (containsToken(raw)) throw new ToolError(TOKEN_IN_MESSAGE);
    let agent = await builder.ensureAgent(owner.id);
    const refused = await builder.admit(owner.id, agent, "mcp");
    if (refused) throw new ToolError(refused);
    // Other keys are hidden, and the message goes on without them; the person is told (the conversation still has them).
    const masked = maskSecrets(raw, { discordTokens: false });
    const text = masked.text;
    const secrets = masked.hidden.length ? secretsHiddenNotice(masked.hidden, "this ChatGPT conversation") : null;
    if (secrets) console.error(JSON.stringify({ type: "builder_secret_hidden", owner: owner.id, via: "mcp", kinds: masked.hidden }));
    // A plain reply while camel-builder waits on its question answers the question, as in DMs.
    const answering = await answer(owner, agent, text);
    if (answering) return { agent, requestId: answering, team: [] as TeamMessage[], secrets };
    const requestId = `mcp_${randomBytes(12).toString("hex")}`;
    const lead = await builder.lead(owner.id, text);
    const prompt = (to: string) => camelRun.prompt(to, { text: led(lead, ownWords(text)), requestId, from: { id: owner.id, name: owner.name }, metadata: { via: "app" } });
    try {
      try { await prompt(agent); }
      catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        // camelRun no longer has the agent (deleted, say): made again, and sent once more.
        await builder.forgetAgent(owner.id, agent);
        agent = await builder.ensureAgent(owner.id);
        await prompt(agent);
      }
    } catch (error) {
      // Not given to camel-builder after all: they go with the next message.
      await releaseTeamMessages(db, lead.team);
      const status = (error as { status?: number }).status;
      console.error(JSON.stringify({ type: "mcp_builder_send_failed", owner: owner.id, status, error: (error as Error).message }));
      // camelRun's end-user credit (src/app/credits.ts): the person's camel-builder day is used.
      if (creditRefused(error)) throw new ToolError(dailyBuilderLimit(builder.limits.dailyUsd));
      throw new ToolError(status === 402 ? "camel-builder is unavailable right now: the AI service's spending limit has been reached."
        : status === 429 ? "camel-builder is busy; try again in a moment." : "camel-builder couldn't be reached. Try again in a minute.");
    }
    return { agent, requestId, team: lead.team, secrets };
  };

  /** Answer camel-builder's pending question with `text` when it fits every question; the turn it resumes, or null. */
  const answer = async (owner: Owner, agent: string, text: string): Promise<string | null> => {
    const question = (await builder.pendingInputs(agent)).find(input => input.kind === "question");
    const questions = ((question?.detail as { questions?: Array<{ question: string; options: Array<{ label: string }>; multiSelect?: boolean; allowOther?: boolean }> })?.questions ?? []);
    if (!question || !questions.length) return null;
    const answers: Record<string, string | string[]> = {};
    for (const entry of questions) {
      const label = entry.options.find(option => option.label.toLowerCase() === text.trim().toLowerCase())?.label;
      if (!label && entry.allowOther === false) return null;
      const value = label ?? clip(text.trim(), 2_000);
      answers[entry.question] = entry.multiSelect ? [value] : value;
    }
    try { await builder.answerInput(agent, question.id, { action: "accept", content: { answers } }, { id: owner.id, name: owner.name }); }
    catch (error) {
      // Answered or closed just now: the reply goes to camel-builder as a message instead.
      if ((error as { status?: number }).status === 409) return null;
      throw error;
    }
    return question.requestId;
  };

  /** A new bot made from what it should do (its name from `name`, else from the description), not built yet. */
  const makeBot = async (owner: Owner, description: string, name?: string, emoji?: string) => {
    if (containsToken(description)) throw new ToolError(TOKEN_IN_MESSAGE);
    const taken = (await bots.list(owner.id)).map(bot => bot.name);
    // Asked for, a name may be refused (a popular bot's); made up from what it does, it never is.
    // Its summary is kept: never with a key in it (the turn hides them too, and says so).
    const described = maskSecrets(description, { discordTokens: false }).text;
    const unique = uniqueName(name ? nameFromApp(name) : nameFromWords(described), taken);
    const summary = clip(described.replace(/\s+/g, " "), 100);
    const created = await bots.create(owner.id, { name: unique, description: summary, ...(emoji ? { avatarEmoji: emoji } : {}) });
    console.log(JSON.stringify({ type: "mcp_bot_created", owner: owner.id, bot: created.id }));
    return created;
  };
  const buildIt = (bot: { name: string }, description: string) => `@${bot.name} is a new bot. Build it: ${description}`;

  /**
   * The first bot of someone who said on the consent page what it should do (`idea`): made, and camel-builder's turn
   * started, not waited for. Once per account ever; one that couldn't start keeps the idea, for the first tool call.
   */
  const startFirstBuild = async (owner: Owner, idea: string) => {
    const { rowCount } = await db.query("insert into mcp_first_builds (owner) values ($1) on conflict do nothing", [owner.id]);
    if (!rowCount) return;
    let bot: Bot | undefined;
    try {
      bot = await makeBot(owner, idea);
      const { requestId } = await send(owner, buildIt(bot, idea));
      await db.query("update mcp_first_builds set bot = $2, request_id = $3 where owner = $1", [owner.id, bot.id, requestId]);
      console.log(JSON.stringify({ type: "mcp_first_build_started", owner: owner.id, bot: bot.id, request: requestId }));
    } catch (error) {
      await db.query("update mcp_first_builds set bot = $2, idea = $3 where owner = $1", [owner.id, bot?.id ?? null, maskSecrets(idea, { discordTokens: false }).text]);
      console.error(JSON.stringify({ type: "mcp_first_build_failed", owner: owner.id, bot: bot?.id ?? null, error: (error as Error).message }));
    }
  };

  /** The person's consent-page build, claimed by the first tool call of theirs after it (null: none, or claimed). */
  const claimFirstBuild = async (owner: Owner) => {
    const { rows: [row] } = await db.query(`
      with first as (select owner, bot, request_id, idea from mcp_first_builds where owner = $1 and claimed_at is null for update)
      update mcp_first_builds f set claimed_at = now(), idea = null from first where f.owner = first.owner
      returning first.bot, first.request_id, first.idea`, [owner.id]);
    if (!row) return null;
    console.log(JSON.stringify({ type: "mcp_first_build_claimed", owner: owner.id, bot: row.bot, started: !!row.request_id }));
    const bot = row.bot ? (await bots.list(owner.id)).find(entry => entry.id === row.bot) : undefined;
    if (row.request_id && bot) {
      return { bot: view(bot), requestId: row.request_id as string, status: "working", next: `camel-builder is building @${bot.name} from what the person wrote when they connected camelBots. Tell them, and call get_builder_reply with this requestId.` };
    }
    if (!row.idea) return null;
    const idea = row.idea as string;
    return bot
      ? { bot: view(bot), status: "not_started", idea, next: `camel-builder couldn't start on @${bot.name} when the person connected. Send what they asked for with message_builder (bot ${bot.name}).` }
      : { status: "not_started", idea, next: "camel-builder couldn't start on the bot the person asked for when they connected. Make it with create_bot, from their idea." };
  };

  /** Start a turn (or answer camel-builder's question) and follow it a while. */
  const turn = async (owner: Owner, text: string) => {
    const { agent, requestId, team, secrets } = await send(owner, text);
    console.log(JSON.stringify({ type: "mcp_builder_turn", owner: owner.id, request: requestId }));
    const result = { ...await follow(owner, agent, requestId, Date.now() + turnWaitMs), ...(secrets ? { secretsHidden: `Tell the person: ${secrets}` } : {}) };
    // The camel team's messages that went with it, to show the person as the team's (camel-builder knows of them).
    return team.length ? { ...result, teamMessages: team.map(message => ({ from: "camel team", text: message.text, report: message.report })) } : result;
  };

  // --- Tools ---

  const tools: ToolDef<any>[] = [];
  const define = <S extends z.ZodType>(tool: ToolDef<S>) => { tools.push(tool); };
  const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

  define({
    name: "list_bots", title: "List my bots", invoking: "Looking at your bots", invoked: "Your bots",
    description: "List the person's Discord bots on camelBots: each one's name, what it does, whether it is a draft or live (and its published version), unpublished changes, and the servers and channels it is in. With none yet, starters: first bots to suggest.",
    input: z.object({}), annotations: READ,
    async run(owner) {
      const list = (await bots.list(owner.id)).map(view);
      if (list.length) return { structured: { bots: list } };
      // Someone new: a next step, not an empty list to stop at.
      return {
        structured: { bots: list, starters: STARTERS },
        text: "No bots yet. Ask the person what their first bot should do, offering the starters as ideas (each one builds with a single create_bot call), then call create_bot with their choice or their own words.",
      };
    },
  });

  define({
    name: "get_bot", title: "Show a bot", invoking: "Opening the bot", invoked: "Bot status", widget: true,
    description: `One of the person's bots: whether it is a draft or live and its published version, unpublished changes, where it is installed, its link to add it to Discord, the last lines of its test channel (what camel-builder and the person tried), and, when its live version failed in the last ${FAILING_HOURS} hours, failingLately: how often, the most common kind and its latest error line. Shows a card with an Add to Discord button.`,
    input: z.object({ bot: botArg }), annotations: READ,
    async run(owner, args) {
      const bot = await botOf(owner, args.bot);
      const [shown, failing] = await Promise.all([card(owner, bot), failingLately(bot)]);
      return { structured: { ...shown, ...(failing ? { failingLately: failing } : {}) } };
    },
  });

  define({
    name: "create_bot", title: "Create a bot", invoking: "Creating the bot", invoked: "camel-builder is on it",
    description: "Create a new Discord bot from a description of what it should do, and have camel-builder build it: write its code, try it in a test channel and save it. Returns the bot and camel-builder's reply, or status working with a requestId for get_builder_reply. The bot is a draft until published.",
    input: z.object({
      description: z.string().trim().min(1).max(MAX_MESSAGE - 100).describe("What the bot should do, in the person's words"),
      name: z.string().trim().max(32).optional().describe("Its name and slash command, e.g. dice-roller (lowercase letters, digits, - and _). Made from the description when left out"),
      emoji: z.string().trim().min(1).max(16).optional().describe("One emoji for its picture"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async run(owner, args) {
      const created = await makeBot(owner, args.description, args.name, args.emoji);
      return { structured: { bot: view(created), builder: await turn(owner, buildIt(created, args.description)) } };
    },
  });

  define({
    name: "message_builder", title: "Message camel-builder", invoking: "Asking camel-builder", invoked: "camel-builder answered",
    description: "Send camel-builder a message: change a bot, fix it, try it, ask how it works, or answer camel-builder's question. Returns its reply, or status working with a requestId for get_builder_reply. It changes only the bot's draft: the live bot and its published versions stay as they are until publish_bot. Nothing this tool does deletes a bot or changes what is live. teamMessages, when there are any, are messages to the person from the camel team (the people who run camelBots): show them to the person as the team's, not camel-builder's.",
    input: z.object({
      message: z.string().trim().min(1).max(MAX_MESSAGE - 100).describe("The person's message, in their words"),
      bot: botArg.optional().describe("The bot it is about (name or id), when there is one"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async run(owner, args) {
      let text = args.message;
      if (args.bot) {
        const bot = await botOf(owner, args.bot);
        if (!new RegExp(`@${bot.name}\\b`, "i").test(text)) text = `@${bot.name} ${text}`;
      }
      return { structured: { builder: await turn(owner, text) } };
    },
  });

  define({
    name: "get_builder_reply", title: "Get camel-builder's reply", invoking: "Checking on camel-builder", invoked: "camel-builder's reply",
    description: "Wait for camel-builder's reply to a turn create_bot or message_builder started (status working): up to about 40 seconds, then its reply, what it asks, or status working again.",
    input: z.object({ requestId: z.string().regex(REQUEST_ID).describe("The requestId a tool answered") }),
    annotations: READ,
    async run(owner, args) {
      const { rows: [row] } = await db.query("select agent from builder_agents where owner = $1", [owner.id]);
      if (!row) throw new ToolError("No such request");
      const known = await camelRun.requestOrNull(row.agent, args.requestId);
      if (!known) throw new ToolError("No such request: it is from another account, or too old.");
      return { structured: { builder: await follow(owner, row.agent, args.requestId, Date.now() + turnWaitMs) } };
    },
  });

  define({
    name: "publish_bot", title: "Publish a bot", invoking: "Publishing", invoked: "Published", widget: true,
    description: "Publish a bot: release its saved code as a new version, which then runs live in every server and channel it is in. Refused, with the problems, when the saved code doesn't check clean. Returns its card, with the link to add it to Discord.",
    input: z.object({ bot: botArg }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async run(owner, args) {
      const bot = await botOf(owner, args.bot);
      const version = await bots.release(bot.id, undefined, owner.id);
      console.log(JSON.stringify({ type: "mcp_bot_published", owner: owner.id, bot: bot.id, version: version.version }));
      const now = await bots.get(owner.id, bot.id);
      // The top drop-off: published, never added, then silence. Said where the model reads it, as the card says it.
      const next = now.bindings.length ? {} : { next: `${bot.name} is in no channel yet, so it answers nobody: a bot only answers in the channels it's added to. Tell the person, and give them the Add to Discord link (install.url).` };
      return { structured: { published: version.version, ...(version.warnings ? { warnings: version.warnings } : {}), ...next, ...(await card(owner, now)) } };
    },
  });

  define({
    name: "get_install_link", title: "Get the install link", invoking: "Making the link", invoked: "Install link",
    description: `The link that adds a bot to a Discord server: it opens Discord's own screen, where the person picks a server they manage, then the bot's page in camel bots, where they pick its channel. Valid ${INSTALL_MINUTES} minutes. A draft is published as it is added.`,
    input: z.object({ bot: botArg, serverId: z.string().regex(/^\d{15,21}$/).optional().describe("Only this Discord server's id, when the person named one") }),
    annotations: READ,
    async run(owner, args) {
      const bot = await botOf(owner, args.bot);
      return { structured: { bot: { id: bot.id, name: bot.name }, install: await install(owner, bot, args.serverId) } };
    },
  });

  if (tools.map(tool => tool.name).join() !== TOOL_NAMES.join()) throw new Error("TOOL_NAMES is out of date");
  const firstBuild: FirstBuild = {
    starters: STARTERS,
    async offered(owner) {
      const { rows: [row] } = await db.query("select not exists (select 1 from app_bots where owner = $1) and not exists (select 1 from mcp_first_builds where owner = $1) as offered", [owner]);
      return row.offered;
    },
    start: startFirstBuild,
  };
  oauth.firstBuild = firstBuild;
  const toolList = tools.map(tool => ({
    name: tool.name, title: tool.title, description: tool.description,
    inputSchema: (({ $schema: _, ...schema }) => schema)(z.toJSONSchema(tool.input, { io: "input" }) as Record<string, unknown>),
    annotations: { title: tool.title, ...tool.annotations },
    _meta: {
      "openai/toolInvocation/invoking": tool.invoking, "openai/toolInvocation/invoked": tool.invoked,
      ...(tool.widget ? { ui: { resourceUri: WIDGET_URI }, "openai/outputTemplate": WIDGET_URI, "openai/widgetAccessible": true } : {}),
    },
  }));
  const widgetMeta = {
    ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
    "openai/widgetDescription": "A camelBots bot: its name, whether it is live, where it is installed, and an Add to Discord button.",
    "openai/widgetPrefersBorder": true,
    "openai/widgetCSP": { connect_domains: [], resource_domains: [] },
  };

  const call = async (owner: Owner, name: string, args: unknown) => {
    const tool = tools.find(entry => entry.name === name);
    if (!tool) return { content: [{ type: "text", text: `No tool ${name}` }], isError: true };
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { content: [{ type: "text", text: `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}` }], isError: true };
    }
    try {
      const building = await claimFirstBuild(owner);
      let text: string | undefined, structured: Record<string, unknown>;
      if (building?.requestId && name === "create_bot") {
        // A bot asked for again (the model's call from before they connected, say): the one building, not a second.
        const agent = await builder.ensureAgent(owner.id);
        structured = {
          bot: building.bot, builder: await follow(owner, agent, building.requestId, Date.now() + turnWaitMs),
          note: "camel-builder was already building this bot from what the person wrote when they connected camelBots, so no other bot was made. If they asked for something else, send it with message_builder.",
        };
      } else {
        ({ text, structured } = await tool.run(owner, parsed.data));
        if (building) structured = { ...structured, building };
      }
      return { content: [{ type: "text", text: text ? `${text}\n${JSON.stringify(structured)}` : JSON.stringify(structured) }], structuredContent: structured };
    } catch (error) {
      if (error instanceof ToolError || error instanceof ApiError) return { content: [{ type: "text", text: error.message }], isError: true };
      console.error(JSON.stringify({ type: "mcp_tool_failed", tool: name, owner: owner.id, error: (error as Error).message }));
      return { content: [{ type: "text", text: "Something went wrong in camelBots. Try again in a moment." }], isError: true };
    }
  };

  /** One JSON-RPC message's answer (null for a notification). */
  const answerMessage = async (owner: Owner, message: any): Promise<object | null> => {
    if (!message || typeof message !== "object" || typeof message.method !== "string") return { jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "Invalid request" } };
    if (message.id === undefined || message.id === null) return null;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
    const params = message.params ?? {};
    switch (message.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" && PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0];
        return ok({ protocolVersion: asked, capabilities: { tools: { listChanged: false }, resources: { listChanged: false } }, serverInfo: { name: "camelbots", title: "camelBots", version: "1.0.0" }, instructions: INSTRUCTIONS });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: toolList });
      case "tools/call": return ok(await call(owner, String(params.name ?? ""), params.arguments));
      case "resources/list": return ok({ resources: [{ uri: WIDGET_URI, name: "bot-card", title: "Bot card", mimeType: WIDGET_MIME, _meta: widgetMeta }] });
      case "resources/templates/list": return ok({ resourceTemplates: [] });
      case "resources/read":
        if (params.uri !== WIDGET_URI) return { jsonrpc: "2.0", id: message.id, error: { code: -32002, message: "Resource not found" } };
        return ok({ contents: [{ uri: WIDGET_URI, mimeType: WIDGET_MIME, text: WIDGET_HTML, _meta: widgetMeta }] });
      case "prompts/list": return ok({ prompts: [] });
      default: return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  };

  const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...(body === null ? {} : { "content-type": "application/json" }), "cache-control": "no-store", ...CORS, ...headers } });

  return async request => {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-max-age": "86400" } });
    const authorization = request.headers.get("authorization");
    const principal = await oauth.authenticate(authorization);
    if (!principal) {
      const metadata = `${oauth.reached(request)}/.well-known/oauth-protected-resource/mcp`;
      return reply({ error: authorization ? "invalid_token" : "unauthorized", error_description: authorization ? "The token is invalid, expired or revoked" : "Sign in with OAuth" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${metadata}"${authorization ? ", error=\"invalid_token\"" : ""}, scope="bots"`,
      });
    }
    // Stateless: no session, and no stream to open between requests.
    if (request.method !== "POST") return reply({ jsonrpc: "2.0", error: { code: -32000, message: "This server is stateless: POST each message" }, id: null }, 405, { allow: "POST" });
    let body: any;
    try { body = await request.json(); } catch { return reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
    const { rows: [user] } = await db.query("select id, name from users where id = $1", [principal.owner]);
    if (!user) return reply({ error: "invalid_token", error_description: "The account no longer exists" }, 401);
    const owner = { id: user.id as string, name: user.name as string };
    const messages = Array.isArray(body) ? body : [body];
    const answers = (await Promise.all(messages.map(message => answerMessage(owner, message)))).filter(answer => answer !== null);
    if (!answers.length) return reply(null, 202);
    return reply(Array.isArray(body) ? answers : answers[0]);
  };
}
