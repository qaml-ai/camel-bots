import { dailyAllowanceSql } from "./creator-sql.ts";
import type pg from "pg";
import { AgentError, Agents } from "@camelai/run";
import type { AiImage, AudioInput, BotHost, DecisionAnswer, DecisionRequest, DecisionResult, GeneratedImage, ImageRequest, Transcript } from "../types.ts";
import { HostError } from "../discord/index.ts";
import { EVENT_LIMITS } from "../runtime/run.ts";
import { opsEvent } from "../ops/events.ts";
import { BUILDER_BUCKET, botCreditNow, decideBucket, creditRefused, creditStopped, creditError, noteCreditRefusal, type Credit, type EndUserCredits } from "./credits.ts";
import { DATA_POLICY } from "./camelrun.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { BUILDER_V2_RUNTIME, sniffImageMime, type BuilderV2Tenant } from "./builder-v2.ts";

export type AiRequest = Parameters<BotHost["ai"]>[0];
export type AiCallOptions = NonNullable<Parameters<BotHost["ai"]>[1]>;
export type TranscribeOptions = Parameters<BotHost["transcribe"]>[1];

/**
 * Who pays for a call: a bot (its id), from its daily budget; or a bot's preview, from its owner's camel-builder budget
 * for the day, never the bot's; or a self-healing replay (src/ops/heal-replay.ts), from the team's: no end user's credit,
 * within what the attempt has `left` (src/ops/healer.ts). `spent` hears each cost.
 */
export type AiPayer = string | { bot: string; preview?: { owner: string }; heal?: { left(): number }; spent?(usd: number): void };

/** `ctx.ai`, `ctx.transcribe`, `ctx.images` and `ctx.decide` for a bot: what the dispatcher calls. */
export interface Ai {
  run(payer: AiPayer, request: AiRequest, options?: AiCallOptions): Promise<{ text: string; json?: unknown }>;
  transcribe(payer: AiPayer, audio: AudioInput, options?: TranscribeOptions): Promise<Transcript>;
  image(payer: AiPayer, request: ImageRequest, options?: { deadline?: number }): Promise<GeneratedImage>;
  decide(payer: AiPayer, request: DecisionRequest, options?: AiCallOptions): Promise<DecisionResult>;
}

/**
 * A payer's budget, which camelRun's end-user credits keep (src/app/credits.ts): whose and which bucket (`credit`), the
 * dashboard's record of a cost (`record`), and what to say once camelRun refuses or stops a call for it (`used`).
 */
interface Wallet {
  bot: string;
  /** None for a heal replay: the tenant pays, within the attempt's own cap. */
  credit: Credit | Record<string, never>;
  /** Check local end-user credits before running (throws 402 END_USER_CREDIT when exhausted). */
  admit(bucketOverride?: string): Promise<void>;
  /** Total cost, with the part paid by the separate decide allowance marked when requested. */
  record(usd: number, decide?: boolean, call?: string): Promise<void>;
  used: string;
  /** A bot camelRun refused for credit today, its owner's credit unchanged since (bot_credit_out): its calls are refused here. */
  out?: boolean;
  /** When the call began: a refusal marks the bot out only if its owner's credit hasn't changed since (noteCreditRefusal). */
  since?: number;
}

/**
 * When a day's budget starts again, from now, as people say it: "in 5 hours" (days are UTC days, but a time zone's
 * midnight isn't the person's, so it's said in hours from now).
 */
export function resetsIn(now = Date.now()): string {
  const midnight = new Date(now);
  midnight.setUTCHours(24, 0, 0, 0);
  const hours = Math.ceil((midnight.getTime() - now) / 3_600_000);
  return hours <= 1 ? "in about an hour" : `in ${hours} hours`;
}

/** camel-builder's own daily limit, used up by AI in previews: what it is, apart from the bots' AI budget, and when it starts again. */
export const previewBudgetUsed = (_usd: number, now = Date.now()) =>
  `camel-builder's own daily limit (separate from your bots' AI budget), which pays for AI in previews, is used up. It resets ${resetsIn(now)}.`;

/** What a heal replay's ctx.ai says once the attempt's own cap is spent (src/ops/healer.ts). */
export const HEAL_BUDGET_USED = "The self-healing attempt's AI budget is used";

/** One transcription, waited for past the event's end so its cost is still recorded (camelRun gives up at 5 minutes). */
const TRANSCRIBE_TIMEOUT_MS = 310_000;
const DICTATION_HINT = "What someone wants their Discord bot to do. Discord words: server, channel, role, slash command, moderator, ticket, embed, webhook.";

/**
 * The most one image costs on camelRun (gpt-image-2.5-flare at OpenAI's prices, docs/guides/images.md): the larger of
 * its sizes' output at the quality, each image given to edit (1,536 image tokens at most, $8 per million), and the
 * prompt's text ($5 per million tokens, at most a token a character).
 */
const IMAGE_USD = { low: 0.0059, medium: 0.0132, high: 0.0527 } as const;
const USD_PER_IMAGE_INPUT = 1_536 * 8e-6;
const USD_PER_PROMPT_CHARACTER = 5e-6;
export const imageEstimate = (request: ImageRequest) =>
  IMAGE_USD[request.quality ?? "medium"] + (request.images?.length ?? 0) * USD_PER_IMAGE_INPUT + request.prompt.length * USD_PER_PROMPT_CHARACTER;
/** One image request, waited for past the event's end so its cost is still recorded (camelRun gives the provider 3 minutes). */
const IMAGE_TIMEOUT_MS = 200_000;
/** The least time before its deadline an image is started in: one takes 10-40 s. */
const IMAGE_MIN_MS = 3_000;

/**
 * Images a model sees (`ctx.ai`'s, or an agent send's): 4 a call (as ctx.images takes), and camelRun's limits
 * (docs/guides/files.md): PNG, JPEG, GIF or WebP, 5 MiB each (and 8,000 px a side, which it checks), and bytes sent with
 * the run or message 4 MiB in all.
 */
const AI_IMAGES = Object.freeze({ images: 4, bytes: 5 * 1024 * 1024, inlineBytes: 4 * 1024 * 1024 });
const AI_IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/**
 * `ctx.ai`'s images (or, `call` "send", an agent send's) as camelRun's files (by URL, for it to fetch, or bytes), refused
 * first when over its limits. Each is named apart: Discord names every pasted image "image.png".
 */
export function aiFiles(images: AiImage[], call = "ctx.ai") {
  if (images.length > AI_IMAGES.images) throw new HostError(`${call} takes ${AI_IMAGES.images} images at most`);
  let inline = 0;
  const names = new Set<string>();
  return images.map((image, index) => {
    const at = `images[${index}]`;
    const extension = /\.(\w+)$/.exec(image.name?.toLowerCase() ?? "")?.[1];
    // None, or octet-stream (a preview's file from a camelRun volume may say so), is the name's.
    const given = image.contentType?.split(";")[0]!.trim().toLowerCase();
    const type = given && given !== "application/octet-stream" ? given : extension ? AI_IMAGE_TYPES[extension] : undefined;
    if (!type || !Object.values(AI_IMAGE_TYPES).includes(type)) throw new HostError(`${at} is ${type ?? "of no known type"}; the model sees PNG, JPEG, GIF or WebP images`);
    if ("data" in image) {
      // Bytes go with the run, 4 MiB in all: one over that is too large alone. Counted as camelRun counts them, from their
      // base64 (`floor(length * 3 / 4)`), whose padding puts 4 MiB exactly over.
      const bytes = Math.ceil(image.data.byteLength / 3) * 3;
      if (bytes > AI_IMAGES.inlineBytes) throw new HostError(`${at} is over 4 MiB, the most an image made or bytes may be: make it smaller, or pass a message's attachment`);
      if ((inline += bytes) > AI_IMAGES.inlineBytes) throw new HostError(`${call}'s files (images made or bytes) are 4 MiB in all at most: pass fewer, or a message's attachments`);
    } else if (image.size !== undefined && image.size > AI_IMAGES.bytes) throw new HostError(`${at} is over 5 MiB, the most an image the model sees may be`);
    let name = image.name;
    for (let n = 2; name !== undefined && names.has(name); n++) name = image.name!.replace(/(\.\w+)?$/, `-${n}$1`);
    if (name !== undefined) names.add(name);
    return { ...("data" in image ? { data: image.data } : { url: image.url }), ...(name !== undefined ? { name } : {}), contentType: type };
  });
}

const clock = (seconds: number) => { const s = Math.round(seconds); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/** Transcripts as a model reads them, ahead of the text they came with (as camelRun shows an agent attached audio). */
export function withTranscripts(text: string, heard: Array<{ audio: AudioInput; transcript: Transcript }>) {
  const blocks = heard.map(({ audio, transcript }) =>
    `[Audio${audio.name ? ` ${audio.name}` : ""} (${clock(transcript.seconds)}${transcript.language ? `, ${transcript.language}` : ""}), transcript:\n${transcript.text}\n]`);
  return [...blocks, ...(text.trim() ? [text] : [])].join("\n\n");
}

export interface AiOptions {
  /** camelRun's origin. */
  url: string;
  apiKey: string;
  db: pg.Pool;
  /** Each bot's camelRun spend per UTC day, but for an owner the team gave their own (botDailyUsd). */
  dailyUsd: number;
  /** Each person's camel-builder budget per UTC day, as previews' AI tells them it is used (BUILDER_LIMITS by default). */
  previewDailyUsd?: number;
  /** The model every run uses (BOT_MODEL), whatever the bot asks for; camelRun's default without it. */
  model?: string;
  /**
   * The model a run is tried on once more when `model` fails it for credit, rate or the provider's 5xx
   * (BOT_MODEL_FALLBACK): ctx.ai only, never agents. Without it a failed run fails the call.
   */
  fallbackModel?: string;
  /** How long a run may take (within an event's wall time): camelRun ends it then. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  /** The shared v2 tenant key. When enabled, all ctx.ai calls with non-empty input use POST /v2/runs/text. */
  nativeTextApiKey?: string;
  /** Shared CamelRun v2 tenant for native v2 decisions/media calls. */
  v2Tenant?: BuilderV2Tenant;
  /** Local Postgres end-user credits (when enabled, checked and debited in-process). */
  credits?: EndUserCredits;
  /** Counts ctx.ai's calls and failures for the watcher (ai_calls_failing). */
  stats?: AiCallStats;
}

/**
 * ctx.ai's calls on this node, counted for the watcher's ai_calls_failing (src/ops/watcher.ts): those that answered,
 * and those camelRun refused or failed, by kind and bot. Not counted: calls stopped for a budget used, a deadline the
 * handler left too short, or images camelRun would not take: the bot's, not ours. `flush` writes the counts so far as
 * one `ai_calls` ops event (a node writes one a minute while calls run).
 */
export class AiCallStats {
  private ok = 0;
  private failed = 0;
  private bots = new Set<string>();
  private kinds: Record<string, number> = {};
  /** The most bots one event names. */
  static readonly MAX_BOTS = 50;

  answered() { this.ok++; }
  failure(bot: string, kind: string) {
    this.failed++;
    if (this.bots.size < AiCallStats.MAX_BOTS) this.bots.add(bot);
    this.kinds[kind] = (this.kinds[kind] ?? 0) + 1;
  }

  /** The counts since the last flush, and zero again; null when there were none. */
  take(): { ok: number; failed: number; bots: string[]; kinds: Record<string, number> } | null {
    if (!this.ok && !this.failed) return null;
    const taken = { ok: this.ok, failed: this.failed, bots: [...this.bots], kinds: this.kinds };
    this.ok = 0;
    this.failed = 0;
    this.bots = new Set();
    this.kinds = {};
    return taken;
  }

  async flush(db: pg.Pool, node: string | null = null): Promise<void> {
    const taken = this.take();
    if (taken) await opsEvent(db, "ai_calls", null, taken, node);
  }
}

/** JSON mode: any object. */
const ANY_OBJECT = { type: "object", additionalProperties: true } as const;
const NATIVE_TEXT_MODEL = "azure/gpt-6.1-terra";
type NativeTextRun = {
  text: string;
  output?: unknown;
  error: { code: string; message: string } | null;
  usage: { costUsd: number };
};
type AiRun = Pick<Awaited<ReturnType<Agents["run"]>>, "text" | "output" | "usage" | "error"> | NativeTextRun;
/** What a bot is told when camelRun's own spending limit (the tenant's monthly cap), not its daily budget, stops a run. */
const SERVICE_LIMIT = "AI is unavailable right now: the AI service's spending limit has been reached";

/**
 * A provider/model id as camelRun names models (`azure/gpt-6-luna`), standing alone: not a URL's or a file's path, nor
 * a media type.
 */
const MODEL_ID = /(?<![\w.\/:@-])(?!(?:image|audio|video|text|application|multipart|font)\/)[a-z][a-z0-9-]*\/(?![\w.:-]*\.(?:[cm]?[jt]sx?|json|md|txt|csv|sql|html?|png|jpe?g|gif|webp|mp3|ogg|wav|pdf)\b)[\w.:-]*\w(?![\w\/]|\.\w)/gi;

/**
 * camelRun's words as a bot, its preview or camel-builder may read them: the bots' model (`model`, BOT_MODEL) and any
 * provider/model id said as "the model". Which model bots run on is ours; the real message is logged.
 */
export function maskModel(message: string, model?: string) {
  return (model ? message.replaceAll(model, "the model") : message).replace(MODEL_ID, "the model");
}

/** Failures a run on another model may get past: credit (402), rate (429) and the provider's 5xx, as camelRun words a run's (errorClass). */
const RETRYABLE_RUN_ERROR = /\b(402|429|5\d\d)\b|credit|insufficient|quota|payment|rate.?limit|too many requests|overloaded|internal server error|bad gateway|service unavailable/i;
const retryableStatus = (status: number | undefined) => status === 402 || status === 429 || (status !== undefined && status >= 500 && status < 600);

/** What a bot is told when ctx.ai gave up at its deadline (the event's time, less room for the handler to answer). */
export const AI_TOO_SLOW = `The AI didn't answer in time: ctx.ai stops ${EVENT_LIMITS.aiRoomMs / 1000} s before the event's time limit, so the handler can still answer. ` +
  "Catch this and reply (\"try again\"), or start an agent turn (ctx.agent) for long work";
/** What a bot is told when ctx.images.generate gave up at its deadline, as ctx.ai's. */
export const IMAGE_TOO_SLOW = `The image wasn't made in time: ctx.images.generate stops ${EVENT_LIMITS.aiRoomMs / 1000} s before the event's time limit, so the handler can still answer. ` +
  "Catch this and reply (\"try again\"), or make it in an agent turn (ctx.agent), which has longer";
/** The least time a fallback run is tried in. */
const FALLBACK_MIN_MS = 3_000;

/** What a bot is told when ctx.decide gave up at its deadline, as ctx.ai's. */
export const DECIDE_TOO_SLOW = `The decision didn't come in time: ctx.decide stops ${EVENT_LIMITS.aiRoomMs / 1000} s before the event's time limit, so the handler can still answer. ` +
  "Catch this and reply, or decide about fewer states at once";
/**
 * The longest one ctx.decide waits for camelRun (within the event's deadline): its decision model answers in well under a
 * second, a batch of 100 in a few, and camelRun gives a request 60 s with its retries, more than an event has.
 */
export const DECIDE_TIMEOUT_MS = 15_000;
/**
 * A decision's answers as a preview's log lines (one per state, 20 states at most): each question's probability, so
 * the builder tunes a bot's thresholds from a preview. `ctx.decide: toxic 0.97, spam 0.02, topic billing (0.90), urgency 1.4/3`.
 */
export function decisionLines(result: DecisionResult): string[] {
  const shown = (answers: Record<string, DecisionAnswer>) => Object.entries(answers).map(([id, answer]) =>
    answer.type === "noul" ? `${id} ${answer.noul.toFixed(2)}`
    : answer.type === "choice" ? `${id} ${answer.choice} (${answer.confidence.toFixed(2)})`
    : `${id} ${answer.score.toFixed(1)}/${answer.probabilities.length - 1}`).join(", ");
  if ("answers" in result) return [`ctx.decide: ${shown(result.answers)}`];
  const lines = result.results.slice(0, 20).map((item, index) => `ctx.decide items[${index}]: ${"answers" in item ? shown(item.answers) : `error: ${item.error.message}`}`);
  return result.results.length > 20 ? [...lines, `ctx.decide: ${result.results.length - 20} more items`] : lines;
}

/** What a bot is told when camelRun's decisions are off or its provider's alpha API is unavailable. */
export const DECIDE_UNAVAILABLE = "ctx.decide is not available right now: try again later, or fall back to ctx.ai";

/**
 * The JSON object a model wrote as its answer's text rather than as its output (a JSON-mode run camelRun failed with
 * output_missing): alone, or in a ``` fence, or between its first { and last }. Null when there is none.
 */
export function jsonInText(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(trimmed)?.[1];
  const start = trimmed.indexOf("{"), end = trimmed.lastIndexOf("}");
  for (const candidate of [trimmed, fenced, start >= 0 && end > start ? trimmed.slice(start, end + 1) : undefined]) {
    if (!candidate) continue;
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {}
  }
  return null;
}

/** What we told once per process: a bot's `model` ignored, by bot and place (ctx.ai, or a manifest agent). */
const ignoredModels = new Set<string>();
/** Log `ai_model_ignored` the first time this process sees `bot` name a model at `place`. The bot is never told. */
export function modelIgnored(bot: string, place: string) {
  const key = `${bot}\u0000${place}`;
  if (ignoredModels.has(key)) return;
  if (ignoredModels.size >= 10_000) ignoredModels.clear();
  ignoredModels.add(key);
  console.log(JSON.stringify({ type: "ai_model_ignored", bot, place }));
}

/** How long camelRun keeps a ctx.ai run once it ends: its minimum. */
export const AI_RUN_RETENTION_S = 60;

/**
 * `ctx.ai`: a stateless camelRun run (`agents.run`: no agent, nothing carried over, no js_exec), billed to the node's
 * key, naming its end user and bucket: camelRun's end-user credits hold the bot's day, and refuse or stop it at the line.
 */
/** A call of a bot marked out of credit, never sent to camelRun (CamelRunAi.decision). */
const OUT_OF_CREDIT = new Error("out of credit");

export class CamelRunAi implements Ai {
  private readonly options: AiOptions;
  private readonly agents: Agents;
  /** Refused decide allowances, bounded per process and forgotten at the next UTC day. */
  private decideDay = "";
  private readonly decideSpent = new Set<string>();
  constructor(options: AiOptions) {
    this.options = options;
    this.agents = new Agents({ apiKey: options.apiKey, url: options.url, ...(options.fetch ? { fetch: options.fetch } : {}) });
  }

  /** The budget a payer's calls come out of, the bot's or (a preview's) its owner's camel-builder's. */
  private async wallet(payer: AiPayer): Promise<Wallet> {
    const { db, dailyUsd, credits } = this.options;
    const { bot, preview, heal, spent } = typeof payer === "string" ? { bot: payer, preview: undefined, heal: undefined, spent: undefined } : payer;
    const admitCredit = async (credit: Credit, bucketOverride?: string) => {
      if (!credits?.isLocal) return;
      const refused = await credits.refusal(credit.subject, bucketOverride ?? credit.bucket);
      if (refused) throw creditError(refused);
    };
    const debitCredit = async (credit: Credit, usd: number, decide: boolean, call: string) => {
      if (!credits?.isLocal || !(usd > 0)) return;
      await credits.debit(credit.subject, decide ? decideBucket(bot) : credit.bucket, usd, undefined, { call }).catch(error => {
        console.error(JSON.stringify({ type: "local_credit_debit_failed", bot, call, error: (error as Error).message }));
      });
    };
    if (heal) {
      if (!(heal.left() > 0)) throw new HostError(HEAL_BUDGET_USED);
      return { bot, credit: {}, admit: async () => {}, record: async usd => { if (usd > 0) spent?.(usd); }, used: HEAL_BUDGET_USED };
    }
    if (preview) {
      // A preview with nobody to pay for it (no owner).
      if (!preview.owner) throw new HostError("AI is not available in previews here");
      const credit: Credit = { subject: preview.owner, bucket: BUILDER_BUCKET };
      return {
        bot,
        credit,
        admit: bucketOverride => admitCredit(credit, bucketOverride),
        record: async (usd, decide = false, call = "response") => {
          if (!(usd > 0)) return;
          spent?.(usd);
          await db.query(`
            insert into builder_preview_spend (owner, day, usd) values ($1, (now() at time zone 'utc')::date, $2)
            on conflict (owner, day) do update set usd = builder_preview_spend.usd + excluded.usd`, [preview.owner, usd]);
          await debitCredit(credit, usd, decide, call);
        },
        used: previewBudgetUsed(this.options.previewDailyUsd ?? dailyUsd),
      };
    }
    const [{ credit, out, since }, daily] = await Promise.all([botCreditNow(db, bot), botDailyUsd(db, bot, dailyUsd)]);
    return {
      bot,
      credit,
      out,
      since,
      admit: bucketOverride => admitCredit(credit, bucketOverride),
      record: async (usd, decide = false, call = "response") => {
        if (!(usd > 0)) return;
        spent?.(usd);
        await db.query(`
          insert into bot_ai_spend (bot, day, usd, decide_usd) values ($1, (now() at time zone 'utc')::date, $2, $3)
          on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd,
            decide_usd = bot_ai_spend.decide_usd + excluded.decide_usd`, [bot, usd, decide ? usd : 0]);
        await debitCredit(credit, usd, decide, call);
      },
      used: "This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.",
    };
  }

  /** A bot marked out of credit today (wallet.out): refused here, as camelRun would refuse it, without asking it. */
  private outOfCredit(wallet: Wallet): void {
    if (!wallet.out) return;
    limitHit("ai_budget", wallet.bot, null);
    throw new HostError(wallet.used, "day");
  }

  /** camelRun refused a bot's call for credit: the bot may be out for the day (noteCreditRefusal). */
  private async creditRefusal(wallet: Wallet, error: unknown): Promise<void> {
    if (wallet.since !== undefined) await noteCreditRefusal(this.options.db, wallet.bot, wallet.since, error);
  }

  /** `ctx.transcribe`: camelRun's transcription (v2 `/v2/transcriptions`, or legacy v1 when v2Tenant is absent), its cost on the bot's day. */
  async transcribe(payer: AiPayer, audio: AudioInput, options: TranscribeOptions = {}): Promise<Transcript> {
    const wallet = await this.wallet(payer);
    const { bot } = wallet;
    this.outOfCredit(wallet);
    let result: { text: string; language?: string | null; durationSeconds: number; costUsd?: number };
    try {
      await wallet.admit();
      if (this.options.v2Tenant) {
        result = await this.v2Transcribe(audio, {
          ...(options.language ? { language: options.language } : {}),
          ...(options.prompt ? { prompt: options.prompt } : {}),
          signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
        });
      } else {
        result = await this.agents.transcriptions.create({
          ...(audio.data ? { file: audio.data } : { url: audio.url }), context: { bot }, ...wallet.credit, signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
          ...(options.language ? { language: options.language } : {}), ...(options.prompt ? { prompt: options.prompt } : {}),
        });
      }
    } catch (error) {
      const { status, code } = error as { status?: number; code?: string };
      console.error(JSON.stringify({ type: "transcribe_failed", bot, status, code, error: (error as Error).message }));
      if (creditRefused(error)) {
        await this.creditRefusal(wallet, error);
        limitHit("ai_budget", bot, null);
        throw new HostError(wallet.used, "day");
      }
      if (status === 402) throw new HostError(SERVICE_LIMIT);
      if (status === 429) throw new HostError("The AI service is busy; try again in a moment");
      // camelRun's own words for audio it won't take: too large or long, a format it can't read, a URL it can't fetch.
      if (status === 400 || status === 413 || status === 415) throw new HostError(`The audio could not be transcribed: ${(error as Error).message}`);
      throw new HostError("The transcription failed; try again");
    }
    await wallet.record(Number(result.costUsd ?? 0), false, "transcription");
    return { text: result.text, language: result.language ?? null, seconds: result.durationSeconds };
  }

  /**
   * The web app's dictation (POST /api/dictation): the platform's to pay, so no end user and no budget. camelRun keeps
   * neither the audio nor the transcript. The hint is the words of Discord that speech alone leaves open ("role", "roll").
   */
  async dictate(audio: Uint8Array, signal: AbortSignal): Promise<{ text: string; seconds: number }> {
    const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)]);
    if (this.options.v2Tenant) {
      const { text, durationSeconds } = await this.v2Transcribe(
        { data: audio, name: "dictation.wav", contentType: "audio/wav" },
        { prompt: DICTATION_HINT, signal: combinedSignal },
      );
      return { text, seconds: durationSeconds };
    }
    const { text, durationSeconds } = await this.agents.transcriptions.create({
      file: audio, prompt: DICTATION_HINT, context: { dictation: true }, signal: combinedSignal,
    });
    return { text, seconds: durationSeconds };
  }

  private async v2Transcribe(
    audio: AudioInput,
    options: { language?: string; prompt?: string; signal: AbortSignal },
  ): Promise<{ text: string; language: string | null; durationSeconds: number; costUsd: number }> {
    const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
    const doFetch = this.options.fetch ?? globalThis.fetch;
    let bytes: Uint8Array;
    let contentType = audio.contentType?.split(";")[0]?.trim() || "";
    let filename = audio.name?.trim() || "";
    if (audio.data) {
      if (audio.data.byteLength > MAX_AUDIO_BYTES) throw new AgentError("Audio file is over 25 MiB", 413);
      bytes = audio.data;
    } else if (audio.url) {
      const fetched = await doFetch(audio.url, {
        redirect: "error",
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]),
      });
      if (!fetched.ok) throw new AgentError(`Could not fetch audio URL (HTTP ${fetched.status})`, 400);
      bytes = await readBoundedBytesWithStatus(fetched, MAX_AUDIO_BYTES, "Audio file is over 25 MiB", 413);
      if (!contentType) contentType = fetched.headers.get("content-type")?.split(";")[0]?.trim() || "";
      if (!filename) {
        try { filename = decodeURIComponent(new URL(audio.url).pathname.split("/").pop() ?? ""); } catch {}
      }
    } else {
      throw new AgentError("Audio requires bytes or a URL", 400);
    }
    if (!filename) {
      filename = contentType.includes("wav") ? "audio.wav"
        : contentType.includes("mpeg") || contentType.includes("mp3") ? "audio.mp3"
        : contentType.includes("webm") ? "audio.webm"
        : "audio.ogg";
    }
    const form = new FormData();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append("file", new Blob([copy], { type: contentType || "application/octet-stream" }), filename);
    if (options.language) form.append("language", options.language);
    if (options.prompt) form.append("prompt", options.prompt);
    const response = await doFetch(`${BUILDER_V2_RUNTIME}/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.options.v2Tenant!.apiKey}` },
      body: form,
      signal: options.signal,
      redirect: "error",
    });
    const body = await response.json().catch(() => null) as {
      text?: string; language?: string | null; durationSeconds?: number; costUsd?: number;
      error?: { code?: string; message?: string } | string; code?: string;
    } | null;
    if (!response.ok || typeof body?.text !== "string") {
      const errObj = body?.error && typeof body.error === "object" ? body.error : null;
      const message = typeof errObj?.message === "string" ? errObj.message
        : typeof body?.error === "string" ? body.error
        : `HTTP ${response.status}`;
      const code = typeof errObj?.code === "string" ? errObj.code
        : typeof body?.code === "string" ? body.code : undefined;
      throw Object.assign(new AgentError(message, response.status), code ? { code } : {});
    }
    return {
      text: body.text,
      language: body.language ?? null,
      durationSeconds: Number(body.durationSeconds ?? 0),
      costUsd: Number(body.costUsd ?? 0),
    };
  }

  /**
   * `ctx.images.generate`: camelRun's `images.generate` (or `images.edit`, with images given), one image as base64, its
   * cost on the bot's day. At `deadline` the bot is told it was too slow (IMAGE_TOO_SLOW), so its handler can still
   * answer, while the request goes on to its end (IMAGE_TIMEOUT_MS) and its cost is recorded.
   */
  async image(payer: AiPayer, request: ImageRequest, { deadline }: { deadline?: number } = {}): Promise<GeneratedImage> {
    if (deadline !== undefined && deadline - Date.now() < IMAGE_MIN_MS) throw new HostError(IMAGE_TOO_SLOW);
    const made = this.makeImage(payer, request);
    if (deadline === undefined) return made;
    made.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HostError(IMAGE_TOO_SLOW)), deadline - Date.now()); });
    try {
      return await Promise.race([made, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async makeImage(payer: AiPayer, request: ImageRequest): Promise<GeneratedImage> {
    const wallet = await this.wallet(payer);
    const { bot } = wallet;
    this.outOfCredit(wallet);
    const options = {
      context: { bot }, ...wallet.credit, signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
      ...(request.size ? { size: request.size } : {}), ...(request.quality ? { quality: request.quality } : {}),
    };
    let result: { images: Array<{ data?: string; contentType?: string; width?: number; height?: number }>; costUsd?: number };
    let v2Bytes: Uint8Array | null = null;
    let v2ContentType = "image/png";
    try {
      await wallet.admit();
      if (this.options.v2Tenant) {
        const doFetch = this.options.fetch ?? globalThis.fetch;
        const v2Images: Array<{ data: string; mediaType?: string }> = [];
        if (request.images?.length) {
          const MAX_EDIT_IMAGE_BYTES = 25 * 1024 * 1024;
          for (const image of request.images) {
            if ("data" in image) {
              if (image.data.byteLength > MAX_EDIT_IMAGE_BYTES) throw new AgentError("Image to edit is over 25 MiB", 413);
              v2Images.push({
                data: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString("base64"),
                ...(image.contentType ? { mediaType: image.contentType } : {}),
              });
            } else {
              const fetched = await doFetch(image.url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
              if (!fetched.ok) throw new AgentError(`Could not fetch image URL (HTTP ${fetched.status})`, 400);
              const bytes = await readBoundedBytesWithStatus(fetched, MAX_EDIT_IMAGE_BYTES, "Image to edit is over 25 MiB", 413);
              const mediaType = fetched.headers.get("content-type")?.split(";")[0]?.trim() || undefined;
              v2Images.push({ data: bytes.toString("base64"), ...(mediaType ? { mediaType } : {}) });
            }
          }
        }
        const genRes = await doFetch(`${BUILDER_V2_RUNTIME}/images`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.options.v2Tenant.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: request.prompt,
            ...(request.size ? { size: request.size } : {}),
            ...(request.quality ? { quality: request.quality } : {}),
            ...(v2Images.length ? { images: v2Images } : {}),
          }),
          signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
        });
        const genJson = await genRes.json().catch(() => null) as { id?: string; contentType?: string; costUsd?: number; error?: { code?: string; message?: string } | string; code?: string } | null;
        if (!genRes.ok || !genJson?.id) {
          const errObj = genJson?.error && typeof genJson.error === "object" ? genJson.error : null;
          const msg = typeof errObj?.message === "string" ? errObj.message
            : typeof genJson?.error === "string" ? genJson.error
            : `HTTP ${genRes.status}`;
          const code = typeof errObj?.code === "string" ? errObj.code
            : typeof genJson?.code === "string" ? genJson.code : undefined;
          throw Object.assign(new AgentError(msg, genRes.status), code ? { code } : {});
        }
        const imgRes = await doFetch(`${BUILDER_V2_RUNTIME}/images/${encodeURIComponent(genJson.id)}`, {
          headers: { Authorization: `Bearer ${this.options.v2Tenant.apiKey}` },
          signal: AbortSignal.timeout(30_000),
        });
        if (!imgRes.ok) throw new AgentError(`Image download HTTP ${imgRes.status}`, imgRes.status);
        v2Bytes = new Uint8Array(await imgRes.arrayBuffer());
        v2ContentType = imgRes.headers.get("content-type") || genJson.contentType || "image/png";
        result = { images: [{ data: Buffer.from(v2Bytes).toString("base64"), contentType: v2ContentType }], costUsd: genJson.costUsd };
      } else {
        result = request.images?.length
          ? await this.agents.images.edit(request.prompt, request.images.map(image => "url" in image ? { url: image.url } : image.data), options)
          : await this.agents.images.generate(request.prompt, options);
      }
    } catch (error) {
      const { status, code } = error as { status?: number; code?: string };
      const message = (error as Error).message;
      console.error(JSON.stringify({ type: "image_failed", bot, status, code, error: message }));
      // camelRun's words for a refusal name the categories, never the prompt.
      if (code === "IMAGE_REFUSED") throw new HostError(`The image was refused: ${message}`);
      if (creditRefused(error)) {
        await this.creditRefusal(wallet, error);
        limitHit("ai_budget", bot, null);
        throw new HostError(wallet.used, "day");
      }
      if (status === 402) throw new HostError(SERVICE_LIMIT);
      if (status === 429) throw new HostError("The AI service is busy; try again in a moment");
      if (code === "IMAGE_UNAVAILABLE") throw new HostError("Making images is not available right now");
      // camelRun's own words for a request it won't take: an image to edit too large, of a type it can't read, a URL it can't fetch.
      if (status === 400 || status === 413 || status === 415) throw new HostError(`The image could not be made: ${message}`);
      throw new HostError("Making the image failed; try again");
    }
    await wallet.record(Number(result.costUsd ?? 0), false, "image");
    const image = result.images[0];
    if (typeof image?.data !== "string") throw new HostError("Making the image failed; try again");
    return { data: new Uint8Array(Buffer.from(image.data, "base64")), contentType: image.contentType ?? "image/png", width: image.width ?? 0, height: image.height ?? 0 };
  }

  /**
   * `ctx.decide`: camelRun's decisions (`POST /v1/decisions`, its docs/guides/decisions.md), typed questions about one
   * state or a batch of up to 100, answered with probabilities by its decision model (TypeSafe's Jev, through
   * OpenRouter). A bot uses its decide allowance first, then its normal wallet; a preview uses camel-builder's.
   * What it cost goes on the bot's (or preview's) day; a heal replay's within what the
   * attempt has left (`maxUsd`). Counted with ctx.ai's calls for the watcher (AiCallStats).
   */
  async decide(payer: AiPayer, request: DecisionRequest, options: AiCallOptions = {}): Promise<DecisionResult> {
    const { stats } = this.options;
    const bot = typeof payer === "string" ? payer : payer.bot;
    let failure: string | undefined;
    try {
      const answer = await this.decision(payer, request, options, kind => { failure = kind; });
      stats?.answered();
      return answer;
    } catch (error) {
      if (failure) stats?.failure(bot, failure);
      throw error;
    }
  }

  private async decision(payer: AiPayer, request: DecisionRequest, options: AiCallOptions, failed: (kind: string) => void): Promise<DecisionResult> {
    // Reject empty/whitespace-only string state locally before calling CamelRun (avoids wasted HTTP 400 round-trips and noisy decide_failed logs).
    const items = "items" in request ? request.items : [request];
    for (const item of items) {
      if (typeof item.state === "string" && !item.state.trim()) {
        throw new HostError("ctx.decide: input must be a non-empty string");
      }
    }
    const remaining = () => options.deadline === undefined ? Infinity : options.deadline - Date.now();
    const wallet = await this.wallet(payer);
    const { bot } = wallet;
    if (remaining() < 500) throw new HostError(DECIDE_TOO_SLOW);
    const left = typeof payer === "object" && payer.heal ? payer.heal.left() : undefined;
    let answered: Record<string, any>;
    let decide = false;
    try {
      const day = new Date(Date.now()).toISOString().slice(0, 10);
      if (day !== this.decideDay) { this.decideDay = day; this.decideSpent.clear(); }
      const plainBot = typeof payer === "string" || (!payer.preview && !payer.heal);
      // The bot's own wallet, unless it is out of credit today: refused as camelRun would (below), without asking it.
      const ask = async (credit: Wallet["credit"]) => {
        if (credit === wallet.credit && wallet.out) throw OUT_OF_CREDIT;
        await wallet.admit("bucket" in credit ? credit.bucket : undefined);
        return this.decisions({ ...request, context: { bot }, ...credit, ...(left !== undefined ? { maxUsd: left } : {}) }, Math.min(DECIDE_TIMEOUT_MS, remaining()));
      };
      if (plainBot && wallet.credit.subject !== undefined && !this.decideSpent.has(bot)) {
        try {
          answered = await ask({ subject: wallet.credit.subject, bucket: decideBucket(bot) });
          decide = true;
        } catch (error) {
          if (!creditRefused(error)) throw error;
          // reserve refuses before inserting a hold: the wallet retry cannot double-charge this call.
          if (this.decideDay === day) {
            if (this.decideSpent.size >= 10_000) this.decideSpent.delete(this.decideSpent.values().next().value!);
            this.decideSpent.add(bot);
          }
          if (remaining() < 500) throw new HostError(DECIDE_TOO_SLOW);
          answered = await ask(wallet.credit);
        }
      } else answered = await ask(wallet.credit);
    } catch (error) {
      if (error === OUT_OF_CREDIT) this.outOfCredit(wallet);
      const { status, code } = error as AgentError;
      const message = (error as Error).message;
      console.error(JSON.stringify({ type: "decide_failed", bot, status, code, error: message }));
      if ((error as Error).name === "TimeoutError" || (error as Error).message === DECIDE_TOO_SLOW || remaining() <= 100) {
        failed("decide_timeout");
        throw new HostError(DECIDE_TOO_SLOW);
      }
      // The bot's (or the preview's camel-builder's) day, used: camelRun's end-user credit refused it.
      if (creditRefused(error)) {
        await this.creditRefusal(wallet, error);
        limitHit("ai_budget", bot, null);
        throw new HostError(wallet.used, "day");
      }
      // Past what a heal attempt has left (its maxUsd), or the tenant's monthly cap.
      if (status === 402 && left !== undefined) throw new HostError(HEAL_BUDGET_USED);
      if (status === 402) {
        failed("service");
        throw new HostError(SERVICE_LIMIT);
      }
      if (status === 429) {
        failed("decide_busy");
        throw new HostError("The AI service is busy; try again in a moment");
      }
      // camelRun's own words for a request it won't take (a question's type, criteria, ids; a state too large), or the
      // provider's refusal (without the state): the bot's to fix.
      if ((status === 400 && code !== "DECISIONS_UNAVAILABLE") || status === 413) throw new HostError(`ctx.decide's request was refused: ${maskModel(message)}`);
      failed(`decide_${status || "network"}`);
      if (code === "DECISIONS_UNAVAILABLE" || status === 404) throw new HostError(DECIDE_UNAVAILABLE);
      throw new HostError("The decision failed; try again");
    }
    await wallet.record(Number(answered.costUsd ?? 0), decide, "decision");
    if (!("items" in request)) return { answers: answered.answers ?? {} };
    const results: Array<Record<string, any>> = Array.isArray(answered.results) ? answered.results : [];
    return { results: results.map(result => result?.error ? { error: { message: maskModel(String(result.error.message ?? "The decision failed")) } } : { answers: result?.answers ?? {} }) };
  }

  /** `POST /v2/decisions` failing as the SDK's calls do (AgentError). */
  private async decisions(body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, any>> {
    const v2 = this.options.v2Tenant;
    const endpoint = v2 ? `${BUILDER_V2_RUNTIME}/decisions` : `${this.options.url.replace(/\/+$/, "").replace(/\/v2$/, "")}/v2/decisions`;
    const apiKey = v2 ? v2.apiKey : this.options.apiKey;
    const response = await (this.options.fetch ?? globalThis.fetch)(endpoint, {
      method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    });
    const value: Record<string, any> = await response.json().catch(() => ({}));
    if (response.ok) return value;
    const errObj = value.error && typeof value.error === "object" ? value.error : null;
    const fields = Object.fromEntries(["code", "reason", "bucket", "endUser"].filter(key => typeof (errObj?.[key] ?? value[key]) === "string").map(key => [key, errObj?.[key] ?? value[key]]));
    throw Object.assign(new AgentError(typeof (errObj?.message ?? value.error) === "string" ? (errObj?.message ?? value.error) : `HTTP ${response.status}`, response.status), fields);
  }

  private async nativeTextImages(
    files: ReturnType<typeof aiFiles>,
    remaining: () => number,
  ): Promise<Array<{ mediaType: string; data: string }> | undefined> {
    if (!files.length) return undefined;
    const fetcher = this.options.fetch ?? fetch;
    const images: Array<{ mediaType: string; data: string }> = [];
    for (const [index, file] of files.entries()) {
      if ("data" in file) {
        images.push({ mediaType: sniffImageMime(file.data, file.contentType), data: Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength).toString("base64") });
        continue;
      }
      const left = remaining();
      if (left < 1_000) throw new HostError(AI_TOO_SLOW);
      let bytes: Buffer;
      try {
        const response = await fetcher(file.url, { redirect: "error", signal: AbortSignal.timeout(Math.max(1, Math.min(15_000, left))) });
        if (!response.ok) throw new HostError(`The AI request was refused: images[${index}] returned HTTP ${response.status}`);
        bytes = await readBoundedBytes(response, AI_IMAGES.bytes, `images[${index}] is over 5 MiB, the most an image the model sees may be`);
      } catch (error) {
        if (error instanceof HostError) throw error;
        if ((error as Error).name === "TimeoutError" || remaining() <= 100) throw new HostError(AI_TOO_SLOW);
        throw new HostError(`The AI request was refused: could not fetch images[${index}]`);
      }
      images.push({ mediaType: sniffImageMime(bytes, file.contentType), data: bytes.toString("base64") });
    }
    return images;
  }

  private async nativeTextRun(
    apiKey: string,
    input: string,
    instructions: string | undefined,
    json: boolean,
    timeoutMs: number,
    images?: Array<{ mediaType: string; data: string }>,
    model?: string,
  ): Promise<NativeTextRun> {
    // The handoff transport never retries a Request with a body.
    const request = new Request(BUILDER_V2_RUNTIME + "/runs/text", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${apiKey}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        input, timeoutMs,
        ...(instructions ? { instructions } : {}),
        ...(json ? { outputSchema: ANY_OBJECT } : {}),
        ...(images?.length ? { images } : {}),
        ...(model ? { model } : {}),
      }),
    });
    const response = await (this.options.fetch ?? fetch)(request);
    if (response.status === 408) throw new DOMException("The model exceeded its deadline", "TimeoutError");
    if (!response.ok) {
      const errBody = await response.json().catch(() => null) as { error?: { message?: string } | string } | null;
      const errMsg = typeof errBody?.error === "string" ? errBody.error : errBody?.error?.message;
      throw new AgentError(errMsg || `The v2 AI request was refused (HTTP ${response.status})`, response.status);
    }
    const run = await response.json() as Partial<NativeTextRun> | null;
    if (!run || typeof run.text !== "string" || !run.usage || !Number.isFinite(run.usage.costUsd) || run.usage.costUsd < 0 ||
        (run.error !== null && (typeof run.error?.code !== "string" || typeof run.error.message !== "string")) ||
        (json && run.error === null && (!run.output || typeof run.output !== "object" || Array.isArray(run.output)))) {
      throw new AgentError("The v2 AI request returned an invalid result", 502);
    }
    return { text: run.text, output: run.output, error: run.error, usage: run.usage };
  }

  /**
   * `ctx.ai`. Its images go along as files, which its model sees (as the run's input tokens, within its spend limit);
   * they need words with them (camelRun takes an input of files alone only for audio, its transcript then the text).
   */
  async run(payer: AiPayer, request: AiRequest, options: AiCallOptions = {}): Promise<{ text: string; json?: unknown }> {
    const { stats } = this.options;
    if (!stats) return this.call(payer, request, options);
    const bot = typeof payer === "string" ? payer : payer.bot;
    let failure: string | undefined;
    try {
      const answer = await this.call(payer, request, options, kind => { failure = kind; });
      stats.answered();
      return answer;
    } catch (error) {
      // Only the failures `call` named count: a budget used or the bot's own request is no failure of the service.
      if (failure) stats.failure(bot, failure);
      throw error;
    }
  }

  /** ctx.ai's call; `failed` hears a failure of ours or camelRun's, by kind, before it is thrown (AiCallStats). */
  private async call(payer: AiPayer, request: AiRequest, options: AiCallOptions, failed: (kind: string) => void = () => undefined): Promise<{ text: string; json?: unknown }> {
    /** What is left before the call's deadline, in ms. */
    const remaining = () => options.deadline === undefined ? Infinity : options.deadline - Date.now();
    const files = aiFiles(request.images ?? []);
    // A conversation becomes one input: a stateless run takes one, and its model reads the turns in order.
    const asked = request.prompt ?? (request.messages ?? []).map(message => `${message.role === "user" ? "User" : "Assistant"}: ${message.content}`).join("\n\n");
    if (files.length && !asked.trim() && !request.audio?.length) throw new HostError("ctx.ai needs a prompt with its images, saying what to do with them (or messages or audio)");
    const wallet = await this.wallet(payer);
    const { bot } = wallet;
    this.outOfCredit(wallet);
    const heard = [];
    for (const audio of request.audio ?? []) heard.push({ audio, transcript: await this.transcribe(payer, audio) });
    const input = heard.length ? withTranscripts(asked, heard) : asked;
    if (remaining() < 1_000) throw new HostError(AI_TOO_SLOW);
    if (request.model) modelIgnored(bot, "ctx.ai");
    const { model, fallbackModel } = this.options;
    // Route all ctx.ai calls (live, preview, heal, images, audio, and fallback models) onto CamelRun v2 when configured.
    const nativeTextApiKey = input.trim() ? (this.options.nativeTextApiKey ?? this.options.v2Tenant?.apiKey) : undefined;
    const nativeImages = nativeTextApiKey ? await this.nativeTextImages(files, remaining) : undefined;
    if (remaining() < 1_000) throw new HostError(AI_TOO_SLOW);
    const timeoutS = Math.max(1, Math.floor(Math.min(this.options.timeoutMs ?? 25_000, remaining()) / 1000));
    let spent = 0;
    /** One run on `attemptModel`, its cost recorded; camelRun's refusal is returned, not thrown. */
    const attempt = async (attemptModel: string | undefined): Promise<{ run: AiRun } | { refused: Error & { status?: number } }> => {
      let run: AiRun;
      try {
        await wallet.admit();
        const nativeModel = attemptModel && attemptModel !== NATIVE_TEXT_MODEL ? attemptModel : undefined;
        run = nativeTextApiKey ? await this.nativeTextRun(
          nativeTextApiKey, input, request.system, request.json === true,
          Math.min(60_000, Math.max(1, Math.floor(Math.min(timeoutS * 1000, remaining())))),
          nativeImages, nativeModel,
        ) : await this.agents.run({
          input, ...(files.length ? { files } : {}), codeMode: false, runLimits: { maxSeconds: timeoutS },
          // Its answer is returned here and never read again: camelRun keeps the run (its input, messages and result)
          // the least it allows, a minute, not its default day (docs/operations/data-handling.md).
          retentionSeconds: AI_RUN_RETENTION_S,
          // Its OpenRouter hosts: none that may train on what the bot sends (DATA_POLICY).
          ...DATA_POLICY,
          // camelRun holds the bot's (or preview's) credit itself.
          ...wallet.credit,
          ...(request.system ? { instructions: request.system } : {}),
          // The bots' model, never the bot's own choice (request.model is ignored).
          ...(attemptModel ? { model: attemptModel } : {}),
          ...(request.json ? { output: ANY_OBJECT } : {}),
          throwOnError: false,
          // camelRun ends the run at maxSeconds; this bounds the wait for its answer, which is never past the deadline:
          // a model that hangs past maxSeconds (camelRun's limit doesn't cut a model's request short) is given up on in
          // time for the handler to answer.
          signal: AbortSignal.timeout(Math.max(1, Math.min((timeoutS + 10) * 1000, remaining()))),
        });
      } catch (error) {
        const refused = error as Error & { status?: number };
        console.error(JSON.stringify({ type: "ai_failed", bot, model: attemptModel ?? null, status: refused.status, error: refused.message }));
        return { refused };
      }
      const cost = Number(run.usage?.costUsd ?? 0) + Number(run.usage && "subagentCostUsd" in run.usage ? run.usage.subagentCostUsd ?? 0 : 0);
      spent += cost;
      await wallet.record(cost);
      return { run };
    };
    let result = await attempt(model);
    // A JSON-mode answer the model wrote as text, not as its output: its JSON is the output still.
    const recovered = (run: AiRun) => {
      const json = request.json && run.error?.code === "output_missing" ? jsonInText(run.text ?? "") : null;
      if (json) console.error(JSON.stringify({ type: "ai_output_from_text", bot }));
      return json;
    };
    if ("run" in result) {
      const json = recovered(result.run);
      if (json) return { text: result.run.text ?? "", json };
    }
    // The bots' model failed it for credit, rate or the provider's 5xx (or, in JSON mode, ended without its output):
    // once more on the fallback model, with what the failed run left of the time.
    // Never for the end user's credit: another model spends the same credit.
    const retryable = "refused" in result ? retryableStatus(result.refused.status) && !creditRefused(result.refused)
      : (result.run.error?.code === "model_error" && RETRYABLE_RUN_ERROR.test(result.run.error.message)) || (request.json === true && result.run.error?.code === "output_missing");
    if (fallbackModel && retryable && remaining() >= FALLBACK_MIN_MS) {
      const failure = "refused" in result ? { status: result.refused.status } : { code: result.run.error!.code, error: result.run.error!.message };
      console.error(JSON.stringify({ type: "ai_model_fallback", bot, ...failure, spent }));
      result = await attempt(fallbackModel);
      if ("run" in result) {
        const json = recovered(result.run);
        if (json) return { text: result.run.text ?? "", json };
      }
    }
    if ("refused" in result) {
      const { status, message } = result.refused;
      // No answer in time (its deadline, or camelRun's past maxSeconds): the bot is told so, with time left to answer.
      if (result.refused.name === "TimeoutError" || /aborted due to timeout/i.test(message) || remaining() <= 100) {
        failed("timeout");
        throw new HostError(AI_TOO_SLOW);
      }
      // The bot's (or the preview's camel-builder's) day, used: camelRun's end-user credit refused the run.
      if (creditRefused(result.refused)) {
        await this.creditRefusal(wallet, result.refused);
        limitHit("ai_budget", bot, null);
        throw new HostError(wallet.used, "day");
      }
      // 402: camelRun refuses new runs once the tenant is at its monthly cap.
      if (status === 402) {
        failed("service");
        throw new HostError(SERVICE_LIMIT);
      }
      // camelRun's own words for images it won't take: too large, of a type it can't read, a URL it can't fetch.
      if (files.length && (status === 400 || status === 413 || status === 415)) throw new HostError(`The AI request was refused: ${maskModel(message, model)}`);
      failed(`refused_${status ?? "network"}`);
      throw new HostError("The AI request failed; try again");
    }
    const { run } = result;
    if (creditStopped(run.error)) {
      console.error(JSON.stringify({ type: "ai_spend_limit", bot, limit: "end_user", cost: spent }));
      await this.creditRefusal(wallet, run.error);
      limitHit("ai_budget", bot, null);
      throw new HostError(wallet.used, "day");
    }
    if (run.error?.code === "spend_limit") {
      // The run has no limit of its own (the end user's credit is camelRun's): the tenant's monthly cap stopped it.
      console.error(JSON.stringify({ type: "ai_spend_limit", bot, limit: "service", cost: spent }));
      failed("service");
      throw new HostError(SERVICE_LIMIT);
    }
    if (run.error) {
      // Its words name the model (model_key_missing, a provider's error): the bot is told them without it.
      console.error(JSON.stringify({ type: "ai_run_failed", bot, code: run.error.code, error: run.error.message }));
      failed(`run_${run.error.code}`);
      throw new HostError(`The AI run failed: ${maskModel(run.error.message || run.error.code, model)}`);
    }
    return { text: run.text ?? "", ...(request.json ? { json: run.output } : {}) };
  }
}

/** Read a fetch Response body up to `maxBytes`, aborting early if exceeded (throws AgentError with HTTP status). */
async function readBoundedBytesWithStatus(response: Response, maxBytes: number, tooLargeMessage: string, status: number): Promise<Buffer> {
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new AgentError(tooLargeMessage, status);
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new AgentError(tooLargeMessage, status);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, size);
}

/** Read a fetch Response body up to `maxBytes`, aborting early if exceeded. */
async function readBoundedBytes(response: Response, maxBytes: number, tooLargeMessage: string): Promise<Buffer> {
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new HostError(tooLargeMessage);
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new HostError(tooLargeMessage);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, size);
}

/**
 * A bot's daily allowance: the greatest of the tenant default, its owner's budget and an active creator allowance.
 */
export async function botDailyUsd(db: pg.Pool, bot: string, fallback: number): Promise<number> {
  const { rows } = await db.query(`select ${dailyAllowanceSql("u", "$2")} as ai_daily_usd from app_bots b join users u on u.id = b.owner where b.bot = $1`, [bot, fallback]);
  const own = rows[0]?.ai_daily_usd;
  return own === null || own === undefined ? fallback : Number(own);
}

/** What a person's previews spent on AI today, against their camel-builder budget. */
export async function previewSpent(db: pg.Pool, owner: string): Promise<number> {
  const { rows } = await db.query("select usd from builder_preview_spend where owner = $1 and day = (now() at time zone 'utc')::date", [owner]);
  return Number(rows[0]?.usd ?? 0);
}
