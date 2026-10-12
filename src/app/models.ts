/**
 * Which model serves bots' built-in AI (docs/agents.md, "Models"): camel's choice, never the bot author's. Every call
 * names a camelRun model profile by its kind, and camelRun resolves the profile at each turn, failing over along its
 * chain (credits, rate limits, outages, refusals), so a chain changed in camelRun applies to every bot at once, with no
 * release. Authors' `model` (ctx.ai's, a manifest agent's) is still accepted, and ignored.
 *
 * camelRun before profiles (GET /v1/model-profiles is a 404), or one whose tenant lacks the kind's profile: no model
 * is sent, so camelRun's platform default serves the call. The answer is kept for the process and asked again every
 * RECHECK_MS.
 */
import { readFileSync } from "node:fs";
import type pg from "pg";
import { CamelRun, type CamelRunConfig, type ModelProfile } from "./camelrun.ts";

/**
 * The kinds of built-in AI and their profiles. Transcription and images have none: camelRun picks their models.
 * - fast: `ctx.ai`, a stateless run for short chat and JSON: the cheapest model good enough.
 * - agent: a bot agent's turn, with tools, web, code and files: a stronger model.
 */
export const MODEL_KINDS = Object.freeze({ ai: "bots-fast", agent: "bots-agent" });
export type ModelKind = keyof typeof MODEL_KINDS;

/** camel's chains as checked in (src/ops/model-profiles.json): what `scripts/ops.ts models apply` puts in camelRun. */
export const SEED_PROFILES: Readonly<Record<string, { description: string; models: string[] }>> = Object.freeze(
  JSON.parse(readFileSync(new URL("../ops/model-profiles.json", import.meta.url), "utf8")));

/** How often a process asks camelRun again which profiles it has. */
export const RECHECK_MS = 10 * 60_000;
/** After a failed ask (not a 404): sooner. */
const RETRY_MS = 60_000;

export interface ModelProfilesOptions extends CamelRunConfig {
  recheckMs?: number;
  now?: () => number;
}

export class ModelProfiles {
  private readonly camelRun: CamelRun;
  private readonly options: ModelProfilesOptions;
  /** The last answer: the tenant's profiles, or null for a camelRun without them; and when to ask again. */
  private known?: { profiles: ModelProfile[] | null; at: number; next: number };
  private asking?: Promise<ModelProfile[] | null>;
  /** Bots whose code or manifest set a model, logged once each per process (`where`). */
  private readonly ignoredSeen = new Set<string>();

  constructor(options: ModelProfilesOptions) {
    this.options = options;
    this.camelRun = new CamelRun(options);
  }

  private now() { return this.options.now?.() ?? Date.now(); }

  /** The tenant's profiles in camelRun (null when it predates them), asked for when the last answer is stale. */
  async profiles(): Promise<ModelProfile[] | null> {
    if (this.known && this.now() < this.known.next) return this.known.profiles;
    return this.asking ??= this.ask().finally(() => { this.asking = undefined; });
  }

  /** Ask camelRun now, whatever the last answer's age. */
  refresh(): Promise<ModelProfile[] | null> {
    if (this.known) this.known.next = 0;
    return this.profiles();
  }

  private async ask(): Promise<ModelProfile[] | null> {
    const at = this.now();
    try {
      const profiles = await this.camelRun.modelProfiles();
      const changed = !this.known || (this.known.profiles === null) !== (profiles === null)
        || JSON.stringify(this.known.profiles?.map(profile => profile.name).sort()) !== JSON.stringify(profiles?.map(profile => profile.name).sort());
      this.known = { profiles, at, next: at + (this.options.recheckMs ?? RECHECK_MS) };
      if (changed) console.log(JSON.stringify({ type: "model_profiles", supported: profiles !== null, profiles: profiles?.map(profile => profile.name) ?? [] }));
      return profiles;
    } catch (error) {
      // Kept as it was (nothing known yet: no profiles, so camelRun's default), and asked again sooner.
      console.error(JSON.stringify({ type: "model_profiles_failed", error: (error as Error).message }));
      this.known = { profiles: this.known?.profiles ?? null, at: this.known?.at ?? at, next: at + RETRY_MS };
      return this.known.profiles;
    }
  }

  /** What a call of `kind` names as its model: `profile:<name>` when camelRun has that profile, else nothing. */
  async model(kind: ModelKind): Promise<string | undefined> {
    const name = MODEL_KINDS[kind];
    const profiles = await this.profiles();
    return profiles?.some(profile => profile.name === name) ? `profile:${name}` : undefined;
  }

  /** The profile calls of `kind` name now, by the last read (no request): null when they name none. */
  profileOf(kind: ModelKind): string | null {
    const name = MODEL_KINDS[kind];
    return this.known?.profiles?.some(profile => profile.name === name) ? name : null;
  }

  /** A profile's chain: camelRun's as last read, else the seed's. */
  chain(name: string): string[] {
    return this.known?.profiles?.find(profile => profile.name === name)?.models ?? SEED_PROFILES[name]?.models ?? [];
  }

  /** The last read of camelRun's profiles (null: unsupported or not read yet), and when it was read. */
  snapshot(): { profiles: ModelProfile[] | null; at: number | null } {
    return { profiles: this.known?.profiles ?? null, at: this.known?.at ?? null };
  }

  /** A bot set a model (`where`: "ctx.ai", or "agent:<name>"): ignored, and logged once per bot and place per process. */
  ignored(bot: string, where: string) {
    const key = `${bot}\u0000${where}`;
    if (this.ignoredSeen.has(key)) return;
    if (this.ignoredSeen.size > 10_000) this.ignoredSeen.clear();
    this.ignoredSeen.add(key);
    console.log(JSON.stringify({ type: "ai_model_ignored", bot, where }));
  }
}

/**
 * Record which models served one built-in AI call (ai_model_calls, kept 7 days): `models` is camelRun's
 * `usage.models` (model -> responses). `fallback`: the profile's primary model (the first of its chain) served none of
 * it. Nothing is recorded when camelRun did not say (before profiles).
 */
export async function recordModelCall(db: pg.Pool, call: {
  bot: string; kind: ModelKind; profile: string | null; primary: string | null; models: Record<string, number> | undefined | null;
}): Promise<void> {
  const served = Object.entries(call.models ?? {}).filter(([model, count]) => model && Number(count) > 0);
  if (!served.length) return;
  // The model that answered most: the call's, as a table shows it.
  const [model] = served.reduce((best, entry) => Number(entry[1]) > Number(best[1]) ? entry : best);
  const fallback = !!call.primary && !served.some(([name]) => name === call.primary);
  await db.query("insert into ai_model_calls (bot, kind, profile, model, models, primary_model, fallback) values ($1, $2, $3, $4, $5, $6, $7)",
    [call.bot, call.kind, call.profile, model, JSON.stringify(Object.fromEntries(served)), call.primary, fallback])
    .catch(error => console.error(JSON.stringify({ type: "ai_model_call_record_failed", bot: call.bot, error: (error as Error).message })));
}

/** ai_model_calls older than a week go (the watcher, hourly). */
export async function pruneModelCalls(db: pg.Pool): Promise<void> {
  await db.query("delete from ai_model_calls where at < now() - interval '7 days'");
}
