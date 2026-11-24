import type { Db } from "../db.ts";
import type { EventOutcome, LayoutComponent, MessageButton, MessageDmButton, MessagePickerSelect, MessageSelect, Snowflake } from "../types.ts";
import type { PreviewAction, PreviewMessage } from "./preview.ts";
import { maskSecrets } from "../shared/secrets.ts";

/**
 * A bot's test channel, as the web app's panel and camel-builder share it (docs/discord-ui.md, "Test channel"): every
 * event run in its preview, by its owner or their camel-builder, and every reset of its test data, in `preview_runs`.
 * The panel reads what changed after the last it saw (`since`, which waits for news); the builder reads the transcript
 * as text (`transcript`), and is told what the person tried on their next message (`news`), never woken for it.
 */

/** Rows kept per bot: the newest. */
export const PREVIEW_KEEP = 300;
/** How long `since` waits for news before it answers with none. */
export const PREVIEW_WAIT_MS = 20_000;
/** How often a waiting `since` looks again for another node's writes (this node's wake it at once). */
const POLL_MS = 1_000;
/** A run still unfinished after this is shown as cut short: its node went away before it ended. */
const STALE_MS = 5 * 60_000;
const AGENT_STALE_MS = 40 * 60_000;

/**
 * JSON for a jsonb column. Postgres refuses a NUL in jsonb ("unsupported Unicode escape sequence") and half of a
 * surrogate pair ("invalid input syntax for type json"), and a bot's logs, replies or results can hold either (a string
 * cut with slice, through an emoji): each is written as U+FFFD. Either is an escape after an even run of backslashes (an
 * odd run is an escaped backslash followed by the text "u0000"); JSON.stringify escapes a surrogate only when it is alone.
 */
export function jsonb(value: unknown): string {
  return JSON.stringify(value).replace(/(?<!\\)((?:\\\\)*)\\u(?:0000|d[89a-f][0-9a-f]{2})/g, "$1\\ufffd");
}

export type PreviewActor = "person" | "builder";
export type PreviewCode = "saved" | "draft";

/** The event as asked, with what the preview gave it: its message's id, and whether it got the bot's attention. */
export interface PreviewRunRequest {
  /** agent: an agent turn's answer, streamed while it runs, then what the bot's `agent` handler did. */
  kind: "message" | "command" | "interaction" | "tool" | "agent" | "schedule" | "reaction" | "member" | "messageEdited" | "messageDeleted" | "voice" | "boost" | "audit" | "speech" | "authorized" | "presence" | "twitch" | "webhook" | "erlc" | "feed";
  /** reaction: its emoji (`messageId` the message reacted to). */
  emoji?: string;
  /** reaction: add or remove; member: join or leave; voice: join, leave or move. */
  action?: "add" | "remove" | "join" | "leave" | "move" | "online" | "offline";
  /** audit: what the entry did. */
  auditAction?: string;
  content?: string;
  command?: string;
  options?: Record<string, string | number | boolean>;
  customId?: string;
  values?: string[];
  tool?: string;
  args?: Record<string, unknown>;
  /** A message's own id, or the id of the message whose component was used. */
  messageId?: Snowflake;
  /** A message: whether it addressed the bot, as Discord would tell it (`mentionsBot`). */
  mentionsBot?: boolean;
  /** Who said it (someone else in the server) and where (the test channel's other channel), when not the owner in it. */
  as?: string;
  channel?: string;
  /** A message: the bot's message it replies to; `blank`, Discord gave the bot no text or files (no Message Content). */
  replyTo?: string;
  blank?: boolean;
  /** A message as Pip, another camel bot: its chain depth (src/discord/hear-bots.ts). */
  depth?: number;
  /** command, interaction: run through someone's own install of its app ("Add to my apps"): `context: "user"`. */
  userInstall?: boolean;
  /** interaction: a form, submitted: a command's, or `modal` (by name) a button opened; its values as given. */
  fields?: Record<string, string>;
  selected?: Record<string, string[]>;
  checked?: Record<string, boolean>;
  modal?: string;
  /** A message's files, or a command's attachment options', as the bot got them. */
  attachments?: Array<{ id: string; name: string; url: string; contentType: string | null; size: number; voice?: { seconds: number } }>;
  /** feed: the feed whose latest item ran. */
  feed?: string;
  /** schedule: which schedule or alarm fired; `once`, an alarm; `auto`, one that went off by itself (not fired by hand). */
  webhook?: string;
  schedule?: string;
  once?: boolean;
  auto?: boolean;
  /** agent: which agent (its name and the bot's key for it), and its turn. */
  agent?: string;
  key?: string;
  turn?: string;
}

export interface PreviewRun {
  seq: number;
  rev: number;
  at: number;
  actor: PreviewActor;
  kind: "run" | "reset";
  code: PreviewCode | null;
  clientId: string | null;
  request: PreviewRunRequest | null;
  /** Null while it runs. */
  outcome: EventOutcome | null;
  actions: PreviewAction[] | null;
  /** What its AI cost, from its owner's camel-builder budget. */
  costUsd: number;
}

const COLUMNS = "seq, rev, bot, actor, kind, code, client_id, request, outcome, actions, cost_usd, at";

function runOf(row: Record<string, unknown>): PreviewRun {
  const at = new Date(row.at as string).getTime();
  // An agent's turn may run for minutes (its maxSeconds), then be delivered.
  const stale = row.kind === "run" && row.outcome === null && Date.now() - at > ((row.request as PreviewRunRequest | null)?.kind === "agent" ? AGENT_STALE_MS : STALE_MS);
  return {
    seq: Number(row.seq), rev: Number(row.rev), at, actor: row.actor as PreviewActor, kind: row.kind as PreviewRun["kind"],
    code: (row.code as PreviewCode | null) ?? null, clientId: (row.client_id as string | null) ?? null,
    request: (row.request as PreviewRunRequest | null) ?? null,
    outcome: stale ? { ok: false, reason: "interrupted", error: "The preview was cut short before it finished", wallMs: 0, logs: [] } : (row.outcome as EventOutcome | null) ?? null,
    actions: stale ? [] : (row.actions as PreviewAction[] | null) ?? null,
    costUsd: Number(row.cost_usd ?? 0),
  };
}

/**
 * Whether a message of a bot's test channel runs is a layout: sent as one, or edited into one (for good, as on
 * Discord), so a preview refuses a content edit of it as Discord would.
 */
export async function previewLayout(db: Db, bot: string, messageId: string): Promise<boolean> {
  const { rows } = await db.query(`
    select 1 from preview_runs r cross join lateral jsonb_array_elements(case jsonb_typeof(r.actions) when 'array' then r.actions else '[]'::jsonb end) a
    where r.bot = $1 and r.kind = 'run' and a->'message' ? 'layout'
      and ((a->>'type' in ('reply', 'send') and a->>'id' = $2) or (a->>'type' = 'edit' and a->>'messageId' = $2))
    limit 1`, [bot, messageId]);
  return rows.length > 0;
}

/**
 * Whether a bot's test channel runs posted a message (a reply or a send, its agent turns' too): the preview's ledger
 * of its own messages, so a preview refuses an edit or delete of anyone else's as the live host does.
 */
export async function previewSent(db: Db, bot: string, messageId: string): Promise<boolean> {
  const { rows } = await db.query(`
    select 1 from preview_runs r cross join lateral jsonb_array_elements(case jsonb_typeof(r.actions) when 'array' then r.actions else '[]'::jsonb end) a
    where r.bot = $1 and r.kind = 'run' and a->>'type' in ('reply', 'send') and a->>'id' = $2
    limit 1`, [bot, messageId]);
  return rows.length > 0;
}

/**
 * Where a message of a bot's test channel runs is: the channel the bot sent it to (a thread it made, another channel),
 * else the test channel its run was in (`home`). Null for a message the runs don't have. A click or reaction on it
 * happens there, as on Discord.
 */
export async function previewMessageChannel(db: Db, bot: string, messageId: string): Promise<{ sent?: string; home: "try" | "general" } | null> {
  const { rows } = await db.query<{ sent: string | null; home: string | null }>(`
    select a->>'channel' as sent, r.request->>'channel' as home
    from preview_runs r cross join lateral jsonb_array_elements(case jsonb_typeof(r.actions) when 'array' then r.actions else '[]'::jsonb end) a
    where r.bot = $1 and r.kind = 'run' and a->>'type' in ('reply', 'send') and a->>'id' = $2
    union all
    select null, r.request->>'channel' from preview_runs r
    where r.bot = $1 and r.kind = 'run' and r.request->>'kind' = 'message' and r.request->>'messageId' = $2
    limit 1`, [bot, messageId]);
  if (!rows[0]) return null;
  return { ...(rows[0].sent ? { sent: rows[0].sent } : {}), home: rows[0].home === "general" ? "general" : "try" };
}

let lastPreviewRev = 0;
/** Monotonic positive 53-bit integer rev: avoids Postgres nextval() which permanently pins RDS Proxy connections. */
function nextPreviewRev(): number {
  const now = Date.now() * 1000;
  lastPreviewRev = now > lastPreviewRev ? now : lastPreviewRev + 1;
  return lastPreviewRev;
}

export class PreviewRuns {
  private readonly db: Db;
  /** Who waits on each bot's runs in this process. */
  private readonly waiting = new Map<string, Set<() => void>>();
  constructor(db: Db) { this.db = db; }

  /** A run begun: shown as running until `finish`. Returns its seq. */
  async start(input: { bot: string; owner: string; actor: PreviewActor; code: PreviewCode; request: PreviewRunRequest; clientId?: string }): Promise<number> {
    const { rows } = await this.db.query(
      "insert into preview_runs (bot, owner, actor, kind, code, client_id, request, rev) values ($1, $2, $3, 'run', $4, $5, $6, $7::bigint) returning seq",
      [input.bot, input.owner, input.actor, input.code, input.clientId ?? null, jsonb(input.request), nextPreviewRev()]);
    this.wake(input.bot);
    void this.prune(input.bot);
    return Number(rows[0].seq);
  }

  /** What came of a run. */
  async finish(bot: string, seq: number, outcome: EventOutcome, actions: PreviewAction[], costUsd = 0): Promise<PreviewRun> {
    const { rows } = await this.db.query(
      `update preview_runs set outcome = $3, actions = $4, cost_usd = $5, rev = greatest(rev + 1, $6::bigint) where bot = $1 and seq = $2 returning ${COLUMNS}`,
      [bot, seq, jsonb(outcome), jsonb(actions), costUsd, nextPreviewRev()]);
    this.wake(bot);
    // Pruned meanwhile (hundreds of runs while it ran): it is still the caller's answer.
    return rows[0] ? runOf(rows[0]) : { seq, rev: 0, at: Date.now(), actor: "person", kind: "run", code: null, clientId: null, request: null, outcome, actions, costUsd };
  }

  /** A run as it is now. */
  async get(bot: string, seq: number): Promise<PreviewRun | null> {
    const { rows } = await this.db.query(`select ${COLUMNS} from preview_runs where bot = $1 and seq = $2`, [bot, seq]);
    return rows[0] ? runOf(rows[0]) : null;
  }

  /** What a running run has done so far (an agent's answer as it streams), shown while it runs. */
  async progress(bot: string, seq: number, actions: PreviewAction[]): Promise<void> {
    await this.db.query(`update preview_runs set actions = $3, rev = greatest(rev + 1, $4::bigint) where bot = $1 and seq = $2 and outcome is null`, [bot, seq, jsonb(actions), nextPreviewRev()]);
    this.wake(bot);
  }

  /** A reset of the bot's test data, in its transcript. */
  async reset(bot: string, owner: string, actor: PreviewActor): Promise<PreviewRun> {
    const { rows } = await this.db.query(`insert into preview_runs (bot, owner, actor, kind, rev) values ($1, $2, $3, 'reset', $4::bigint) returning ${COLUMNS}`, [bot, owner, actor, nextPreviewRev()]);
    this.wake(bot);
    void this.prune(bot);
    return runOf(rows[0]);
  }

  /**
   * The bot's runs written after `after` (a rev; 0 for all kept), in the order they were written, and the rev to ask
   * after next. With `waitMs`, waits that long for one when there are none yet (until `signal` aborts).
   */
  async since(bot: string, after: number, options: { waitMs?: number; signal?: AbortSignal } = {}): Promise<{ runs: PreviewRun[]; rev: number }> {
    const deadline = Date.now() + (options.waitMs ?? 0);
    for (;;) {
      const { rows } = await this.db.query(`select ${COLUMNS} from preview_runs where bot = $1 and rev > $2 order by rev limit $3`, [bot, after, PREVIEW_KEEP]);
      if (rows.length || Date.now() >= deadline || options.signal?.aborted) {
        const runs = rows.map(runOf);
        return { runs, rev: runs.length ? Math.max(after, ...runs.map(run => run.rev)) : after };
      }
      await this.sleep(bot, Math.min(POLL_MS, deadline - Date.now()), options.signal);
    }
  }

  /**
   * What a preview's agent turn (agent.send's, by its turn) answered: its messages' text, once its run ended or `waitMs`
   * passed (`done` false: still answering), and its error. Null when there is no such run.
   */
  async agentAnswer(bot: string, turn: string, waitMs: number, signal?: AbortSignal): Promise<{ text: string; done: boolean; error?: string } | null> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const { rows } = await this.db.query(`select ${COLUMNS} from preview_runs where bot = $1 and kind = 'run' and request->>'turn' = $2 limit 1`, [bot, turn]);
      const run = rows[0] ? runOf(rows[0]) : null;
      if (!run || run.outcome || Date.now() >= deadline || signal?.aborted) {
        if (!run) return null;
        const text = (run.actions ?? []).flatMap(action => (action.type === "reply" || action.type === "send") && action.message.content ? [action.message.content] : []).join("\n");
        return { text, done: !!run.outcome, ...(run.outcome && !run.outcome.ok ? { error: run.outcome.error ?? run.outcome.reason } : {}) };
      }
      await this.sleep(bot, Math.min(POLL_MS, deadline - Date.now()), signal);
    }
  }

  /** The bot's newest runs, oldest first. */
  async recent(bot: string, limit: number, before?: number): Promise<PreviewRun[]> {
    const { rows } = await this.db.query(
      `select ${COLUMNS} from preview_runs where bot = $1 and ($3::bigint is null or seq < $3) order by seq desc limit $2`, [bot, limit, before ?? null]);
    return rows.map(runOf).reverse();
  }

  /**
   * What the person tried in their bots' test channels since camel-builder was last told (within a day), as a block
   * that leads their next message; null when nothing. Marks it told.
   */
  async news(owner: string): Promise<string | null> {
    const { rows } = await this.db.query(`
      select ${COLUMNS.split(", ").map(column => `r.${column}`).join(", ")}, d.name as bot_name
      from preview_runs r join discord_bots d using (bot)
      where r.owner = $1 and r.actor = 'person' and r.at > now() - interval '1 day'
        and r.seq > coalesce((select preview_seen from builder_agents where owner = $1), 0)
        and (r.kind = 'reset' or r.outcome is not null)
      order by r.seq desc limit $2`, [owner, NEWS_RUNS + 1]);
    if (!rows.length) return null;
    await this.db.query("update builder_agents set preview_seen = greatest(preview_seen, $2) where owner = $1", [owner, Number(rows[0].seq)]);
    const more = rows.length > NEWS_RUNS;
    const shown = rows.slice(0, NEWS_RUNS).reverse();
    const byBot = new Map<string, string[]>();
    for (const row of shown) {
      const lines = byBot.get(row.bot_name) ?? [];
      lines.push(`- ${runLine(runOf(row), "person")}`);
      byBot.set(row.bot_name, lines);
    }
    const body = [...byBot].map(([name, lines]) => `@${name}:\n${lines.join("\n")}`).join("\n");
    return clip([
      `<preview-news>`,
      `Since your last message, the person tried ${byBot.size === 1 ? "a bot" : "their bots"} in the test channel (saved code)${more ? "; earlier tries are in preview_transcript" : ""}:`,
      body,
      `</preview-news>`,
    ].join("\n"), NEWS_CHARS, "\n…\n</preview-news>");
  }

  /** The bot's transcript as text, for camel-builder: its newest runs, oldest first. */
  async transcript(bot: string, limit: number, before?: number): Promise<{ lines: string[]; more: boolean }> {
    const runs = await this.recent(bot, limit + 1, before);
    const more = runs.length > limit;
    return { lines: (more ? runs.slice(1) : runs).map(run => runLine(run, "builder")), more };
  }

  private wake(bot: string) {
    for (const wake of this.waiting.get(bot) ?? []) wake();
  }

  private sleep(bot: string, ms: number, signal?: AbortSignal) {
    return new Promise<void>(resolve => {
      const waiters = this.waiting.get(bot) ?? new Set();
      this.waiting.set(bot, waiters);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        waiters.delete(done);
        if (!waiters.size) this.waiting.delete(bot);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private async prune(bot: string) {
    try {
      await this.db.query(`
        delete from preview_runs where bot = $1
          and seq <= (select seq from preview_runs where bot = $1 order by seq desc offset $2 limit 1)`, [bot, PREVIEW_KEEP]);
    } catch (error) {
      console.error(JSON.stringify({ type: "preview_prune_failed", bot, error: (error as Error).message }));
    }
  }
}

/** Runs a piece of news tells of, at most; and its characters. */
const NEWS_RUNS = 10;
const NEWS_CHARS = 2_500;

/** Text cut to `length`, its secrets hidden first (so a cut never leaves part of one): all of it goes to camel-builder. */
function clip(raw: string, length: number, ending = "…") {
  const text = maskSecrets(raw).text;
  return text.length > length ? `${text.slice(0, length - ending.length)}${ending}` : text;
}

/** Dollars as people read them: cents, or a fraction of one. */
export const usd = (value: number) => value >= 0.01 ? value.toFixed(2) : value.toFixed(4);

const quote = (text: string, length = 160) => `“${clip(text.replace(/\s+/g, " ").trim(), length)}”`;

/** Who said it and where, when not the owner in the test channel. */
const placeOf = (request: PreviewRunRequest) => `${request.as ? ` as ${request.as}` : ""}${request.channel ? ` in #${request.channel}` : ""}`;

/**
 * A file sent in the test channel: its name, type and link, which camel-builder's save_file takes (the bytes, into its
 * workspace: a picture for a bot's look, say).
 */
const fileText = (file: { name: string; contentType: string | null; url: string }) => `${file.name} (${file.contentType ?? "file"}, ${file.url})`;

/** What the run was asked, in a few words: “hi”, /roll sides=6, clicked roll-again. */
function triggerText(request: PreviewRunRequest): string {
  switch (request.kind) {
    case "message": {
      const files = request.attachments ?? [];
      const attached = files.map(file => file.voice ? `a voice message (${Math.round(file.voice.seconds)} s)` : fileText(file)).join(", ");
      const said = request.content ? `said ${quote(request.content)}${attached ? ` with ${attached}` : ""}` : `sent ${attached}`;
      return `${said}${request.replyTo ? ` (a reply to message ${request.replyTo})` : ""}${request.blank ? " (the bot got it with no text or files: its app lacks Message Content, and it didn't mention the bot)" : ""}${placeOf(request)}`;
    }
    case "command": return `used /${request.command}${Object.entries(request.options ?? {}).map(([name, value]) => ` ${name}=${JSON.stringify(value)}`).join("")}${(request.attachments ?? []).map(file => ` with ${fileText(file)}`).join("")}${placeOf(request)}`;
    case "interaction": return request.fields
      ? `submitted ${request.modal ? `form ${request.modal} (from ${request.customId})` : `/${request.customId}'s form`} (${[
        ...Object.entries(request.fields).map(([name, value]) => `${name}=${JSON.stringify(clip(value, 60))}`),
        ...Object.entries(request.selected ?? {}).map(([name, values]) => `${name}=[${values.join(", ")}]`),
        ...Object.entries(request.checked ?? {}).map(([name, value]) => `${name}=${value}`),
        ...(request.attachments ?? []).map(file => `file ${fileText(file)}`),
      ].join(", ")})${placeOf(request)}`
      : `clicked ${request.customId}${request.values?.length ? ` (picked ${request.values.join(", ")})` : ""}${placeOf(request)}`;
    case "tool": return `called tool ${request.tool}(${clip(JSON.stringify(request.args ?? {}), 120)})`;
    case "agent": return `agent ${request.agent} (key ${request.key}) answered`;
    case "webhook": return `sent test webhook ${request.webhook}`;
    case "feed": return `latest item from ${request.feed}`;
    case "schedule": return request.auto ? `alarm ${request.schedule} went off` : `fired ${request.once ? "alarm" : "schedule"} ${request.schedule}`;
    case "reaction": return `${request.action === "remove" ? "removed the reaction" : "reacted"} ${request.emoji} ${request.action === "remove" ? "from" : "to"} message ${request.messageId}${placeOf(request)}`;
    case "member": return request.action === "leave" ? "left the server" : "joined the server";
    case "messageEdited": return `edited message ${request.messageId} to ${quote(request.content ?? "")}${placeOf(request)}`;
    case "messageDeleted": return `deleted message ${request.messageId}${placeOf(request)}`;
    case "voice": return `${request.action === "leave" ? "left voice channel Lounge" : request.action === "move" ? "moved from voice channel Lounge to Games" : "joined voice channel Lounge"}${placeOf(request)}`;
    case "boost": return `boosted the server${placeOf(request)}`;
    case "audit": return `made an audit log entry: ${request.auditAction}${placeOf(request)}`;
    case "speech": return `said in voice channel Lounge: ${quote(request.content ?? "")}${placeOf(request)}`;
    case "presence": return request.action === "leave" ? "went offline" : request.content ? `set their custom status to ${quote(request.content)}` : "came online";
    case "erlc": return request.content ? `ran ${quote(request.content)} in the ER:LC server` : request.action === "leave" ? "left the ER:LC server" : "joined the ER:LC server";
    case "twitch": return `made Twitch channel ${request.content ?? "(the manifest's first)"} go ${request.action === "offline" ? "offline" : "live"}`;
    case "authorized": return `authorized the bot to add them to servers${request.content ? ` (data ${quote(request.content)})` : ""}`;
  }
}

/** A layout component as text: its kind, its words (clipped), and its buttons' and selects' custom ids. */
function layoutText(component: LayoutComponent, said: (component: MessageButton | MessageDmButton | MessageSelect | MessagePickerSelect) => string): string {
  switch (component.type) {
    case "container": return `container${component.accentColor !== undefined ? ` #${component.accentColor.toString(16).padStart(6, "0")}` : ""}${component.spoiler ? " (spoiler)" : ""} [${component.components.map(child => layoutText(child, said)).join("; ")}]`;
    case "section": return `section ${[component.text].flat().map(text => quote(text, 120)).join(" ")} with ${component.accessory.type === "button" ? said(component.accessory) : `thumbnail ${component.accessory.url}`}`;
    case "text": return `text ${quote(component.content, 160)}`;
    case "gallery": return `gallery of ${component.items.map(item => item.url).join(", ")}`;
    case "file": return `file ${component.url}`;
    case "separator": return component.divider === false ? "space" : "separator";
    case "row": return component.components.map(said).join(", ");
  }
}

/** A message as text: its words, and what else it has. */
function messageText(message: PreviewMessage): string {
  const parts: string[] = [];
  if (message.content) parts.push(quote(message.content, 240));
  if (message.embeds?.length) parts.push(`${message.embeds.length} embed${message.embeds.length === 1 ? "" : "s"}${message.embeds[0].title ? ` (${quote(message.embeds[0].title, 60)})` : ""}`);
  const said = (component: MessageButton | MessageDmButton | MessageSelect | MessagePickerSelect) => component.type === "button"
    ? component.dm
      ? `button ${quote(component.label ?? "Chat in DMs", 40)} customId ${component.customId ?? "dm"} (Chat in DMs: opens their DM with the bot)${component.disabled ? " (disabled)" : ""}`
      : `button ${quote(component.label, 40)} ${component.url ? `(link ${component.url})` : `customId ${component.customId}`}${component.modal ? ` (opens form ${component.modal})` : ""}${component.disabled ? " (disabled)" : ""}`
    : component.type === "select" ? `select customId ${component.customId} (${component.options.map(option => option.value).join(", ")})`
    : `${component.type} customId ${component.customId}`;
  const components = (message.components ?? []).flatMap(row => row.components);
  if (components.length) parts.push(`components: ${components.map(said).join(", ")}`);
  if (message.layout?.length) parts.push(`layout: ${message.layout.map(component => layoutText(component, said)).join("; ")}`);
  if (message.files?.length) parts.push(`files: ${message.files.map(file => file.name).join(", ")}`);
  if (message.ephemeral) parts.push("only the user sees it");
  return parts.join("; ") || "an empty message";
}

/** What came of a run, in a line. */
function resultText(run: PreviewRun): string {
  const { outcome, actions, request } = run;
  if (!outcome) return "still running";
  const done: string[] = [];
  for (const action of actions ?? []) {
    if (action.type === "react") done.push(`reacted ${action.emoji}`);
    else if (action.type === "agent") done.push(`asked agent ${action.agent} (key ${action.key}; its answer is a run of its own)`);
    else if (action.type === "delete") done.push(`deleted message ${action.messageId}`);
    else if (action.type === "edit") done.push(`edited message ${action.messageId}: ${messageText(action.message)}`);
    else if (action.type === "discord") { if (action.note) done.push(`${action.note}${action.id ? ` (id ${action.id})` : ""}`); }
    else done.push(`${action.type === "reply" ? `replied${action.channel ? ` in channel ${action.channel}` : ""}` : `sent to channel ${action.channel}`} (message ${action.id}): ${messageText(action.message)}`);
  }
  // Discord refused someone the command (as it should): the bot didn't run.
  if (!outcome.ok && outcome.reason === "refused") return `refused by Discord, as live (not an error; the bot didn't run): ${clip(outcome.error ?? "", 300)}`;
  // A message live routing wouldn't deliver (a bot's: hearBots, the chain's depth, the breaker; messageEvents "addressed").
  if (!outcome.ok && outcome.reason === "not_delivered") return `not delivered, as live (not an error; the bot didn't run): ${clip(outcome.error ?? "", 300)}`;
  // What it did before it failed happened, as live.
  if (!outcome.ok) return `error (${outcome.reason ?? "code"}): ${clip(outcome.error ?? "", 300)}${done.length ? `; before it failed: ${done.join("; ")}` : ""}`;
  if (!done.length && request?.kind !== "tool") done.push(request?.kind === "message" && request.mentionsBot === false ? "no reply (the message didn't address the bot: mentionsBot was false)" : "no reply");
  if (outcome.result !== undefined) done.push(`result ${clip(JSON.stringify(outcome.result), 200)}`);
  return done.join("; ");
}

/**
 * A run as a line of the transcript; the builder's own transcript says which code ran (`reader` "builder"). Keys and
 * tokens someone typed in the test channel are hidden (src/shared/secrets.ts): these lines go to camel-builder.
 */
export function runLine(run: PreviewRun, reader: "person" | "builder"): string {
  const who = run.request?.kind === "agent" ? "the bot's" : run.request?.kind === "schedule" && run.request.auto ? "the bot's" : run.request?.kind === "tool" && run.request.agent ? `the bot's agent ${run.request.agent}` : run.actor === "builder" ? "you" : "the person";
  if (run.kind === "reset") return `#${run.seq} ${who} reset the test data`;
  const code = reader === "builder" ? ` [${run.code === "draft" ? "draft" : "saved code"}]` : "";
  const logs = (run.outcome?.logs ?? []).slice(-4).map(log => `[${log.level}] ${clip(log.message.split("\n")[0], 160)}`);
  const cost = run.costUsd > 0 ? ` (AI cost $${usd(run.costUsd)})` : "";
  return clip(maskSecrets(`#${run.seq} ${who} ${run.request ? triggerText(run.request) : "ran an event"}${code} → ${resultText(run)}${cost}${logs.length ? ` | logs: ${logs.join(" ")}` : ""}`).text, 900);
}
