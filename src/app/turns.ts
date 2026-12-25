/**
 * Agent turns after `send` (docs/agents.md, "Watching and streaming" and "Ending and delivery"). Every node runs
 * `Turns`: it watches the turns leased to it (long-polling the agent's events for a stream, and the request's record for
 * its outcome), renews their leases, and takes over turns whose lease ran out (their node died or left). A turn that
 * ends is recorded with its cost in one transaction, then delivered to the bot's `agent` handler on its owner, as an
 * event whose delivery id the owner records in the bot's own database: at least once from here, once into the bot.
 */
import { type CrisisLanguage, crisisReply, FILTERED_REPLY, pendingText, selfHarmFlagged } from "./agent-refusal.ts";
import { providerRefusal } from "./refusal.ts";
import type pg from "pg";
import { transaction } from "../db.ts";
import type { AgentEvent, Snowflake } from "../types.ts";
import { DiscordRest, nameLine, replyLine, type BotDirectory, type DmChat, type DmCounter, type DmSender, type Personas } from "../discord/index.ts";
import { SERVICE_LIMIT, TURN_LIMITS, dailyLimit, type BotAgents, type PreviewTurn } from "./agents.ts";
import { aiBack, botAiRefusalFor, previewAiUsed } from "./ai-back.ts";
import { BUILDER_BUCKET, botCredit, dayRefused, refusedAtStart, type EndUserCredits } from "./credits.ts";
import { PreviewRest, type PreviewProgress } from "./preview.ts";
import type { PreviewFiles } from "./preview-files.ts";
import { CamelRunError, type RequestRecord } from "./camelrun.ts";
import type { Dispatched } from "./dispatcher.ts";
import { STREAM_LIMITS, TurnStream, type StreamState } from "./stream.ts";
import { limitHit } from "../ops/limit-hits.ts";

export interface TurnsOptions {
  db: pg.Pool;
  node: string;
  agents: BotAgents;
  dailyUsd: number;
  /** Run an agent event on its bot's owner (Dispatcher.dispatch). */
  dispatch: (event: AgentEvent) => Promise<Dispatched>;
  /** A bot's Discord REST client: the shared app's, or its own app's. */
  discord: (bot: string) => Promise<DiscordRest>;
  directory: BotDirectory;
  /** Shared-app bots' personas (src/discord/personas.ts): their answers in servers with other camel bots go under their own names. */
  personas?: Personas;
  /** Where shared-app bots' messages in DMs are counted (src/discord/dm-counts.ts): their answers there too. */
  dms?: DmCounter;
  /** People's DMs with the shared app (src/discord/dm-chat.ts): a bot's answer there gets its button once it is finished. */
  dmChat?: DmChat;
  tickMs?: number;
  /** Delivered turns are kept this long for the activity view. */
  keepDays?: number;
  /** Agents unused this long are deleted. */
  idleDays?: number;
  /** The test channels' runs, which previews' turns stream into. */
  runs?: PreviewProgress;
  /** Where previews' files are kept (an agent's presented images), to show in the test channel. */
  previewFiles?: PreviewFiles;
  /**
   * Deliver a preview's ended turn to the previewed code's `agent` handler on its test data (Bots.previewAgentEvent),
   * finishing its run with the USD charged to the preview.
   */
  previewDeliver?: (event: AgentEvent, preview: PreviewTurn, costUsd: number) => Promise<Dispatched>;
  /** Local Postgres end-user credits (when enabled, debited as turns end). */
  credits?: EndUserCredits;
}

/** How a turn ended, as its row keeps it and its agent event says it. */
export type TurnEnd = Pick<AgentEvent, "phase" | "text" | "stopped" | "stoppedBy" | "error">;

type TurnOutcome = TurnEnd & { fallback?: "crisis" | "neutral" };

interface TurnRow {
  crisis: boolean | null;
  crisis_language: CrisisLanguage | null;
  id: string; bot: string; name: string; key: string; agent_id: string; state: string;
  guild: string | null; channel: string | null; user_id: string | null; user_name: string | null; data: Record<string, string>;
  stream: StreamState | null; interaction_token: string | null; interaction_app: string | null; budget_usd: string;
  outcome: TurnEnd | null; created_at: Date; ended_at: Date | null; cost_usd: string | null; preview: PreviewTurn | null; speak?: boolean;
  /** The chain depth of its messages, when a bot's message started it (src/discord/hear-bots.ts); null for 1. */
  chain?: number | null;
}

/** The server of the channel a turn streams into: the event's, or (another channel of the bot's) Discord's answer. */
function guildOf(row: TurnRow, rest: Pick<DiscordRest, "get">): Snowflake | null | (() => Promise<Snowflake | null>) {
  const channel = row.stream?.target.channel;
  if (!channel || channel === row.channel) return row.guild;
  return () => rest.get<{ guild_id?: Snowflake }>(`/channels/${channel}`).then(raw => raw.guild_id ?? null, () => null);
}

/**
 * Whether a turn's answer streams into a DM: the channel its event came from, which had no server. A turn's event can
 * stream only there or into one of the bot's servers' channels.
 */
const inDm = (row: TurnRow) => !!row.stream && row.guild === null && row.channel !== null && row.stream.target.channel === row.channel;

/** A reply's line naming the message it answers, for a persona's answer (which can't be a Discord reply). */
function replyOf(row: TurnRow): { replyLine?: string } {
  const target = row.stream?.target;
  return target?.kind === "reply" && target.replyTo && row.guild ? { replyLine: replyLine(row.guild, target.channel, target.replyTo, row.user_id) } : {};
}

/** How an ended request reads to the bot: its phase, text, and the stop or error. */
export function turnEnd(record: RequestRecord, budgetUsd: number, dailyUsd: number, used = dailyLimit(dailyUsd), crisis = false, language: CrisisLanguage = "en"): TurnOutcome & { costUsd: number } {
  const result = record.outcome?.result;
  const costUsd = Number(result?.usage?.costUsd ?? 0) + Number(result?.usage?.subagentCostUsd ?? 0) + Number(result?.usage?.imageCostUsd ?? 0);
  const text = result?.reply ?? "";
  const failed = (code: "budget" | "service" | "failed" | "stopped", message: string, limit?: "day" | "turn") => ({ phase: "error" as const, text, error: { code, message, ...(code === "budget" && limit ? { limit } : {}) }, costUsd });
  const filtered = (error?: string) => {
    const support = crisis || selfHarmFlagged(error ?? "");
    const reply = support ? crisisReply(language) : FILTERED_REPLY;
    return { ...failed("failed", reply), text: reply, fallback: support ? "crisis" as const : "neutral" as const };
  };
  if (record.outcome?.error) {
    // Refused as camelRun came to start it (queued behind another turn): the day's budget, or the monthly cap.
    const refused = refusedAtStart(record.outcome.error);
    if (refused === "budget") return failed("budget", used, dayRefused(record.outcome.error) ? "day" : undefined);
    if (refused === "service") return failed("service", SERVICE_LIMIT);
    if (providerRefusal(record.outcome.error)) return filtered(record.outcome.error);
    return failed("failed", "The agent could not run this turn");
  }
  const code = result?.code ?? undefined;
  const stopped = result?.stopped ?? record.stopped;
  if (stopped === "turn_limit" || code === "turn_limit") return { phase: "done", text, stopped: "time", costUsd };
  // camelRun's end-user credit (src/app/credits.ts): the day's budget, the bot's or the owner's camel-builder's, ran out.
  const refused = refusedAtStart(result);
  if (dayRefused(result)) {
    return text ? { phase: "done", text, stopped: "budget", stoppedBy: "day", costUsd } : failed("budget", used, "day");
  }
  if (stopped === "spend_limit" || code === "spend_limit") {
    // Structured fields distinguish the run's maxUsd from the tenant's cap even when their amounts coincide.
    // Older deployments omit limit: keep the cost comparison for those records.
    const own = result?.limit === "run" || result?.limit === "agent" || (!result?.limit && costUsd >= budgetUsd * 0.99);
    if (own) return text ? { phase: "done", text, stopped: "budget", stoppedBy: "turn", costUsd } : failed("budget", "This turn used its own budget before answering", "turn");
    return failed("service", SERVICE_LIMIT);
  }
  if (refused === "service") return failed("service", SERVICE_LIMIT);
  if (code === "aborted" || code === "cancelled") return failed("stopped", "The turn was stopped");
  const error = result?.error ?? record.error;
  if (providerRefusal(error, stopped) || error === "content_filter" || code === "refusal" || code === "content_filter" || stopped === "content_filter") {
    return filtered(error);
  }
  if (result?.error) return failed("failed", "The model failed to answer");
  return { phase: "done", text, costUsd };
}

/** What a stream shows under the answer, or instead of one, for how the turn ended. */
function streamNote(end: TurnOutcome, images = false): { text: string; note: string } {
  if (end.phase === "error") {
    if (end.fallback) return { text: end.text, note: "" };
    const message = end.error?.code === "failed" ? "Something went wrong answering this; try again." : end.error?.code === "stopped" ? "Stopped." : end.error!.message;
    return end.text ? { text: end.text, note: message } : { text: message, note: "" };
  }
  if (end.stopped === "time") return { text: end.text, note: "stopped: this answer reached its time limit" };
  if (end.stopped === "budget") return { text: end.text, note: "stopped: this answer reached its budget" };
  return { text: end.text || (images ? "" : "(no answer)"), note: "" };
}

/** A tool call as a stream's status line: a bot tool's own `working` line when it has one (by its name, without `bot__`). */
export function toolStatus(name: string, args: unknown, working?: Record<string, string>): string {
  const own = name.startsWith("bot__") ? working?.[name.slice(5)] : undefined;
  if (own) return own;
  if (name === "web_search") return "🔎 searching the web";
  if (name === "web_fetch") {
    try { return `🌐 reading ${new URL(String((args as { url?: unknown })?.url)).host}`; } catch { return "🌐 reading a page"; }
  }
  if (name === "codemode" || name === "js_exec") return "⚙️ running code";
  if (name === "generate_image") return "🎨 drawing an image";
  if (["read", "write", "edit", "ls", "glob", "grep", "present_file"].includes(name)) return "📄 working with files";
  return `🛠 ${name.replace(/^bot__/, "")}`;
}

const textOf = (message: any): string => Array.isArray(message?.content)
  ? message.content.filter((block: any) => block?.type === "text").map((block: any) => String(block.text ?? "")).join("")
  : typeof message?.content === "string" ? message.content : "";

/**
 * What a stream shows of a turn, folded from its events: the assistant message being written (or the last one
 * written), and what tool runs.
 */
export class TurnText {
  current = "";
  last = "";
  status = "";
  get text() { return this.current || this.last; }

  /** The bot's tools' own status lines (StreamState.working). */
  private readonly working?: Record<string, string>;

  constructor(working?: Record<string, string>) { this.working = working; }

  take(event: any) {
    switch (event?.type) {
      case "message_start":
        if (event.message?.role === "assistant") this.current = "";
        break;
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (update?.type === "text_delta" && typeof update.delta === "string") { this.current += update.delta; this.status = ""; }
        break;
      }
      case "message_end":
        if (event.message?.role === "assistant") {
          const text = textOf(event.message);
          if (text) this.last = text;
          this.current = "";
        }
        break;
      case "tool_execution_start":
        this.status = toolStatus(String(event.toolName ?? ""), event.args, this.working);
        break;
      case "tool_execution_end":
        this.status = "";
        break;
    }
  }

  /** A snapshot of the running turn, where the stream could not replay. */
  snapshot(turn: any) {
    const messages: any[] = turn?.messages ?? [];
    const assistant = messages.filter(message => message?.role === "assistant").map(textOf).filter(Boolean);
    if (assistant.length) this.last = assistant[assistant.length - 1];
    this.current = textOf(turn?.partial);
  }
}

export class Turns {
  private readonly options: TurnsOptions;
  private readonly watching = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly delivering = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private lastHousekeeping = 0;

  constructor(options: TurnsOptions) { this.options = options; }

  /** Unique lease owner identifier for this `Turns` instance (used for explicit queue handoffs). */
  get node(): string { return this.options.node; }

  start() {
    this.stopped = false;
    this.schedule();
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick().finally(() => this.schedule()), this.options.tickMs ?? 5_000);
    this.timer.unref();
  }

  /** Renew this node's leases, take over turns whose lease ran out, and now and then tidy up. */
  async tick() {
    const { db, node } = this.options;
    try {
      const mine = [...this.watching.keys()];
      if (mine.length) {
        const { rows } = await db.query(`
          update bot_agent_turns set lease_until = now() + $3 * interval '1 millisecond'
          where id = any($1) and lease_node = $2 and state = 'running' returning id`, [mine, node, TURN_LIMITS.leaseMs]);
        const kept = new Set(rows.map(row => row.id));
        // Taken by another node, or ended elsewhere: stop watching.
        for (const id of mine) if (!kept.has(id)) this.watching.get(id)?.controller.abort();
      }
      const { rows } = await db.query(`
        update bot_agent_turns set lease_node = $1, lease_until = now() + $2 * interval '1 millisecond'
        where id in (
          select id from bot_agent_turns where state in ('running', 'ended') and lease_until < now()
          order by created_at limit 20 for update skip locked)
        returning *`, [node, TURN_LIMITS.leaseMs]);
      for (const row of rows as TurnRow[]) {
        if (row.state === "running") this.follow(row);
        else this.deliverLater(row);
      }
      if (Date.now() - this.lastHousekeeping > 3600_000) {
        this.lastHousekeeping = Date.now();
        await db.query("delete from bot_agent_turns where state = 'delivered' and delivered_at < now() - $1 * interval '1 day'", [this.options.keepDays ?? 7]);
        await this.options.agents.sweepIdle(this.options.idleDays ?? 30);
      }
    } catch (error) {
      console.error(JSON.stringify({ type: "turns_tick_failed", error: (error as Error).message }));
    }
  }

  /** A turn this node just started: watch it now. */
  async watch(turn: string) {
    const { rows } = await this.options.db.query("select * from bot_agent_turns where id = $1 and state = 'running' and lease_node = $2", [turn, this.options.node]);
    if (rows[0]) this.follow(rows[0] as TurnRow);
  }

  /**
   * Serverless/queue-friendly sweep: claim up to `limit` expired-lease turns (`running` or `ended`),
   * deliver `ended` turns inline, and return `running` turn IDs for isolated queue consumers (`runOne`).
   */
  async claimSweep(limit = 40): Promise<{ running: string[]; delivered: number }> {
    const { db, node } = this.options;
    const { rows } = await db.query(
      `update bot_agent_turns set lease_node = $1, lease_until = now() + $2 * interval '1 millisecond'
       where id in (
         select id from bot_agent_turns
         where state in ('running', 'ended') and (lease_until is null or lease_until < now())
         order by created_at limit $3 for update skip locked
       )
       returning *`,
      [node, TURN_LIMITS.leaseMs, Math.max(1, Math.min(100, limit))],
    );
    const running: string[] = [];
    let delivered = 0;
    for (const row of rows as TurnRow[]) {
      if (row.state === "running") {
        running.push(row.id);
      } else {
        await this.deliver(row);
        delivered++;
      }
    }
    return { running, delivered };
  }

  /**
   * Serverless/queue-friendly single-turn driver: claims/extends lease on `turnId`, streams it for up to
   * `maxMs`, delivers its `agent` event if it finishes, and returns `"reschedule"` if it is still running.
   *
   * Lease-fenced: never steals an active turn held by another live Worker. Only claims a turn whose lease
   * is unset/expired, already held by this instance (`node`), or explicitly handed off by `expectedLeaseNode`
   * (the invocation that started, swept, or rescheduled it).
   */
  async runOne(turnId: string, maxMs = 45_000, expectedLeaseNode?: string): Promise<"done" | "reschedule" | "missing"> {
    const { db, node } = this.options;
    const { rows } = await db.query(
      `update bot_agent_turns
       set lease_node = $2, lease_until = now() + $4 * interval '1 millisecond'
       where id = $1 and state in ('running', 'ended')
         and (lease_until is null or lease_until < now() or lease_node = $2 or ($3::text is not null and lease_node = $3))
       returning *`,
      [turnId, node, expectedLeaseNode ?? null, Math.max(TURN_LIMITS.leaseMs, maxMs + 15_000)],
    );
    const row = rows[0] as TurnRow | undefined;
    if (!row) return "missing";
    if (row.state === "ended") {
      await this.deliver(row);
      return "done";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(5_000, maxMs));
    try {
      await this.run(row, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
    }
    const check = await db.query<{ state: string; lease_node: string | null }>(
      "select state, lease_node from bot_agent_turns where id = $1",
      [turnId],
    );
    const current = check.rows[0];
    if (current?.state === "running") {
      if (current.lease_node !== node) return "missing";
      // Keep a full lease window while the rescheduled job is in transit (handed off via `expectedLeaseNode = node`),
      // so queue lag (>15 s) cannot let a sweep race this handoff while still recovering if the message is lost.
      await db.query(
        "update bot_agent_turns set lease_until = now() + $3 * interval '1 millisecond' where id = $1 and state = 'running' and lease_node = $2",
        [turnId, node, TURN_LIMITS.leaseMs],
      ).catch(() => {});
      return "reschedule";
    }
    if (current?.state === "ended" && current.lease_node === node) {
      const endedRes = await db.query("select * from bot_agent_turns where id = $1 and state = 'ended' and lease_node = $2", [turnId, node]);
      if (endedRes.rows[0]) await this.deliver(endedRes.rows[0] as TurnRow);
    }
    return "done";
  }

  private follow(row: TurnRow) {
    if (this.stopped) return;
    const current = this.watching.get(row.id);
    if (current) {
      // Taken again (its lease had lapsed) while still watched here: another node may have held it meanwhile, and the
      // row may have changed (its start, its stream). The old watch, stopping already or not, follows the row it read
      // first, so it stops, and the fresh row is followed once it has: never left leased and unwatched, nor watched
      // from a stale row (whose start would never be overdue).
      current.controller.abort();
      void current.done.then(() => this.follow(row));
      return;
    }
    const controller = new AbortController();
    const done = this.run(row, controller.signal)
      .catch(error => { if (!controller.signal.aborted) console.error(JSON.stringify({ type: "turn_watch_failed", bot: row.bot, turn: row.id, error: (error as Error).message })); })
      .finally(() => this.watching.delete(row.id));
    this.watching.set(row.id, { controller, done });
  }

  private async stream(row: TurnRow): Promise<TurnStream | undefined> {
    if (!row.stream) return undefined;
    // A preview's streams into its run in the test channel, never Discord.
    const { runs } = this.options;
    const { previewFiles } = this.options;
    const preview = row.preview;
    const keep = previewFiles && preview ? async (file: { name: string; contentType: string; data: Uint8Array }) => (await previewFiles.put(row.bot, preview.generation, file)).url : undefined;
    const rest = preview ? (runs ? new PreviewRest(runs, row.bot, preview.run, keep) : undefined) : await this.options.discord(row.bot);
    if (!rest) return undefined;
    const until = new Date(row.created_at).getTime() + STREAM_LIMITS.interactionMs;
    // A shared-app bot's answer in a DM starts each message with its name line, as its other DM messages do.
    const from = !preview ? await this.dmSender(row) : null;
    const dm = from ? { nameLine: nameLine(from.bot, from.chats), posted: () => this.options.dms?.add("bot_reply") } : {};
    const invites = await this.invitesOut(row) ? { noInvites: { held: () => this.inviteHeld(row.bot) } } : {};
    // Its requests are the bot's agents' (`bot:stream`, so a stranger's turns can't hold back the bot's own events) and
    // the person's who started it, for the guard on Discord's refusals (src/discord/invalid-requests.ts).
    const guard = { who: () => `${row.bot}:stream`, ...(row.user_id ? { actor: () => row.user_id! } : {}) };
    return new TurnStream({
      bot: row.bot, dm: inDm(row), rest: rest instanceof DiscordRest ? rest.within({ ...(inDm(row) ? { dm: true, dmSource: { kind: "bot" as const, bot: row.bot, guild: row.guild } } : {}), ...guard }) : rest, guard, directory: row.preview ? { recordSent: async () => {} } : this.options.directory, state: row.stream, depth: row.chain ?? 1,
      ...(this.options.personas && !preview && rest instanceof DiscordRest ? { personas: { sends: this.options.personas, guild: guildOf(row, rest), ...replyOf(row) } } : {}),
      ...(row.interaction_token && row.interaction_app ? { interaction: { applicationId: row.interaction_app, token: row.interaction_token, until } } : {}),
      save: async state => { await this.options.db.query("update bot_agent_turns set stream = $2 where id = $1 and lease_node = $3", [row.id, JSON.stringify(state), this.options.node]); },
      download: (image, maxBytes) => this.options.agents.camelRun.download(row.agent_id, image, maxBytes),
      ...dm, ...invites,
    });
  }

  /**
   * Whether a turn's answer in a DM loses its server invite links (docs/operations/camel-app-rules.md): on Camel's app,
   * unless the DM is its owner's. A bot that can't be looked up counts as on Camel's app.
   */
  private async invitesOut(row: TurnRow): Promise<boolean> {
    if (row.preview || !inDm(row)) return false;
    const profile = await this.options.directory.bot(row.bot).catch(() => null);
    if (profile?.app) return false;
    if (!row.user_id) return true;
    return !await this.options.directory.dmRecipient(row.bot, row.user_id, null).then(recipient => recipient.owner, () => false);
  }

  /** A server invite link was taken out of a shared-app bot's DM answer: camel-builder tells its owner, as for a refused send. */
  private inviteHeld(bot: string) {
    limitHit("camel_app_dm_invite", bot, null);
    void this.options.directory.recordCamelHit(bot, "camel_app_dm_invite")
      .catch(error => console.error(JSON.stringify({ type: "camel_rule_hit_failed", bot, rule: "camel_app_dm_invite", error: (error as Error).message })));
  }

  /**
   * Whose DM a shared-app bot's turn streams into (`user` null: not known), and whether the bot chats in DMs
   * (src/discord/dm-chat.ts); null for a turn elsewhere, or an own app's bot.
   */
  private async dmSender(row: TurnRow): Promise<(Omit<DmSender, "user"> & { user: string | null }) | null> {
    if (row.preview || !inDm(row)) return null;
    const profile = await this.options.directory.bot(row.bot).catch(() => null);
    if (!profile || profile.app) return null;
    const chats = this.options.dmChat ? await this.options.dmChat.chats(row.bot).catch(() => true) : true;
    return { user: row.user_id, channel: row.stream!.target.channel, bot: { id: row.bot, name: profile.name }, chats };
  }

  /** Follow one turn to its end: stream it, if it streams, then end and deliver it. */
  private async run(row: TurnRow, signal: AbortSignal) {
    const { camelRun } = this.options.agents;
    const stream = await this.stream(row);
    stream?.start();
    const folded = new TurnText(row.stream?.working);
    const visible = () => pendingText(folded.text, row.crisis === true);
    let cursor: string | null = null;
    let record: RequestRecord | undefined;
    let checked = 0;
    const overdue = new Date(row.created_at).getTime() + TURN_LIMITS.overdueMs;
    try {
      while (!signal.aborted) {
        if (Date.now() > overdue) {
          console.error(JSON.stringify({ type: "agent_turn_gone", bot: row.bot, turn: row.id, reason: "overdue" }));
          await this.ended(row, { phase: "error", text: visible(), error: { code: "failed", message: "The agent took too long to answer" } }, 0, stream, { reason: "overdue" });
          return;
        }
        if (!stream) {
          record = await camelRun.request(row.agent_id, row.id, 25, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
          if (record.state !== "running") break;
          continue;
        }
        let responded = false;
        let sawEvents = false;
        try {
          const polled = await camelRun.events(row.agent_id, cursor, 20, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
          cursor = polled.cursor;
          sawEvents = polled.events.length > 0;
          for (const { data } of polled.events) {
            if (data.type === "snapshot" && data.requestId === row.id) folded.snapshot(data.turn);
            else if (data.type === "event" && data.event?.type === "file_presented" && (data.requestId === row.id || !data.requestId)) await stream.present(data.event.file, data.event.url);
            else if (data.type === "event" && data.requestId === row.id) folded.take(data.event);
            else if (data.type === "response" && data.id === row.id) responded = true;
          }
          stream.show(visible(), folded.status);
        } catch (error) {
          if (!signal.aborted && error instanceof CamelRunError && error.status === 502) {
            // Stream closed early (e.g., agent deleted mid-turn): probe request state so 404 surfaces as agent_gone.
            record = await camelRun.request(row.agent_id, row.id, 0, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
            if (record.state !== "running") break;
          }
          throw error;
        }
        // The outcome is the request's record: asked for when the stream says it settled, on initial connect or
        // empty long-poll (so already-settled turns or serverless 45s `runOne` slices never miss completion),
        // and periodically every 20s while streaming.
        if (responded || !sawEvents || Date.now() - checked > 20_000) {
          checked = Date.now();
          record = await camelRun.request(row.agent_id, row.id, responded ? 10 : 0, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
          if (record.state !== "running") break;
        }
      }
    } catch (error) {
      // The agent (or the request's record) is gone: deleted under the running turn (agent.reset, a reset of the test
      // data, the bot deleted). Nothing will ever answer, so the turn ends failed rather than being watched again,
      // lease after lease, forever.
      if (!signal.aborted && error instanceof CamelRunError && error.status === 404) {
        const reason = /unknown agent/i.test(error.message) ? "agent_gone" : "request_gone";
        console.error(JSON.stringify({ type: "agent_turn_gone", bot: row.bot, turn: row.id, reason }));
        await this.ended(row, { phase: "error", text: visible(), error: { code: "failed", message: "The agent answering this was deleted" } }, 0, stream, { reason });
        return;
      }
      stream?.close();
      throw error;
    }
    if (signal.aborted || !record || record.state === "running") { stream?.close(); return; }
    await this.end(row, record, stream);
  }

  /** Record how the turn ended and what it cost (only while this node holds it), then deliver it. */
  private async end(row: TurnRow, record: RequestRecord, stream: TurnStream | undefined) {
    const { db, dailyUsd, credits } = this.options;
    const { preview } = row;
    const { costUsd, ...end } = turnEnd(record, Number(row.budget_usd), dailyUsd, undefined, row.crisis === true, row.crisis_language ?? "en");
    if (preview && end.error?.code === "budget" && end.error.limit !== "turn") {
      const monthly = credits?.isMonthlyCovered?.(preview.owner) === true;
      end.error.message = previewAiUsed(await aiBack(db, preview.owner, monthly));
    } else if (!preview && end.error?.code === "budget" && end.error.limit === "day") {
      // A live bot's payer is out of AI: the same words and backAt as a refused send.
      const { subject } = await botCredit(db, row.bot);
      const refusal = await botAiRefusalFor(db, subject, credits);
      end.error.message = refusal.message;
      if (refusal.backAt !== undefined) end.error.backAt = refusal.backAt;
    }
    // camelRun's own words for a failed run (its record's outcome.error, or its result's error and code), which the bot is
    // never told: logged, so operators can read why without camelRun's API.
    const result = record.outcome?.result;
    const why = end.phase === "error" && !end.fallback ? (record.outcome?.error ?? result?.error ?? null) : null;
    await this.ended(row, end, costUsd, stream, why ? { camelRunError: String(why).slice(0, 300), camelRunCode: result?.code ?? null } : {});
  }

  /** `end`, once how the turn ended is known (`logged`: more for its log line, such as why it ended other than by its record). */
  private async ended(row: TurnRow, outcome: TurnOutcome, costUsd: number, stream: TurnStream | undefined, logged: Record<string, unknown> = {}) {
    const { db, node } = this.options;
    if (stream) {
      const shown = streamNote(outcome, stream.hasImages);
      await stream.finish(shown.text, shown.note);
      // In a DM, the bot's button goes on its answer's last message now, once (src/discord/dm-chat.ts).
      const last = stream.messages.at(-1);
      const from = !stream.dmFailed && last && this.options.dmChat ? await this.dmSender(row) : null;
      if (from?.user && last) await this.options.dmChat!.place({ ...from, user: from.user }, last);
    }
    const { fallback, ...end } = outcome;
    const ended = await transaction(db, async sql => {
      const { rows } = await sql.query(`
        update bot_agent_turns set state = 'ended', crisis = null, crisis_language = null, outcome = $3, cost_usd = $4, ended_at = now(), interaction_token = null
        where id = $1 and state = 'running' and lease_node = $2 returning *`, [row.id, node, JSON.stringify(end), costUsd]);
      if (!rows[0]) return null;
      // A preview's is its owner's, from their camel-builder budget.
      if (costUsd > 0 && row.preview) {
        await sql.query(`
          insert into builder_preview_spend (owner, day, usd) values ($1, (now() at time zone 'utc')::date, $2)
          on conflict (owner, day) do update set usd = builder_preview_spend.usd + excluded.usd`, [row.preview.owner, costUsd]);
      } else if (costUsd > 0) {
        await sql.query(`
          insert into bot_ai_spend (bot, day, usd) values ($1, (now() at time zone 'utc')::date, $2)
          on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`, [row.bot, costUsd]);
      }
      return rows[0] as TurnRow;
    });
    if (!ended) return;
    if (costUsd > 0 && this.options.credits) {
      const credit = row.preview ? { subject: row.preview.owner, bucket: BUILDER_BUCKET } : await botCredit(db, row.bot);
      await this.options.credits.debit(credit.subject, credit.bucket, costUsd, `turn:${row.id}`, { call: "response", agent: row.agent_id }).catch(error => {
        console.error(JSON.stringify({ type: "local_credit_debit_failed", bot: row.bot, turn: row.id, error: (error as Error).message }));
      });
    }
    console.log(JSON.stringify({
      type: "agent_turn_ended", bot: row.bot, turn: row.id, phase: end.phase, stopped: end.stopped ?? null, error: end.error?.code ?? null, cost: costUsd,
      // Which budget stopped it: the turn's own (its maxUsd or the default) or the day's, so hits of either can be counted.
      limit: end.stoppedBy ?? end.error?.limit ?? null,
      fallback, ...logged,
    }));
    if (end.error?.code === "budget" || end.stopped === "budget") limitHit(row.preview ? "builder_budget" : "ai_budget", row.bot, null);
    await this.deliver(ended);
  }

  private deliverLater(row: TurnRow) {
    const delivery = this.deliver(row).finally(() => this.delivering.delete(delivery));
    this.delivering.add(delivery);
  }

  /** Run the bot's `agent` handler for an ended turn, on its owner; mark it delivered unless it should be tried again. */
  async deliver(row: TurnRow) {
    const { db, node } = this.options;
    const end = row.outcome ?? { phase: "error" as const, text: "", error: { code: "failed" as const, message: "The turn's outcome was lost" } };
    const event: AgentEvent = {
      kind: "agent", bot: row.bot, at: Date.now(), guild: row.guild, channel: row.channel,
      user: row.user_id ? { id: row.user_id, name: row.user_name ?? "" } : null,
      agent: { name: row.name, key: row.key }, turn: row.id, phase: end.phase, text: end.text,
      ...(end.stopped ? { stopped: end.stopped } : {}), ...(end.stoppedBy ? { stoppedBy: end.stoppedBy } : {}), ...(end.error ? { error: end.error } : {}),
      messages: (row.stream?.messages ?? []).map(message => message.id as Snowflake), data: row.data ?? {}, delivery: row.id,
      // What its handler posts follows from the bot's message that started the turn, as the turn's answer does.
      ...(row.chain && row.chain > 1 ? { chain: row.chain } : {}),
    };
    let result: Dispatched;
    const { previewDeliver, credits } = this.options;
    try {
      if (row.preview) {
        const usd = Number(row.cost_usd ?? 0);
        result = previewDeliver ? await previewDeliver(event, row.preview, credits?.chargedUsd(usd, "response") ?? usd)
          : { ran: false, reason: "Previews are not set up on this node", retry: true };
      } else {
        result = await this.options.dispatch(event);
      }
    }
    catch (error) { result = { ran: false, reason: (error as Error).message, retry: true }; }
    const stale = row.ended_at && Date.now() - new Date(row.ended_at).getTime() > 24 * 3600_000;
    if (!result.ran && result.retry && !stale) {
      // Its owner could not be reached: another tick (here or elsewhere) tries again once the lease runs out.
      console.error(JSON.stringify({ type: "agent_delivery_failed", bot: row.bot, turn: row.id, reason: result.reason }));
      await db.query("update bot_agent_turns set lease_until = now() + interval '30 seconds' where id = $1 and lease_node = $2", [row.id, node]);
      return;
    }
    await db.query("update bot_agent_turns set state = 'delivered', delivered_at = now(), lease_node = null, lease_until = null where id = $1", [row.id]);
  }

  /** Stop watching and hand this node's turns to the others at once (a drain): their streams go on from their rows. */
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const { controller } of this.watching.values()) controller.abort();
    await Promise.allSettled([...this.watching.values()].map(watch => watch.done));
    await Promise.allSettled([...this.delivering]);
    await this.options.db.query("update bot_agent_turns set lease_until = now() where lease_node = $1 and state <> 'delivered'", [this.options.node])
      .catch(error => console.error(JSON.stringify({ type: "turns_release_failed", error: (error as Error).message })));
  }

  /** As if the process died: stop everything at once, releasing nothing (tests of takeover). */
  crash() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const { controller } of this.watching.values()) controller.abort();
  }
}
