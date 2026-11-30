// camelRun faked at its HTTP API, for tests: what camel-bots calls with its API key, as the SDK (AgentRuntime, volume
// handles) and @camelai/run/server's agent handler call it. Definitions (keyed, with revisions), keyed agents (their
// mounts, prompts and human inputs), browser tokens and volumes; every request recorded. Tool calls reach camel-bots
// through `runtime` (the SDK's testRuntime, which signs their identity tokens, its keys served at /.well-known/ by
// `fetch`), and what they send and get back is recorded too, so `saw` covers everything camelRun (and so the model)
// would see.
//
// It follows camelRun's rules where camel-bots relies on them (camelai-run src/api.ts, src/client-sessions.ts,
// src/inputs.ts, src/volumes.ts, src/api-schemas.ts):
// - an agent's routes take its id; only /credentials also takes the key it was made with;
// - an upsert can't change an existing agent's subject, context, definition or mounts (409), and keeps its mounts when
//   given none; a key whose agent was deleted makes a new agent, with a new id;
// - mounts: at most 16, each `ro` or `rw`, of a volume that exists, none inside another;
// - a definition needs a name, and a system prompt of at most 32,000 characters; a PATCH giving fields is always a new
//   revision;
// - only an agent whose definition sets humanInput or the ask_user builtin can be asked for input; an input is for
//   the person whose message started the turn; a new message supersedes the pending ones;
// - an answer must fit its input (a url's or a decline's carries no content), and the same answer again is 200;
// - a volume made with a key is the same volume every time after (`existing: true`); a write with If-None-Match: * of a
//   file that exists is a 412, and one with If-Match of a file not at that version; a snapshot keeps the files as they are, without a new change number, or (given `files`)
//   holds those, leaving the volume as it is; a pinned snapshot can't be deleted (409) but with force=true; a restore makes the volume's
//   files a snapshot's, each change a new change number, and keeps every snapshot;
// - a prompt has some text, unless a file is audio it transcribes; its files are strictly {path}, {name?, data (base64),
//   contentType?} or {url, name?, contentType?}, 20 at most, their inline bytes 4 MiB in all as camelRun counts them
//   (`promptRefusal`);
// - creates answer 201; errors are `{ error, code }`;
// - end-user credits (camelai-run src/end-user-credits.ts), once turned on: work with a subject spends from its bucket
//   (the call's, the prompt's, else the agent's, else "default"), its allowance (the bucket's key, else the longest
//   "prefix*", else "*", the person's own over the tenant's) first, then their balance. A call is refused (402
//   END_USER_CREDIT, in camelRun's words) when nothing is left to hold; a stateless run holds what is left, up to its cost, for `runMs`, and
//   one that costs more is cut there (code end_user_credit), charged what it held: concurrent runs never both see it.
//   Paid spend (past the allowance) is charged with the tenant's markupBps. The tenant's own entries
//   (POST /v1/end-users/:id/entries: grant, refund, adjustment) are idempotent by key (the same entry again is
//   `replayed`; another with that key a 409 IDEMPOTENCY_CONFLICT); a refund takes at most the balance (409
//   INSUFFICIENT_BALANCE with `refundable`, taking nothing); an adjustment checks no balance and may take it below 0.
//   GET /v1/end-users/:id/days answers each UTC day's spend by bucket and what entries moved, newest first; a person's
//   `today.paidSpent` is what the balance paid today (charged).
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { testRuntime } from "@camelai/run/testing";

export interface FakeCall { method: string; path: string; body: any; text: string; headers: IncomingMessage["headers"] }
/** A tool call through `runtime`: what reached the tool server, and what camelRun got back from it. */
export interface FakeToolCall { request: string; headers: Record<string, string>; response: string }
export interface FakeMount { volumeId: string; path: string; mode: "ro" | "rw"; subpath?: string; notify?: boolean }
export interface FakeDefinition { id: string; key: string; revision: number; createdAt: number; updatedAt: number; fields: Record<string, any> }
export interface FakeInput {
  id: string; agent: string; tenant: string; requestId: string; toolCallId: string;
  kind: "question" | "approval" | "form" | "url"; message: string; detail: Record<string, unknown>;
  responders: { audience?: string[] };
  state: "pending" | "answered" | "declined" | "cancelled" | "expired" | "superseded";
  answer?: { action: "accept" | "decline" | "cancel"; content?: unknown; by: Record<string, unknown>; at: number };
  createdAt: number; expiresAt: number;
}
export interface FakePrompt {
  text: string; requestId: string; endUser?: string; from?: { id: string; name?: string }; actor?: string; metadata?: Record<string, string>; whileRunning?: string;
  files?: Array<{ path?: string; commit?: string; url?: string; data?: string; name?: string; contentType?: string }>;
}
/** A request's record. For v2, id is its request key and runId carries a separate run id when set. */
export interface FakeRequest { id: string; runId?: string; state: "running" | "completed"; startedAt?: number; prompt?: string; text?: string; method?: string; suspension?: string; status?: "completed" | "input_required" | "failed" | "cancelled"; stopped?: string; outcome?: { result?: Record<string, unknown>; error?: string } }
export interface FakeAgent {
  id: string; key: string;
  /** What its latest upsert asked for (POST /v1/agents). */
  body: any;
  mounts: FakeMount[];
  prompts: FakePrompt[];
  /** Oldest first. */
  inputs: FakeInput[];
  /** As GET /v1/agents reports them: mid-turn, or with a live connection (tests set them). */
  running?: boolean;
  connected?: boolean;
  /** How many times POST /v1/agents/:id/abort stopped it. */
  aborts?: number;
  /** What its last abort did with its background sub-agents: "abort" (camelRun's default) or "keep". */
  abortedChildren?: "abort" | "keep";
  /** Its recorded messages, oldest first, as GET /v1/agents/:id/history pages them (tests set them). */
  history?: unknown[];
  /** Its OpenRouter data policy, as PATCH /v1/agents/:id/configuration set it (the SDK's upsert does not carry it yet). */
  dataCollection?: string;
  /** Its primary language, as PUT /v2/agents/:key or PATCH /v1/agents/:id/configuration set it. */
  language?: string;
  /** Its end-user credit bucket, as its create (or an upsert) or PATCH /v1/agents/:id/configuration set it. */
  bucket?: string;
  /** Its spend limit, as PATCH /v1/agents/:id/configuration set it, and what it has spent since (tests set `spent`). */
  spendLimit?: { usd: number; spent: number };
  /** Its wake-ups (GET, POST and DELETE /v1/agents/:id/schedules), oldest first. */
  schedules?: Array<{ id: string; agent: string; text?: string; code?: string; history?: "none"; dueAt: number; everySeconds?: number; createdAt: number }>;
  /** Its runs' records, by request id. */
  requests: Map<string, FakeRequest>;
  /** Its event stream, oldest first: frames as GET /v1/agents/:id/events?poll=1 answers them. */
  events: Array<{ id: number; data: Record<string, unknown> }>;
}
export interface FakeSnapshot { name: string; seq: number; createdAt: number; pinned?: boolean; labels?: Record<string, string>; files: Map<string, { content: Buffer; version: number }> }
export interface FakeVolume {
  seq: number; files: Map<string, { content: Buffer; version: number }>;
  /** Its snapshots: each one's name and seq, and its files as they were. */
  snapshots: Map<string, FakeSnapshot>;
}

const TENANT = "test";
const MAX_MOUNTS = 16;
const MAX_SYSTEM_PROMPT = 32_000;
const FINAL = { accept: "answered", decline: "declined", cancel: "cancelled" } as const;
const MOUNT_FIELDS = ["volumeId", "path", "mode", "subpath", "notify"];
const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");
const canonical = (value: unknown): string => JSON.stringify(value, (_key, inner) =>
  inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a < b ? -1 : 1)) : inner);
const sameMounts = (a: FakeMount[], b: FakeMount[]) =>
  isDeepStrictEqual(a.map(({ volumeId, path, mode }) => ({ volumeId, path, mode: mode ?? "rw" })), b.map(({ volumeId, path, mode }) => ({ volumeId, path, mode: mode ?? "rw" })));
/** An agent's own workspace volume, named after it as camelRun names it (VolumeService.workspaceOf). */
const workspaceOf = (agent: string) => `vol_${createHash("sha256").update(`workspace:${agent}`).digest("hex").slice(0, 24)}`;
const within = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

const SEND_TEXT = "Send {\"text\": \"...\"}, or attach audio to transcribe";
const ATTACHED_FILE = "An attached file is {path} (a file in the agent's mounts), {name, data (base64), contentType?} or {url, name?, contentType?}, each with transcribe?";
const MAX_ATTACHMENTS = 20;
const INLINE_BYTES = 4 * 1024 * 1024;
/**
 * Why camelRun refuses a prompt, if it does (api-schemas.ts PromptInput; client-sessions.ts attach, then submit): at most
 * 20 files, each exactly {path}, {name?, data (base64), contentType?} or {url, name?, contentType?} (with transcribe?);
 * inline bytes 4 MiB in all, counted from their base64 as it counts them (413); and some text, unless a file is audio
 * it transcribes. Shared with tests/fake-agent-runtime.ts.
 */
export function promptRefusal(body: any): { status: number; code: string; error: string } | undefined {
  const invalid = (error: string) => ({ status: 400, code: "invalid_request", error });
  if (body?.text !== undefined && typeof body.text !== "string") return invalid(SEND_TEXT);
  // camelRun dropped `history: "none"` (stateless work goes to /v1/runs): the fake refuses it so nothing sends it again.
  if (body?.history !== undefined) return invalid("history is not accepted");
  const files: unknown = body?.files;
  if (files !== undefined) {
    if (!Array.isArray(files)) return invalid("files must be an array");
    if (files.length > MAX_ATTACHMENTS) return invalid(`At most ${MAX_ATTACHMENTS} files can be attached to a message`);
    let inline = 0;
    for (const input of files) {
      const { transcribe, ...file } = input && typeof input === "object" ? input : {} as Record<string, unknown>;
      if (transcribe !== undefined && typeof transcribe !== "boolean") return invalid("transcribe is true or false");
      if (Object.keys(file).length === 1 && typeof file.path === "string") continue;
      const { name, data, url, contentType, ...rest } = file;
      if ((typeof data === "string") === (typeof url === "string") || (typeof data === "string" && !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) || Object.keys(rest).length
        || (name !== undefined && typeof name !== "string") || (contentType !== undefined && typeof contentType !== "string")) return invalid(ATTACHED_FILE);
      if (typeof url === "string" && !URL.canParse(url)) return invalid("An attached file's url must be an absolute https URL");
      if (typeof data === "string" && (inline += Math.floor(data.length * 3 / 4)) > INLINE_BYTES) {
        return { status: 413, code: "too_large", error: `Inline files are limited to ${INLINE_BYTES} bytes in all; upload larger ones first and attach them by path` };
      }
    }
  }
  // Files alone only when one is audio it transcribes (by default, an audio/* one).
  const heard = Array.isArray(files) && files.some(file => file?.transcribe ?? String(file?.contentType ?? "").startsWith("audio/"));
  if (!(typeof body?.text === "string" && body.text.trim()) && !heard) return invalid(SEND_TEXT);
  return undefined;
}

/** An end user, as the fake's end-user credits keep them: micro-USD, today's spend and holds by bucket. */
export interface FakeEndUser {
  id: string; balance: number; allowances: Record<string, number>; sharedAllowances: Record<string, number>; dailyLimit: number | null;
  spent: Record<string, number>; held: Record<string, number>; ledger: Array<Record<string, any>>;
  /** Lots that expire (camelRun's end_user_lots): a grant with expiresAt, or one marked (POST .../lots); the rest of the balance never expires. */
  lots: Array<{ key: string; amount: number; remaining: number; expiresAt: number; createdAt: number }>;
  /** By UTC day: what each bucket spent (free, raw; paid, charged) and what the tenant's entries moved. */
  days: Map<string, FakeEndUserDay>;
}
export interface FakeEndUserDay { buckets: Map<string, { freeRaw: number; paidCharged: number; writtenOff: number }>; granted: number; refunded: number; adjusted: number; spent?: number; expired?: number; entries: number }

export type FakeCamelRun = Awaited<ReturnType<typeof fakeCamelRun>>;

/**
 * The voices OpenAI's realtime models speak in, as camelRun lists them (its src/voice/realtime/openai.ts): a voice
 * session's `realtime.voice` for provider openai must be one of them (its voice-sessions.ts refuses others with a 400).
 */
export const OPENAI_REALTIME_VOICES: readonly string[] = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"];
/** The voices OpenAI's text to speech (gpt-4o-mini-tts, camelRun's POST /v1/speech without providers) speaks in. */
export const OPENAI_SPEECH_VOICES: readonly string[] = [...OPENAI_REALTIME_VOICES, "fable", "nova", "onyx"];

/** camelRun's 400 for a realtime voice its OpenAI model doesn't have, or null (any other provider's is its own). */
export function realtimeVoiceRefusal(body: any): { error: string } | null {
  const realtime = body?.realtime;
  if (body?.brain === "listen" || !realtime || realtime.voice === undefined || (realtime.provider ?? "openai") !== "openai") return null;
  return OPENAI_REALTIME_VOICES.includes(realtime.voice) ? null : { error: `realtime.voice must be one of openai's: ${OPENAI_REALTIME_VOICES.join(", ")}` };
}

export async function fakeCamelRun(options: { apiKey?: string; listen?: boolean; runIdForPrompt?: (prompt: string) => string | undefined } = {}) {
  const apiKey = options.apiKey ?? "camelrun-key";
  const calls: FakeCall[] = [];
  /** End users camelRun would not know as a prompt's payer (`endUser`): tests add to it. */
  const unknownEndUsers = new Set<string>();
  /**
   * The stateless runs asked for (ctx.ai, the bot profiler), and what each costs. `runReply` (tests set it) answers a run
   * as camelRun would end it: its fields override the default answer's (`output`, `error`, `usage`, ...).
   */
  const runs: any[] = [];
  /** Browser voice sessions (live voice tests): how each was made, what was said in it, and whether it ended. */
  const voiceSessions = new Map<string, { body: any; said: any[]; ended: boolean }>();
  /**
   * A model of the catalog GET /v1/models answers (`available`: the tenant has a key for it). No prices unless a test
   * gives them (USD per million tokens): what models really cost is camelRun's to say.
   */
  const model = (id: string, available = true, cost?: { input: number; output: number }) => ({
    id, provider: id.split("/")[0], modelId: id.split("/").slice(1).join("/"), name: id, api: "openai-responses", reasoning: true, input: ["text"],
    contextWindow: 272_000, maxTokens: 128_000, toolCallStreaming: true, available, ...(cost ? { cost: { ...cost, cacheRead: 0, cacheWrite: 0 } } : {}),
  });
  /** The images asked for on their own (POST /v1/images or POST /v2/images): each request's body. */
  const images: any[] = [];
  const generatedImages = new Map<string, { content: Buffer; contentType: string }>();
  /** In-memory CamelFS repos for `/v2/repos/*` routes. */
  interface FakeRepo {
    repoId: string;
    name: string;
    lineage: string;
    defaultRef: string;
    commits: Map<string, Map<string, { content: string; binary: boolean; base64: string | null }>>;
    refs: Map<string, string>;
    head: string;
    seq: number;
  }
  const repos = new Map<string, FakeRepo>();
  let repoCounter = 0;
  const repoHashOf = (s: string) => createHash("sha256").update(s).digest("hex");
  const repoTreeHash = (files: Map<string, { content: string }>) =>
    repoHashOf([...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v.content}`).join("\0"));
  const repoCommitHash = (repoId: string, seq: number, files: Map<string, { content: string }>) =>
    repoHashOf(`${repoId}:${seq}:${repoTreeHash(files)}`);
  /** Decisions asked (POST /v1/decisions or POST /v2/decisions): each request's body. */
  const decisions: any[] = [];
  const settings: {
    runCostUsd: number; runReply?: (body: any) => Record<string, unknown> | undefined; models: Array<Record<string, any>>;
    imageBytes: number; imageCostUsd: number; imageReply?: (body: any) => [number, unknown] | undefined;
    /** What one state's decision costs; `decisionReply` answers instead (a status and body: a refusal). */
    decisionCostUsd: number; decisionReply?: (body: any) => [number, unknown] | undefined;
  } = {
    runCostUsd: 0.02, imageBytes: 120 * 1024, imageCostUsd: 0.0132, models: [model("openai/gpt-6-luna"), model("openrouter/openai/gpt-6-luna"), model("anthropic/claude-sonnet-5-5")],
    decisionCostUsd: 0.00002,
  };
  const toolCalls: FakeToolCall[] = [];
  /** End-user credits: the tenant's settings, its end users by id, and how long a metered stateless run holds its credit. */
  const credits = {
    settings: { enabled: false, allowances: {} as Record<string, number>, sharedAllowances: {} as Record<string, number>, bucketLimits: {} as Record<string, number>, dailyLimit: null as number | null, markupBps: 0, lowBalance: null as number | null, updatedAt: null as number | null },
    users: new Map<string, FakeEndUser>(),
    runMs: 0,
  };
  const endUser = (id: string): FakeEndUser => {
    let user = credits.users.get(id);
    if (!user) credits.users.set(id, user = { id, balance: 0, allowances: {}, sharedAllowances: {}, dailyLimit: null, spent: {}, held: {}, ledger: [], days: new Map(), lots: [] });
    expireLots(user);
    return user;
  };
  /**
   * camelRun's lots (src/end-user-credits.ts moveLots, checked against the real server by tests/camelrun-real.test.ts):
   * a credit with expiresAt is a lot of what it leaves above zero; a debit takes the named lot first, then a refund what
   * never expires before the lots, any other debit the soonest expiring lot first; the rest is the balance's.
   */
  const moveLots = (user: FakeEndUser, kind: string, moved: number, before: number, options: { key?: string; expiresAt?: number; lot?: string } = {}) => {
    if (moved > 0) {
      if (options.expiresAt !== undefined) user.lots.push({ key: options.key!, amount: moved, remaining: Math.min(moved, Math.max(0, before + moved)), expiresAt: options.expiresAt, createdAt: Date.now() });
      return;
    }
    const live = user.lots.filter(lot => lot.remaining > 0).sort((a, b) => a.expiresAt - b.expiresAt);
    let owed = -moved;
    const rest = Math.max(0, before - live.reduce((sum, lot) => sum + lot.remaining, 0));
    const take = (lot: { remaining: number }) => { const taken = Math.min(owed, lot.remaining); lot.remaining -= taken; owed -= taken; };
    const named = options.lot === undefined ? undefined : live.find(lot => lot.key === options.lot);
    if (named) take(named);
    if (kind === "refund") owed -= Math.min(owed, rest);
    for (const lot of live) if (owed > 0) take(lot);
  };
  /** Lots past their time: their unspent part leaves the balance as an `expiry` entry (the fake holds no calls in flight). */
  const expireLots = (user: FakeEndUser, now = Date.now()) => {
    for (const lot of user.lots) {
      if (lot.remaining <= 0 || lot.expiresAt > now) continue;
      const lost = Math.min(lot.remaining, Math.max(0, user.balance));
      lot.remaining = 0;
      if (lost <= 0) continue;
      user.balance -= lost;
      user.ledger.unshift({ id: user.ledger.length + 1, kind: "expiry", amount: -lost, raw: 0, allowance: 0, writtenOff: 0, bucket: null, key: `expiry:${lot.key}`, reference: lot.key, description: null, metadata: { lot: lot.key, expiresAt: lot.expiresAt, amount: lot.amount }, balanceAfter: user.balance, createdAt: now });
      const day = dayOf(user, now);
      day.expired = (day.expired ?? 0) + lost;
      day.entries++;
    }
  };
  /** A person's UTC day (today unless `at` says otherwise), made when first touched. */
  const dayOf = (user: FakeEndUser, at = Date.now()) => {
    const day = new Date(at).toISOString().slice(0, 10);
    let found = user.days.get(day);
    if (!found) user.days.set(day, found = { buckets: new Map(), granted: 0, refunded: 0, adjusted: 0, entries: 0 });
    return found;
  };
  /** The tenant's entries by key (camelRun keys them per tenant): whose, what kind, how much they moved, and the entry. */
  const entries = new Map<string, { endUser: string; kind: string; moved: number; reference: string | undefined; entry: Record<string, any> }>();
  const keyFor = (map: Record<string, number>, bucket: string) => Object.hasOwn(map, bucket) ? bucket
    : Object.keys(map).filter(key => key !== "*" && key.endsWith("*") && bucket.startsWith(key.slice(0, -1))).sort((a, b) => b.length - a.length)[0]
      ?? (Object.hasOwn(map, "*") ? "*" : undefined);
  const sharedOf = (user: FakeEndUser) => ({ ...credits.settings.sharedAllowances, ...user.sharedAllowances });
  const allowanceOf = (user: FakeEndUser, bucket: string) => {
    const merged = { ...credits.settings.allowances, ...user.allowances };
    const key = keyFor(merged, bucket);
    return key === undefined ? 0 : merged[key]!;
  };
  const ownSpend = (user: FakeEndUser, bucket: string) => {
    const recorded = user.days.get(new Date().toISOString().slice(0, 10))?.buckets.get(bucket);
    // Tests can seed raw spend directly. Recorded charges retain their original free/paid split when policy changes.
    const recordedRaw = recorded ? recorded.freeRaw + recorded.paidCharged / (1 + credits.settings.markupBps / 10_000) : null;
    if (recorded && recordedRaw !== null && Math.abs(recordedRaw - (user.spent[bucket] ?? 0)) <= 1) return { allowanceSpent: recorded.freeRaw, paidSpent: recorded.paidCharged };
    const shared = sharedOf(user), key = keyFor(shared, bucket);
    const allowance = key === undefined ? allowanceOf(user, bucket) : shared[key]!;
    const spent = user.spent[bucket] ?? 0;
    return { allowanceSpent: Math.min(allowance, spent), paidSpent: Math.round(Math.max(0, spent - allowance) * (10_000 + credits.settings.markupBps) / 10_000) };
  };
  const poolDay = (user: FakeEndUser, key: string) => {
    const shared = sharedOf(user);
    const members = [...new Set([...Object.keys(user.spent), ...Object.keys(user.held)])].filter(bucket => keyFor(shared, bucket) === key);
    const allowance = shared[key]!;
    const allowanceSpent = members.reduce((sum, bucket) => sum + ownSpend(user, bucket).allowanceSpent, 0);
    const held = members.reduce((sum, bucket) => sum + (user.held[bucket] ?? 0), 0);
    return { key, allowance, allowanceSpent, held, allowanceLeft: Math.max(0, allowance - allowanceSpent - held) };
  };
  const bucketDay = (user: FakeEndUser, bucket: string) => {
    const key = keyFor(sharedOf(user), bucket);
    const pool = key === undefined ? null : poolDay(user, key);
    const allowance = pool?.allowance ?? allowanceOf(user, bucket);
    const spent = ownSpend(user, bucket), held = user.held[bucket] ?? 0;
    return { bucket, ...spent, held, allowance, allowanceLeft: pool?.allowanceLeft ?? Math.max(0, allowance - spent.allowanceSpent - held), pool };
  };
  const lotsView = (user: FakeEndUser) => {
    const live = user.lots.filter(lot => lot.remaining > 0).sort((a, b) => a.expiresAt - b.expiresAt);
    const rest = user.balance - live.reduce((sum, lot) => sum + lot.remaining, 0);
    return [...live.map(lot => ({ ...lot })), ...rest > 0 ? [{ key: null, amount: rest, remaining: rest, expiresAt: null, createdAt: null }] : []];
  };
  const endUserView = (user: FakeEndUser, buckets: string[]) => ({
    id: user.id, enabled: credits.settings.enabled, balance: user.balance, held: 0, available: Math.max(0, user.balance), dailyLimit: user.dailyLimit ?? credits.settings.dailyLimit, lots: lotsView(user),
    markupBps: credits.settings.markupBps, overrides: { allowances: user.allowances, sharedAllowances: user.sharedAllowances, dailyLimit: user.dailyLimit },
    today: { day: new Date().toISOString().slice(0, 10), paidSpent: [...(user.days.get(new Date().toISOString().slice(0, 10))?.buckets.values() ?? [])].reduce((sum, spent) => sum + spent.paidCharged, 0), pools: Object.keys(sharedOf(user)).sort().map(key => poolDay(user, key)), buckets: [...new Set([...buckets, ...Object.keys(user.spent)])].map(bucket => bucketDay(user, bucket)) },
  });
  /** What the subject's bucket can still hold now (allowance left, then balance), or null when credits are off or there is no subject. */
  const creditLeft = (subject: unknown, bucket: string): number | null => {
    if (!credits.settings.enabled || typeof subject !== "string" || !subject) return null;
    const user = endUser(subject);
    const limits = credits.settings.bucketLimits;
    const prefix = Object.keys(limits).filter(key => key !== "*" && key.endsWith("*") && bucket.startsWith(key.slice(0, -1))).sort((a, b) => b.length - a.length)[0];
    const limit = limits[bucket] ?? (prefix ? limits[prefix] : limits["*"]);
    return bucketDay(user, bucket).allowanceLeft + (limit === 0 ? 0 : Math.max(0, user.balance));
  };
  const creditRefusal = (subject: string, bucket: string): [number, unknown] =>
    [402, { error: `This end user is out of credit: the free allowance for "${bucket}" today is used up, and their balance is $0.00`, code: "END_USER_CREDIT", endUser: subject, bucket, reason: "balance" }];
  /**
   * Charge `micro` to the subject's bucket, recorded as a usage entry naming its call as camelRun does (`call`: response,
   * image, decision, voice…; `agent` for an agent's model call).
   */
  const charge = (subject: string, bucket: string, micro: number, kind: string, at = Date.now(), agent?: string) => {
    const user = endUser(subject);
    const before = bucketDay(user, bucket).allowanceLeft;
    user.spent[bucket] = (user.spent[bucket] ?? 0) + micro;
    const covered = Math.min(before, micro);
    // Paid spend at the tenant's markup.
    const paid = Math.round((micro - covered) * (10_000 + credits.settings.markupBps) / 10_000);
    moveLots(user, "usage", -paid, user.balance);
    user.balance -= paid;
    const day = dayOf(user, at).buckets;
    const spentDay = day.get(bucket) ?? { freeRaw: 0, paidCharged: 0, writtenOff: 0 };
    day.set(bucket, { ...spentDay, freeRaw: spentDay.freeRaw + covered, paidCharged: spentDay.paidCharged + paid });
    user.ledger.unshift({ id: user.ledger.length + 1, kind: "usage", amount: -paid, raw: micro, allowance: covered, bucket, key: `usage_${randomBytes(4).toString("hex")}`, reference: null, metadata: { call: kind, ...(agent ? { agent } : {}) }, balanceAfter: user.balance, createdAt: at });
  };
  /** By key (the upsert's Idempotency-Key). */
  const definitions = new Map<string, FakeDefinition>();
  /** By key (the upsert's Idempotency-Key). */
  const agents = new Map<string, FakeAgent>();
  /** How many agents each key has had deleted: the next is a new one, with a new id. */
  const generations = new Map<string, number>();
  const volumes = new Map<string, FakeVolume>();
  /** Requests to refuse instead of answering (tests of failures): each refuses the first request it matches. */
  const faults: Array<{ method: string; path: RegExp; status: number; code?: string }> = [];
  /**
   * The agents' own workspace volumes (apart from `volumes`, which holds the ones camel-bots made): read by id like any
   * volume, and their files (an attachment, an image it drew) set by tests (`workspace`).
   */
  const workspaces = new Map<string, FakeVolume>();
  /** How long each request waits before it is answered (none by default): to widen races, or to be slow. */
  let delayOf: (method: string, path: string, body: any) => number = () => 0;
  /** How long each answer waits once the request has taken effect (none by default): to reorder what callers see. */
  let answerDelayOf: (method: string, path: string, body: any) => number = () => 0;
  /** Requests held before they take effect until a test lets them go (`hold`). */
  const holds: Array<{ method: string; path: RegExp; arrived: () => void; released: Promise<void> }> = [];
  const agentById = (id: string) => [...agents.values()].find(agent => agent.id === id);
  /** Long polls waiting on an agent's events or a request's end. */
  const waiters = new Set<() => void>();
  let nextEvent = 1;
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  const waitFor = (ms: number, done: () => boolean) => new Promise<void>(resolve => {
    if (done() || ms <= 0) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() { clearTimeout(timer); waiters.delete(check); resolve(); }
    function check() { if (done()) finish(); }
    waiters.add(check);
  });
  const v2InputView = (i: FakeInput) => {
    const questions = Array.isArray(i.detail?.questions) ? i.detail.questions as Array<{ question: string; options?: Array<{ label: string }> }> : undefined;
    return {
      id: i.id,
      toolCallId: i.toolCallId,
      kind: i.kind === "form" || i.kind === "url" ? "question" : i.kind,
      prompt: {
        tool: i.detail?.tool,
        args: i.detail?.arguments,
        message: i.message,
        question: questions?.[0]?.question ?? i.message,
        ...(questions ? { questions, options: questions[0]?.options?.map(o => o.label) } : {}),
        ...(i.detail?.requestedSchema ? { elicitation: { mode: "form", requestedSchema: i.detail.requestedSchema } } : {}),
        ...(i.detail?.url ? { elicitation: { mode: "url", url: i.detail.url } } : {}),
      },
      status: i.state === "declined" ? "denied" : i.state,
      expiresAt: i.expiresAt,
    };
  };
  const v2EventOf = (agent: FakeAgent, ev: { id: number; data: Record<string, unknown> }) => {
    const d = ev.data as any;
    const now = Date.now();
    const requestId = d?.requestId ?? d?.id ?? null;
    const runId = agent.requests.get(requestId)?.runId ?? requestId;
    if (d?.type === "event") {
      const inner = d.event;
      if (inner?.type === "message_update" && inner.assistantMessageEvent?.type === "text_delta") {
        return { seq: ev.id, runId, type: "text_delta", data: { delta: inner.assistantMessageEvent.delta }, createdAt: now };
      }
      if (inner?.type === "tool_execution_start") {
        return { seq: ev.id, runId, type: "tool_call_start", data: { callId: inner.toolCallId, name: inner.toolName, args: inner.args }, createdAt: now };
      }
      if (inner?.type === "tool_execution_end") {
        return { seq: ev.id, runId, type: "tool_call_end", data: { callId: inner.toolCallId, name: inner.toolName, ok: !inner.isError, ...(inner.result !== undefined ? { result: inner.result } : {}) }, createdAt: now };
      }
      if (inner?.type === "input_required" && inner.input) {
        return { seq: ev.id, runId, type: "input_required", data: { input: v2InputView(inner.input) }, createdAt: now };
      }
      if (inner?.type === "input_resolved") {
        return { seq: ev.id, runId, type: "input_resolved", data: { id: inner.id, status: inner.state === "declined" ? "denied" : inner.state }, createdAt: now };
      }
      if (inner?.type === "file_presented") {
        return { seq: ev.id, runId, type: "file_presented", data: { file: inner.file, url: inner.url }, createdAt: now };
      }
      return null;
    }
    if (d?.type === "response") {
      if (d.status === "input_required") return null;
      const resObj = d.outcome?.result as Record<string, any> | undefined;
      if (d.status === "cancelled") return { seq: ev.id, runId, type: "run_cancelled", data: { runId, code: resObj?.code }, createdAt: now };
      const errMsg = d.outcome?.error ?? resObj?.error;
      const stopped = resObj?.stopped;
      if (d.status === "failed" || errMsg || stopped === "turn_limit" || stopped === "spend_limit") {
        const code = resObj?.code ?? (stopped === "spend_limit" ? "spend_limit" : stopped === "turn_limit" ? "turn_limit" : "run_error");
        return {
          seq: ev.id, runId, type: "run_failed",
          data: { error: typeof errMsg === "object" ? errMsg : { code, message: String(errMsg ?? code) } },
          createdAt: now,
        };
      }
      return { seq: ev.id, runId, type: "run_completed", data: { usage: { costUsd: 0 } }, createdAt: now };
    }
    return { seq: ev.id, runId, type: String(d?.type ?? "event"), data: d, createdAt: now };
  };
  const sseWatchers = new Map<string, Set<(ev: { id: number; data: Record<string, unknown> }) => void>>();
  const publish = (agent: FakeAgent, data: Record<string, unknown>) => {
    const ev = { id: nextEvent++, data };
    agent.events.push(ev);
    const watchers = sseWatchers.get(agent.id);
    if (watchers) for (const fn of [...watchers]) fn(ev);
    wake();
  };
  /** camelRun's id for the run that resumes a suspended request (client-sessions.ts resumeId). */
  const resumeOf = (request: string) => `resume_${createHash("sha256").update(request).digest("hex").slice(0, 40)}`;
  /** Settle an input, announce it, and once none of its request's is pending, resume the request (unless closed unanswered). */
  const settle = (agent: FakeAgent, input: FakeInput) => {
    publish(agent, { type: "event", requestId: input.requestId, event: { type: "input_resolved", id: input.id, state: input.state, by: input.answer?.by } });
    const siblings = agent.inputs.filter(entry => entry.requestId === input.requestId);
    if (siblings.some(entry => entry.state === "pending") || input.state === "superseded") return;
    // v2: answering an input resumes the SAME run in place (transitioning it back to running).
    const existing = agent.requests.get(input.requestId);
    if (existing) {
      existing.state = "running";
      delete existing.status;
      delete existing.outcome;
    }
    publish(agent, { type: "snapshot", requestId: input.requestId, turn: { streaming: true } });
  };
  const definitionView = (definition: FakeDefinition) => ({ ...definition.fields, id: definition.id, revision: definition.revision, createdAt: definition.createdAt, updatedAt: definition.updatedAt });

  class Refused extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
  }
  const refuse = (status: number, code: string, message: string): never => { throw new Refused(status, code, message); };
  // camel-bots asks every definition, run and agent of its own for OpenRouter hosts that do not collect their data
  // (src/app/camelrun.ts DATA_POLICY): the fake refuses one that does not, so no path of the app can leave it out.
  const checkDataPolicy = (fields: Record<string, any>, what: string) => {
    if (fields.dataCollection !== "deny") refuse(400, "invalid_request", `camel-bots sends dataCollection: "deny" on every ${what} (DATA_POLICY)`);
  };
  const checkDefinition = (fields: Record<string, any>) => {
    checkDataPolicy(fields, "definition");
    if (typeof fields.name !== "string" || !fields.name.trim() || fields.name.trim().length > 120) refuse(400, "invalid_request", "name: 1 to 120 characters");
    const prompt = fields.systemPrompt;
    if (prompt !== undefined && prompt !== null && (typeof prompt !== "string" || !prompt.trim() || prompt.trim().length > MAX_SYSTEM_PROMPT)) {
      refuse(400, "invalid_request", `systemPrompt: at most ${MAX_SYSTEM_PROMPT} characters`);
    }
  };
  const checkMounts = (requested: unknown): FakeMount[] => {
    if (!Array.isArray(requested) || requested.length > MAX_MOUNTS) refuse(400, "invalid_request", `mounts must be an array of at most ${MAX_MOUNTS}`);
    const mounts: FakeMount[] = [];
    for (const mount of requested as FakeMount[]) {
      if (!mount || typeof mount !== "object" || Object.keys(mount).some(key => !MOUNT_FIELDS.includes(key))) refuse(400, "invalid_request", "A mount is {volumeId, path, mode: \"ro\" | \"rw\", subpath?, notify?}");
      if (typeof mount.path !== "string" || !mount.path.startsWith("/") || mount.path === "/" || mount.path.endsWith("/")) refuse(400, "invalid_request", "A mount path needs a name, like /workspace");
      if (mount.mode !== "ro" && mount.mode !== "rw") refuse(400, "invalid_request", "mode must be ro or rw");
      if (!volumes.has(mount.volumeId) && !workspaces.has(mount.volumeId)) refuse(404, "not_found", `Unknown volume ${String(mount.volumeId)}`);
      if (mounts.some(other => within(mount.path, other.path) || within(other.path, mount.path))) refuse(400, "invalid_request", `Mount path ${mount.path} overlaps another mount`);
      mounts.push(mount);
    }
    return mounts;
  };
  /** Whether the agent has someone to ask: its definition (or, without one, the agent) sets humanInput, ask_user, or v2 human builtin. */
  const asks = (agent: FakeAgent) => {
    const sources = agent.body?.definition
      ? [...definitions.values()].find(entry => entry.id === agent.body.definition || entry.key === agent.body.definition)?.fields
      : agent.body;
    return !!(sources?.humanInput || sources?.builtins?.includes("ask_user") || sources?.builtins?.includes("human"));
  };
  /** The agent's pending inputs close when a new message comes, as camelRun's do (state superseded). */
  const supersede = (agent: FakeAgent) => {
    for (const input of agent.inputs) {
      if (input.state !== "pending") continue;
      Object.assign(input, { state: "superseded", answer: { action: "cancel", by: { system: "superseded" }, at: Date.now() } });
      const rec = agent.requests.get(input.requestId);
      if (rec && rec.status === "input_required") {
        rec.state = "completed";
        rec.status = "cancelled";
        rec.outcome = { result: { code: "superseded", error: "Superseded by a new message" } };
      }
      settle(agent, input);
    }
  };
  /** An answer as camelRun takes it (inputs.ts answerInput): content only where the input asks for some. */
  const answerOf = (input: FakeInput, body: any): { action: keyof typeof FINAL; content?: unknown } => {
    const action = body?.action;
    if (!(action in FINAL)) refuse(400, "invalid_request", "action is accept, decline or cancel");
    if (action !== "accept" || input.kind === "approval" || input.kind === "url") {
      if (body.content !== undefined && input.kind !== "approval" && input.kind !== "url") refuse(400, "invalid_request", "Only an accepted answer has content");
      const reason = input.kind === "approval" && action !== "accept" && typeof body.content?.reason === "string" ? { reason: body.content.reason } : undefined;
      return { action, ...(reason ? { content: reason } : {}) };
    }
    if (input.kind === "form") {
      if (!body.content || typeof body.content !== "object" || Array.isArray(body.content)) refuse(400, "invalid_request", "content does not fit the form's schema");
      return { action, content: body.content };
    }
    const answers = body.content?.answers;
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) refuse(400, "invalid_request", "Answer questions with content: { answers: { \"<question>\": \"<label>\" } }");
    return { action, content: { answers } };
  };

  /** The answer to one request: a status and its JSON, or a volume file's content. */
  async function route(req: IncomingMessage, raw: Buffer, body: any): Promise<[number, unknown] | { content: Buffer; version: number; partial?: boolean; contentType?: string }> {
    const path = req.url!.split("?")[0];
    const query = new URLSearchParams(req.url!.split("?")[1] ?? "");
    const method = req.method!;
    // A signed link (a presented file's, `file_presented`'s url): its file, with no key, as a browser would read it.
    const signed = /^\/signed\/(vol_[0-9a-f]{24})(\/.+)$/.exec(path);
    if (signed && method === "GET") {
      const found = (volumes.get(signed[1]!) ?? workspaces.get(signed[1]!))?.files.get(decodeURIComponent(signed[2]!));
      if (!found) return refuse(404, "not_found", "No such file");
      return { ...found, contentType: signed[2]!.endsWith(".png") ? "image/png" : "application/octet-stream" };
    }
    // Every call camel-bots makes is an operator's, with the API key.
    if (req.headers.authorization !== `Bearer ${apiKey}`) refuse(401, "unauthorized", "an operator's call needs the API key");
    const fault = faults.findIndex(entry => entry.method === method && entry.path.test(path));
    if (fault >= 0) { const { status, code } = faults.splice(fault, 1)[0]!; refuse(status, code ?? "injected", `fake camelRun refuses ${method} ${path}`); }
    if (path === "/v1/me" || path === "/v2/me") return [200, { tenant: TENANT, tenantId: TENANT, via: "key", defaultModel: "anthropic/claude-sonnet-5" }];
    if (path === "/v2/usage" && method === "GET") return [200, { days: [] }];
    if (path === "/v2/billing" && method === "GET") return [200, { balanceUsd: 0, monthlyCapUsd: null, busyAgents: { busy: 0, limit: 100 }, usage: { costUsd: 0 } }];
    if (path === "/v2/voices/search" && method === "GET") return [200, { voices: [] }];
    if (path === "/v2/moderations/images" && method === "POST") return [200, { id: "mod_1", model: "omni-moderation-latest", flagged: false, categories: {}, category_scores: {} }];
    if (path === "/v1/end-user-settings" && method === "GET") return [200, credits.settings];
    if (path === "/v1/end-user-settings" && method === "PUT") {
      for (const key of ["enabled", "allowances", "sharedAllowances", "bucketLimits", "dailyLimit", "markupBps", "lowBalance"] as const) if (body?.[key] !== undefined) (credits.settings as any)[key] = body[key];
      credits.settings.updatedAt = Date.now();
      return [200, credits.settings];
    }
    const entryPath = /^\/v1\/end-users\/([^/]+)\/entries$/.exec(path);
    if (entryPath && method === "POST") {
      const id = decodeURIComponent(entryPath[1]!);
      const { kind, amount, key, reference, metadata, description, expiresAt, lot } = body ?? {};
      if (!["grant", "refund", "adjustment", "spend"].includes(kind)) refuse(400, "invalid_request", "kind must be one of grant, refund, adjustment, spend");
      if (expiresAt !== undefined && (kind !== "grant" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) refuse(400, "invalid_request", "expiresAt is a grant's: epoch milliseconds, later than now");
      if (!Number.isSafeInteger(amount) || amount === 0 || (kind !== "adjustment" && amount < 1)) refuse(400, "invalid_request", "amount must be a whole number of micro-USD (above 0 but for an adjustment), not 0");
      if (typeof key !== "string" || !key.trim() || key.length > 255) refuse(400, "invalid_request", "key is the entry's idempotency key: a string of 1-255 characters");
      const moved = kind === "refund" || kind === "spend" ? -amount : amount;
      const existing = entries.get(key);
      if (existing) {
        if (existing.endUser !== id || existing.kind !== kind || existing.moved !== moved || existing.reference !== reference) refuse(409, "IDEMPOTENCY_CONFLICT", "This key was used for another entry");
        return [200, { entry: existing.entry, replayed: true }];
      }
      const user = endUser(id);
      // A refund returns credit the user has: at most their balance (the fake holds no paid credit for calls in flight).
      const refundable = Math.max(0, user.balance);
      if ((kind === "refund" || kind === "spend") && amount > refundable) return [409, { error: `A ${kind} may take at most the balance not held by calls in flight`, code: "INSUFFICIENT_BALANCE", refundable, available: refundable }];
      moveLots(user, kind, moved, user.balance, { key, ...(expiresAt !== undefined ? { expiresAt } : {}), ...(typeof lot === "string" ? { lot } : {}) });
      user.balance += moved;
      const entry = { id: user.ledger.length + 1, kind, amount: moved, raw: 0, allowance: 0, writtenOff: 0, bucket: null, key, reference: reference ?? null, description: description ?? null, metadata: metadata ?? {}, balanceAfter: user.balance, createdAt: Date.now() };
      user.ledger.unshift(entry);
      entries.set(key, { endUser: id, kind, moved, reference, entry });
      const day = dayOf(user);
      if (kind === "grant") day.granted += amount;
      else if (kind === "refund") day.refunded += amount;
      else if (kind === "spend") day.spent = (day.spent ?? 0) + amount;
      else day.adjusted += amount;
      day.entries++;
      return [200, { entry, replayed: false }];
    }
    // Usage summed by hour or UTC day, bucket, call and agent (camelRun's GET /v1/end-users/:id/usage), oldest first.
    const usagePath = /^\/v1\/end-users\/([^/]+)\/usage$/.exec(path);
    if (usagePath && method === "GET") {
      const user = endUser(decodeURIComponent(usagePath[1]!));
      const step = query.get("step") === "day" ? "day" : "hour";
      const width = step === "hour" ? 3_600_000 : 86_400_000;
      const to = Number(query.get("to") ?? Date.now());
      const from = Number(query.get("from") ?? to - (step === "hour" ? 24 : 30) * width);
      if (!(from < to) || to - from > (step === "hour" ? 7 : 366) * 86_400_000) refuse(400, "invalid_request", "a range of at most 7 days by hour, 366 by day");
      const bucket = query.get("bucket");
      const sums = new Map<string, { at: number; bucket: string | null; call: string | null; agent: string | null; calls: number; raw: number; allowance: number; paid: number; writtenOff: number }>();
      for (const entry of user.ledger) {
        if (entry.kind !== "usage" || entry.createdAt < from || entry.createdAt >= to) continue;
        if (bucket && !(bucket.endsWith("*") ? String(entry.bucket ?? "").startsWith(bucket.slice(0, -1)) : entry.bucket === bucket)) continue;
        const at = Math.floor(entry.createdAt / width) * width;
        const call = entry.metadata?.call ?? null, agent = entry.metadata?.agent ?? null;
        const key = `${at}\0${entry.bucket}\0${call}\0${agent}`;
        const row = sums.get(key) ?? { at, bucket: entry.bucket ?? null, call, agent, calls: 0, raw: 0, allowance: 0, paid: 0, writtenOff: 0 };
        row.calls++; row.raw += entry.raw ?? 0; row.allowance += entry.allowance ?? 0; row.paid += -(entry.amount ?? 0); row.writtenOff += entry.writtenOff ?? 0;
        sums.set(key, row);
      }
      const rows = [...sums.values()].sort((a, b) => a.at - b.at || String(a.bucket).localeCompare(String(b.bucket)) || String(a.call).localeCompare(String(b.call)) || String(a.agent).localeCompare(String(b.agent)));
      return [200, { step, from, to, rows }];
    }
    const lotPath = /^\/v1\/end-users\/([^/]+)\/lots$/.exec(path);
    if (lotPath && method === "POST") {
      const user = endUser(decodeURIComponent(lotPath[1]!));
      const { key, amount, expiresAt } = body ?? {};
      const existing = user.lots.find(entry => entry.key === key);
      if (existing) return [200, { lot: { ...existing }, replayed: true }];
      const free = Math.max(0, user.balance - user.lots.reduce((sum, entry) => sum + entry.remaining, 0));
      if (amount > free) return [409, { error: "A lot may be at most the balance no lot holds", code: "INSUFFICIENT_BALANCE", available: free }];
      const made = { key, amount, remaining: amount, expiresAt, createdAt: Date.now() };
      user.lots.push(made);
      return [201, { lot: { ...made }, replayed: false }];
    }
    const daysPath = /^\/v1\/end-users\/([^/]+)\/days$/.exec(path);
    if (daysPath && method === "GET") {
      const user = endUser(decodeURIComponent(daysPath[1]!));
      const limit = Math.min(Math.max(Number(query.get("limit") ?? 31) || 31, 1), 100);
      const to = query.get("to") ?? new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const from = query.get("from") ?? "0000-01-01";
      const found = [...user.days.entries()].filter(([day]) => day >= from && day < to).sort(([a], [b]) => (a < b ? 1 : -1)).map(([day, record]) => {
        const buckets = [...record.buckets.entries()].filter(([, spent]) => spent.freeRaw || spent.paidCharged || spent.writtenOff).map(([bucket, spent]) => ({ bucket, ...spent }));
        const total = (field: "freeRaw" | "paidCharged" | "writtenOff") => buckets.reduce((sum, bucket) => sum + bucket[field], 0);
        return { day, freeRaw: total("freeRaw"), paidCharged: total("paidCharged"), writtenOff: total("writtenOff"), granted: record.granted, refunded: record.refunded, adjusted: record.adjusted, spent: record.spent ?? 0, expired: record.expired ?? 0, entries: record.entries, buckets };
      });
      const page = found.slice(0, limit);
      return [200, { days: page, ...(found.length > limit ? { next: page.at(-1)!.day } : {}) }];
    }
    const endUserPath = /^\/v1\/end-users\/([^/]+)(\/ledger)?$/.exec(path);
    if (endUserPath && method === "GET" && endUserPath[2]) {
      // camelRun's filters: kind (comma-separated), from/to on createdAt (to exclusive), before (an id), newest first.
      const kinds = query.get("kind")?.split(",").filter(Boolean);
      const from = Number(query.get("from") ?? 0), to = Number(query.get("to") ?? Infinity), before = Number(query.get("before") ?? Infinity);
      const limit = Math.min(Math.max(Number(query.get("limit") ?? 50) || 50, 1), 200);
      const found = endUser(decodeURIComponent(endUserPath[1]!)).ledger.filter(entry => (!kinds || kinds.includes(entry.kind)) && entry.createdAt >= from && entry.createdAt < to && entry.id < before)
        .sort((a, b) => b.id - a.id);
      const page = found.slice(0, limit);
      return [200, { entries: page, ...(found.length > limit ? { next: page.at(-1)!.id } : {}) }];
    }
    if (endUserPath && method === "GET") return [200, endUserView(endUser(decodeURIComponent(endUserPath[1]!)), (query.get("buckets") ?? "").split(",").filter(Boolean))];
    if (endUserPath && method === "PATCH" && !endUserPath[2]) {
      const user = endUser(decodeURIComponent(endUserPath[1]!));
      for (const [key, value] of Object.entries(body?.allowances ?? {})) { if (value === null) delete user.allowances[key]; else user.allowances[key] = value as number; }
      for (const [key, value] of Object.entries(body?.sharedAllowances ?? {})) { if (value === null) delete user.sharedAllowances[key]; else user.sharedAllowances[key] = value as number; }
      if (body?.dailyLimit !== undefined) user.dailyLimit = body.dailyLimit;
      return [200, endUserView(user, [])];
    }
    if ((path === "/v1/models" || path === "/v2/models") && method === "GET") {
      const provider = query.get("provider");
      return [200, settings.models.filter(entry => (query.get("available") !== "true" || entry.available) && (!provider || entry.provider === provider))];
    }
    // An image made on its own (POST /v1/images or POST /v2/images): a JPEG or PNG of `imageBytes` bytes, at `imageCostUsd`, unless
    // `imageReply` says otherwise (a status and body: a refusal).
    if ((path === "/v1/images" || path === "/v2/images") && method === "POST") {
      images.push(body);
      const refused = settings.imageReply?.(body);
      if (refused) return refused;
      const left = creditLeft(body.subject, body.bucket ?? "default");
      if (left !== null && left <= 0) return creditRefusal(body.subject, body.bucket ?? "default");
      if (left !== null) charge(body.subject, body.bucket ?? "default", Math.round(settings.imageCostUsd * 1e6), "image");
      const jpeg = body.format === "jpeg";
      const contentType = jpeg ? "image/jpeg" : "image/png";
      const data = Buffer.concat([Buffer.from(jpeg ? [0xff, 0xd8, 0xff, 0xe0] : [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(settings.imageBytes)]);
      const [width, height] = String(body.size ?? "1024x1024").split("x").map(Number);
      const id = `img_${randomBytes(6).toString("hex")}`;
      generatedImages.set(id, { content: data, contentType });
      return [200, { id, contentType, images: [{ contentType, width, height, data: data.toString("base64") }], model: "openai/gpt-image-2.5-flare", usage: { inputTokens: 16, outputTokens: 343 }, costUsd: settings.imageCostUsd }];
    }
    const v2ImgGet = /^\/v2\/images\/([^/]+)$/.exec(path);
    if (v2ImgGet && method === "GET") {
      const found = generatedImages.get(decodeURIComponent(v2ImgGet[1]!));
      if (!found) return refuse(404, "not_found", "Unknown image");
      return { content: found.content, version: 1, contentType: found.contentType };
    }
    if (path === "/v2/transcriptions" && method === "POST") {
      return [200, { text: "transcribed audio", language: "en", durationSeconds: 2, costUsd: 0.0002 }];
    }
    // Decisions (POST /v1/decisions and POST /v2/decisions): its strict body, one state or a batch of 1 to
    // 100; each noul is yes (0.97) when its state says "spam", each choice its first option, each score 0; at
    // `decisionCostUsd` a state, charged to the subject's bucket, refused (402 END_USER_CREDIT) when it is used.
    if ((path === "/v1/decisions" || path === "/v2/decisions") && method === "POST") {
      decisions.push(body);
      const extra = Object.keys(body ?? {}).filter(key => !["state", "questions", "items", "model", "maxUsd", "keyScope", "subject", "context", "actor", "bucket", "dataCollection"].includes(key));
      // The route takes it ("deny" or null), and passes it on as provider.data_collection (src/decision-providers.ts).
      if (body.dataCollection !== undefined && body.dataCollection !== null && body.dataCollection !== "deny") return refuse(400, "invalid_request", 'dataCollection is "deny" or null');
      if (extra.length) return refuse(400, "invalid_request", `Unknown fields: ${extra.join(", ")}`);
      const replied = settings.decisionReply?.(body);
      if (replied) return replied;
      const batch = body.items !== undefined;
      if (batch === (body.state !== undefined || body.questions !== undefined)) return refuse(400, "invalid_request", "Ask about one state (state and questions) or a batch (items), one of them");
      const items: any[] = batch ? body.items : [{ state: body.state, questions: body.questions }];
      if (!items.length || items.length > 100) return refuse(400, "invalid_request", "items is 1 to 100 {state, questions}");
      for (const item of items) for (const [id, question] of Object.entries<any>(item.questions ?? {})) {
        if (!["noul", "choice", "score"].includes(question?.type)) return refuse(400, "invalid_request", `questions.${id}.type is noul, choice or score`);
      }
      const cost = Math.round(settings.decisionCostUsd * items.length * 1e6) / 1e6;
      if (body.maxUsd !== undefined && cost > body.maxUsd) return refuse(402, "SPEND_LIMIT", `The estimate is more than maxUsd ($${body.maxUsd})`);
      const bucket = body.bucket ?? "default";
      const left = creditLeft(body.subject, bucket);
      if (left !== null && left <= 0) return creditRefusal(body.subject, bucket);
      if (left !== null) charge(body.subject, bucket, Math.round(cost * 1e6), "decision");
      const answer = (item: any) => Object.fromEntries(Object.entries<any>(item.questions).map(([id, question]) => [id,
        question.type === "noul" ? { type: "noul", noul: JSON.stringify(item.state).includes("spam") ? 0.97 : 0.02 }
        : question.type === "choice" ? { type: "choice", choice: Object.keys(question.criteria)[0], confidence: 0.9, probabilities: Object.fromEntries(Object.keys(question.criteria).map((option, i) => [option, i === 0 ? 0.9 : 0.1 / (Object.keys(question.criteria).length - 1)])) }
        : { type: "score", score: 0, confidence: 1, probabilities: question.criteria.map((_: unknown, i: number) => i === 0 ? 1 : 0) }]));
      const usage = { inputTokens: 444 * items.length, outputTokens: 0 };
      const facts = { model: "typesafe/jev-1.14-20261014", usage, costUsd: cost, ms: 300 };
      return [200, batch ? { ...facts, results: items.map(item => ({ answers: answer(item), usage: { inputTokens: 444, outputTokens: 0 }, costUsd: settings.decisionCostUsd })) } : { ...facts, answers: answer(items[0]) }];
    }
    // A stateless run (ctx.ai / profiler / ideas): finished at once, its answer naming its input, at `runCostUsd`, unless `runReply` says otherwise.
    if ((path === "/v1/runs" || path === "/v2/runs" || path === "/v2/runs/text") && method === "POST") {
      if (path === "/v1/runs") checkDataPolicy(body, "run");
      const normalized = path === "/v2/runs/text"
        ? { ...body, input: body.prompt ?? body.input, ...(body.outputSchema ? { output: body.outputSchema } : {}) }
        : body;
      runs.push(normalized);
      const bucket = normalized.bucket ?? "default";
      const left = creditLeft(normalized.subject, bucket);
      if (left !== null) {
        if (left <= 0) return creditRefusal(normalized.subject, bucket);
        const user = endUser(normalized.subject);
        const cost = Math.round(settings.runCostUsd * 1e6);
        const held = Math.min(cost, left);
        user.held[bucket] = (user.held[bucket] ?? 0) + held;
        await new Promise(resolve => setTimeout(resolve, credits.runMs));
        user.held[bucket]! -= held;
        charge(normalized.subject, bucket, held, "response");
        if (held < cost) {
          return [200, { id: `run_${runs.length}`, status: "failed", text: "", output: null, error: { code: "end_user_credit", message: `This end user is out of credit: the free allowance for "${bucket}" today is used up, and their balance is $0.00`, stopped: "spend_limit", limit: "end_user", reason: "balance" }, usage: { costUsd: held / 1e6 }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null }];
        }
      }
      const defaultOutput = body?.outputSchema ? { ok: true } : null;
      return [200, { id: `run_${runs.length}`, status: "completed", text: `answered: ${normalized.input}`, output: defaultOutput, error: null, usage: { costUsd: settings.runCostUsd }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null, ...settings.runReply?.(normalized) }];
    }

    // Definitions: an upsert by key makes one, or a new revision when what it is given differs.
    if (path === "/v1/definitions" && method === "GET") return [200, [...definitions.values()].map(definitionView)];
    if (path === "/v1/definitions" && method === "POST") {
      checkDefinition(body);
      const key = String(req.headers["idempotency-key"] ?? randomBytes(8).toString("hex"));
      const now = Date.now();
      const known = definitions.get(key);
      // A server sent without headers and auth keeps the credentials of the one of the same name and origin
      // (camelai-run src/tool-sources.ts mcpServersInput); with none to keep and no auth, it has none.
      for (const server of Array.isArray(body.mcpServers) ? body.mcpServers : []) {
        const before = (known?.fields.mcpServers ?? []).find((entry: any) => entry.name === server.name && new URL(entry.url).origin === new URL(server.url).origin);
        if (server.headers === undefined && server.auth === undefined && before?.auth) Object.assign(server, { auth: before.auth, ...(before.headers ? { headers: before.headers } : {}) });
      }
      // Its id from the tenant and the key, as camelRun makes it (camelai-run src/definitions.ts).
      if (!known) definitions.set(key, { id: `def_${createHash("sha256").update(`${TENANT}:${key}`).digest("hex").slice(0, 20)}`, key, revision: 1, createdAt: now, updatedAt: now, fields: body });
      else if (canonical(known.fields) !== canonical(body)) Object.assign(known, { revision: known.revision + 1, updatedAt: now, fields: body });
      return [201, definitionView(definitions.get(key)!)];
    }
    // The live agents made from a definition, as camelRun lists them (GET /v1/definitions/{id}/agents).
    const madePath = /^\/v1\/definitions\/([^/]+)\/agents$/.exec(path);
    if (madePath && method === "GET") {
      const definition = [...definitions.values()].find(entry => entry.id === decodeURIComponent(madePath[1]));
      if (!definition) return refuse(404, "not_found", "No such definition");
      return [200, [...agents.values()].filter(agent => agent.body?.definition === definition.id).map(agent => ({ id: agent.id, revision: definition.revision }))];
    }
    const definitionPath = /^\/v1\/definitions\/([^/]+)$/.exec(path);
    if (definitionPath) {
      const definition = [...definitions.values()].find(entry => entry.id === decodeURIComponent(definitionPath[1]));
      if (!definition) return refuse(404, "not_found", "No such definition");
      if (method === "GET") return [200, definitionView(definition)];
      if (method === "DELETE") {
        definitions.delete(definition.key);
        return [200, { deleted: true }];
      }
      if (method === "PATCH") {
        const { revision, apply, ...changes } = body ?? {};
        if (revision !== undefined && revision !== definition.revision) refuse(409, "conflict", `The definition is at revision ${definition.revision}`);
        const fields = { ...definition.fields };
        for (const [name, value] of Object.entries(changes)) if (value === null) delete fields[name]; else fields[name] = value;
        checkDefinition(fields);
        // Every update is a revision of its own, changed or not.
        if (Object.keys(changes).length) Object.assign(definition, { revision: definition.revision + 1, updatedAt: Date.now(), fields });
        const made = [...agents.values()].filter(agent => agent.body?.definition === definition.id);
        return [200, { ...definitionView(definition), ...(apply === "all" ? { applied: made.map(agent => ({ agent: agent.id, requestId: `configure_${randomBytes(4).toString("hex")}`, status: "updated" })) } : {}) }];
      }
    }

    // Agents: an upsert by key (the Idempotency-Key) makes one with a workspace of its own, unless given mounts.
    if (path === "/v1/agents" && method === "GET") return [200, [...agents.values()].map(agent => ({ id: agent.id, key: agent.key, name: agent.body?.name ?? null, running: !!agent.running, connected: !!agent.connected }))];
    if (path === "/v1/agents" && method === "POST") {
      const key = String(req.headers["idempotency-key"]);
      const known = agents.get(key);
      if (known) {
        const fixed = [
          ...canonical(known.body.subject ?? null) !== canonical(body.subject ?? null) ? ["subject"] : [],
          ...canonical(known.body.context ?? null) !== canonical(body.context ?? null) ? ["context"] : [],
          ...(known.body.definition ?? null) !== (body.definition ?? null) ? ["definition"] : [],
          ...body.mounts !== undefined && !sameMounts(known.mounts, body.mounts) ? ["mounts"] : [],
        ];
        if (fixed.length) refuse(409, "conflict", `An existing agent's ${fixed.join(", ")} cannot change; delete it (DELETE /v1/agents/${known.id}) or use another idempotency key`);
        known.body = body;
        // An upsert's bucket is the agent's from now on, as a PATCH's (camelRun reconfigures it when it differs).
        if (body.bucket !== undefined) known.bucket = body.bucket;
        if (body.dataCollection !== undefined) known.dataCollection = body.dataCollection;
        return [201, { id: known.id, token: `agent-token-${known.id}`, expiresAt: null }];
      }
      const generation = generations.get(key) ?? 0;
      const id = `client_${sha1(generation ? `${key}#${generation}` : key)}`;
      let mounts: FakeMount[];
      if (body.mounts === undefined) {
        if (!workspaces.has(workspaceOf(id))) workspaces.set(workspaceOf(id), { seq: 0, files: new Map(), snapshots: new Map() });
        mounts = [{ volumeId: workspaceOf(id), path: "/workspace", mode: "rw" }];
      } else mounts = checkMounts(body.mounts);
      const agent: FakeAgent = { id, key, body, mounts, dataCollection: body.dataCollection, prompts: [], inputs: [], requests: new Map(), events: [], ...(body.spendLimit ? { spendLimit: { usd: body.spendLimit.usd, spent: 0 } } : {}), ...(body.bucket ? { bucket: body.bucket } : {}) };
      agents.set(key, agent);
      return [201, { id: agent.id, token: `agent-token-${agent.id}`, expiresAt: null }];
    }
    const agentPath = /^\/v1\/agents\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (agentPath) {
      const ref = decodeURIComponent(agentPath[1]);
      const rest = agentPath[2];
      // Only /credentials looks an agent up by its key as well; every other route takes its id.
      const agent = rest === "credentials" ? agents.get(ref) ?? agentById(ref) : agentById(ref);
      if (!agent) return refuse(404, "not_found", "Unknown agent");
      if (rest === "credentials" && method === "GET") return [200, { id: agent.id, token: `agent-token-${agent.id}`, expiresAt: null }];
      if (rest === undefined && method === "DELETE") {
        // Its own workspace goes with it; volumes mounted from elsewhere stay.
        agents.delete(agent.key);
        workspaces.delete(workspaceOf(agent.id));
        generations.set(agent.key, (generations.get(agent.key) ?? 0) + 1);
        return [200, { deleted: true }];
      }
      if (rest === "mounts" && method === "GET") return [200, agent.mounts];
      // A link signed now to one of its files, by the path it sees (/workspace/…), as an operator may ask for one.
      if (rest === "links" && method === "POST") {
        const wanted = String(body?.path ?? "");
        const mount = agent.mounts.filter(entry => wanted.startsWith(`${entry.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
        const inVolume = mount ? wanted.slice(mount.path.length) : "";
        if (!mount || !(volumes.get(mount.volumeId) ?? workspaces.get(mount.volumeId))?.files.has(inVolume)) return refuse(404, "not_found", `${wanted}: no such file`);
        return [201, { url: `${url}/signed/${mount.volumeId}${inVolume.split("/").map(encodeURIComponent).join("/")}`, method: "GET", path: wanted, expiresAt: Date.now() + 900_000 }];
      }
      // No /files: as on camelRun, an agent's files by path are its own token's route, never an operator's.
      if (rest?.startsWith("files")) return refuse(404, "NOT_FOUND", "Unknown agent route");
      if (rest === undefined && method === "GET") {
        const from = [...definitions.values()].find(entry => entry.id === agent.body?.definition);
        return [200, { id: agent.id, key: agent.key, ...(from ? { definition: { id: from.id, revision: from.revision } } : {}), spendLimit: agent.spendLimit ?? null, busy: !!agent.running, queuedRuns: 0, requests: [...agent.requests.values()].map(record => ({ method: "prompt", ...record })) }];
      }
      // Its running turn stops (tests read `aborts`).
      if (rest === "abort" && method === "POST") {
        agent.aborts = (agent.aborts ?? 0) + 1;
        agent.abortedChildren = body?.children === "keep" ? "keep" : "abort";
        agent.running = false;
        return [200, { aborted: true }];
      }
      if (rest === "configuration" && method === "PATCH") {
        if (body?.spendLimit !== undefined) agent.spendLimit = body.spendLimit === null ? undefined : { usd: body.spendLimit.usd, spent: 0 };
        if (body?.bucket !== undefined) agent.bucket = body.bucket ?? undefined;
        if (body?.dataCollection !== undefined) agent.dataCollection = body.dataCollection ?? undefined;
        if (body?.language !== undefined) agent.language = body.language ?? undefined;
        return [200, { id: agent.id }];
      }
      if (rest === "events" && method === "GET") {
        const after = Number(req.headers["last-event-id"] ?? 0);
        const pending = () => agent.events.filter(event => event.id > after);
        await waitFor(Math.min(Number(query.get("wait") ?? 0), 2) * 1000, () => pending().length > 0);
        const list = pending();
        return [200, { cursor: String(list.at(-1)?.id ?? after), events: list }];
      }
      const requestPath = rest && /^requests\/([^/]+)$/.exec(rest);
      if (requestPath && method === "GET") {
        const id = decodeURIComponent(requestPath[1]);
        await waitFor(Math.min(Number(query.get("wait") ?? 0), 2) * 1000, () => agent.requests.get(id)?.state !== "running");
        const record = agent.requests.get(id);
        if (!record) return refuse(404, "not_found", "No such request");
        return [200, record];
      }
      if (rest === "history" && method === "GET") {
        // The page ending before index `before` (the latest without), and `next`, the older page's `before`; or, with
        // `after`, the page going forward from it, `nextAfter` being the next call's `after` (qaml-ai/run#594).
        const messages = agent.history ?? [];
        const limit = Number(query.get("limit") ?? 50);
        if (query.has("after")) {
          const from = Math.min(Number(query.get("after")), messages.length);
          const to = Math.min(from + limit, messages.length);
          const last = to > from ? to : messages.length;
          return [200, { entries: messages.slice(from, to).map((message, index) => ({ index: from + index, message })), next: from > 0 ? from : null, nextAfter: last, total: messages.length, ...(from > messages.length ? { truncated: true } : {}) }];
        }
        const end = query.has("before") ? Math.min(Number(query.get("before")), messages.length) : messages.length;
        const from = Math.max(0, end - limit);
        return [200, { entries: messages.slice(from, end).map((message, index) => ({ index: from + index, message })), next: from > 0 ? from : null, total: messages.length }];
      }
      if (rest === "mounts" && method === "PUT") return [200, agent.mounts = checkMounts(body?.mounts)];
      if (rest === "browser-tokens" && method === "POST") return [201, { token: `browser-${agent.id}`, expiresAt: Date.now() + 900_000, agentId: agent.id, url: "http://camelrun.test" }];
      if (rest === "prompt" && method === "POST") {
        const refused = promptRefusal(body);
        if (refused) refuse(refused.status, refused.code, refused.error);
        const known = agent.prompts.find(prompt => prompt.requestId === body.requestId);
        if (known) return [200, { id: known.requestId, state: "running" }];
        // Refused at accept when its end user has nothing left in the bucket it spends from.
        // Its payer: the prompt's own (a tenant's per-prompt `endUser`, camelRun #758), else the agent's subject.
        const bucket = body.bucket ?? agent.bucket ?? agent.body?.bucket ?? "default";
        const payer = typeof body.endUser === "string" ? body.endUser : agent.body?.subject;
        // A payer it has never seen: camelRun refuses it (src/end-user-credits.ts requireExisting). Tests mark them.
        if (typeof body.endUser === "string" && unknownEndUsers.has(body.endUser)) refuse(404, "NOT_FOUND", "Unknown end user");
        const left = creditLeft(payer, bucket);
        if (left !== null && left <= 0) return creditRefusal(payer, bucket);
        supersede(agent);
        agent.prompts.push(body);
        // Its record keeps the prompt's text, as camelRun's does (RequestRecord.prompt).
        agent.requests.set(body.requestId, { id: body.requestId, state: "running", ...(typeof body.text === "string" ? { prompt: body.text } : {}) });
        return [202, { id: body.requestId, state: "running" }];
      }
      // Schedules, as camelRun validates them (camelai-run src/api-schemas.ts ScheduleInput): exactly one of text or
      // code, repeats at least a minute apart; `history` is refused (camelRun dropped it). Schedules made before keep theirs.
      if (rest === "schedules" && method === "GET") return [200, agent.schedules ?? []];
      if (rest === "schedules" && method === "POST") {
        if ((typeof body?.text === "string") === (typeof body?.code === "string")) refuse(400, "invalid_request", "Give exactly one of text or code");
        if (body.history !== undefined) refuse(400, "invalid_request", "history is not accepted");
        if (body.everySeconds !== undefined && !(Number.isInteger(body.everySeconds) && body.everySeconds >= 60)) refuse(400, "invalid_request", "everySeconds is at least 60");
        const dueAt = body.at !== undefined ? new Date(body.at).getTime() : Date.now() + (body.inSeconds ?? body.everySeconds ?? 0) * 1000;
        if (!Number.isFinite(dueAt)) refuse(400, "invalid_request", "at is an ISO time or epoch milliseconds");
        const schedule = {
          id: `sch_${randomBytes(6).toString("hex")}`, agent: agent.id, ...(body.text !== undefined ? { text: body.text } : { code: body.code }),
          dueAt, ...(body.everySeconds ? { everySeconds: body.everySeconds } : {}), createdAt: Date.now(),
        };
        (agent.schedules ??= []).push(schedule);
        return [201, schedule];
      }
      const scheduled = rest && /^schedules\/([^/]+)$/.exec(rest);
      if (scheduled && method === "DELETE") {
        const at = (agent.schedules ?? []).findIndex(entry => entry.id === decodeURIComponent(scheduled[1]!));
        if (at < 0) return refuse(404, "not_found", "Unknown schedule");
        agent.schedules!.splice(at, 1);
        return [200, { deleted: true }];
      }
      if (rest === "inputs" && method === "GET") {
        const stateFilter = query.get("state");
        const filtered = agent.inputs.filter(input => !stateFilter || input.state === stateFilter).reverse();
        return [200, filtered];
      }
      const answered = rest && /^inputs\/([^/]+)$/.exec(rest);
      if (answered && method === "POST") {
        const input = agent.inputs.find(entry => entry.id === decodeURIComponent(answered[1]));
        if (!input) return refuse(404, "not_found", "No such input");
        const answer = answerOf(input, body);
        const who = body.from?.id ?? body.actor;
        const audience = input.responders.audience ?? [];
        if (audience.length && who === undefined) refuse(400, "invalid_request", `This input is for ${audience.join(", ")}: answer with from or actor naming who answers`);
        if (audience.length && !audience.includes(who)) refuse(403, "forbidden", "This person may not answer this input");
        if (input.state !== "pending") {
          const same = input.answer && !input.answer.by.system && input.answer.action === answer.action && canonical(input.answer.content ?? null) === canonical(answer.content ?? null);
          if (same) return [200, { input, request: null }];
          refuse(409, "conflict", `This input is already ${input.state}`);
        }
        Object.assign(input, {
          state: FINAL[answer.action],
          answer: { ...answer, by: { via: "api", ...(body.from ? { from: body.from } : {}), ...(body.actor ? { actor: body.actor } : {}) }, at: Date.now() },
        });
        settle(agent, input);
        return [202, { input, request: agent.requests.get(resumeOf(input.requestId)) ?? null }];
      }
    }

    // CamelFS repositories v2 (/v2/repos, /v2/repos/:repoId/*)
    if (path === "/v2/repos" && method === "POST") {
      const repoId = `repo_${++repoCounter}`;
      const initFiles = new Map<string, { content: string; binary: boolean; base64: string | null }>();
      const head = repoCommitHash(repoId, 0, initFiles);
      const commits = new Map([[head, initFiles]]);
      const refs = new Map([["refs/heads/main", head]]);
      const repo: FakeRepo = { repoId, name: body?.name || repoId, lineage: `lin_${repoCounter}`, defaultRef: "refs/heads/main", commits, refs, head, seq: 0 };
      repos.set(repoId, repo);
      return [201, { repoId, name: repo.name, lineage: repo.lineage, defaultRef: repo.defaultRef, commit: head, tree: repoTreeHash(initFiles), createdAt: Date.now() }];
    }
    const v2RepoMatch = /^\/v2\/repos\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (v2RepoMatch) {
      const repoId = decodeURIComponent(v2RepoMatch[1]!);
      const sub = v2RepoMatch[2] ?? "";
      const repo = repos.get(repoId);
      if (!repo) return refuse(404, "not_found", `Repository '${repoId}' not found`);
      const resolveAt = (at?: string | null) => {
        const target = !at || at === repo.defaultRef || at === "main"
          ? (repo.refs.get(repo.defaultRef) ?? repo.head)
          : (repo.refs.get(at) ?? at);
        const tree = repo.commits.get(target);
        if (!tree) return null;
        return { commit: target, tree };
      };
      if (method === "GET" && sub === "") {
        const head = repo.refs.get(repo.defaultRef) ?? repo.head;
        return [200, {
          repoId: repo.repoId, name: repo.name, lineage: repo.lineage, defaultRef: repo.defaultRef, commit: head,
          tree: repoTreeHash(repo.commits.get(head)!),
          refs: [...repo.refs.entries()].map(([name, commit]) => ({
            name, commit, tree: repoTreeHash(repo.commits.get(commit)!), updatedAt: Date.now(),
          })),
        }];
      }
      if (method === "DELETE" && sub === "") { repos.delete(repoId); return [200, { deleted: true }]; }
      if (method === "POST" && sub === "fork") {
        const resolved = resolveAt(body?.atCommit ?? body?.sourceRef);
        if (!resolved) return refuse(404, "not_found", "Unknown fork target");
        const forkId = `repo_${++repoCounter}`;
        const forkedCommits = new Map<string, Map<string, { content: string; binary: boolean; base64: string | null }>>();
        for (const [k, v] of repo.commits) forkedCommits.set(k, new Map(v));
        const forkRefs = new Map([[repo.defaultRef, resolved.commit]]);
        const forked: FakeRepo = { repoId: forkId, name: body?.name || forkId, lineage: repo.lineage, defaultRef: repo.defaultRef, commits: forkedCommits, refs: forkRefs, head: resolved.commit, seq: repo.seq };
        repos.set(forkId, forked);
        return [201, { repoId: forkId, name: forked.name, lineage: forked.lineage, defaultRef: forked.defaultRef, commit: resolved.commit, tree: repoTreeHash(resolved.tree), createdAt: Date.now() }];
      }
      if (method === "POST" && sub === "refs") {
        const refName = String(body?.ref ?? "");
        const current = repo.refs.get(refName);
        if (body?.expectedCommit && current !== body.expectedCommit) return refuse(409, "cas_conflict", "Ref CAS conflict");
        if (body?.delete) { repo.refs.delete(refName); return [200, { ref: refName, deleted: true }]; }
        const commit = String(body?.commit ?? "");
        const tree = repo.commits.get(commit);
        if (!tree) return refuse(404, "not_found", "Unknown commit");
        repo.refs.set(refName, commit);
        if (refName === repo.defaultRef) repo.head = commit;
        return [200, { ref: refName, commit, tree: repoTreeHash(tree) }];
      }
      const entrySize = (entry: { content: string; binary: boolean; base64: string | null }) =>
        entry.binary && entry.base64 ? Buffer.from(entry.base64, "base64").byteLength : Buffer.byteLength(entry.content);
      if (method === "GET" && sub === "read-all") {
        const resolved = resolveAt(query.get("at"));
        if (!resolved) return refuse(404, "not_found", "Unknown commit");
        const files = [...resolved.tree.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([filePath, entry]) => ({
          path: filePath, size: entrySize(entry), mode: 0o644, hash: repoHashOf(entry.content),
          binary: entry.binary, content: entry.binary ? null : entry.content, base64: entry.base64,
        }));
        return [200, { commit: resolved.commit, files }];
      }
      if (method === "GET" && sub === "files") {
        const filePath = (query.get("path") ?? "").replace(/^\/+/, "");
        const resolved = resolveAt(query.get("at"));
        const entry = resolved?.tree.get(filePath);
        if (!resolved || !entry) return refuse(404, "not_found", "No such file");
        const limit = query.get("limit") ? Number(query.get("limit")) : undefined;
        const offset = query.get("offset") ? Number(query.get("offset")) : 0;
        const sliced = limit !== undefined ? Buffer.from(entry.content).subarray(offset, offset + limit).toString("utf8") : entry.content;
        return [200, { commit: resolved.commit, path: filePath, size: entrySize(entry), mode: 0o644, binary: entry.binary, content: entry.binary ? null : sliced, base64: entry.base64 }];
      }
      if (method === "GET" && sub === "ls") {
        const resolved = resolveAt(query.get("at"));
        if (!resolved) return refuse(404, "not_found", "Unknown commit");
        const entries = [...resolved.tree.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([filePath, entry]) => ({
          path: filePath, type: "file" as const, size: entrySize(entry), mode: 0o644, hash: repoHashOf(entry.content),
        }));
        return [200, { commit: resolved.commit, entries }];
      }
      if (method === "GET" && sub === "diff") {
        const fromRes = resolveAt(query.get("from"));
        const toRes = resolveAt(query.get("to"));
        if (!fromRes || !toRes) return refuse(404, "not_found", "Unknown commit");
        const prefix = query.get("path")?.replace(/^\/+/, "");
        const statOnly = query.get("statOnly") === "1" || query.get("statOnly") === "true";
        const allPaths = [...new Set([...fromRes.tree.keys(), ...toRes.tree.keys()])].sort().filter(p => !prefix || p === prefix || p.startsWith(`${prefix}/`));
        const diffFiles: Array<Record<string, unknown>> = [];
        let added = 0, modified = 0, deleted = 0;
        for (const p of allPaths) {
          const a = fromRes.tree.get(p), b = toRes.tree.get(p);
          if (!a && b) { added++; diffFiles.push({ path: p, status: "added", binary: b.binary, additions: b.content.split("\n").length, deletions: 0, ...(statOnly ? {} : { patch: b.content }) }); }
          else if (a && !b) { deleted++; diffFiles.push({ path: p, status: "deleted", binary: a.binary, additions: 0, deletions: a.content.split("\n").length, ...(statOnly ? {} : { patch: "" }) }); }
          else if (a && b && a.content !== b.content) { modified++; diffFiles.push({ path: p, status: "modified", binary: b.binary, additions: 1, deletions: 1, ...(statOnly ? {} : { patch: b.content }) }); }
        }
        return [200, { from: fromRes.commit, to: toRes.commit, identical: diffFiles.length === 0, summary: { added, modified, deleted, totalFiles: diffFiles.length }, files: diffFiles, truncated: false }];
      }
      if (method === "POST" && sub === "write") {
        const targetRef = !body?.ref || body.ref === "main" ? repo.defaultRef : String(body.ref);
        const currentCommit = repo.refs.get(targetRef) ?? repo.head;
        if (body?.expectedCommit && body.expectedCommit !== currentCommit) return refuse(409, "cas_conflict", "Commit conflict");
        const next = new Map(repo.commits.get(currentCommit)!);
        const changed: string[] = [];
        // Keep the fake workspace maps in sync with this repo's files.
        const mirrors = [...agents.values()].filter(a => (a as any).repoId === repoId).map(a => workspaces.get(workspaceOf(a.id)));
        for (const d of body?.deletes ?? []) {
          const clean = String(d).replace(/^\/+/, "");
          next.delete(clean);
          changed.push(clean);
          for (const ws of mirrors) ws?.files.delete(`/${clean}`);
        }
        for (const p of body?.puts ?? []) {
          const clean = String(p.path).replace(/^\/+/, "");
          const rawBuf = p.base64 !== undefined ? Buffer.from(p.base64, "base64") : Buffer.from(String(p.content ?? ""), "utf8");
          const utf8 = rawBuf.toString("utf8");
          const binary = p.base64 !== undefined && !Buffer.from(utf8, "utf8").equals(rawBuf);
          next.set(clean, { content: utf8, binary, base64: binary ? p.base64 : null });
          changed.push(clean);
          for (const ws of mirrors) if (ws) ws.files.set(`/${clean}`, { content: rawBuf, version: ++ws.seq });
        }
        repo.seq++;
        const nextCommit = repoCommitHash(repoId, repo.seq, next);
        repo.commits.set(nextCommit, next);
        repo.refs.set(targetRef, nextCommit);
        if (targetRef === repo.defaultRef) repo.head = nextCommit;
        return [200, { commit: nextCommit, tree: repoTreeHash(next), changed, totalBytes: 0 }];
      }
      if (method === "GET" && sub === "history") {
        const commits = [...repo.commits.keys()].reverse().map(commit => ({ commit }));
        return [200, { ref: repo.defaultRef, commits }];
      }
      if (method === "POST" && sub === "restore") {
        const targetRef = !body?.ref || body.ref === "main" ? repo.defaultRef : String(body.ref);
        const currentCommit = repo.refs.get(targetRef) ?? repo.head;
        if (body?.expectedCommit && body.expectedCommit !== currentCommit) return refuse(409, "cas_conflict", "Restore CAS conflict");
        const resolvedTarget = resolveAt(body?.targetCommit);
        if (!resolvedTarget) return refuse(404, "not_found", "Unknown targetCommit");
        repo.seq++;
        const nextTree = new Map(resolvedTarget.tree);
        const nextCommit = repoCommitHash(repoId, repo.seq, nextTree);
        repo.commits.set(nextCommit, nextTree);
        repo.refs.set(targetRef, nextCommit);
        if (targetRef === repo.defaultRef) repo.head = nextCommit;
        return [200, { commit: nextCommit, tree: repoTreeHash(nextTree) }];
      }
      return refuse(404, "not_found", `fake camelRun has no ${method} ${path}`);
    }

    // Definitions v2 (GET /v2/definitions, GET/PUT/DELETE /v2/definitions/:slug)
    if (path === "/v2/definitions" && method === "GET") return [200, { definitions: [...definitions.values()].map(definitionView) }];
    const v2DefPath = /^\/v2\/definitions\/([^/]+)$/.exec(path);
    if (v2DefPath) {
      const slug = decodeURIComponent(v2DefPath[1]!);
      if (method === "PUT") {
        const normalized = { ...body, ...(body.systemPrompt === undefined && typeof body.instructions === "string" ? { systemPrompt: body.instructions } : {}) };
        checkDefinition(normalized);
        const now = Date.now();
        const known = definitions.get(slug) ?? [...definitions.values()].find(entry => entry.id === slug);
        for (const server of Array.isArray(normalized.mcpServers) ? normalized.mcpServers : []) {
          const before = (known?.fields.mcpServers ?? []).find((entry: any) => entry.name === server.name && new URL(entry.url).origin === new URL(server.url).origin);
          if (server.headers === undefined && server.auth === undefined && before?.auth) Object.assign(server, { auth: before.auth, ...(before.headers ? { headers: before.headers } : {}) });
        }
        if (!known) definitions.set(slug, { id: `def_${createHash("sha256").update(`${TENANT}:${slug}`).digest("hex").slice(0, 20)}`, key: slug, revision: 1, createdAt: now, updatedAt: now, fields: normalized });
        else if (canonical(known.fields) !== canonical(normalized)) Object.assign(known, { revision: known.revision + 1, updatedAt: now, fields: normalized });
        const def = definitions.get(slug) ?? known!;
        return [200, { ...definitionView(def), slug: def.key }];
      }
      const def = definitions.get(slug) ?? [...definitions.values()].find(entry => entry.id === slug);
      if (!def) return refuse(404, "not_found", "No such definition");
      if (method === "GET") return [200, { ...definitionView(def), slug: def.key }];
      if (method === "DELETE") { definitions.delete(def.key); return [200, { deleted: true }]; }
    }

    // Agents v2 (GET /v2/agents, GET/PUT/DELETE /v2/agents/:idOrKey and sub-routes)
    if (path === "/v2/agents" && method === "GET") {
      return [200, { agents: [...agents.values()].map(agent => ({ id: agent.id, key: agent.key, name: agent.body?.name ?? null, running: !!agent.running, connected: !!agent.connected })) }];
    }
    const v2AgentPath = /^\/v2\/agents\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (v2AgentPath) {
      const ref = decodeURIComponent(v2AgentPath[1]!);
      const rest = v2AgentPath[2];
      if (rest === undefined && method === "PUT") {
        const key = ref;
        const known = agents.get(key) ?? agentById(key);
        const subject = body?.toolIdentity?.subject ?? body?.subject;
        const context = body?.toolIdentity?.context ?? body?.context;
        const normalized = { ...body, ...(subject !== undefined ? { subject } : {}), ...(context !== undefined ? { context } : {}) };
        if (known) {
          known.body = { ...known.body, ...normalized };
          if (body.bucket !== undefined) known.bucket = body.bucket;
          if (body.dataCollection !== undefined) known.dataCollection = body.dataCollection;
          if (body?.language !== undefined) known.language = body.language ?? undefined;
          return [200, { id: known.id, key: known.key, agentToken: `agent-token-${known.id}` }];
        }
        const generation = generations.get(key) ?? 0;
        const id = `client_${sha1(generation ? `${key}#${generation}` : key)}`;
        if (!workspaces.has(workspaceOf(id))) workspaces.set(workspaceOf(id), { seq: 0, files: new Map(), snapshots: new Map() });
        const mounts: FakeMount[] = [
          { volumeId: workspaceOf(id), path: "/workspace", mode: "rw" },
          ...(typeof body?.repoId === "string" && volumes.has(body.repoId) ? [{ volumeId: body.repoId, path: "/bot", mode: "rw" as const }] : []),
        ];
        const limitUsd = typeof body?.spendLimitUsd === "number" ? body.spendLimitUsd : body?.spendLimit?.usd;
        const agent: FakeAgent = {
          id, key, body: normalized, mounts, dataCollection: body?.dataCollection, prompts: [], inputs: [], requests: new Map(), events: [],
          ...(limitUsd !== undefined ? { spendLimit: { usd: limitUsd, spent: 0 } } : {}),
          ...(body?.bucket ? { bucket: body.bucket } : {}),
          ...(body?.language ? { language: body.language } : {}),
        };
        agents.set(key, agent);
        return [200, { id: agent.id, key: agent.key, agentToken: `agent-token-${agent.id}` }];
      }
      const agent = agents.get(ref) ?? agentById(ref);
      if (!agent) return refuse(404, "not_found", "Unknown agent");
      const v2RunView = (record: FakeRequest) => {
        const result = record.outcome?.result as Record<string, any> | undefined;
        const errMsg = record.outcome?.error ?? result?.error;
        const stopped = result?.stopped;
        const status = record.state === "running" ? "running"
          : record.status === "input_required" ? "input_required"
            : record.status === "cancelled" || result?.code === "aborted" ? "cancelled"
              : record.status === "failed" || errMsg || stopped === "turn_limit" || stopped === "spend_limit" ? "failed" : "completed";
        const pendingInputs = agent.inputs.filter(i => i.requestId === record.id && i.state === "pending").map(v2InputView);
        const errCode = result?.code ?? (stopped === "spend_limit" ? (result?.limit === "end_user" ? "end_user_credit" : "spend_limit") : stopped === "turn_limit" ? "turn_limit" : "error");
        return {
          id: record.runId ?? record.id, idempotencyKey: record.id, agentId: agent.id, startedAt: record.startedAt ?? Date.now(), status,
          actor: (record as any).actor ?? null,
          text: result?.reply ?? (record as any).text ?? "", output: result?.output ?? null, batchedInto: null, inputs: pendingInputs,
          ...(Array.isArray(result?.presented) ? { presented: result.presented } : {}),
          usage: result?.usage ?? { costUsd: 0 },
          error: (errMsg || stopped === "turn_limit" || stopped === "spend_limit") ? { code: errCode, message: String(errMsg ?? errCode) } : null,
          ...(record.suspension ? { suspension: record.suspension } : {}),
          ...(record.method ? { method: record.method } : {}),
        };
      };
      if (rest === undefined && method === "GET") {
        const from = [...definitions.values()].find(entry => entry.id === agent.body?.definition || entry.key === agent.body?.definition);
        const allRuns = [...agent.requests.values()].map(v2RunView);
        const active = allRuns.findLast(r => r.status === "running" || r.status === "input_required") ?? null;
        return [200, {
          id: agent.id, key: agent.key,
          repoId: (agent as any).repoId ?? null,
          branch: "main",
          activeRunId: active?.id ?? null,
          lastRun: allRuns.at(-1) ?? null,
          language: agent.language ?? null,
          ...(from ? { definition: { id: from.id, slug: from.key, revision: from.revision } } : {}),
          spendLimit: agent.spendLimit ?? null,
          spendLimitUsd: agent.spendLimit?.usd ?? 0,
          busy: !!agent.running, queuedRuns: 0,
          requests: [...agent.requests.values()].map(record => ({ method: "prompt", ...record })),
        }];
      }
      if (rest === "repo" && method === "PUT") {
        let repoId = (agent as any).repoId as string | undefined;
        if (!repoId || !repos.has(repoId)) {
          repoId = `repo_${++repoCounter}`;
          const initFiles = new Map<string, { content: string; binary: boolean; base64: string | null }>();
          const head = repoCommitHash(repoId, 0, initFiles);
          repos.set(repoId, { repoId, name: `${agent.key}-ws`, lineage: `lin_${repoCounter}`, defaultRef: "refs/heads/main", commits: new Map([[head, initFiles]]), refs: new Map([["refs/heads/main", head]]), head, seq: 0 });
          (agent as any).repoId = repoId;
        }
        return [200, { repoId }];
      }
      if (rest === undefined && method === "DELETE") {
        agents.delete(agent.key);
        workspaces.delete(workspaceOf(agent.id));
        generations.set(agent.key, (generations.get(agent.key) ?? 0) + 1);
        return [200, { deleted: true }];
      }
      if (rest === "spend-limit" && method === "PATCH") {
        agent.spendLimit = { usd: Number(body?.spendLimitUsd ?? 0), spent: 0 };
        return [200, { id: agent.id, spendLimitUsd: agent.spendLimit.usd }];
      }
      if (rest === "configuration" && method === "PATCH") {
        if (body?.spendLimit !== undefined) agent.spendLimit = body.spendLimit === null ? undefined : { usd: body.spendLimit.usd, spent: 0 };
        if (body?.bucket !== undefined) agent.bucket = body.bucket ?? undefined;
        if (body?.dataCollection !== undefined) agent.dataCollection = body.dataCollection ?? undefined;
        if (body?.language !== undefined) agent.language = body.language ?? undefined;
        return [200, { id: agent.id }];
      }
      if ((rest === "abort" || (rest && /^runs\/[^/]+\/cancel$/.test(rest))) && method === "POST") {
        agent.aborts = (agent.aborts ?? 0) + 1;
        agent.abortedChildren = body?.children === "keep" ? "keep" : "abort";
        agent.running = false;
        return [200, { aborted: true, cancelled: true }];
      }
      if (rest === "runs" && method === "POST") {
        const text = String(body?.prompt ?? body?.text ?? "");
        const requestId = String(body?.idempotencyKey ?? body?.requestId ?? `run_${randomBytes(6).toString("hex")}`);
        const known = agent.prompts.find(prompt => prompt.requestId === requestId);
        if (known) return [200, { id: agent.requests.get(requestId)?.runId ?? requestId, idempotencyKey: requestId, agentId: agent.id, actor: known.actor ?? null, status: "running", usage: { costUsd: 0 } }];
        const runId = options.runIdForPrompt?.(text) ?? requestId;
        const bucket = body?.bucket ?? agent.bucket ?? agent.body?.bucket ?? "default";
        const payer = typeof body?.endUser === "string" ? body.endUser : typeof body?.actor === "string" ? body.actor : agent.body?.subject;
        if (typeof body?.endUser === "string" && unknownEndUsers.has(body.endUser)) refuse(404, "NOT_FOUND", "Unknown end user");
        const left = creditLeft(payer, bucket);
        if (left !== null && left <= 0) return creditRefusal(payer, bucket);
        if (body?.supersedeInputs !== false) supersede(agent);
        const promptOutput = body?.output ?? (body?.outputSchema ? { schema: body.outputSchema } : undefined);
        agent.prompts.push({ text, requestId, ...(body?.actor ? { actor: body.actor } : {}), ...(body?.whileRunning ? { whileRunning: body.whileRunning } : {}), ...(promptOutput ? { output: promptOutput } : {}), ...(body?.spendLimitUsd !== undefined ? { spendLimit: { usd: body.spendLimitUsd } } : {}), ...(body?.images ? { files: body.images } : body?.files ? { files: body.files } : {}) });
        agent.requests.set(requestId, { id: requestId, ...(runId !== requestId ? { runId } : {}), state: "running", prompt: text, startedAt: Date.now(), ...(body?.actor ? { actor: body.actor } : {}) } as FakeRequest);
        return [202, { id: runId, idempotencyKey: requestId, agentId: agent.id, actor: body?.actor ?? null, status: "running", startedAt: Date.now(), usage: { costUsd: 0 } }];
      }
      const v2RunPath = rest && /^runs\/([^/]+)$/.exec(rest);
      if (v2RunPath && method === "GET") {
        const id = decodeURIComponent(v2RunPath[1]!);
        const lookup = () => query.get("by") === "idempotency-key" ? agent.requests.get(id)
          : [...agent.requests.values()].find(record => (record.runId ?? record.id) === id);
        await waitFor(Math.min(Number(query.get("wait") ?? 0), 2) * 1000, () => lookup()?.state !== "running");
        const record = lookup();
        if (!record) return refuse(404, "run_not_found", "No such run");
        return [200, v2RunView(record)];
      }
      if ((rest === "history" || rest === "messages") && method === "GET") {
        const messages = agent.history ?? [];
        const limit = Number(query.get("limit") ?? 50);
        const beforeRaw = query.get("before");
        const end = beforeRaw && beforeRaw !== "latest" ? Math.min(Number(beforeRaw), messages.length) : messages.length;
        const from = Math.max(0, end - limit);
        const v2Msgs = messages.slice(from, end).map((message: any, offset) => ({
          seq: from + offset,
          runId: message.runId ?? null,
          role: message.role === "toolResult" ? "tool" : message.role ?? "user",
          createdAt: message.timestamp ?? Date.now(),
          content: {
            text: Array.isArray(message.content) ? message.content.map((p: any) => p.text ?? "").join("") : String(message.content ?? ""),
            ...(message.toolName ? { toolName: message.toolName } : {}),
            ...(message.isError !== undefined ? { isError: message.isError } : {}),
            meta: { v1: message },
          },
        }));
        if (!messages.length) {
          let seq = 1;
          for (const rec of agent.requests.values()) {
            if (typeof rec.prompt === "string") {
              v2Msgs.push({ seq: seq++, runId: rec.runId ?? rec.id, role: "user", createdAt: rec.startedAt ?? Date.now(), content: { text: rec.prompt, meta: { v1: { role: "user", content: rec.prompt } } } });
            }
          }
        }
        if (rest === "messages" || query.has("before")) {
          return [200, { messages: v2Msgs, nextBefore: from > 0 ? from : null, next: from > 0 ? from : null, total: messages.length }];
        }
        if (query.has("after")) {
          const aFrom = Math.min(Number(query.get("after")), messages.length);
          const aTo = Math.min(aFrom + limit, messages.length);
          const last = aTo > aFrom ? aTo : messages.length;
          return [200, { entries: messages.slice(aFrom, aTo).map((message, index) => ({ index: aFrom + index, message })), messages: messages.slice(aFrom, aTo), next: aFrom > 0 ? aFrom : null, nextAfter: last, total: messages.length, ...(aFrom > messages.length ? { truncated: true } : {}) }];
        }
        return [200, { messages: v2Msgs, nextBefore: from > 0 ? from : null, entries: messages.slice(from, end).map((message, index) => ({ index: from + index, message })), next: from > 0 ? from : null, total: messages.length }];
      }
      if (rest === "events" && method === "GET") {
        const afterParam = query.get("after");
        if (afterParam === "latest") return [200, { events: [], nextAfter: agent.events.at(-1)?.id ?? 0 }];
        const after = Number(afterParam ?? req.headers["last-event-id"] ?? 0);
        const pending = () => agent.events.filter(event => event.id > after);
        await waitFor(Math.min(Number(query.get("wait") ?? 0), 2) * 1000, () => pending().length > 0);
        const list = pending();
        const events = list.map(ev => v2EventOf(agent, ev)).filter((e): e is NonNullable<typeof e> => e !== null);
        return [200, { events, nextAfter: list.at(-1)?.id ?? after }];
      }
      if (rest === "schedules" && method === "GET") return [200, { schedules: agent.schedules ?? [] }];
      if (rest === "schedules" && method === "POST") {
        const every = body?.everySeconds ?? body?.intervalSeconds;
        if (every !== undefined && !(Number.isInteger(every) && every >= 60)) refuse(400, "invalid_request", "everySeconds is at least 60");
        const dueAt = body?.at !== undefined ? new Date(body.at).getTime() : Date.now() + (body?.inSeconds ?? every ?? 0) * 1000;
        const schedule = {
          id: `sch_${randomBytes(6).toString("hex")}`, agent: agent.id,
          ...(body?.text !== undefined ? { text: body.text } : body?.code !== undefined ? { code: body.code } : { text: String(body?.prompt ?? "") }),
          dueAt, ...(every ? { everySeconds: every } : {}), createdAt: Date.now(),
        };
        (agent.schedules ??= []).push(schedule);
        return [201, schedule];
      }
      const v2Sched = rest && /^schedules\/([^/]+)$/.exec(rest);
      if (v2Sched && method === "DELETE") {
        const at = (agent.schedules ?? []).findIndex(entry => entry.id === decodeURIComponent(v2Sched[1]!));
        if (at < 0) return refuse(404, "not_found", "Unknown schedule");
        agent.schedules!.splice(at, 1);
        return [200, { deleted: true }];
      }
      if (rest === "inputs" && method === "GET") {
        const stateFilter = query.get("state");
        const filtered = agent.inputs.filter(input => !stateFilter || input.state === stateFilter).reverse();
        const byRun = new Map<string, FakeInput[]>();
        for (const input of filtered) {
          const list = byRun.get(input.requestId) ?? [];
          list.push(input);
          byRun.set(input.requestId, list);
        }
        const runs = [...byRun.entries()].map(([reqId, list]) => ({
          id: reqId,
          idempotencyKey: reqId,
          agentId: agent.id,
          startedAt: list[0]!.createdAt,
          status: "input_required",
          text: "",
          output: null,
          batchedInto: null,
          usage: { costUsd: 0 },
          error: null,
          inputs: list.map(v2InputView),
        }));
        return [200, { runs, inputs: filtered }];
      }
      const v2Input = rest && /^inputs\/([^/]+)(?:\/respond)?$/.exec(rest);
      if (v2Input && method === "POST") {
        const input = agent.inputs.find(entry => entry.id === decodeURIComponent(v2Input[1]!));
        if (!input) return refuse(404, "not_found", "No such input");
        const inputQuestions = Array.isArray(input.detail?.questions) ? input.detail.questions as Array<{ question?: string }> : undefined;
        const firstQuestion = inputQuestions?.[0]?.question;
        const normalizedBody = body && body.action === undefined && typeof body.approved === "boolean"
          ? {
            ...body,
            action: body.approved ? "accept" : "decline",
            ...(body.answer !== undefined ? {
              content: input.kind === "question" && typeof body.answer === "string" && firstQuestion
                ? { answers: { [firstQuestion]: body.answer } }
                : body.answer,
            } : {}),
          }
          : body;
        const answer = answerOf(input, normalizedBody);
        const who = body.from?.id ?? body.actor;
        const audience = input.responders.audience ?? [];
        if (audience.length && who === undefined) refuse(400, "invalid_request", `This input is for ${audience.join(", ")}: answer with from or actor naming who answers`);
        if (audience.length && !audience.includes(who)) refuse(403, "forbidden", "This person may not answer this input");
        const v2InputRun = () => ({
          id: input.requestId,
          idempotencyKey: input.requestId,
          agentId: agent.id,
          startedAt: input.createdAt,
          status: "running",
          text: "",
          output: null,
          batchedInto: null,
          usage: { costUsd: 0 },
          error: null,
          inputs: [v2InputView(input)],
          input,
          request: agent.requests.get(resumeOf(input.requestId)) ?? null,
        });
        if (input.state !== "pending") {
          const same = input.answer && !input.answer.by.system && input.answer.action === answer.action && canonical(input.answer.content ?? null) === canonical(answer.content ?? null);
          if (same) return [200, { ...v2InputRun(), request: null }];
          refuse(409, "conflict", `This input is already ${input.state}`);
        }
        Object.assign(input, {
          state: FINAL[answer.action],
          answer: { ...answer, by: { via: "api", ...(body.from ? { from: body.from } : {}), ...(body.actor ? { actor: body.actor } : {}) }, at: Date.now() },
        });
        settle(agent, input);
        return [202, v2InputRun()];
      }
    }

    // Speech on its own (POST /v1/speech and POST /v2/speech, a voice's preview): a WAV header and a little silence, as camelRun streams it.
    if (method === "POST" && (path === "/v1/speech" || path === "/v2/speech")) {
      const spoken = body?.text ?? body?.input;
      if (typeof spoken !== "string" || !spoken.trim() || spoken.length > 4_000) refuse(400, "invalid_request", "text must be 1 to 4,000 characters");
      if (body.format !== undefined && !["pcm", "wav"].includes(body.format)) refuse(400, "invalid_request", "format must be one of: pcm, wav");
      // Without providers, OpenAI says it, and OpenAI refuses a voice it doesn't have.
      if (body.speech === undefined && !OPENAI_SPEECH_VOICES.includes(body.voice ?? "alloy")) refuse(400, "invalid_request", "OpenAI would not make this speech (HTTP 400)");
      const wav = Buffer.alloc(44 + 480);
      wav.write("RIFF", 0); wav.write("WAVE", 8);
      return { content: wav, contentType: body.format === "pcm" ? "audio/pcm" : "audio/wav", version: 0 };
    }
    // Voice sessions a browser is the call of (provider "browser"): made, spoken in, ended. Discord's are app-voice's fake.
    if (method === "POST" && path === "/v1/voice/sessions" && body?.provider === "browser") {
      const refused = realtimeVoiceRefusal(body);
      if (refused) refuse(400, "invalid_request", refused.error);
      const id = `vs_${randomBytes(12).toString("hex")}`;
      voiceSessions.set(id, { body, said: [], ended: false });
      return [201, { id, state: "connecting", browser: { url: `wss://camelrun.test/v1/voice/sessions/${id}/socket`, token: `vt_${id}`, expiresAt: Date.now() + 600_000 } }];
    }
    const voiceSession = /^\/v1\/voice\/sessions\/(vs_[0-9a-f]+)(\/speak)?$/.exec(path);
    if (voiceSession && voiceSessions.has(voiceSession[1]!)) {
      const held = voiceSessions.get(voiceSession[1]!)!;
      if (method === "DELETE" && !voiceSession[2]) { held.ended = true; return [200, { id: voiceSession[1], state: "ended" }]; }
      if (method === "POST" && voiceSession[2]) {
        if (held.ended) return [409, { error: "This voice session ended", code: "VOICE_SESSION_ENDED" }];
        held.said.push(body);
        return [202, { speechId: `sp_${held.said.length}`, state: "queued", position: 0 }];
      }
    }

    // Volumes: files by path, each write a new change number.
    if (method === "POST" && path === "/v1/volumes") {
      const key = typeof body?.key === "string" ? body.key : undefined;
      const id = key === undefined ? `vol_${randomBytes(12).toString("hex")}` : `vol_${createHash("sha256").update(`volume-key:${TENANT}:${key}`).digest("hex").slice(0, 24)}`;
      const existing = volumes.get(id);
      if (existing) return [200, { id, name: body?.name ?? "", createdAt: 0, seq: existing.seq, files: existing.files.size, bytes: 0, existing: true }];
      volumes.set(id, { seq: 0, files: new Map(), snapshots: new Map() });
      return [201, { id, name: body?.name ?? "", createdAt: Date.now(), seq: 0, files: 0, bytes: 0 }];
    }
    const [, id, rest, file] = /^\/v1\/volumes\/(vol_[0-9a-f]{24})(?:\/(snapshots(?:\/[^/]+)?|restore)|\/files(\/.*)?)?$/.exec(path) ?? [];
    const volume = id ? volumes.get(id) ?? workspaces.get(id) : undefined;
    if (!volume) return refuse(404, "not_found", `fake camelRun has no ${method} ${path}`);
    const entry = (name: string, value: { content: Buffer; version: number }) => ({ path: name, version: value.version, size: value.content.length, updatedAt: 0, contentType: "text/plain" });
    const snapshotView = (snapshot: string, value: FakeSnapshot) => ({
      id: snapshot, volume: id, name: value.name, seq: value.seq, createdAt: value.createdAt, files: value.files.size, bytes: 0,
      ...(value.pinned ? { pinned: true } : {}), ...(value.labels ? { labels: value.labels } : {}),
    });
    if (rest === "snapshots" && method === "POST") {
      const snapshot = `snap_${randomBytes(4).toString("hex")}`;
      const files = body?.files && typeof body.files === "object"
        ? new Map(Object.entries(body.files as Record<string, string | { data: string }>).map(([name, content]) => [name, {
          content: typeof content === "string" ? Buffer.from(content) : Buffer.from(content.data, "base64"), version: volume.seq,
        }]))
        : new Map(volume.files);
      const value: FakeSnapshot = { name: body?.name ?? `seq ${volume.seq}`, seq: volume.seq, createdAt: Date.now(), files, ...(body?.pinned ? { pinned: true } : {}), ...(body?.labels ? { labels: body.labels } : {}) };
      volume.snapshots.set(snapshot, value);
      return [201, snapshotView(snapshot, value)];
    }
    if (rest === "snapshots") return [200, [...volume.snapshots].map(([snapshot, value]) => snapshotView(snapshot, value))];
    if (rest?.startsWith("snapshots/") && method === "PATCH") {
      const snapshot = decodeURIComponent(rest.slice("snapshots/".length));
      const value = volume.snapshots.get(snapshot);
      if (!value) return refuse(404, "not_found", "No such snapshot");
      if (body.pinned !== undefined) value.pinned = body.pinned;
      if (body.labels !== undefined) value.labels = body.labels;
      return [200, snapshotView(snapshot, value)];
    }
    if (rest?.startsWith("snapshots/") && method === "DELETE") {
      const snapshot = decodeURIComponent(rest.slice("snapshots/".length));
      if (volume.snapshots.get(snapshot)?.pinned && query.get("force") !== "true") refuse(409, "conflict", "The snapshot is pinned: unpin it, or pass force=true");
      if (!volume.snapshots.delete(snapshot)) refuse(404, "not_found", "No such snapshot");
      return [200, { deleted: true }];
    }
    if (rest === "restore" && method === "POST") {
      const from = volume.snapshots.get(body?.snapshot);
      if (!from) return refuse(404, "not_found", "No such snapshot");
      let written = 0, removed = 0;
      for (const name of [...volume.files.keys()]) if (!from.files.has(name)) { volume.files.delete(name); volume.seq++; removed++; }
      for (const [name, value] of from.files) {
        if (volume.files.get(name)?.content.equals(value.content)) continue;
        volume.files.set(name, { content: value.content, version: ++volume.seq });
        written++;
      }
      return [200, { snapshot: body.snapshot, seq: volume.seq, written, removed }];
    }
    if (file === undefined && path.endsWith("/files")) {
      const snapshot = query.get("snapshot");
      const at = snapshot === null ? { files: volume.files, seq: volume.seq } : volume.snapshots.get(snapshot);
      if (!at) return refuse(404, "not_found", "No such snapshot");
      const listed = [...at.files].sort(([a], [b]) => a < b ? -1 : 1);
      if (query.get("content") !== "true") return [200, { files: listed.map(([name, value]) => entry(name, value)) }];
      return [200, {
        seq: at.seq, ...(snapshot !== null ? { snapshot } : {}),
        files: listed.map(([name, value]) => {
          const text = new TextDecoder("utf-8", { fatal: true });
          let decoded: string | undefined;
          try { decoded = text.decode(value.content); } catch { decoded = undefined; }
          return { ...entry(name, value), sha256: createHash("sha256").update(value.content).digest("hex"), ...(decoded !== undefined ? { text: decoded } : { data: value.content.toString("base64") }) };
        }),
      }];
    }
    if (file === undefined && method === "GET") return [200, { id, name: "", createdAt: 0, seq: volume.seq, files: volume.files.size, bytes: 0 }];
    if (file === undefined && method === "DELETE") { volumes.delete(id); return [200, { deleted: true }]; }
    const name = decodeURIComponent(file!);
    if (method === "PUT") {
      if (req.headers["if-none-match"] === "*" && volume.files.has(name)) refuse(412, "precondition_failed", `${name} exists`);
      const match = /^"?(\d+)"?$/.exec(String(req.headers["if-match"] ?? ""));
      if (match && volume.files.get(name)?.version !== Number(match[1])) refuse(412, "precondition_failed", `${name} is not at version ${match[1]}`);
      volume.files.set(name, { content: raw, version: ++volume.seq });
      return [200, entry(name, volume.files.get(name)!)];
    }
    const from = method === "GET" ? query.get("snapshot") : null;
    const at = from === null ? volume : volume.snapshots.get(from);
    if (!at) return refuse(404, "not_found", "No such snapshot");
    const found = at.files.get(name);
    if (!found) return refuse(404, "not_found", `${name} does not exist`);
    if (method === "DELETE") { volume.files.delete(name); return [200, { path: name, deleted: true, seq: ++volume.seq }]; }
    // A Range read (bytes=<start>-<end>, end inclusive) answers those bytes.
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (range) return { content: found.content.subarray(Number(range[1]), range[2] ? Number(range[2]) + 1 : undefined), version: found.version, partial: true };
    // Its type, as camelRun keeps a file's: here by its extension.
    const types: Record<string, string> = { png: "image/png", ogg: "audio/ogg", txt: "text/plain" };
    return { ...found, contentType: types[name.split(".").pop()!] ?? "application/octet-stream" };
  }

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const json = String(req.headers["content-type"] ?? "").startsWith("application/json");
    const body = json && raw.length ? JSON.parse(raw.toString()) : null;
    calls.push({ method: req.method!, path: req.url!, body, text: raw.toString(), headers: req.headers });
    const wait = delayOf(req.method!, req.url!.split("?")[0], body);
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    const held = holds.findIndex(entry => entry.method === req.method && entry.path.test(req.url!.split("?")[0]!));
    if (held >= 0) {
      const [entry] = holds.splice(held, 1);
      entry!.arrived();
      await entry!.released;
    }
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    // Live SSE streaming for v2 `GET /v2/agents/:id/events?follow=1`
    const parsedSse = new URL(req.url!, "http://camelrun.test");
    const sseMatch = req.method === "GET" && parsedSse.searchParams.get("follow") === "1"
      ? /^\/v2\/agents\/([^/]+)\/events$/.exec(parsedSse.pathname)
      : null;
    if (sseMatch) {
      if (req.headers.authorization !== `Bearer ${apiKey}`) return send(401, { error: "Invalid API key", code: "unauthorized" });
      const agent = agentById(decodeURIComponent(sseMatch[1]!));
      if (!agent) return send(404, { error: "Unknown agent", code: "not_found" });
      const after = Number(parsedSse.searchParams.get("after") ?? req.headers["last-event-id"] ?? 0);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(": connected\n\n");
      const writeEv = (ev: { id: number; data: Record<string, unknown> }) => {
        const v2Ev = v2EventOf(agent, ev);
        if (v2Ev && !res.writableEnded) res.write(`data: ${JSON.stringify(v2Ev)}\n\n`);
      };
      for (const ev of agent.events) if (ev.id > after) writeEv(ev);
      let set = sseWatchers.get(agent.id);
      if (!set) sseWatchers.set(agent.id, set = new Set());
      set.add(writeEv);
      const cleanup = () => { set!.delete(writeEv); };
      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }
    try {
      const answer = await route(req, raw, body);
      const later = answerDelayOf(req.method!, req.url!.split("?")[0], body);
      if (later > 0) await new Promise(resolve => setTimeout(resolve, later));
      if (Array.isArray(answer)) return send(...answer);
      res.writeHead(answer.partial ? 206 : 200, { "content-type": answer.contentType ?? "text/plain", "x-file-version": String(answer.version) });
      res.end(answer.content);
    } catch (error) {
      // camelRun's error body: { error: <message>, code }.
      if (error instanceof Refused) return send(error.status, { error: error.message, code: error.code });
      send(500, { error: (error as Error).message, code: "runtime_error" });
    }
  });
  if (options.listen !== false) await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = options.listen === false ? "https://camelrun.test" : `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Fetch-only tests exercise the same routes and accounting without opening a socket.
  const localFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init), address = new URL(request.url);
    const raw = Buffer.from(await request.arrayBuffer());
    const body = raw.length && request.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(raw.toString()) : null;
    const req = { method: request.method, url: address.pathname + address.search, headers: Object.fromEntries(request.headers) } as IncomingMessage;
    calls.push({ method: req.method!, path: req.url!, headers: req.headers, body, text: raw.toString() });
    try {
      const answer = await route(req, raw, body);
      if (Array.isArray(answer)) return Response.json(answer[1], { status: answer[0] });
      return new Response(new Uint8Array(answer.content), { status: answer.partial ? 206 : 200, headers: { "content-type": answer.contentType ?? "text/plain", "x-file-version": String(answer.version) } });
    } catch (error) {
      if (error instanceof Refused) return Response.json({ error: error.message, code: error.code }, { status: error.status });
      throw error;
    }
  };
  // Signs identity tokens for tool calls; its keys are served at /.well-known/ (and /v2/.well-known/) through `fetch`.
  const signer = await testRuntime({ url: `${url}/v2` });
  const fetchVia = ((input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    if (u.pathname.endsWith("/.well-known/jwks.json") || u.pathname.startsWith("/.well-known/")) {
      return signer.fetch(new URL("/v2/.well-known/jwks.json", url) as never, init);
    }
    return (options.listen === false ? localFetch : fetch)(input, init);
  }) as typeof fetch;
  const headersOf = (headers: Headers) => Object.fromEntries([...headers]);
  /** A tool server whose every request and answer is recorded: what camelRun sends tools, and what it hands the model. */
  const recorded = (handler: (request: Request) => Promise<Response>) => async (request: Request) => {
    const sent = await request.clone().text();
    const response = await handler(request);
    toolCalls.push({ request: sent, headers: { ...headersOf(request.headers), ...headersOf(response.headers) }, response: await response.clone().text() });
    return response;
  };
  type SignerIdentity = Parameters<typeof signer.token>[0];
  const withTenant = <T extends SignerIdentity | null | undefined>(identity: T): T =>
    (identity && !("tenant" in identity) ? { tenant: TENANT, ...identity } : identity) as T;
  const runtime: typeof signer = {
    ...signer,
    token: (identity, audience, opts) => signer.token(withTenant(identity), audience, opts),
    callTool: (handler, serverUrl, name, args, identity) => signer.callTool(recorded(handler), serverUrl, name, args, withTenant(identity)),
    // A request made here is recorded as it is made; send it through `recorded` to record its answer too.
    request: async (serverUrl, message, identity) => {
      const request = await signer.request(serverUrl, message, withTenant(identity));
      toolCalls.push({ request: await request.clone().text(), headers: headersOf(request.headers), response: "" });
      return request;
    },
  };

  return {
    url, apiKey, calls, unknownEndUsers, toolCalls, definitions, agents, volumes, repos, runtime, runs, voiceSessions, images, decisions, settings, model, credits, endUser,
    v2Tenant: { tenantId: TENANT, apiKey, url: `${url}/v2` },
    v2DraftsConfig: { apiKey, url: `${url}/v2`, fetch: fetchVia },
    /** Charge `micro` (raw cost) to a person's bucket, as a model call would (on the day of `at`, now by default): its allowance first, then their balance at the markup. */
    charge: (subject: string, bucket: string, micro: number, at?: number, call = "test", agent?: string) => charge(subject, bucket, micro, call, at, agent),
    /** Refuse the next request of `method` to a path matching `path` with `status`. */
    fail: (method: string, path: RegExp, status = 500, code?: string) => { faults.push({ method, path, status, ...(code ? { code } : {}) }); },
    /** Refuse every request of `method` to a path matching `path` with `status` until `heal` (camelRun down). */
    down: (method: string, path: RegExp, status = 503) => { for (let attempt = 0; attempt < 100; attempt++) faults.push({ method, path, status }); },
    /** Refuse nothing any more. */
    heal: () => { faults.length = 0; },
    /** A snapshot of `files` (path in the bot to content) on a volume, as a save of them would make: its id. */
    snapshot: (volumeId: string, files: Record<string, string>, name = "saved:test") => {
      const volume = volumes.get(volumeId)!;
      const snapshot = `snap_${randomBytes(4).toString("hex")}`;
      volume.snapshots.set(snapshot, { name, seq: volume.seq, createdAt: Date.now(), files: new Map(Object.entries(files).map(([path, content]) => [`/${path}`, { content: Buffer.from(content), version: volume.seq }])) });
      return snapshot;
    },
    /** Write a file (text or binary Buffer) directly into an in-memory CamelFS repo, advancing its head commit. */
    writeRepoFile(repoId: string, filePath: string, content: string | Buffer) {
      const repo = repos.get(repoId);
      if (!repo) throw new Error(`fake camelRun has no repo ${repoId}`);
      const clean = filePath.replace(/^\/+/, "");
      const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
      const utf8 = rawBuf.toString("utf8");
      const binary = Buffer.isBuffer(content) && !Buffer.from(utf8, "utf8").equals(rawBuf);
      const next = new Map(repo.commits.get(repo.head)!);
      next.set(clean, { content: utf8, binary, base64: binary ? rawBuf.toString("base64") : null });
      repo.seq++;
      const nextCommit = repoCommitHash(repoId, repo.seq, next);
      repo.commits.set(nextCommit, next);
      repo.refs.set(repo.defaultRef, nextCommit);
      repo.head = nextCommit;
      return nextCommit;
    },
    /** Create (if needed) an in-memory CamelFS repo and commit an exact tree of files, returning its commit sha. */
    commitRepo(repoId: string, files: Record<string, string>) {
      let repo = repos.get(repoId);
      if (!repo) {
        const initFiles = new Map<string, { content: string; binary: boolean; base64: string | null }>();
        const head = repoCommitHash(repoId, 0, initFiles);
        repo = { repoId, name: repoId, lineage: `lin_${++repoCounter}`, defaultRef: "refs/heads/main", commits: new Map([[head, initFiles]]), refs: new Map([["refs/heads/main", head]]), head, seq: 0 };
        repos.set(repoId, repo);
      }
      const next = new Map<string, { content: string; binary: boolean; base64: string | null }>();
      for (const [p, content] of Object.entries(files)) next.set(p.replace(/^\/+/, ""), { content, binary: false, base64: null });
      repo.seq++;
      const nextCommit = repoCommitHash(repoId, repo.seq, next);
      repo.commits.set(nextCommit, next);
      repo.refs.set(repo.defaultRef, nextCommit);
      repo.head = nextCommit;
      return nextCommit;
    },
    /** The fetch camel-bots is given: camelRun's API here, its signing keys from `runtime`. */
    fetch: fetchVia,
    /** A tool server's handler, recording what goes through it as `runtime.callTool` does. */
    recorded,
    /** An agent by its id or the key it was made with (for tests; camelRun's own routes take ids). */
    agent: (ref: string) => agents.get(ref) ?? agentById(ref),
    /**
     * An agent's own workspace: `put` a file at a path in it (`/tool-outputs/generate_image/c1/x.png`: the agent sees
     * it under /workspace), and the signed link a `file_presented` event gives for it.
     */
    workspace(agentId: string) {
      const id = workspaceOf(agentId);
      const volume = workspaces.get(id);
      if (!volume) throw new Error(`fake camelRun has no workspace for ${agentId}`);
      const agent = agentById(agentId);
      return {
        id, volume,
        put: (path: string, content: Buffer) => {
          volume.files.set(path, { content, version: ++volume.seq });
          const repoId = (agent as any)?.repoId as string | undefined;
          if (repoId && repos.has(repoId)) this.writeRepoFile(repoId, path, content);
        },
        link: (path: string) => `${url}/signed/${id}${path.split("/").map(encodeURIComponent).join("/")}`,
      };
    },
    /**
     * What a tool's `requireUrl` or `ask`, or ask_user, leaves waiting: a pending input on the agent, as camelRun
     * records it. It is for the person whose latest message started the turn (its actor, or sender), unless
     * `audience` says otherwise; an agent with nobody to ask (no humanInput, no ask_user) can't ask at all.
     */
    ask(agentId: string, input: Pick<FakeInput, "kind" | "message" | "detail"> & { audience?: string[]; toolCallId?: string; requestId?: string; expiresInSeconds?: number }): FakeInput {
      const agent = agentById(agentId);
      if (!agent) throw new Error(`fake camelRun has no agent ${agentId}`);
      if (!asks(agent)) throw new Error(`Agent ${agentId} has nobody to ask: its definition sets neither humanInput nor the ask_user builtin`);
      const turn = agent.prompts.at(-1);
      const actor = turn?.actor ?? turn?.from?.id;
      const audience = input.audience ?? (actor ? [actor] : undefined);
      const now = Date.now();
      const asked: FakeInput = {
        id: `in_${randomBytes(8).toString("hex")}`, agent: agent.id, tenant: TENANT,
        requestId: input.requestId ?? turn?.requestId ?? `req_${randomBytes(4).toString("hex")}`,
        toolCallId: input.toolCallId ?? `call_${randomBytes(4).toString("hex")}`,
        kind: input.kind, message: input.message, detail: input.detail,
        responders: audience?.length ? { audience } : {},
        state: "pending", createdAt: now, expiresAt: now + (input.expiresInSeconds ?? 7 * 86_400) * 1000,
      };
      agent.inputs.push(asked);
      return asked;
    },
    /** Publish one of a run's events on its agent's stream (as `{ type: "event", requestId, event }`). */
    emit(agentId: string, requestId: string, event: Record<string, unknown>) { publish(agentById(agentId)!, { type: "event", requestId, event }); },
    /** Stream text as one assistant message of a run: start, deltas, end. */
    async say(agentId: string, requestId: string, text: string, chunks = 3) {
      const agent = agentById(agentId)!;
      const rec = agent.requests.get(requestId) as (FakeRequest & { text?: string }) | undefined;
      const emit = (event: Record<string, unknown>) => publish(agent, { type: "event", requestId, event });
      emit({ type: "message_start", message: { role: "assistant", content: [] } });
      const size = Math.max(1, Math.ceil(text.length / chunks));
      let acc = "";
      for (let at = 0; at < text.length; at += size) {
        const piece = text.slice(at, at + size);
        acc += piece;
        if (rec) rec.text = acc;
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: piece } });
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
    },
    /** A tool call of a run, start and end, as its events show it. */
    tool(agentId: string, requestId: string, name: string, args: Record<string, unknown>, isError = false) {
      const agent = agentById(agentId)!;
      const call = `call_${randomBytes(4).toString("hex")}`;
      publish(agent, { type: "event", requestId, event: { type: "tool_execution_start", toolCallId: call, toolName: `bot__${name}`, args } });
      publish(agent, { type: "event", requestId, event: { type: "tool_execution_end", toolCallId: call, toolName: `bot__${name}`, result: {}, isError } });
    },
    /** End a run: its record settles with `result` (or `error`, a failed run), and the stream says so. */
    end(agentId: string, requestId: string, result: Record<string, unknown> = {}, extra: Partial<FakeRequest> = {}) {
      const agent = agentById(agentId)!;
      const runId = agent.requests.get(requestId)?.runId;
      const record: FakeRequest = { id: requestId, ...(runId ? { runId } : {}), state: "completed", status: "completed", outcome: { result }, ...extra };
      agent.requests.set(requestId, record);
      publish(agent, { type: "response", id: requestId, status: record.status, outcome: record.outcome });
    },
    /** A run that asks the person (its tool's approval, ask_user): its inputs made and announced, and the run ended on them. */
    suspend(agentId: string, requestId: string, inputs: Array<Pick<FakeInput, "kind" | "message" | "detail">>): FakeInput[] {
      const agent = agentById(agentId)!;
      const made = inputs.map(input => this.ask(agentId, { ...input, requestId }));
      for (const input of made) publish(agent, { type: "event", requestId, event: { type: "input_required", input } });
      this.end(agentId, requestId, { stopped: "input_required" }, { status: "input_required", stopped: "input_required" });
      return made;
    },
    /** The run that resumes `request` once its inputs are answered (resumeId in camelRun). */
    resumeOf,
    /** Let each request take effect `delay(method, path, body)` milliseconds after it came (0: at once). */
    delay: (delay: (method: string, path: string, body: any) => number) => { delayOf = delay; },
    /** Answer each request `delay(method, path, body)` milliseconds after it took effect (0: at once). */
    delayAnswer: (delay: (method: string, path: string, body: any) => number) => { answerDelayOf = delay; },
    /** Hold the next request of `method` to a path matching `path` until `release()`, before it takes effect (`arrived`: once it came). */
    hold: (method: string, path: RegExp) => {
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const arrived = new Promise<void>(resolve => { holds.push({ method, path, arrived: resolve, released }); });
      return { arrived, release };
    },
    /**
     * Whether `text` reached camelRun: in any request camel-bots made to it (path, headers, body), or in any tool call's
     * request or answer through `runtime` (what the model would read).
     */
    saw: (text: string) =>
      calls.some(call => call.text.includes(text) || call.path.includes(text) || JSON.stringify(call.headers).includes(text)) ||
      toolCalls.some(call => call.request.includes(text) || call.response.includes(text) || JSON.stringify(call.headers).includes(text)),
    close: () => options.listen === false ? Promise.resolve() : new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}
