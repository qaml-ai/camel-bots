import { DiscordApiError, RateLimitedError } from "../discord/rest.ts";
import { VerdictCache } from "../discord/verdict-cache.ts";
import { hasTransferSchema } from "../app/transfer-schema.ts";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AgentInput } from "@camelai/run";
import type { Db } from "../db.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { TOKEN_IN_MESSAGE, containsToken } from "../discord/apps.ts";
import { REFUSAL_MESSAGE, providerRefusal } from "../app/refusal.ts";
import { MAX_MESSAGE, TURN_LIMIT_REPLY, builderDayUsed, choiceForm, led, type Builder } from "./builder.ts";
import { creditRefused, creditStopped, refusedAtStart } from "../app/credits.ts";
import { MADE_WITH_OFF_CREDITS, MADE_WITH_OFF_DAYS, storeUrl, type PaidCredits } from "../app/credit-skus.ts";
import { creditsPageUrl } from "../app/credit-ledger.ts";
import { maskSecrets, secretsHiddenNotice } from "../shared/secrets.ts";
import { tierLimitMessage } from "../app/tier-gates.ts";
import { ownWords, releaseTeamMessages, type TeamMessage } from "./team-messages.ts";
import type { Bots } from "./bots.ts";
import type { Brief } from "./bot-managers.ts";
import { ApiError, readBodyBytes } from "./http.ts";
import { nameFromApp, nameFromWords, uniqueName } from "./names.ts";
import type { FirstBuild, OAuth } from "./oauth.ts";
import { clientOfAgent } from "./oauth-counts.ts";
import { WIDGET_HTML } from "./mcp-widget.ts";
import { chatsInDms } from "../shared/no-server.ts";
import { failureGroups } from "../ops/heal.ts";
import { errorLine } from "../ops/queries.ts";
import { scrub } from "../ops/events.ts";
import { helloChannelOf } from "./first-users.ts";
import { ALL_CHANNELS } from "../discord/index.ts";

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
 * One widget, the bot card (src/api/mcp-widget.ts): get_bot, publish_bot and add_to_channel show it.
 *
 * A first bot can start before any tool is called: on the consent page (src/api/oauth.ts), someone with no bots may say
 * what it should do, and Allow starts camel-builder on it (`startFirstBuild`, one per account ever: mcp_first_builds).
 * The first tool call from any of their grants then answers `building` with the bot and the turn to follow.
 *
 * Logged for the funnel (docs/operations/README.md, "Reading the logs"), ids, counts and codes only, never what anyone
 * wrote: `mcp_session` (initialize and tools/list), `mcp_call` (each tools/call), `mcp_turn_delivered` (a turn's end
 * reached the client) and `mcp_turn_abandoned` (no client fetched it), from mcp_turns.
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
  /** camel-builder's open install requests for the bot, answered by an add here (Builder.pickedHere): whether one went on. */
  pickedHere?(owner: string, bot: string, guild: string, channel: string): Promise<boolean>;
  /** The bot's hello offered at its first go-live (FirstUsers.offer), as a DM card unless camel-builder's turn went on. */
  helloOffer?(owner: string, bot: string, resumed: boolean): Promise<void>;
  /** How long a tool waits for camel-builder's turn before answering that it is still working (40 s). */
  turnWaitMs?: number;
  /**
   * Paid credits (docs/paid-credits.md), there only when CREDIT_SKUS is set: a used-up camel-builder day says so in the
   * free AI's words, with the store's link (credits are bought in Discord). Absent, as before.
   */
  paidCredits?: PaidCredits;
}

/** The tools, in the order tools/list gives them (plugins/chatgpt/build.ts checks the review cases name only these). */
export const TOOL_NAMES = ["list_bots", "get_bot", "create_bot", "message_builder", "get_builder_reply", "publish_bot", "get_install_link", "add_to_channel", "record_card_event"] as const;
/**
 * What the bot card notes through record_card_event (`mcp_card_event`): shown (once a card), its server picker shown,
 * Add to Discord or Another server pressed (Discord's screen), a known server picked, Open in Discord pressed.
 */
const CARD_EVENTS = ["rendered", "picker_shown", "discord_pressed", "server_picked", "open_in_discord"] as const;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const WIDGET_URI = "ui://widget/bot-card-v2.html";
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
/** A turn whose end no client fetched this long after it started is abandoned (a turn runs 300 s at most). */
const ABANDONED_MINUTES = 15;
/** How often a node looks for abandoned turns (on a request: no timer), and how long mcp_turns rows are kept. */
const TURN_SWEEP_MS = 10 * 60_000;
/** ops_state key throttling MCP turn/install sweeps across stateless Worker invocations. */
export const MCP_SWEPT_AT_KEY = "mcp_swept_at";
const TURN_DAYS = 30;
/** How long bot_installs rows are kept, and so how long a server added on Discord's screen is offered again. */
const INSTALLS_DAYS = 90;
/** Client names and versions, as logged (a client names itself). */
const CLIENT_CHARS = 60;
/** Per-account cap on bots created via MCP (matches MAX_BOTS in src/api/builder.ts). */
const MAX_MCP_BOTS = 100;
/** Max JSON-RPC POST payload size and JSON-RPC batch array length on /mcp. */
const MAX_MCP_BODY_BYTES = 256 * 1024;
const MAX_MCP_BATCH = 5;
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
- To add a bot to Discord: add_to_channel lists servers where they authorized an install or can manage the server, and puts it in a channel there. For another server, give the install link (get_install_link): Discord's own screen picks the server, then the page it returns to picks the channel. The bot's card does either.
- An answer with \`building\` means camel-builder is already building the person's first bot from what they wrote when they connected camelBots: tell them, and call get_builder_reply with building.requestId. Don't create that bot again.
- When get_bot shows failingLately, tell the person what is failing and offer to have camel-builder fix it (message_builder, with the bot).`;

/** Who calls: the person, and their client's registered name (for logs). */
type Owner = { id: string; name: string; client: string };
type Annotations = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
interface ToolDef<S extends z.ZodType> {
  /**
   * `widget`: shows the bot card. `fromCard`: the card may call it (window.openai.callTool) without showing the card.
   * `cardOnly`: hidden from the model ("openai/visibility": "private"), for the card alone.
   */
  name: string; title: string; description: string; input: S; annotations: Annotations; widget?: boolean; fromCard?: boolean; cardOnly?: boolean;
  invoking: string; invoked: string;
  /** `log`: more for the call's mcp_call line (a poll's number; `outcome` and `code` when it answered a refusal). */
  run(owner: Owner, args: z.infer<S>): Promise<{ text?: string; structured: Record<string, unknown>; log?: Record<string, unknown> }>;
}

/**
 * An error the tool answers with, as text for the model (not a protocol error). `code`, for mcp_call: rate, credits,
 * token_in_message, no_bot, no_request, not_your_server, busy, unreachable, service_limit.
 */
class ToolError extends Error {
  readonly code: string;
  /** True when the failure occurred before CamelRun could have accepted a run (safe to delete a newly created draft bot). */
  readonly preAccept: boolean;
  constructor(message: string, code: string, preAccept = false) { super(message); this.code = code; this.preAccept = preAccept; }
}

/** Whether a send failure is a definitive pre-accept rejection (not an ambiguous 5xx/408/network/timeout error). */
function isDefinitivePreAcceptRejection(error: unknown): boolean {
  if (error instanceof ToolError) return error.preAccept;
  if (error instanceof ApiError) return error.status >= 400 && error.status < 500 && error.status !== 408;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

const botArg = z.string().trim().min(1).max(64).describe("The bot's name (as list_bots shows it, with or without @) or id");
/**
 * How a turn ended, for the logs alone: a credit stop reads `done` to the client, but `refused` here. A symbol, so it
 * goes through the spreads to `call` and never into what the client is sent (JSON leaves symbols out).
 */
const ENDED = Symbol("ended");
interface TurnEnd { outcome?: string; code?: string; status?: string; partial?: boolean; reason?: string; stopped?: string }

/** Why a turn failed, as a code: camelRun's, or the class of its error, never the error's words (they can echo a message). */
function failureReason(record: { outcome?: { error?: unknown; result?: { error?: unknown; code?: unknown; stopped?: unknown; modelError?: { errorClass?: unknown } } } }): string {
  const { error, result } = record.outcome ?? {};
  for (const name of [result?.code, result?.modelError?.errorClass, result?.stopped]) if (typeof name === "string" && name) return name;
  if (refusedAtStart(error)) return `refused_${refusedAtStart(error)}`;
  if (/Compaction failed|Summarization failed/i.test(String(result?.error ?? error ?? ""))) return "compaction";
  return error ? "runtime" : "unknown";
}

const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;

const cachedMcpInputSchemas = new WeakMap<z.ZodType, Record<string, unknown>>();

const manageGuildVerdicts = new VerdictCache<boolean | "throttled">(5 * 60_000);

/** Offer private installs the person authorized. For a server known only through a binding, ask Discord if they manage it. */
export async function installServers(db: Db, bots: Pick<Bots, "managesInstallServer">, owner: string, app: string | null, bot: string, requested?: string) {
  const transfers = await hasTransferSchema(db);
  const { rows } = await db.query(`
    with mine as (
      select g.guild, d.name as bot, false as authorized, false as recent_install from discord_bindings g join app_bots b using (bot) join discord_bots d using (bot)
      where b.owner = $1 and d.app is not distinct from $2
        and not exists (select 1 from bot_public_servers p where p.bot = g.bot and p.guild = g.guild)
      union all
      select guild, null, ${transfers ? "coalesce(installer_verified_at > now() - interval '7 days', false)" : "false"},
        ${transfers ? `installer_verified_at is not null and at > now() - interval '${INSTALL_MINUTES} minutes'` : "false"}
      from bot_installs i where owner = $1 and app is not distinct from $2 and via is distinct from 'public'
        and not exists (select 1 from bot_public_servers p where p.bot = i.bot and p.guild = i.guild) and at > now() - make_interval(days => $3))
    select m.guild, coalesce(s.name, m.guild) as name, s.member_count, (bool_or(m.authorized) ${transfers ? `or exists (select 1 from install_manage_verdicts v where v.owner = $1
        and v.app = coalesce($2, '') and v.guild = m.guild and v.checked_at > now() - interval '7 days')` : ""}) as authorized,
      bool_or(m.recent_install) as recent_install, coalesce(array_agg(distinct m.bot) filter (where m.bot is not null), '{}') as bots
    from mine m left join discord_guilds s on s.guild = m.guild
    where $2::text is not null or coalesce(s.installed, false)
    group by m.guild, s.name, s.member_count order by bool_or(m.authorized) desc, count(m.bot) desc, s.name, m.guild`, [owner, app, INSTALLS_DAYS]);
  const target = requested && (rows.find(row => row.guild === requested) ?? rows.find(row => row.name.toLowerCase() === requested.toLowerCase()));
  const allowed = [];
  let checks = 0;
  for (const row of target ? [target, ...rows.filter(row => row !== target)] : rows) {
    const binding = row === target;
    // The picker resolves a supplied name to one guild. Never substitute another guild with the same name.
    if (requested && !binding && row.name.toLowerCase() === requested.toLowerCase()) continue;
    const key = JSON.stringify([app, owner, row.guild]);
    const cached = manageGuildVerdicts.get(key);
    const authorized = row.recent_install || (!binding && (cached ?? row.authorized) === true);
    if (!authorized) {
      if (cached === "throttled" || (!binding && (requested || cached === false || checks >= 3))) continue;
      checks++;
      let manages: boolean;
      try { manages = await bots.managesInstallServer(owner, app, row.guild, bot); }
      catch (error) {
        if (error instanceof RateLimitedError) {
          manageGuildVerdicts.set(key, "throttled", error.retryAfterMs);
          continue;
        }
        if (!(error instanceof DiscordApiError) || error.status >= 500) continue;
        if (error.status === 429) {
          const seconds = Number((error.body as { retry_after?: number })?.retry_after);
          manageGuildVerdicts.set(key, "throttled", seconds > 0 ? seconds * 1000 : 60_000);
          continue;
        }
        manages = false;
      }
      manageGuildVerdicts.set(key, manages);
      if (transfers) {
        if (manages) await db.query(`insert into install_manage_verdicts (owner,app,guild) values ($1,$2,$3)
          on conflict (owner,app,guild) do update set checked_at = now()`, [owner, app ?? "", row.guild]);
        else {
          await db.query("delete from install_manage_verdicts where owner = $1 and app = $2 and guild = $3", [owner, app ?? "", row.guild]);
          await db.query(`update bot_installs set installer_verified_at = null where owner = $1 and app is not distinct from $2
            and guild = $3 and installer_verified_at is not null`, [owner, app, row.guild]);
        }
      }
      if (!manages) continue;
    }
    allowed.push(row);
    if (allowed.length === 20) break;
  }
  return allowed.map(row => ({
    id: row.guild as string, name: row.name as string, members: row.member_count as number | null, bots: (row.bots as string[]).sort(),
  }));
}

export function createMcp(config: McpConfig): (request: Request) => Promise<Response> {
  const { db, oauth, bots, builder, camelRun, publicUrl, paidCredits } = config;
  const turnWaitMs = config.turnWaitMs ?? 40_000;
  const origin = new URL(publicUrl).origin;

  /** camel-builder's day used up: with paid credits on, where credits are bought follows, links that open anywhere. */
  const withStore = (text: string) =>
    paidCredits ? `${text} Buy credits in camelBot's store in Discord (${storeUrl(paidCredits.applicationId)}) or on the web at ${creditsPageUrl(publicUrl)}.` : text;
  /** The same for `owner`, with when their AI comes back (Builder.dayUsedFor: the day's, the month's or their plan's). */
  const dayUsed = async (owner: string) =>
    withStore(await builder.dayUsedFor?.(owner).catch(() => undefined) ?? builderDayUsed(paidCredits, builder.limits.dailyUsd));

  /** The person's bot named `ref` (its id, or its name with or without @). */
  const botOf = async (owner: Owner, ref: string) => {
    const name = ref.replace(/^@/, "").toLowerCase();
    const found = (await bots.list(owner.id)).find(bot => bot.id === ref || bot.name.toLowerCase() === name);
    if (!found) throw new ToolError(`You have no bot called ${ref}. list_bots lists them.`, "no_bot");
    return found;
  };
  type Bot = Awaited<ReturnType<Bots["list"]>>[number];

  /** A bot as tools show it. */
  const view = (bot: Bot) => ({
    id: bot.id, name: bot.name, emoji: bot.avatarEmoji, description: bot.description,
    status: bot.status, publishedVersion: bot.releasedVersion,
    unpublishedChanges: bot.releasedVersion === null ? true : bot.draftChanged,
    app: bot.app ? `its own Discord app, ${bot.app.name}` : "the shared camel app",
    installedIn: bot.bindings.map(binding => ({
      server: binding.guildName ?? binding.guildId, channel: binding.allChannels ? "every channel" : binding.channelName ? `#${binding.channelName}` : binding.channelId,
      serverId: binding.guildId, ...(binding.channelId ? { channelId: binding.channelId } : {}),
    })),
    page: `${origin}/bots/${bot.id}`,
    // The person can talk to it in their Discord DMs with camelBot (src/shared/no-server.ts), in a server or not.
    chatsInDms: chatsInDms(bot),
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

  const servers = (owner: Owner, bot: Bot, requested?: string) => installServers(db, bots, owner.id, bot.app?.id ?? null, bot.id, requested);
  type Server = Awaited<ReturnType<typeof servers>>[number];

  /** A server's text channels the bot's app can see there, for the card to pick from: the server's general one suggested. */
  const pickerFor = async (owner: Owner, bot: Bot, server: Server) => {
    const listing = await bots.channels(server.id, bot.id, { actor: owner.id });
    const suggested = helloChannelOf(listing, await bots.systemChannel(server.id, bot.id, owner.id).catch(() => null));
    return { listing, picker: { server: { id: server.id, name: server.name, members: server.members }, channels: listing.map(channel => ({ id: channel.id, name: `#${channel.name}`, category: channel.category })), suggested: suggested?.id ?? null } };
  };

  /**
   * The bot card's data: the bot, its install link, the servers it can go in from the card, and its test channel's last
   * lines. Added to a server on Discord's screen in the last INSTALL_MINUTES but in no channel there yet (the person came
   * back without picking one on the page it returned to): that server's channels to pick (`picker`), so the card asks.
   */
  const card = async (owner: Owner, bot: Bot, knownServers?: Server[]) => {
    const { rows: others } = await db.query("select guild from bot_public_servers where bot = $1", [bot.id]);
    bot = { ...bot, bindings: bot.bindings.filter(binding => !others.some(row => row.guild === binding.guildId)) };
    const [link, known, transcript, { rows: [recent] }] = await Promise.all([
      install(owner, bot), knownServers ?? servers(owner, bot), bots.runs.transcript(bot.id, TRANSCRIPT_LINES).catch(() => ({ lines: [] as string[] })),
      db.query("select guild from bot_installs i where bot = $1 and owner = $2 and via is distinct from 'public' and not exists (select 1 from bot_public_servers p where p.bot = i.bot and p.guild = i.guild) and at > now() - make_interval(mins => $3) order by at desc limit 1", [bot.id, owner.id, INSTALL_MINUTES]),
    ]);
    const added = recent && !bot.bindings.some(binding => binding.guildId === recent.guild) ? known.find(server => server.id === recent.guild) : undefined;
    const picker = added ? await pickerFor(owner, bot, added).then(found => found.picker, () => null) : null;
    return { bot: view(bot), install: link, servers: known, ...(picker ? { picker } : {}), testChannel: transcript.lines.map(line => clip(line, TRANSCRIPT_CHARS)) };
  };

  /**
   * camel-builder's turns from here, in mcp_turns, for the funnel's logs: started (or started over, by an answer to its
   * question), polled (get_builder_reply), delivered (its end reached the client: `mcp_turn_delivered`, once), and
   * abandoned (`mcp_turn_abandoned`: nothing fetched its end within ABANDONED_MINUTES; `sweep`). A write that fails is
   * logged and the call goes on.
   */
  const turns = {
    safely: async <T>(what: string, run: () => Promise<T>): Promise<T | null> => {
      try { return await run(); }
      catch (error) { console.error(JSON.stringify({ type: "mcp_turn_log_failed", what, error: (error as Error).message })); return null; }
    },
    started: (owner: Owner, agent: string, requestId: string) => turns.safely("started", () => db.query(`
      insert into mcp_turns (request_id, owner, agent) values ($1, $2, $3)
      on conflict (request_id) do update set started_at = now(), polls = 0, delivered_at = null, status = null, abandoned_at = null where mcp_turns.owner = excluded.owner`,
      [requestId, owner.id, agent])),
    polled: async (owner: Owner, requestId: string) => (await turns.safely("polled", () => db.query(
      "update mcp_turns set polls = polls + 1 where request_id = $1 and owner = $2 returning polls", [requestId, owner.id])))?.rows[0]?.polls as number | undefined ?? null,
    delivered: async (owner: Owner, result: { requestId: string; status: string; asks?: Array<{ kind: string; action?: string }>; files?: unknown[]; [ENDED]?: TurnEnd }) => {
      if (result.status === "working") return;
      const ended = result[ENDED] ?? {};
      const status = ended.status ?? result.status;
      const found = await turns.safely("delivered", () => db.query(`
        update mcp_turns set delivered_at = now(), status = $3 where request_id = $1 and owner = $2 and delivered_at is null
        returning polls, extract(epoch from now() - started_at) * 1000 as wait_ms, abandoned_at is not null as late`, [result.requestId, owner.id, status]));
      const row = found?.rows[0];
      if (!row) return;
      console.log(JSON.stringify({
        type: "mcp_turn_delivered", owner: owner.id, client: owner.client, request: result.requestId, ...ended, status, polls: row.polls, waitMs: Math.round(Number(row.wait_ms)),
        ...(result.asks?.length ? { asks: result.asks.map(ask => ask.action ? `${ask.kind}:${ask.action}` : ask.kind) } : {}), ...(result.files?.length ? { files: result.files.length } : {}), ...(row.late ? { late: true } : {}),
      }));
    },
  };
  let sweptAt = 0;
  const claimSweep = async (now: Date): Promise<{ claimed: boolean; updatedAt: number | null }> => {
    const secs = Math.max(1, Math.floor(TURN_SWEEP_MS / 1000));
    try {
      const { rows: [row] } = await db.query<{ claimed: boolean; updated_at: Date | string }>(
        `with claimed as (
           insert into ops_state (key, value, updated_at) values ($1, $2, $3::timestamptz)
           on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at
           where ops_state.updated_at <= $3::timestamptz - make_interval(secs => $4)
           returning updated_at
         )
         select true as claimed, updated_at from claimed
         union all
         select false as claimed, updated_at from ops_state where key = $1 and not exists (select 1 from claimed)`,
        [MCP_SWEPT_AT_KEY, now.toISOString(), now, secs],
      );
      if (!row) return { claimed: false, updatedAt: null };
      const updatedAt = row.updated_at instanceof Date ? row.updated_at.getTime() : Date.parse(String(row.updated_at));
      return { claimed: row.claimed === true, updatedAt: Number.isNaN(updatedAt) ? null : updatedAt };
    } catch (error) {
      if ((error as { code?: string })?.code === "42P01") return { claimed: true, updatedAt: now.getTime() };
      throw error;
    }
  };
  /** At most every TURN_SWEEP_MS across nodes/workers: turns nobody fetched, each logged once (and whether camelRun finished it); old rows go. */
  const sweep = async () => {
    const nowMs = Date.now();
    if (nowMs - sweptAt < TURN_SWEEP_MS) return;
    const gate = await claimSweep(new Date(nowMs));
    if (!gate.claimed) {
      if (gate.updatedAt !== null) sweptAt = gate.updatedAt > nowMs - TURN_SWEEP_MS ? gate.updatedAt : nowMs;
      return;
    }
    sweptAt = nowMs;
    const { rows } = await db.query(`
      update mcp_turns set abandoned_at = now() where request_id in (
        select request_id from mcp_turns where delivered_at is null and abandoned_at is null and started_at < now() - make_interval(mins => $1)
        order by started_at limit 100 for update skip locked)
      returning request_id, owner, agent, polls`, [ABANDONED_MINUTES]);
    for (const row of rows) {
      const record = await camelRun.requestOrNull(row.agent, row.request_id).catch(() => undefined);
      console.log(JSON.stringify({ type: "mcp_turn_abandoned", owner: row.owner, request: row.request_id, polls: row.polls, finished: record === undefined ? null : !!record && record.state !== "running", status: record?.status ?? null }));
    }
    await db.query("delete from mcp_turns where started_at < now() - make_interval(days => $1)", [TURN_DAYS]);
    if (await hasTransferSchema(db)) await db.query("delete from install_manage_verdicts where checked_at <= now() - interval '7 days'");
    await db.query("delete from bot_installs where at < now() - make_interval(days => $1)", [INSTALLS_DAYS]);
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
    const choices = choiceForm(input);
    if (choices) {
      const title = input.message.split("\n\n")[0];
      return { kind: "question", message: input.message, questions: [{ question: title, options: choices.options.map(option => option.title), ownWords: false }], next: "Ask the person, then send their answer with message_builder." };
    }
    if (input.kind === "approval") {
      const tool = String(detail.tool ?? "").replace(/^bot__/, "");
      const bot = typeof detail.arguments?.bot === "string" ? (await bots.list(owner.id)).find(entry => entry.id === detail.arguments.bot) : undefined;
      const named = bot ? `@${bot.name}` : "a bot";
      if (tool === "publish_bot") return { kind: "approval", action: "publish", bot: bot?.name ?? null, message: `camel-builder asks to publish ${named}. If the person wants it live, call publish_bot.` };
      const card = `Confirm on the card in the camelBots web chat (${origin}) or in your camelBot DMs.`;
      // set_made_with: which way, and the charge its card shows (src/api/builder.ts).
      if (tool === "set_made_with") {
        const on = detail.arguments?.shown === true;
        const charge = on ? "" : detail.arguments?.credits === 0 ? ", free right now" : `, for ${MADE_WITH_OFF_CREDITS} credits now and ${MADE_WITH_OFF_CREDITS} every ${MADE_WITH_OFF_DAYS} days`;
        return { kind: "approval", action: on ? "put back Made with camelAI" : "take off Made with camelAI", bot: bot?.name ?? null, message: `camel-builder asks to ${on ? "put “Made with camelAI” back on" : "take “Made with camelAI” off"} ${named}${charge}. ${card}` };
      }
      const verb = ({
        rollback_bot: "roll back", delete_bot: "delete", uninstall: "remove from a channel", add_all_channels: "add to every channel of a server",
        invite_editor: "invite someone to edit", remove_bot_secret: "remove a saved secret from", turn_off_public_link: "turn off the public link for",
      } as Record<string, string>)[tool] ?? tool;
      const leave = tool === "turn_off_public_link" && detail.arguments?.leaveServers === true ? " The bot will leave every server that added it with the link." : "";
      return { kind: "approval", action: verb, bot: bot?.name ?? null, message: `camel-builder asks to ${verb} ${named}.${leave} ${card}` };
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
  const presentedFiles = async (_agent: string, result: unknown): Promise<{ files?: Array<Record<string, unknown>> }> => {
    const list = (result as { presented?: unknown } | null | undefined)?.presented;
    const files = (Array.isArray(list) ? list : []).filter((file): file is Record<string, unknown> => typeof file?.path === "string").slice(0, PRESENTED_FILES);
    if (!files.length) return {};
    return {
      files: files.map(file => {
        const path = file.path as string;
        return {
          name: path.split("/").pop(), ...(typeof file.contentType === "string" ? { contentType: file.contentType } : {}), ...(typeof file.size === "number" ? { size: file.size } : {}),
          ...(typeof file.caption === "string" && file.caption ? { caption: file.caption } : {}),
          note: `It is in camel-builder's chat at ${origin}`,
        };
      }),
    };
  };

  /**
   * Follow a turn (and the runs that resume it) until it ends, asks the person, or `deadline` passes. A run that sent
   * briefs to shared bots' manager agents (src/api/bot-managers.ts) goes on to camel-builder's run with each brief's
   * answer (its notice), in order, and the reply is all of theirs: else ChatGPT would only ever hear "its manager is on it".
   */
  const follow = async (owner: Owner, agent: string, requestId: string, deadline: number) => {
    let current = requestId;
    /** The replies of the runs followed before the one now (a chain through briefs' answers). */
    const replies: string[] = [];
    const briefs: Brief[] = [];
    const seen = new Set<string>();
    for (;;) {
      const left = deadline - Date.now();
      const record = await camelRun.request(agent, current, Math.max(0, Math.min(25, Math.floor(left / 1000))));
      const own = typeof record.outcome?.result?.reply === "string" && record.outcome.result.reply.trim() ? record.outcome.result.reply : undefined;
      const reply = [...replies, ...(own ? [own] : [])].join("\n\n") || undefined;
      if (record.state === "running") {
        if (deadline - Date.now() < 1000) return { requestId, status: "working", ...(replies.length ? { reply: replies.join("\n\n") } : {}), next: "camel-builder is still working: call get_builder_reply with this requestId." };
        continue;
      }
      for (const brief of await builder.managers.sentBy([current], agent)) if (!seen.has(brief.id)) { seen.add(brief.id); briefs.push(brief); }
      if (record.status === "input_required") {
        const all = (await builder.pendingInputs(agent)).filter(input => input.requestId === current);
        // An approval about a bot the person doesn't have is declined, not relayed: camel-builder looks again.
        const pending = [];
        for (const input of all) if (!await builder.declineUnknownBot(owner.id, input)) pending.push(input);
        if (all.length && !pending.length) {
          // The run that resumes it, once camelRun has resumed it (a moment after the answer).
          for (let tries = 0; tries < 20 && deadline - Date.now() > 1000; tries++) {
            const resumed = await camelRun.requestOrNull(agent, current);
            if (resumed && resumed.status !== "input_required") { current = resumed.id; break; }
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          continue;
        }
        if (pending.length) return { requestId, status: "needs_you", ...(reply ? { reply } : {}), ...await presentedFiles(agent, record.outcome?.result), asks: await Promise.all(pending.map(input => asked(owner, input))) };
        const resumed = await camelRun.requestOrNull(agent, current);
        if (resumed && resumed.status !== "input_required") { current = resumed.id; continue; }
        return { requestId, status: "done", ...(reply ? { reply } : {}), note: "What camel-builder asked was closed unanswered." };
      }
      // With paid credits on, a turn camelRun's end-user credit stopped (as it started, or mid-way): what it wrote, then
      // the free AI's words and where credits are bought, not camelRun's own words. Another spend limit (the tenant's
      // monthly cap) is not the person's day: it fails as before, with nothing to buy.
      const result = record.outcome?.result;
      if (paidCredits && (creditStopped(result) || refusedAtStart(record.outcome?.error) === "budget")) {
        return { requestId, status: "done", reply: reply ?? "", ...await presentedFiles(agent, result), note: await dayUsed(owner.id), [ENDED]: { outcome: "refused", code: "credits", status: "refused", ...(reply ? { partial: true } : {}) } };
      }
      // Out of time (BUILDER_TURN_SECONDS): what it wrote, or that it stopped, and how to go on. camelRun gives this stop an
      // `error` too, so it comes before failures. Not context_too_large, also stopped turn_limit: "continue" can't fix that.
      const code = record.outcome?.result?.code;
      if (code === "turn_limit" || (!code && (record.outcome?.result?.stopped ?? record.stopped) === "turn_limit")) {
        return { requestId, status: "done", reply: reply ?? TURN_LIMIT_REPLY, ...await presentedFiles(agent, record.outcome?.result), note: "camel-builder reached its time limit for one answer. To go on, send it \"continue\" with message_builder.", [ENDED]: { stopped: "turn_limit" } };
      }
      const failed = record.status === "failed" || record.outcome?.error || record.outcome?.result?.error;
      if (failed && providerRefusal(record.outcome?.result?.error)) return { requestId, status: "failed", ...(reply ? { reply } : {}), error: REFUSAL_MESSAGE, [ENDED]: { reason: "provider_refusal" } };
      if (failed) return { requestId, status: "failed", ...(reply ? { reply } : {}), error: String(record.outcome?.result?.error ?? record.outcome?.error ?? record.error ?? "camel-builder's turn failed"), [ENDED]: { reason: failureReason(record) } };
      // Briefs it sent: on to camel-builder's run with the first one's answer, once it is there.
      const next = briefs.length ? await managerAnswerRun(agent, briefs, deadline) : null;
      if (next === "working") return { requestId, status: "working", ...(reply ? { reply } : {}), next: "The bot's manager agent is still on it: call get_builder_reply with this requestId." };
      if (next) {
        if (own) replies.push(own);
        current = next;
        continue;
      }
      return { requestId, status: "done", reply: reply ?? "", ...await presentedFiles(agent, record.outcome?.result) };
    }
  };

  /**
   * camel-builder's run with the answer to the first of `briefs` (taken off the list) once it is there; null when none
   * is left (one that was never answered is let go); "working" when `deadline` comes first.
   */
  const managerAnswerRun = async (agent: string, briefs: Brief[], deadline: number): Promise<string | null | "working"> => {
    while (briefs.length) {
      const [brief] = briefs;
      const notice = await camelRun.requestOrNull(agent, brief.notice);
      if (notice) { briefs.shift(); return notice.id; }
      const { rows: [row] } = await db.query<{ state: string }>("select state from manager_briefs where id = $1", [brief.id]);
      if (!row || row.state === "undelivered" || row.state === "delivered") { briefs.shift(); continue; }
      const left = deadline - Date.now();
      if (left < 1000) return "working";
      // The manager agent's run settling (its answer is delivered at once), or a moment.
      const run = await camelRun.requestOrNull(brief.agent, brief.request);
      if (run?.state === "running") await camelRun.request(brief.agent, brief.request, Math.min(20, Math.floor(left / 1000))).catch(() => {});
      else await new Promise(resolve => setTimeout(resolve, Math.min(1000, left)));
    }
    return null;
  };

  /** A message to the person's camel-builder, as the web chat and DMs send one: within their limits. */
  const send = async (owner: Owner, raw: string, botName?: string) => {
    // A bot token never goes to the model (it keeps what it's sent).
    if (containsToken(raw)) throw new ToolError(TOKEN_IN_MESSAGE, "token_in_message", true);
    let agent = await builder.ensureAgent(owner.id);
    const refused = await builder.admit(owner.id, agent, "mcp");
    // Builder.admit's two refusals: its rate ("That's N messages in M minutes"), else the day's credits.
    if (refused) throw new ToolError(refused.credit ? withStore(refused.text) : refused.text, refused.credit ? "credits" : "rate", true);
    // Other keys are hidden, and the message goes on without them; the person is told (the conversation still has them).
    const masked = maskSecrets(raw, { discordTokens: false });
    const text = masked.text;
    const secrets = masked.hidden.length ? secretsHiddenNotice(masked.hidden, "this ChatGPT conversation") : null;
    if (secrets) console.error(JSON.stringify({ type: "builder_secret_hidden", owner: owner.id, via: "mcp", kinds: masked.hidden }));
    // A plain reply while camel-builder waits on its question answers the question, as in DMs.
    // Match against the raw message BEFORE prepending `@bot` so pick_test_server / choice forms match cleanly.
    const answering = await answer(owner, agent, text);
    if (answering) return { agent, requestId: answering, team: [] as TeamMessage[], secrets };
    const messageText = botName && !new RegExp(`@${botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)
      ? `@${botName} ${text}`
      : text;
    const requestId = `mcp_${randomBytes(12).toString("hex")}`;
    const lead = await builder.lead(owner.id, messageText);
    const prompt = async (to: string) => {
      await builder.assertCurrentRuntime(owner.id, to);
      return camelRun.prompt(to, { text: led(lead, ownWords(messageText)), requestId, from: { id: owner.id, name: owner.name }, metadata: { via: "app" } });
    };
    try {
      try { await prompt(agent); }
      catch (error) {
        if (await builder.v2ForAgent(agent)) throw error;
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
      if (error instanceof ApiError && error.code === "builder_moved") {
        throw new ToolError(error.message, error.code, true);
      }
      console.error(JSON.stringify({ type: "mcp_builder_send_failed", owner: owner.id, status, error: (error as Error).message }));
      // camelRun's end-user credit (src/app/credits.ts): the person's camel-builder day is used.
      if (creditRefused(error)) throw new ToolError(await dayUsed(owner.id), "credits", true);
      const preAccept = typeof status === "number" && status >= 400 && status < 500 && status !== 408;
      throw new ToolError(status === 402 ? "camel-builder is unavailable right now: the AI service's spending limit has been reached."
        : status === 429 ? "camel-builder is busy; try again in a moment." : "camel-builder couldn't be reached. Try again in a minute.", status === 402 ? "service_limit" : status === 429 ? "busy" : "unreachable", preAccept);
    }
    return { agent, requestId, team: lead.team, secrets };
  };

  /** Answer camel-builder's pending question with `text` when it fits every question; the turn it resumes, or null. */
  const answer = async (owner: Owner, agent: string, text: string): Promise<string | null> => {
    const pending = await builder.pendingInputs(agent);
    const trimmed = text.trim();
    const stripped = trimmed.replace(/^@[a-z0-9_-]+\s+/i, "").trim();
    const candidates = stripped && stripped !== trimmed ? [trimmed, stripped] : [trimmed];
    const question = pending.find(input => input.kind === "question");
    if (!question) {
      const input = pending.find(input => choiceForm(input));
      const form = input && choiceForm(input);
      let option: { value: string; title: string } | undefined;
      if (form) {
        for (const candidate of candidates) {
          const norm = candidate.replace(/\s+/g, " ").toLowerCase();
          option = form.options.find(entry => entry.title.trim().replace(/\s+/g, " ").toLowerCase() === norm)
            ?? form.options.find(entry => entry.value.trim().toLowerCase() === norm);
          if (!option && /^\d+$/.test(candidate)) {
            const index = Number(candidate);
            if (index >= 1 && index <= form.options.length) option = form.options[index - 1];
          }
          if (option) break;
        }
      }
      if (!input || !form || !option) return null;
      try { await builder.answerInput(agent, input.id, { action: "accept", content: { [form.field]: option.value } }, { id: owner.id, name: owner.name }); }
      catch (error) {
        if ((error as { status?: number }).status === 409) return null;
        throw error;
      }
      return input.requestId;
    }
    const questions = ((question?.detail as { questions?: Array<{ question: string; options: Array<{ label: string }>; multiSelect?: boolean; allowOther?: boolean }> })?.questions ?? []);
    if (!question || !questions.length) return null;
    const answers: Record<string, string | string[]> = {};
    for (const entry of questions) {
      const label = candidates.map(c => entry.options.find(option => option.label.toLowerCase() === c.toLowerCase())?.label).find(Boolean);
      if (!label && entry.allowOther === false) return null;
      const value = label ?? clip(trimmed, 2_000);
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
    if (containsToken(description)) throw new ToolError(TOKEN_IN_MESSAGE, "token_in_message", true);
    const existing = await bots.list(owner.id);
    // Count only bots owned by this account; shared collaborations do not consume the owner's 100-bot cap.
    const ownedCount = existing.filter(bot => bot.sharing?.role !== "collaborator").length;
    if (ownedCount >= MAX_MCP_BOTS) {
      throw new ToolError(`You already have ${MAX_MCP_BOTS} bots, the most an account can hold. Delete one before creating another.`, "bot_limit", true);
    }
    const taken = existing.map(bot => bot.name);
    // Asked for, a name may be refused (a popular bot's); made up from what it does, it never is.
    // Its summary is kept: never with a key in it (the turn hides them too, and says so).
    const described = maskSecrets(description, { discordTokens: false }).text;
    const unique = uniqueName(name ? nameFromApp(name) : nameFromWords(described), taken);
    const summary = clip(described.replace(/\s+/g, " "), 100);
    const created = await bots.create(owner.id, { name: unique, description: summary, ...(emoji ? { avatarEmoji: emoji } : {}) });
    console.log(JSON.stringify({ type: "mcp_bot_created", owner: owner.id, bot: created.id, descriptionChars: description.length, named: !!name }));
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
      const { agent, requestId } = await send(owner, buildIt(bot, idea));
      await turns.started(owner, agent, requestId);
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

  /** Follow an already-sent turn a while and record its delivery. */
  const runSentTurn = async (owner: Owner, sent: Awaited<ReturnType<typeof send>>) => {
    const { agent, requestId, team, secrets } = sent;
    console.log(JSON.stringify({ type: "mcp_builder_turn", owner: owner.id, request: requestId }));
    await turns.started(owner, agent, requestId);
    const followed = await follow(owner, agent, requestId, Date.now() + turnWaitMs);
    await turns.delivered(owner, followed);
    const result = { ...followed, ...(secrets ? { secretsHidden: `Tell the person: ${secrets}` } : {}) };
    // The camel team's messages that went with it, to show the person as the team's (camel-builder knows of them).
    return team.length ? { ...result, teamMessages: team.map(message => ({ from: "camel team", text: message.text, report: message.report })) } : result;
  };

  /** Start a turn (or answer camel-builder's question) and follow it a while. */
  const turn = async (owner: Owner, text: string, botName?: string) => runSentTurn(owner, await send(owner, text, botName));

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
    description: `One of the person's bots: whether it is a draft or live and its published version, unpublished changes, where it is installed, its link to add it to Discord, the servers where they authorized an install or can manage the server (add_to_channel puts it there), the last lines of its test channel (what camel-builder and the person tried), and, when its live version failed in the last ${FAILING_HOURS} hours, failingLately: how often, the most common kind and its latest error line. Shows a card where the person picks the server and channel to add it to.`,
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
      if (containsToken(args.description)) throw new ToolError(TOKEN_IN_MESSAGE, "token_in_message");
      // Check ban, rate limit, and daily credits before creating a permanent draft bot (without consuming a send yet).
      const agent = await builder.ensureAgent(owner.id);
      const refused = await builder.admit(owner.id, agent, "mcp", false);
      if (refused) throw new ToolError(refused.credit ? withStore(refused.text) : refused.text, refused.credit ? "credits" : "rate");
      const created = await makeBot(owner, args.description, args.name, args.emoji);
      let sent: Awaited<ReturnType<typeof send>>;
      try {
        sent = await send(owner, buildIt(created, args.description));
      } catch (error) {
        // Delete the newly created draft bot only on definitive pre-accept rejection (4xx / admission / quota refusal).
        // On ambiguous network/timeout/5xx failures CamelRun may already have accepted the run, so keep the draft bot.
        if (isDefinitivePreAcceptRejection(error)) {
          await bots.remove(owner.id, created.id, "builder").catch(cleanup =>
            console.error(JSON.stringify({ type: "mcp_bot_create_cleanup_failed", owner: owner.id, bot: created.id, error: (cleanup as Error).message })),
          );
        }
        throw error;
      }
      return { structured: { bot: view(created), builder: await runSentTurn(owner, sent) } };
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
      const botName = args.bot ? (await botOf(owner, args.bot)).name : undefined;
      return { structured: { builder: await turn(owner, args.message, botName) } };
    },
  });

  define({
    name: "get_builder_reply", title: "Get camel-builder's reply", invoking: "Checking on camel-builder", invoked: "camel-builder's reply",
    description: "Wait for camel-builder's reply to a turn create_bot or message_builder started (status working): up to about 40 seconds, then its reply, what it asks, or status working again.",
    input: z.object({ requestId: z.string().regex(REQUEST_ID).describe("The requestId a tool answered") }),
    annotations: READ,
    async run(owner, args) {
      const { rows: [row] } = await db.query("select agent from builder_agents where owner = $1", [owner.id]);
      if (!row) throw new ToolError("No such request", "no_request");
      const known = await camelRun.requestOrNull(row.agent, args.requestId);
      if (!known) throw new ToolError("No such request: it is from another account, or too old.", "no_request");
      const poll = await turns.polled(owner, args.requestId);
      const result = await follow(owner, row.agent, args.requestId, Date.now() + turnWaitMs);
      await turns.delivered(owner, result);
      return { structured: { builder: result }, log: { poll } };
    },
  });

  define({
    name: "publish_bot", title: "Publish a bot", invoking: "Publishing", invoked: "Published", widget: true,
    description: "Publish a bot: release its saved code as a new version, which then runs live in every server and channel it is in. Refused, with the problems, when the saved code doesn't check clean. Returns its card, with the link to add it to Discord.",
    input: z.object({ bot: botArg }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async run(owner, args) {
      const bot = await botOf(owner, args.bot);
      if (await builder.managerBusy(bot.id)) {
        throw new ToolError("This bot's manager agent is working on a change. Publish once it has answered.", "busy");
      }
      const version = await bots.release(bot.id, undefined, owner.id);
      console.log(JSON.stringify({ type: "mcp_bot_published", owner: owner.id, bot: bot.id, version: version.version }));
      const now = await bots.get(owner.id, bot.id);
      // The top drop-off: published, never added, then silence. Said where the model reads it, as the card says it. One
      // that chats in DMs answers the person there, but nobody in a server yet.
      const add = "the card picks a server and channel; or add_to_channel, for a server in servers; or the Add to Discord link (install.url) for another.";
      const next = now.bindings.length ? {} : {
        next: chatsInDms(now)
          ? `${bot.name} chats in DMs, so the person can talk to it in their Discord DMs with camelBot. It is in no channel yet, so nobody in a server can use it. Tell the person both, and how to add it: ${add}`
          : `${bot.name} is in no channel yet, so it answers nobody: a bot only answers in the channels it's added to. Tell the person: ${add}`,
      };
      return { structured: { published: version.version, ...(version.warnings ? { warnings: version.warnings } : {}), ...next, ...(await card(owner, now)) } };
    },
  });

  define({
    name: "get_install_link", title: "Get the install link", invoking: "Making the link", invoked: "Install link", fromCard: true,
    description: `The link that adds a bot to a Discord server: it opens Discord's own screen, where the person picks a server they manage, then a camelBots page where they pick its channel (no sign-in). Valid ${INSTALL_MINUTES} minutes. A draft is published as it is added. For a server add_to_channel lists, no link is needed.`,
    input: z.object({ bot: botArg, serverId: z.string().regex(/^\d{15,21}$/).optional().describe("Only this Discord server's id, when the person named one") }),
    annotations: READ,
    async run(owner, args) {
      const bot = await botOf(owner, args.bot);
      return { structured: { bot: { id: bot.id, name: bot.name }, install: await install(owner, bot, args.serverId) } };
    },
  });

  define({
    name: "add_to_channel", title: "Add a bot to a channel", invoking: "Adding it to Discord", invoked: "Bot in Discord", widget: true,
    description: "Put one of the person's bots in a channel of a Discord server where they authorized an install or where Discord confirms they can manage the server, without Discord's screen again. Without a server, lists those servers (servers: name, member count, their bots there). With a server, lists the text channels camelBot can see there (picker), the suggested one first. With a channel too, adds the bot there: it then answers in that channel, live. A draft is published as it is added. A channel it can't use (a private one, say) is refused with the channels it can (refused, picker). For any other server, use get_install_link. Shows the bot's card.",
    input: z.object({
      bot: botArg,
      server: z.string().trim().min(1).max(100).optional().describe("The server's id, or its name as servers lists it"),
      channel: z.string().trim().min(1).max(100).optional().describe("The channel's id, or its name (with or without #) as picker lists it"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async run(owner, args) {
      const bot = await botOf(owner, args.bot);
      const known = await servers(owner, bot, args.server);
      if (!args.server) {
        const next = known.length ? "Ask the person which server it is for (a server with 3 or fewer members: only they will see it there), then call add_to_channel with it. For another server, give them install.url."
          : "camelBot is in none of the person's servers with their bots yet: give them install.url, Discord's screen, to add it to one.";
        return { structured: { ...await card(owner, bot, known), next } };
      }
      const wanted = args.server.toLowerCase();
      const server = known.find(entry => entry.id === args.server) ?? known.find(entry => entry.name.toLowerCase() === wanted);
      if (!server) {
        throw new ToolError(`camelBot isn't in a server called ${args.server} with the person's bots${known.length ? ` (it is in ${known.map(entry => entry.name).join(", ")})` : ""}. For another server, give them the install link (get_install_link): Discord's screen adds it there.`, "not_your_server");
      }
      const steps = await bots.nextSteps(bot.id).catch(() => ({ needsChannel: true, voice: null }));
      const { listing, picker } = await pickerFor(owner, bot, server);
      // A voice bot that reads no channel goes in every channel there, as its install would (its commands work in all).
      if (!args.channel && steps.needsChannel) return { structured: { ...await card(owner, bot, known), picker, next: "Ask the person which channel (suggested: the server's general one), then call add_to_channel with it." } };
      let channel: string | typeof ALL_CHANNELS = ALL_CHANNELS;
      if (args.channel) {
        const name = args.channel.replace(/^#/, "").toLowerCase();
        channel = listing.find(entry => entry.id === args.channel || entry.name.toLowerCase() === name)?.id ?? (/^\d{15,21}$/.test(args.channel) ? args.channel : "");
        if (!channel) return { structured: { ...await card(owner, bot, known), picker, refused: { code: "no_channel", message: `${server.name} has no channel called ${args.channel} that camelBot can see.` } }, log: { outcome: "refused", code: "no_channel" } };
      }
      let added: Bot;
      try { added = await bots.add(owner.id, bot.id, server.id, channel, { auto: channel === ALL_CHANNELS }); }
      catch (error) {
        // A private channel (channel_hidden) or one that isn't text (invalid_request): said, with the channels it can use.
        if (!(error instanceof ApiError) || !["channel_hidden", "invalid_request"].includes(error.code)) throw error;
        return { structured: { ...await card(owner, bot, known), picker, refused: { code: error.code, message: error.message } }, log: { outcome: "refused", code: error.code } };
      }
      console.log(JSON.stringify({ type: "install_completed", bot: bot.id, owner: owner.id, via: "mcp", app: bot.app?.id ?? null, guild: server.id, channel, session: "none", where: "add_to_channel" }));
      const resumed = channel === ALL_CHANNELS ? false : await config.pickedHere?.(owner.id, bot.id, server.id, channel).catch(() => false) ?? false;
      await config.helloOffer?.(owner.id, bot.id, resumed).catch(error => console.error(JSON.stringify({ type: "hello_offer_failed", bot: bot.id, error: (error as Error).message })));
      const at = channel === ALL_CHANNELS ? "every channel" : `#${listing.find(entry => entry.id === channel)?.name ?? "its channel"}`;
      return {
        structured: {
          ...await card(owner, added, known.map(s => s.id === server.id ? { ...s, bots: [...new Set([...s.bots, added.name])].sort() } : s)), added: { server: server.name, serverId: server.id, channel: at, ...(channel !== ALL_CHANNELS ? { channelId: channel } : {}) },
          next: `Tell the person @${bot.name} is live in ${at} on ${server.name}: type / there to use its commands, and ask a friend to try it.`,
        },
      };
    },
  });

  define({
    name: "record_card_event", title: "Record a bot card event", invoking: "Noting it", invoked: "Noted", cardOnly: true, fromCard: true,
    description: "Used by the bot card only, never by the assistant: notes that the card was shown or one of its buttons pressed (the event's name, nothing else), so camelBots can tell which steps people take.",
    input: z.object({ bot: botArg, event: z.enum(CARD_EVENTS).describe("What happened on the card") }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async run(owner, args) {
      const bot = await botOf(owner, args.bot);
      console.log(JSON.stringify({ type: "mcp_card_event", owner: owner.id, client: owner.client, bot: bot.id, event: args.event }));
      return { structured: { ok: true } };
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
  const toInputSchema = (schema: z.ZodType): Record<string, unknown> => {
    let cached = cachedMcpInputSchemas.get(schema);
    if (!cached) {
      cached = (({ $schema: _, ...rest }) => rest)(z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>);
      cachedMcpInputSchemas.set(schema, cached);
    }
    return cached;
  };
  const toolList = tools.map(tool => ({
    name: tool.name, title: tool.title, description: tool.description,
    inputSchema: toInputSchema(tool.input),
    annotations: { title: tool.title, ...tool.annotations },
    _meta: {
      "openai/toolInvocation/invoking": tool.invoking, "openai/toolInvocation/invoked": tool.invoked,
      ...(tool.widget ? { ui: { resourceUri: WIDGET_URI }, "openai/outputTemplate": WIDGET_URI, "openai/widgetAccessible": true } : {}),
      ...(tool.fromCard ? { "openai/widgetAccessible": true } : {}),
      ...(tool.cardOnly ? { "openai/visibility": "private" } : {}),
    },
  }));
  const widgetMeta = {
    ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
    "openai/widgetDescription": "A camelBots bot: its name, whether it is live and where, and, until it is in Discord, a picker for the server and channel to add it to.",
    "openai/widgetPrefersBorder": true,
    "openai/widgetCSP": { connect_domains: [], resource_domains: [] },
  };

  /**
   * One tools/call, logged once as `mcp_call`: the tool, who, their client, how long, and the outcome: `ok`; `refused`
   * (answered, with what it couldn't do: add_to_channel's private channel; a turn its end user's credit stopped, with code
   * `credits`, though the client reads status done); `tool_error` with its `code` (ToolError's,
   * an ApiError's, or invalid_args, no_tool); `failed` (ours: mcp_tool_failed has the error). A turn's `status` and
   * `request`, its `reason` if it failed, `stopped` if its time ran out, and get_builder_reply's `poll` (its number for that request).
   */
  const call = async (owner: Owner, name: string, args: unknown) => {
    const started = Date.now();
    const logged = (outcome: string, fields: Record<string, unknown> = {}) =>
      console.log(JSON.stringify({ type: "mcp_call", tool: clip(name, 64), owner: owner.id, client: owner.client, ms: Date.now() - started, outcome, ...fields }));
    const tool = tools.find(entry => entry.name === name);
    if (!tool) {
      logged("tool_error", { code: "no_tool" });
      return { content: [{ type: "text", text: `No tool ${name}` }], isError: true };
    }
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      logged("tool_error", { code: "invalid_args", field: issue.path.join(".") });
      return { content: [{ type: "text", text: `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}` }], isError: true };
    }
    try {
      const building = await claimFirstBuild(owner);
      let text: string | undefined, structured: Record<string, unknown>, log: Record<string, unknown> | undefined;
      if (building?.requestId && name === "create_bot") {
        // A bot asked for again (the model's call from before they connected, say): the one building, not a second.
        const agent = await builder.ensureAgent(owner.id);
        const followed = await follow(owner, agent, building.requestId, Date.now() + turnWaitMs);
        await turns.delivered(owner, followed);
        structured = {
          bot: building.bot, builder: followed,
          note: "camel-builder was already building this bot from what the person wrote when they connected camelBots, so no other bot was made. If they asked for something else, send it with message_builder.",
        };
      } else {
        ({ text, structured, log } = await tool.run(owner, parsed.data));
        if (building) structured = { ...structured, building };
      }
      const turn = structured.builder as { status?: string; requestId?: string; [ENDED]?: TurnEnd } | undefined;
      const { outcome = turn?.[ENDED]?.outcome ?? "ok", ...fields } = log ?? {};
      logged(String(outcome), { ...(turn ? { status: turn.status, request: turn.requestId, ...turn[ENDED] } : {}), ...(building ? { firstBuild: true } : {}), ...fields });
      return { content: [{ type: "text", text: text ? `${text}\n${JSON.stringify(structured)}` : JSON.stringify(structured) }], structuredContent: structured };
    } catch (error) {
      if (error instanceof ToolError || error instanceof ApiError) {
        logged("tool_error", { code: error.code });
        return { content: [{ type: "text", text: tierLimitMessage(error, publicUrl) }], isError: true };
      }
      logged("failed");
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
        // Whether a conversation opened the app at all, and which client (it names itself): the funnel's first step.
        const info = (params.clientInfo ?? {}) as { name?: unknown; version?: unknown };
        console.log(JSON.stringify({
          type: "mcp_session", method: "initialize", owner: owner.id, client: owner.client, protocol: asked,
          clientName: typeof info.name === "string" ? clip(info.name, CLIENT_CHARS) : null, clientVersion: typeof info.version === "string" ? clip(info.version, CLIENT_CHARS) : null,
        }));
        return ok({ protocolVersion: asked, capabilities: { tools: { listChanged: false }, resources: { listChanged: false } }, serverInfo: { name: "camelbots", title: "camelBots", version: "1.0.0" }, instructions: INSTRUCTIONS });
      }
      case "ping": return ok({});
      case "tools/list":
        console.log(JSON.stringify({ type: "mcp_session", method: "tools/list", owner: owner.id, client: owner.client }));
        return ok({ tools: toolList });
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

  /**
   * Calls without a valid token, counted on this node by hour, client (by its User-Agent) and whether a token was sent:
   * logged as `mcp_unauthenticated` when the hour turns (at the next request), one line a client and kind. Counted with
   * the OAuth server's steps too (`mcp_401`, src/api/oauth-counts.ts), which reach the ops connector.
   */
  let unauthHour = 0;
  const unauth = new Map<string, number>();
  const countUnauthenticated = (request: Request | null, token: boolean) => {
    const hour = Math.floor(Date.now() / 3600_000);
    if (hour !== unauthHour) {
      for (const [key, count] of unauth) {
        const [client, kind] = key.split(" ");
        console.log(JSON.stringify({ type: "mcp_unauthenticated", hour: new Date(unauthHour * 3600_000).toISOString(), client, token: kind, count }));
      }
      unauth.clear();
      unauthHour = hour;
    }
    if (!request) return;
    const agent = request.headers.get("user-agent") ?? "";
    const client = /codex-mcp-client/i.test(agent) ? "codex-cli" : /openai-mcp.*codex/i.test(agent) ? "openai-mcp-codex" : /openai-mcp/i.test(agent) ? "openai-mcp" : agent ? "other" : "none";
    const key = `${client} ${token ? "invalid" : "missing"}`;
    unauth.set(key, (unauth.get(key) ?? 0) + 1);
    oauth.counts.count("mcp_401", clientOfAgent(agent), token ? "invalid" : "missing");
  };

  return async request => {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-max-age": "86400" } });
    const authorization = request.headers.get("authorization");
    const principal = await oauth.authenticate(authorization);
    countUnauthenticated(principal ? null : request, !!authorization);
    if (!principal) {
      const metadata = `${oauth.reached(request)}/.well-known/oauth-protected-resource/mcp`;
      return reply({ error: authorization ? "invalid_token" : "unauthorized", error_description: authorization ? "The token is invalid, expired or revoked" : "Sign in with OAuth" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${metadata}"${authorization ? ", error=\"invalid_token\"" : ""}, scope="bots"`,
      });
    }
    // Stateless: no session, and no stream to open between requests.
    if (request.method !== "POST") return reply({ jsonrpc: "2.0", error: { code: -32000, message: "This server is stateless: POST each message" }, id: null }, 405, { allow: "POST" });
    let rawBytes: Uint8Array;
    try {
      rawBytes = await readBodyBytes(request, MAX_MCP_BODY_BYTES, "mcp_body_too_large");
    } catch (error) {
      if (error instanceof ApiError && error.status === 413) {
        return reply({ jsonrpc: "2.0", id: null, error: { code: -32600, message: error.message } }, 413);
      }
      return reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    let body: any;
    try { body = JSON.parse(new TextDecoder().decode(rawBytes)); } catch { return reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
    if (Array.isArray(body) && body.length > MAX_MCP_BATCH) {
      return reply({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Batch size exceeds limit of ${MAX_MCP_BATCH}` } }, 400);
    }
    const { rows: [user] } = await db.query("select id, name from users where id = $1", [principal.owner]);
    if (!user) return reply({ error: "invalid_token", error_description: "The account no longer exists" }, 401);
    const owner = { id: user.id as string, name: user.name as string, client: clip(principal.client, CLIENT_CHARS) };
    const sweepDone = sweep().catch(error => console.error(JSON.stringify({ type: "mcp_turn_sweep_failed", error: (error as Error).message })));
    const messages = Array.isArray(body) ? body : [body];
    // Execute batch messages sequentially so concurrent batched message_builder / create_bot calls cannot race past builder.admit.
    const runMessages = async () => {
      const out: Array<object | null> = [];
      for (const message of messages) {
        out.push(await answerMessage(owner, message));
      }
      return out;
    };
    const [rawAnswers] = await Promise.all([runMessages(), sweepDone]);
    const answers = rawAnswers.filter(answer => answer !== null);
    if (!answers.length) return reply(null, 202);
    return reply(Array.isArray(body) ? answers : answers[0]);
  };
}
