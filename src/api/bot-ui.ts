import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { transaction, type Db } from "../db.ts";
import type { BotManifest, Json, RpcEvent } from "../types.ts";
import type { Draft, Drafts } from "./drafts.ts";
import type { Dispatcher } from "../app/dispatcher.ts";
import { previewStore, PREVIEW_GUILD } from "./bots.ts";
import { PreviewRuns, type PreviewActor } from "../app/preview-runs.ts";
import { previewCopySelection, type CopySource, type ServerCopies, type ServerCopy } from "../app/server-copy.ts";
import { buildBotUi, type BotUiArtifact } from "../runtime/ui-build.ts";
import { RPC_LIMITS, rpcInputProblem, type UiContext } from "../shared/bot-ui.ts";
import { ApiError, badRequest, notFound } from "./http.ts";
import { renderUi, type UiBrowserInput, type UiBrowserResult } from "../ui/browser.ts";

export const DEFAULT_BOT_UI_ORIGIN = "https://bot-ui.camelai.com";
const PREVIEW_MS = 15 * 60_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Person = { id: string; name: string };
type Built = { ok: true; script: string; manifest: BotManifest } | { ok: false; problems: Array<{ message: string }> };
type Row = {
  id: string; bot: string; owner: string; generation: number; guild: string | null; source_hash: string;
  artifact: BotUiArtifact; script: string; manifest: BotManifest; expires_at: Date; nonce: string; copy_selection: unknown;
  copied: { source: CopySource; copy: ServerCopy | null } | null;
};
export interface BotUiDescriptor {
  id: string; url: string; nonce: string; sourceHash: string; generation: number; expiresAt: string;
  context: UiContext; guilds: Array<{ id: string; name: string }>; config: "extend" | "replace";
}
export interface BotUiCall { id: string; method: string; args: unknown }

/** An origin only; no path, credentials, query, or fragment can enter a frame policy. */
export function botUiOrigin(value = DEFAULT_BOT_UI_ORIGIN): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("BOT_UI_ORIGIN must be an HTTPS origin (HTTP loopback is allowed for development)"); }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("BOT_UI_ORIGIN must be an HTTPS origin (HTTP loopback is allowed for development)");
  }
  return url.origin;
}

/** Owner-only, expiring draft pages. Assets and calls have separate authorization. */
export class BotUi {
  readonly origin: string;
  readonly appOrigin: string;
  private readonly deps: {
    db: Db; drafts: Drafts; dispatcher: Dispatcher; runs: PreviewRuns; copies?: ServerCopies;
    bundle(bot: string, sources: Record<string, string>): Promise<Built>;
    render?: typeof renderUi;
  };
  constructor(deps: BotUi["deps"], options: { origin?: string; publicUrl: string }) {
    this.deps = deps;
    this.origin = botUiOrigin(options.origin);
    this.appOrigin = new URL(options.publicUrl).origin;
    if (this.origin === this.appOrigin) throw new Error("BOT_UI_ORIGIN must be separate from the app origin");
  }

  private async owner(person: Person, bot: string) {
    const { rows: [row] } = await this.deps.db.query<{ preview_generation: number; name: string }>(
      "select a.preview_generation, d.name from app_bots a join discord_bots d using(bot) where a.bot = $1 and a.owner = $2", [bot, person.id]);
    if (!row) throw notFound("No such bot");
    return row;
  }

  async create(person: Person, bot: string, guild?: string | null, supplied?: Draft): Promise<BotUiDescriptor> {
    const owner = await this.owner(person, bot);
    const draft = supplied ?? await this.deps.drafts.read(bot);
    if (draft.problems.length) throw badRequest("Fix the draft before opening its custom page");
    const built = await this.deps.bundle(bot, draft.files);
    if (!built.ok) throw badRequest(built.problems.map(problem => problem.message).join("; "));
    const artifact = await buildBotUi(draft.files, built.manifest, this.appOrigin);
    if (!artifact) throw new ApiError(404, "ui_missing", "This draft has no custom page. Declare manifest.ui and add its files under ui/.");
    const selection = this.deps.copies ? await previewCopySelection(this.deps.db, person.id, bot) : null;
    const copied = await this.deps.copies?.read(person.id, bot).catch(() => null);
    const guilds = [{ id: copied?.copy?.guild ?? PREVIEW_GUILD, name: copied?.copy?.server.name ?? "Test server" }];
    const chosen = guild === undefined ? guilds[0]!.id : guild;
    if (chosen !== null && !guilds.some(candidate => candidate.id === chosen)) throw notFound("Choose the current preview server or Bot defaults");
    const context: UiContext = {
      bot: { id: bot, name: owner.name }, user: { id: person.id, name: person.name, isOwner: true },
      guild: guilds.find(candidate => candidate.id === chosen) ?? null, preview: true,
      methods: Object.entries(built.manifest.rpc ?? {}).filter(([, method]) => method.scope === "bot" || chosen !== null).map(([name]) => name),
    };
    const id = randomUUID(), grant = randomBytes(24).toString("hex"), nonce = randomBytes(24).toString("hex");
    const expires = new Date(Date.now() + PREVIEW_MS);
    await transaction(this.deps.db, async sql => {
      const { rows: [current] } = await sql.query("select preview_generation from app_bots where bot = $1 and owner = $2 for share", [bot, person.id]);
      if (!current) throw notFound("No such bot");
      if (current.preview_generation !== owner.preview_generation || (this.deps.copies && !isDeepStrictEqual(await previewCopySelection(sql, person.id, bot), selection))) {
        throw new ApiError(409, "ui_changed", "The preview context changed. Reload the custom page.");
      }
      await sql.query("delete from bot_ui_previews where bot = $1 and expires_at < now()", [bot]);
      await sql.query(`insert into bot_ui_previews (id,bot,owner,generation,guild,source_hash,contract_hash,grant_hash,nonce,copy_selection,copied,artifact,script,manifest,expires_at)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [id, bot, person.id, owner.preview_generation, chosen,
        artifact.sourceHash, artifact.contractHash, hash(grant), nonce, selection === null ? null : JSON.stringify(selection), copied ? JSON.stringify(copied) : null,
        JSON.stringify(artifact), built.script, JSON.stringify(built.manifest), expires]);
    });
    return { id, url: `${this.origin}/preview/${grant}#nonce=${nonce}`, nonce, sourceHash: artifact.sourceHash,
      generation: owner.preview_generation, expiresAt: expires.toISOString(), context, guilds, config: built.manifest.ui!.config ?? "extend" };
  }

  private async read(person: Person, bot: string, id: string): Promise<Row> {
    const { rows: [row] } = await this.deps.db.query<Row>(`select p.* from bot_ui_previews p join app_bots a on a.bot = p.bot
      where p.id=$1 and p.bot=$2 and p.owner=$3 and a.owner=p.owner and a.preview_generation=p.generation and p.expires_at > now()`, [id, bot, person.id]);
    if (!row) throw new ApiError(409, "ui_changed", "This preview expired or its context changed. Reload the custom page.");
    if (this.deps.copies && !isDeepStrictEqual(row.copy_selection, await previewCopySelection(this.deps.db, person.id, bot))) {
      throw new ApiError(409, "ui_changed", "The preview server changed. Reload the custom page.");
    }
    return row;
  }

  /** Expiry is checked again inside the storage commit transaction, including on another node. */
  private invalidate(person: Person, bot: string, preview: string) {
    return this.deps.db.query("update bot_ui_previews set expires_at=to_timestamp(0) where id=$1 and bot=$2 and owner=$3", [preview, bot, person.id]);
  }

  async call(person: Person, bot: string, preview: string, input: BotUiCall, actor: PreviewActor = "person", signal?: AbortSignal) {
    await this.owner(person, bot);
    if (signal?.aborted) throw new ApiError(409, "ui_cancelled", "The page call was cancelled. Reload the custom page.");
    let revocation: Promise<unknown> | undefined;
    const abort = () => { revocation ??= this.invalidate(person, bot, preview); void revocation.catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    let run: number | undefined, recorded = false;
    try {
      const row = await this.read(person, bot, preview);
      const method = Object.hasOwn(row.manifest.rpc ?? {}, input.method) ? row.manifest.rpc![input.method] : undefined;
      if (!method || (method.access !== undefined && method.access !== "owner")) throw new ApiError(403, "method_denied", "This method is not declared for the owner.");
      if (method.scope === "guild" && row.guild === null) throw badRequest("Choose a preview server for this method");
      const problem = rpcInputProblem(method, input.args);
      if (problem) throw badRequest(problem);
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(input.id)) throw badRequest("Call id must contain 1 to 80 letters, digits, underscores or hyphens");
      const argsHash = hash(JSON.stringify([input.method, input.args]));
      const claimed = await this.deps.db.query("insert into bot_ui_calls(preview,id,args_hash) values($1,$2,$3) on conflict do nothing returning id", [preview, input.id, argsHash]);
      if (!claimed.rowCount) {
        const { rows: [previous] } = await this.deps.db.query("select args_hash,result from bot_ui_calls where preview=$1 and id=$2", [preview, input.id]);
        if (previous?.args_hash !== argsHash) throw new ApiError(409, "call_reused", "This call id was already used with different arguments.");
        if (previous.result) return previous.result as { result: Json; run: number };
        throw new ApiError(409, "outcome_unknown", "This call is running or its result was lost. Check the page's data before starting a new write.");
      }
      if (signal?.aborted) throw new ApiError(409, "ui_cancelled", "The page call was cancelled. Reload the custom page.");
      const deadline = Date.now() + RPC_LIMITS.wallMs;
      const event: RpcEvent = { kind: "rpc", bot, guild: method.scope === "guild" ? row.guild : null, channel: null,
        user: { id: person.id, name: person.name }, caller: { id: person.id, name: person.name, isOwner: true }, method: input.method, args: input.args as Json, requestId: input.id, at: Date.now() };
      run = await this.deps.runs.start({ bot, owner: person.id, actor, code: "draft", request: { kind: "rpc", method: input.method } });
      if (signal?.aborted) throw new ApiError(409, "ui_cancelled", "The page call was cancelled. Reload the custom page.");
      const result = await this.deps.dispatcher.preview({ bot, owner: person.id, store: previewStore(bot, row.generation),
        script: row.script, manifest: row.manifest, event, preview: { generation: row.generation, code: "draft", actor },
        ...(row.copied ? { copied: row.copied } : {}),
        ui: { id: row.id, generation: row.generation, deadline } });
      recorded = true;
      await this.deps.runs.finish(bot, run, result.outcome, result.actions, result.costUsd);
      if (!result.outcome.ok) throw new ApiError(422, "rpc_failed", result.outcome.error ?? "The bot method failed");
      const answer = { result: result.outcome.result ?? null, run };
      await this.deps.db.query("update bot_ui_calls set result=$3,completed_at=now() where preview=$1 and id=$2", [preview, input.id, JSON.stringify(answer)]);
      return answer;
    } catch (error) {
      // Keep the call claimed: a transport retry must never guess whether a write committed.
      if (run !== undefined && !recorded) await this.deps.runs.finish(bot, run, { ok: false, reason: "request", error: error instanceof Error ? error.message : "Preview failed", wallMs: 0, logs: [] }, []).catch(() => {});
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (revocation) await revocation;
    }
  }

  async render(person: Person, bot: string, input: Pick<UiBrowserInput, "steps" | "viewport"> & { guild?: string | null }, draft?: Draft, signal?: AbortSignal): Promise<UiBrowserResult & { run: number }> {
    if (signal?.aborted) throw new ApiError(409, "ui_cancelled", "The browser preview was cancelled.");
    const descriptor = await this.create(person, bot, input.guild, draft);
    const controller = new AbortController();
    let revocation: Promise<unknown> | undefined;
    const close = () => {
      controller.abort();
      revocation ??= this.invalidate(person, bot, descriptor.id);
      void revocation.catch(() => {});
    };
    signal?.addEventListener("abort", close, { once: true });
    if (signal?.aborted) close();
    let run: number | undefined, recorded = false;
    try {
      if (controller.signal.aborted) throw new ApiError(409, "ui_cancelled", "The browser preview was cancelled.");
      const row = await this.read(person, bot, descriptor.id);
      run = await this.deps.runs.start({ bot, owner: person.id, actor: "builder", code: "draft", request: { kind: "ui" } });
      const result = await (this.deps.render ?? renderUi)({ html: row.artifact.html, csp: row.artifact.csp, context: descriptor.context,
        nonce: descriptor.nonce, appOrigin: this.appOrigin, assetOrigin: this.origin, steps: input.steps, viewport: input.viewport },
      async (method, args) => (await this.call(person, bot, descriptor.id, { id: randomUUID(), method, args }, "builder", controller.signal)).result, { signal: controller.signal });
      const passed = result.assertions.every(assertion => assertion.passed) && !result.rpcErrors.length && !result.console.some(line => line.type === "error");
      recorded = true;
      await this.deps.runs.finish(bot, run, { ok: passed, ...(!passed ? { reason: "code", error: "The custom page reported an assertion, RPC, or console error" } : {}), wallMs: 0,
        logs: result.console.map(line => ({ level: line.type === "error" ? "error" as const : "info" as const, message: line.text, at: Date.now() })) }, []);
      return { ...result, run };
    } catch (error) {
      if (run !== undefined && !recorded) await this.deps.runs.finish(bot, run, { ok: false, reason: "request", error: error instanceof Error ? error.message : "Browser preview failed", wallMs: 0, logs: [] }, []);
      throw error;
    } finally {
      signal?.removeEventListener("abort", close);
      close();
      await revocation;
    }
  }

  /** Called before app routing, cookie parsing, attribution, and request logging. The grant reads only this HTML. */
  async asset(request: Request): Promise<Response> {
    const headers = { "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=()" };
    const match = /^\/preview\/([a-f0-9]{48})$/.exec(new URL(request.url).pathname);
    if (!match || !["GET", "HEAD"].includes(request.method)) return new Response("Not found", { status: 404, headers });
    try {
      const { rows: [row] } = await this.deps.db.query<{ artifact: BotUiArtifact }>(`select p.artifact from bot_ui_previews p join app_bots a on a.bot=p.bot
        where p.grant_hash=$1 and a.owner=p.owner and a.preview_generation=p.generation and p.expires_at>now()`, [hash(match[1]!)]);
      if (!row) return new Response("Preview expired. Reload it from the bot page.", { status: 404, headers });
      return new Response(request.method === "HEAD" ? null : row.artifact.html, { headers: { ...headers, "content-type": "text/html; charset=utf-8", "content-security-policy": row.artifact.csp } });
    } catch {
      // The generic HTTP error logger must never receive the URL's private asset grant.
      console.error(JSON.stringify({ type: "bot_ui_asset_failed" }));
      return new Response("Preview temporarily unavailable. Try again.", { status: 503, headers });
    }
  }
}
