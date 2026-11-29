import { pagePictureIds, pagePicturePaths, type PagePicturePath } from "./page-picture-paths.ts";
import type { PagePictures } from "./page-pictures.ts";
import { pageNames, pageNameBudget, patchPageNames, type PageNameBudget, type PageNameField } from "./page-paths.ts";
import { preparePageUsers, resolvePageUsers, formatPageTreeUsers, pageUserName, type PageUserNames } from "./page-users.ts";
import { pageLiveData, pageLiveMethods, pageBoundedArgs, pageNormalizedArgs, offeredFields, pageOfferedArgs, pageVisibleArgs, pageFieldValues, pageEmojiId, pagePictureProblem, PAGE_CHANGED, pageMentionIds, messageNamePaths, pagePickerProblem, serverPicker, type PageMentionIds, type PageMentions, type PagePickerTargets } from "./page-fields.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { pageEvent } from "../app/page-calls.ts";
import { PageBusyError } from "../discord/host.ts";
import { DiscordHeldError } from "../discord/invalid-requests.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { pageSpec, refusalWords } from "../runtime/run.ts";
import { PAGE_CALL_ID, PAGE_NAME, PAGE_LIMITS as CALL_LIMITS } from "../shared/bot-ui.ts";
import { mayAccess, prunePage, resolveValue, type PageNode, type PageTree } from "../shared/pages/tree.ts";
import type { User } from "./auth.ts";
import { PICKER_THREAD_CHECKS, previewPagePeople, previewPageViewer, type Bots } from "./bots.ts";
import { GuildAccess, type GuildViewer, type Viewer } from "./guild-access.ts";
import { ApiError, badRequest, notFound } from "./http.ts";
import type { ListedGuild } from "./signup-context.ts";
import { compilePages, isGeneratedPage, sortPages } from "./pages.ts";

/**
 * Who the owner looks at a preview's pages as: themselves, themselves with only a server admin's rights, or the test
 * server's member (previewPageViewer). It only narrows what the owner sees, and only in a preview: the live routes
 * refuse it.
 */
const viewAs = z.enum(["owner", "admin", "member"]);
const VIEW_AS_RIGHTS = { owner: "owner", admin: "manager", member: "member" } as const;
const scope = z.object({ guild: z.string().nullable(), preview: z.boolean(), as: viewAs.optional() });
const args = z.record(z.string(), z.unknown());
const name = z.string().regex(PAGE_NAME);
export const PageDataInput = scope.extend({ version: z.number().int(), fetches: z.array(z.object({ name, args })).max(30) }).meta({ id: "PageDataInput" });
export const PageCallInput = scope.extend({ version: z.number().int(), id: z.string().regex(PAGE_CALL_ID), method: name, args }).meta({ id: "PageCallInput" });
// Keep these keys through parsing so public routes can refuse them instead of silently stripping them.
const publicScope = { preview: z.boolean().optional(), as: z.unknown().optional() };
export const PublicPageDataInput = PageDataInput.omit({ preview: true, as: true }).extend(publicScope).meta({ id: "PublicPageDataInput" });
export const PublicPageCallInput = PageCallInput.omit({ preview: true, as: true }).extend(publicScope).meta({ id: "PublicPageCallInput" });
export function refusePublicPreview(scope: { preview?: boolean; as?: unknown }) {
  if (scope.preview === true || "as" in scope) throw badRequest("Preview is only available on the bot's own dashboard");
}
type Scope = z.infer<typeof scope>;
/** `as` is the preview's alone: a live page is never looked at with it, whoever asks. */
function refuseLiveAs(scope: Scope) {
  if (scope.as && !scope.preview) throw badRequest("as only works with preview=true");
}

/** The most people one call's member fields may name together: each is a Discord lookup (`present`). */
export const PAGE_PICKED_PEOPLE = 25;
/** Bound work on browser args before visibility or field checks. */
export const PAGE_ARGS_BYTES = CALL_LIMITS.argsBytes;
/**
 * How many mentioned people one request's answers look up at once (each a lookup through the bot's host, as
 * `present`'s): a data request of 30 fetches shares them (security review A3, finding 3).
 */
export const PAGE_MENTION_LOOKUPS = 8;

const PAGE_GUARD_MAX_BUCKETS = 10_000;

/** Pure-data token-bucket state for PageGuard, safe to share across Worker requests within an isolate. */
export interface PageGuardState {
  readonly buckets: Map<string, { tokens: number; at: number }>;
}

export function createPageGuardState(): PageGuardState {
  return { buckets: new Map() };
}

/**
 * Per viewer and bot, token bucket: 300/minute, burst 60. Idle entries expire; no per-bot limit. Page reads and calls,
 * the member search pickers use, and each person a call's member fields ask Discord about take from it.
 */
export class PageGuard {
  private readonly buckets: Map<string, { tokens: number; at: number }>;
  constructor(state: PageGuardState = createPageGuardState()) {
    this.buckets = state.buckets;
  }
  private setBucket(key: string, value: { tokens: number; at: number }) {
    if (!this.buckets.has(key) && this.buckets.size >= PAGE_GUARD_MAX_BUCKETS) {
      this.buckets.delete(this.buckets.keys().next().value!);
    }
    this.buckets.set(key, value);
  }
  take(bot: string, user: string, count = 1, now = Date.now()) {
    for (const [key, bucket] of this.buckets) if (now - bucket.at > 60_000) this.buckets.delete(key);
    const key = JSON.stringify([bot, user]);
    const before = this.buckets.get(key) ?? { tokens: 60, at: now };
    const tokens = Math.min(60, before.tokens + Math.max(0, now - before.at) / 200);
    this.setBucket(key, { tokens: Math.max(0, tokens - (tokens >= count ? count : 0)), at: now });
    if (tokens >= count) return;
    const retryAfterMs = Math.ceil((count - tokens) * 200);
    limitHit("page_viewer_calls", bot, user, 300);
    throw Object.assign(new ApiError(429, "page_rate_limited", "Too many updates; try again shortly", undefined, Math.ceil(retryAfterMs / 1000)), { retryAfterMs });
  }
  /**
   * Charge what was already spent (a picker check's Discord request, as it is sent), never refusing it: the budget may
   * go below nothing (at most a minute's worth), and the viewer's next read or call waits until it is back.
   */
  charge(bot: string, user: string, count = 1, now = Date.now()) {
    const key = JSON.stringify([bot, user]);
    const before = this.buckets.get(key) ?? { tokens: 60, at: now };
    const tokens = Math.min(60, before.tokens + Math.max(0, now - before.at) / 200);
    this.setBucket(key, { tokens: Math.max(-300, tokens - count), at: now });
  }
}

export const PAGE_VIEW_BYTES = 16_000_000;
export const PAGE_VIEW_IDLE_MS = 10 * 60_000;
type PageView = { all: PageTree[]; pages: PageTree[]; nameFields: PageNameField[]; picturePaths: PagePicturePath[]; bytes: number; at: number };
type PageAnswer = { json: string; pictures?: { ids: Set<string>; bot: string; guild: string; preview: boolean }; naming?: {
  prepared: ReturnType<typeof preparePageUsers>; ids: PageMentionIds; names: PageUserNames;
  level: "owner" | "guildAdmin" | "member"; guild: string; preview: boolean; user: string; bot: string;
} };

export class PageRoutes {
  private readonly guard: PageGuard;
  private readonly nameBudgets = new Map<string, { at: number; used: number }>();
  private readonly names = new Map<string, { at: number; values: PageUserNames }>();
  private namesSweptAt = 0;
  private sweepNames(now: number) {
    if (now - this.namesSweptAt < 1000) return;
    this.namesSweptAt = now;
    for (const [key, entry] of this.names) if (now - entry.at >= 60_000) this.names.delete(key);
    for (const [key, entry] of this.nameBudgets) if (now - entry.at >= 60_000) this.nameBudgets.delete(key);
  }
  private userNames(viewer: GuildViewer, bot: string, scope: Scope, version: number): PageUserNames {
    const now = Date.now();
    this.sweepNames(now);
    const key = JSON.stringify([viewer.user.id, bot, scope.guild, scope.preview, version]);
    if (now - (this.names.get(key)?.at ?? now) >= 60_000) this.names.delete(key);
    if (!this.names.has(key)) {
      const values: PageUserNames = new Map();
      values.allowLookup = () => {
        const now = Date.now(), key = JSON.stringify([viewer.user.id, bot]);
        this.sweepNames(now);
        const before = this.nameBudgets.get(key);
        const budget = before && now - before.at < 60_000 ? before : { at: now, used: 0 };
        if (budget.used >= 100) return false;
        budget.used++; this.nameBudgets.set(key, budget); return true;
      };
      this.names.set(key, { at: now, values });
    }
    return this.names.get(key)!.values;
  }
  private readonly views = new Map<string, PageView>();
  private viewBytes = 0;
  private viewsSweptAt = 0;
  private viewTimer?: ReturnType<typeof setTimeout>;
  private expireViews(now: number) {
    // Map order is recency order: the first live entry ends the idle sweep.
    for (const [key, view] of this.views) {
      if (now - view.at < PAGE_VIEW_IDLE_MS) break;
      this.dropView(key, view);
    }
  }
  private scheduleViews() {
    if (this.viewTimer || !this.views.size) return;
    const oldest = this.views.values().next().value!;
    this.viewTimer = setTimeout(() => {
      this.viewTimer = undefined;
      this.expireViews(Date.now());
      this.scheduleViews();
    }, Math.max(1, oldest.at + PAGE_VIEW_IDLE_MS - Date.now()));
    this.viewTimer.unref?.();
  }
  private dropView(key: string, view: PageView) {
    this.views.delete(key); this.viewBytes -= view.bytes;
  }
  private view(bot: string, preview: boolean, build: Awaited<ReturnType<Bots["pageBuild"]>>, level: "owner" | "guildAdmin" | "member", closed = false) {
    const key = JSON.stringify([bot, preview, build.version, build.generation, "savedHash" in build ? build.savedHash : null, level, closed,
      build.pages?.map(page => [page.id, page.sourceHash]), build.manifest.ui, build.manifest.config]);
    const now = Date.now();
    if (now - this.viewsSweptAt >= 1000) {
      this.viewsSweptAt = now;
      this.expireViews(now);
    }
    let view = this.views.get(key);
    if (view && now - view.at >= PAGE_VIEW_IDLE_MS) { this.dropView(key, view); view = undefined; }
    if (view) { this.views.delete(key); view.at = now; this.views.set(key, view); return view; }
    const all = [...(build.pages ?? [])], pages = viewerPages(build, level, closed);
    const nameFields = pageNames(pages), picturePaths = pagePicturePaths(pages, bot);
    // Count the bounded paths directly, without allocating another JSON copy of them.
    const pictureBytes = 8 * picturePaths.reduce((bytes, { name, path }) => bytes + 64 + 2 * name.length
      + path.reduce<number>((bytes, part) => bytes + (typeof part === "string" ? 2 * part.length : 8), 0), 0);
    const bytes = 8 * Buffer.byteLength(JSON.stringify({ all, pages, nameFields })) + pictureBytes + Buffer.byteLength(key);
    view = { all, pages, nameFields, picturePaths, bytes, at: now };
    if (bytes <= PAGE_VIEW_BYTES) {
      this.views.set(key, view); this.viewBytes += bytes;
      // One iterator per eviction pass: do not rescan deleted Map slots for each removed entry.
      for (const [oldKey, oldView] of this.views) {
        if (this.viewBytes <= PAGE_VIEW_BYTES && this.views.size <= 128) break;
        this.dropView(oldKey, oldView);
      }
      this.scheduleViews();
    }
    return view;
  }
  private readonly bots: Bots;
  private readonly access: GuildAccess;
  private readonly pictures?: PagePictures;
  private readonly asViewer: GuildAccess["viewer"];
  private activityViewers: (hash: string, user: User, bot: string) => Promise<GuildViewer> = async () => {
    throw new ApiError(401, "unauthenticated", "Open this again in Discord.");
  };
  constructor(bots: Bots, access: GuildAccess, pictures?: PagePictures, guardState?: PageGuardState) {
    this.guard = new PageGuard(guardState);
    // Partial access implementations used for page previews can use the same session adapter.
    this.asViewer = (access.viewer ?? GuildAccess.prototype.viewer).bind(access);
    this.pictures = pictures;
    this.bots = bots; this.access = access;
    bots.setPageAuthorizer(async (event, waitMs) => {
      const proof = event.pageAuth!;
      const user = { ...event.call.user, avatarUrl: null };
      // A queued method may outlive its session or the person's choice of bot.
      const activity = event.call.surface === "activity" && event.op === "method" && !event.call.preview
        ? await this.activityViewers(proof.session, user, event.bot) : null;
      const current = await this.bots.pageRevision(event.bot);
      if (!current || (event.call.preview
        ? current.generation !== proof.generation || current.savedHash !== proof.savedHash
        : current.version !== proof.version)) throw new ApiError(409, "version_changed", "This page was updated. Reload");
      if (event.call.preview && event.op !== "method") return;
      const session = { id: proof.session, user };
      // A preview is its owner's, also when they look at it as an admin or as its member: the check stays on the owner,
      // and the rights are the narrower ones the call was made with.
      const actor = event.call.preview ? null : await this.access.pageRights(session, event.bot, event.guild, event.op === "data" ? judgedServers(proof.guilds) : async () => {
        if (waitMs > 3_000) {
          const guilds = activity ? await this.access.memberGuilds(activity) : await this.access.pageGuildsFromHash(session);
          proof.guilds = guilds.filter(guild => guild.id === event.guild);
        }
        return judgedServers(proof.guilds)();
      });
      // A closed viewer (a stranger's server, one database) runs nothing: no data and no methods.
      if (actor?.closed) throw new ApiError(403, "page_forbidden", "You no longer have access");
      const rights = actor?.rights ?? (await this.bots.worked(proof.viewAs?.owner ?? user.id, event.bot), proof.viewAs?.rights ?? "owner" as const);
      if (!mayAccess(rights === "manager" ? "guildAdmin" : rights, proof.access)) throw new ApiError(403, "page_forbidden", "You no longer have access");
      event.call.rights = rights;
    });
  }

  /**
   * How the page authorizer finds an Activity method's session at dispatch, every time (it may have outlived its session,
   * the person's ban or their choice of bot), and rereads the servers through it after a wait (`pageGuildsFromHash` for
   * the web): the live session of `user` on `bot` whose `sha256(viewer.key)` is `hash`, as a viewer. Set by src/api/activity.ts.
   */
  setActivityViewers(resolve: (hash: string, user: User, bot: string) => Promise<GuildViewer>): void { this.activityViewers = resolve; }
  /** The person's servers, from this viewer's 30-second snapshot (the same one page reads use); Discord required. */
  viewerGuilds(viewer: Viewer) { return this.snapshot(this.asViewer(viewer), true); }
  /** The viewer's page rights for `bot` in `guild`, judged by that snapshot: the private `rights`, as page reads judge. */
  viewerRights(viewer: Viewer, bot: string, guild: string) { return this.rights(this.asViewer(viewer), bot, guild); }

  // Reads and 401s last 30 seconds; retryable failures last Retry-After (at most 60 seconds). Methods refresh.
  private readonly guilds = new Map<string, { expiresAt: number; values: ReturnType<GuildAccess["memberGuilds"]> }>();
  private snapshot(source: Viewer, requireDiscord = false) {
    const viewer = "key" in source ? source : this.asViewer(source);
    const now = Date.now();
    for (const [key, entry] of this.guilds) if (now >= entry.expiresAt) this.guilds.delete(key);
    let entry = this.guilds.get(viewer.key);
    if (!entry) {
      // Keep the original no-Discord refusal so a page read cannot turn the dashboard's 403 into an empty list.
      const values: ReturnType<GuildAccess["memberGuilds"]> = this.access.memberGuilds(viewer, { requireDiscord: true }).catch(error => {
        const cached = this.guilds.get(viewer.key);
        const seconds = error instanceof ApiError && (error.status === 401 || error.code === "discord_required") ? 30
          : error instanceof ApiError && [429, 503].includes(error.status) ? Math.min(60, error.retryAfter ?? 5) : 0;
        if (cached?.values === values) cached.expiresAt = Date.now() + seconds * 1000;
        if (error instanceof ApiError && [429, 503].includes(error.status)) throw new ApiError(error.status, "page_unavailable", "Couldn't check Discord permissions. Try again shortly", undefined, error.retryAfter ?? 5);
        throw error;
      });
      entry = { expiresAt: now + 30_000, values };
      this.guilds.set(viewer.key, entry);
    }
    return entry.values.catch(error => {
      if (!requireDiscord && error instanceof ApiError && error.code === "discord_required") return [];
      throw error;
    });
  }
  /**
   * `guilds`: the person's Discord servers to judge by, the cached snapshot unless the caller passes the ones its request
   * already judged by. `servers` is what this check judged by (`guild`'s entry, if any), undefined when it needed none
   * (an owner): the request carries it, so no later check reads the shared snapshot another request may be replacing.
   */
  private async rights(viewer: GuildViewer, bot: string, guild: string, guilds: () => Promise<ListedGuild[]> = () => this.snapshot(viewer)) {
    let servers: ListedGuild[] | undefined;
    try {
      const actor = await this.access.pageRights(viewer, bot, guild, async () => servers = (await guilds()).filter(entry => entry.id === guild));
      return { ...actor, servers };
    }
    catch (error) {
      if (error instanceof ApiError && [429, 503].includes(error.status) && error.code !== "page_unavailable") throw new ApiError(error.status, "page_unavailable", "Couldn't check Discord permissions. Try again shortly", undefined, error.retryAfter ?? 5);
      throw error;
    }
  }

  async shared(source: Viewer, bot: string) {
    const viewer = this.asViewer(source);
    this.guard.take(bot, viewer.user.id);
    const owner = await this.access.pageOwner(viewer, bot);
    const servers: Array<{ id: string; name: string; iconUrl: string | null; rights: "manager" | "member" }> = [];
    let closed = 0;
    if (!owner) {
      const guilds = await this.snapshot(viewer, true);
      const installed = new Set((await this.access.installedGuilds(bot, guilds.map(guild => guild.id))).map(guild => guild.id));
      const candidates = guilds.filter(guild => installed.has(guild.id));
      const remaining = Math.min(candidates.length, 60) - 1;
      if (remaining > 0) this.guard.take(bot, viewer.user.id, remaining);
      const allowed = await this.access.memberPageRights(bot, candidates);
      const available = allowed.size ? await this.access.pageAvailability(bot) : null;
      closed = allowed.hidden;
      for (const guild of candidates) {
        const actor = allowed.get(guild.id);
        // A closed manager was listed only with server fields, and gets the generated Settings page.
        if (!actor || (!actor.closed && !available?.[actor.rights])) continue;
        const rights = actor.rights;
        servers.push({ id: guild.id, name: guild.name ?? guild.id,
          iconUrl: guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=256` : null, rights });
      }
      servers.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    }
    console.log(JSON.stringify({ type: "public_link", stage: "dashboard", bot, shared: servers.length, closed }));
    return { owner, botId: owner || servers.some(server => server.rights === "manager") ? bot : null, servers };
  }

  private async load(viewer: GuildViewer, bot: string, scope: Scope) {
    refuseLiveAs(scope);
    // Authorize before reading source/config. A preview is always the owner's isolated test server.
    const actor = scope.preview ? (await this.bots.worked(viewer.user.id, bot), null)
      : await this.rights(viewer, bot, scope.guild ?? "");
    const build = await this.bots.pageBuild(viewer.user.id, bot, scope.preview, scope.guild);
    if (!scope.preview && build.version !== actor!.version) throw new ApiError(409, "version_changed", "This page was updated. Reload");
    // Only after the owner check above, and only ever narrower than the owner: a server admin's rights or a member's.
    const rights = actor?.rights ?? VIEW_AS_RIGHTS[scope.as ?? "owner"];
    const me = { id: viewer.user.id, name: viewer.user.name };
    const user = scope.preview ? previewPageViewer(rights, me) : me;
    const level: "owner" | "guildAdmin" | "member" = rights === "manager" ? "guildAdmin" : rights;
    const closed = actor?.closed ?? false;
    return { build, rights, closed, level, ...this.view(bot, scope.preview, build, level, closed), user, guild: actor?.guild ?? build.guild,
      servers: actor?.servers };
  }

  async list(source: Viewer, bot: string, scope: Scope) {
    const viewer = this.asViewer(source);
    this.guard.take(bot, viewer.user.id);
    // Preparation ends before names wait: neither the build nor title-fetch closures survive it.
    const entries = await this.prepareList(viewer, bot, scope);
    return Promise.all(entries.map(async ({ info, title, answer }) => {
      const data: unknown[] = [];
      if (answer && "data" in title) data[title.data] = JSON.parse((await this.finishNames(answer)).json);
      return { ...info, title: String(resolveValue(title, { data }) ?? "—") };
    }));
  }

  private async prepareList(viewer: GuildViewer, bot: string, scope: Scope) {
    let loaded: Promise<Awaited<ReturnType<PageRoutes["load"]>>> | undefined = this.load(viewer, bot, scope);
    // Resolve titles and fetch inputs before any check waits. Only the droppable memo keeps the build.
    const { version, entries } = await loaded.then(({ pages, build }) => ({ version: build.version, entries: pages.map(tree => {
      const fetch = "data" in tree.title ? tree.data[tree.title.data] : undefined;
      return {
        // `sourceHash` is the tree's own, so a reader can tell which pages changed without opening each.
        info: { id: tree.id, access: tree.access, sourceHash: tree.sourceHash, ...(isGeneratedPage(tree) ? { generated: true } : {}), ...(tree.activity ? { activity: true as const } : {}) },
        title: "data" in tree.title ? tree.title : { lit: String(resolveValue(tree.title, { config: build.config }) ?? "—") },
        fetch: fetch ? { name: fetch.name,
          args: Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, resolveValue(value, { config: build.config })])) } : undefined,
      };
    }) }));
    const request = { load: () => loaded ??= this.load(viewer, bot, scope), drop: () => { loaded = undefined; },
      budget: pageNameBudget(1 + entries.filter(entry => entry.fetch).length) };
    const turn = turns(PAGE_MENTION_LOOKUPS);
    return Promise.all(entries.map(async ({ info, title, fetch }) => {
      let answer: PageAnswer | undefined;
      if (fetch) {
        this.guard.take(bot, viewer.user.id);
        answer = await this.prepareRun(viewer, bot, scope, version, "data", fetch.name, fetch.args, randomUUID(), this.userNames(viewer, bot, scope, version), turn, request);
      }
      return { info, title, answer };
    }));
  }

  /** `kit` is the tab's highest supported kit (pageKit); tabs from before kits use 1. */
  async tree(source: Viewer, bot: string, page: string, scope: Scope, kit: number) {
    const viewer = this.asViewer(source);
    this.guard.take(bot, viewer.user.id);
    const { shown: pending, ...answer } = await this.prepareTree(viewer, bot, page, scope);
    const shown = await pending;
    // Only what is sent has the reload line: the kept tree does not.
    const root = kit < 2 && (shown.kit ?? 1) > kit ? { ...shown.root, c: [RELOAD_LINE, ...(shown.root.c ?? [])] } : shown.root;
    return { ...answer, pictures: !!this.pictures, ...(this.pictures ? { pictureHost: this.pictures.host } : {}), tree: { ...shown, root, configKeys: Object.keys(answer.config) } };
  }

  private async prepareTree(source: Viewer, bot: string, page: string, scope: Scope) {
    // A viewer already, unless a caller inside the class (or a test) passed a web session straight here.
    const viewer = this.asViewer(source);
    const { pages, build, rights, user, guild, nameFields } = await this.load(viewer, bot, scope);
    const tree = pages.find(tree => tree.id === page);
    if (!tree) throw notFound("No such page");
    // Recompute config keys from surviving nodes, so pruned names and values never cross the wire.
    const keys = new Set<string>();
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object" || "lit" in value) return;
      if ("config" in value && typeof value.config === "string") keys.add(value.config);
      for (const entry of Object.values(value)) visit(entry);
    };
    visit(tree.root); visit(tree.data);
    const event = pageEvent({ bot, op: "data", name: "user", args: {}, callId: randomUUID() }, {
      user, rights, guild, preview: scope.preview,
      surface: viewer.activity ? "activity" : "web", instance: viewer.activity?.instance ?? null, channel: viewer.activity?.channel ?? null,
    });
    const member = this.memberLookup(event, viewer.user);
    const shown = formatPageTreeUsers(tree, build.config, this.userNames(viewer, bot, scope, build.version), member, nameFields);
    return { shown, version: build.version,
      config: Object.fromEntries([...keys].map(key => [key, build.config[key]])),
      ...(scope.preview && "warnings" in build ? { warnings: build.warnings } : {}) };
  }

  private async run(...args: Parameters<PageRoutes["prepareRun"]>) {
    const answer = await this.finishNames(await this.prepareRun(...args));
    return { value: JSON.parse(answer.json), ...(answer.mentions ? { mentions: answer.mentions } : {}), ...(answer.pictures ? { pictures: answer.pictures } : {}) };
  }

  /** These closures live outside the preparation frame, so they never capture its loaded build or answer. */
  private memberLookup(event: Parameters<Bots["pageMember"]>[0], user: User) {
    const people = event.call.preview ? previewPagePeople(user) : [];
    // Get Guild Member needs no manifest capability (DiscordBotHost.fetchMember); keep no build manifest here.
    return async (id: string) => (await this.bots.pageMember(event, {}, id)) ?? people.find(person => person.id === id)?.name ?? null;
  }
  private spend(bot: string, user: string) { return () => this.guard.charge(bot, user); }
  private nameLookup(member: (id: string) => Promise<string | null>, turn: ReturnType<typeof turns>, live: boolean, bot: string, user: string) {
    return (id: string) => {
      if (live) this.guard.charge(bot, user);
      return turn(() => member(id));
    };
  }

  /** Finish reading the trees before picker checks wait; both data and methods can have field checks. */
  private async prepareInvocation(source: Viewer, bot: string, scope: Scope, version: number, op: "data" | "method", name: string, args: Record<string, unknown>, id: string,
    request?: { load: () => Promise<Awaited<ReturnType<PageRoutes["load"]>>> }) {
    // As prepareTree: the key and the Activity below are a viewer's.
    const viewer = this.asViewer(source);
    if (Buffer.byteLength(JSON.stringify(args)) > PAGE_ARGS_BYTES) {
      limitHit("page_args_bytes", bot, viewer.user.id, PAGE_ARGS_BYTES);
      throw new ApiError(400, "field_invalid", "That's too much to save at once.");
    }
    // A live method asks Discord for the person's servers fresh, once, before its build loads (dedupe retries too): no
    // build is held while Discord answers. The check after the load (a data fetch's too) reads the database again with
    // the servers the check before it judged by, so a transfer or storage change made meanwhile is refused before
    // dispatch, and no request waits for the person's servers (its own read or another request's) with its build.
    // Someone who needed no servers before the load (an owner) has none after it: a check that needs them is refused.
    if (op === "method" && !scope.preview && !request) this.guilds.delete(viewer.key);
    const loaded = { ...await (request ? request.load() : this.load(viewer, bot, scope)) };
    if (loaded.closed) throw new ApiError(403, "page_forbidden", "You no longer have access");
    if (version !== loaded.build.version) throw new ApiError(409, "version_changed", "This page was updated. Reload");
    const spec = pageSpec(loaded.build.manifest, op, name);
    // A method runs only as one of the bot's pages offers it (a Button, Form, Switch or reorder in any of its trees,
    // whoever may see that page): the Field checks below come from those pages, so one no page offers (a module's
    // method whose page the bot never got, or whose page was deleted) is missing. Rights are the access check's.
    // So is a read no tree fetches (`tree.data`: a Window's, a `when`'s, a label's and a live part's reads too).
    // A call carrying an argument name that no offering of the handler sends (pageOfferedArgs, bot-level too) is
    // missing as well: a page that still names the method but lost the Field checking one of its args never lets that
    // arg through unchecked. Names only: what each holds is the call's, and the Field checks' below. The index is cached
    // per name, so it's built only for a handler the manifest declares and a page names: a made-up name caches nothing.
    const named = loaded.all.some(tree => op === "data" ? tree.data.some(fetch => fetch.name === name) : tree.methods.includes(name));
    const offered = !!spec && named && Object.keys(args).every(key => pageOfferedArgs(loaded.all, op, name).has(key));
    if (!spec || !offered || !mayAccess(loaded.level, spec.access ?? "owner")) throw new ApiError(403, "page_forbidden", "You no longer have access");
    if (!scope.preview) {
      const current = await this.rights(viewer, bot, loaded.guild.id, judgedServers(loaded.servers));
      if (current.closed || !mayAccess(current.rights === "manager" ? "guildAdmin" : current.rights, spec.access ?? "owner")) throw new ApiError(403, "page_forbidden", "You no longer have access");
      const level = current.rights === "manager" ? "guildAdmin" : current.rights;
      // What the viewer may see (and so send) follows the rights the call is made with.
      if (level !== loaded.level) Object.assign(loaded, this.view(bot, scope.preview, loaded.build, level));
      loaded.rights = current.rights;
      loaded.level = level;
    } else await this.bots.worked(viewer.user.id, bot);
    const methods = op === "method" ? [name] : pageLiveMethods(loaded.all, name);
    const checks = methods.map(method => ({ method, fields: offeredFields(loaded.all, loaded.pages, method) }));
    const refuse = (problem: string | null, field?: string) => { if (problem) throw Object.assign(new ApiError(400, "field_invalid", problem), field ? { field } : {}); };
    for (const { fields } of checks) {
      if (fields.some(field => field.conflict)) refuse(PAGE_CHANGED);
      const problem = pageBoundedArgs(fields, args);
      if (problem) refuse(problem.message, problem.field);
    }
    for (const { method, fields } of checks) args = pageNormalizedArgs(fields, pageVisibleArgs(loaded.pages, method, args));
    const event = pageEvent({ bot, op, name, args, callId: id, version }, {
      user: loaded.user, rights: loaded.rights, guild: loaded.guild, preview: scope.preview,
      surface: viewer.activity ? "activity" : "web", instance: viewer.activity?.instance ?? null, channel: viewer.activity?.channel ?? null,
    });
    // The servers this request's rights were judged by, already only this server's entry: never the session's shared
    // snapshot read now, which another request may be replacing. A preview needs none.
    event.pageAuth = { session: createHash("sha256").update(viewer.key).digest("hex"), version,
      ...(loaded.servers ? { guilds: loaded.servers } : {}), access: spec.access ?? "owner",
      ...(loaded.build.generation !== undefined ? { generation: loaded.build.generation, savedHash: loaded.build.savedHash } : {}),
      ...(scope.preview && loaded.rights !== "owner" ? { viewAs: { owner: viewer.user.id, rights: loaded.rights } } : {}) };
    const fields = checks.flatMap(check => pageFieldValues(check.fields, args));
    if (loaded.rights === "member" && fields.some(({ field }) => serverPicker(field) || field.type === "picture")) throw new ApiError(403, "page_forbidden", "You no longer have access.");
    // Data naming needs only this handler's name fields, not the build or all of its trees.
    const naming = { picturePaths: op === "data" ? loaded.picturePaths.filter(path => path.name === name) : [], nameFields: op === "data" ? loaded.nameFields.filter(field => field.name === name) : [], level: loaded.level, guild: loaded.guild,
      live: op === "data" && pageLiveData(loaded.all, name) };
    return { loaded: loaded as typeof loaded | undefined, event, fields, naming };
  }

  /** Release every request reference before a field lookup waits, then recheck only if one did. */
  private async checkedInvocation(viewer: GuildViewer, bot: string, scope: Scope, version: number, op: "data" | "method", name: string, args: Record<string, unknown>, id: string, names: PageUserNames,
    request?: { load: () => Promise<Awaited<ReturnType<PageRoutes["load"]>>>; drop?: () => void }) {
    const prepared = await this.prepareInvocation(viewer, bot, scope, version, op, name, args, id, request);
    await this.checkFields(viewer, bot, scope, prepared.event, prepared.fields, names, () => {
      prepared.loaded = undefined;
      request?.drop?.();
    });
    if (!prepared.loaded) {
      if (scope.preview) {
        // Preview execution needs its bundle. The cache serves it, but a changed draft or reset must fail closed.
        const loaded = await this.load(viewer, bot, scope), proof = prepared.event.pageAuth!;
        const savedHash = "savedHash" in loaded.build ? loaded.build.savedHash : undefined;
        if (loaded.build.version !== version || loaded.build.generation !== proof.generation || savedHash !== proof.savedHash) {
          throw new ApiError(409, "version_changed", "This page was updated. Reload");
        }
        prepared.loaded = loaded;
      } else {
        // pageRights reads the release pointer. Live dispatch loads its own bundle and checks this version again.
        const current = await this.rights(viewer, bot, prepared.event.guild);
        if (current.version !== version) throw new ApiError(409, "version_changed", "This page was updated. Reload");
        if (current.closed || current.rights !== prepared.event.call.rights) throw new ApiError(403, "page_forbidden", "You no longer have access");
      }
    }
    // Preview dispatch needs only the bundle's execution inputs; live dispatch uses only the event.
    // Neither keeps the pruned view or request memo while it waits for a turn or runs.
    const build = scope.preview && prepared.loaded?.build.generation !== undefined ? {
      script: prepared.loaded.build.script, sourceMap: prepared.loaded.build.sourceMap, manifest: prepared.loaded.build.manifest, generation: prepared.loaded.build.generation,
    } : undefined;
    prepared.loaded = undefined;
    request?.drop?.();
    return { build, event: prepared.event, naming: prepared.naming };
  }

  /** This frame keeps only field declarations and dispatch inputs while a lookup waits. */
  private async checkFields(viewer: GuildViewer, bot: string, scope: Scope,
    event: Awaited<ReturnType<PageRoutes["prepareInvocation"]>>["event"], fields: Awaited<ReturnType<PageRoutes["prepareInvocation"]>>["fields"],
    names: PageUserNames, waiting: () => void) {
    const refuse = (problem: string | null, field?: string) => { if (problem) throw Object.assign(new ApiError(400, "field_invalid", problem), field ? { field } : {}); };
    const people = previewPagePeople(viewer.user);
    const member = this.memberLookup(event, viewer.user);
    // Each Discord request a channel or role list's read sends is charged to this viewer (`pickerList` says when one is sent).
    const spend = this.spend(bot, viewer.user.id);
    if (fields.length) {
      // Which arguments are checked: the full build's. What each may hold: what the caller's own pages offer.
      for (const { field, value } of fields) {
        const problem = pagePickerProblem(field, value);
        refuse(problem, field.type === "list" && problem === PAGE_CHANGED ? undefined : field.name);
      }
      // The people the call names, across all its member fields, each asked about once: at most PAGE_PICKED_PEOPLE.
      const picked = new Set<string>();
      for (const { field, value } of fields) if (field.type === "member") {
        for (const id of field.multiple ? value as string[] : [value as string]) picked.add(id);
        if (picked.size > PAGE_PICKED_PEOPLE) {
          limitHit("page_picked_people", bot, null, PAGE_PICKED_PEOPLE);
          refuse(`Pick at most ${PAGE_PICKED_PEOPLE} people.`, field.name);
        }
      }
      // A preview's people are its test people. Its channels, roles and emojis are the test server's, read only when a
      // value needs them: reading a copied server can wait on Discord, so the build is released and checked again after.
      let targets: PagePickerTargets = scope.preview ? { members: new Set(people.map(person => person.id)) } : {};
      if (scope.preview && fields.some(({ field, value }) => (field.type === "channel" || field.type === "role") && (!field.multiple || (value as unknown[]).length)
        || field.type === "emoji" && pageEmojiId(value))) {
        waiting();
        const { channels, roles, emojis } = await this.bots.previewConfigTargets(viewer.user.id, bot);
        targets = { ...targets, channels, roles, emojis };
      }
      // The channels and roles the call names, all its fields' together (shapes checked above): one list each answers them.
      const named = (type: "channel" | "role") => fields.filter(({ field }) => field.type === type).flatMap(({ field, value }) => field.multiple ? value as string[] : [value as string]);
      const emojis = fields.flatMap(({ field, value }) => field.type === "emoji" && pageEmojiId(value) ? [pageEmojiId(value)!] : []);
      const takesThreads = (field: (typeof fields)[number]["field"]) => !scope.preview && field.type === "channel" && !!field.channelTypes?.includes("thread");
      let threadsPaid = false;
      const paid = new Set<string>();
      for (const { field, value } of fields) {
        const empty = field.multiple && !(value as unknown[]).length;
        if (field.type === "channel" && !empty) {
          let channels: NonNullable<PagePickerTargets["channels"]> = targets.channels ??= await serverList(() => this.bots.pickerChannels(event.guild, bot, named("channel"), spend, waiting));
          // The list has no threads. Where the field takes them, an id it lacks is read alone (`pickerThread`, under the
          // list's reread limit), one at a time, stopping at the first that isn't a thread of this server: its refusal
          // follows. A preview's channels are the test server's.
          if (takesThreads(field) && !threadsPaid) {
            // Once a call, before any is read: the ids its thread fields name that the list lacks, at most
            // PICKER_THREAD_CHECKS (past it, that field's usual refusal). Each one the check's memory can't answer is
            // paid for from the viewer's page budget; one it can is free, as people already known are (`present`).
            threadsPaid = true;
            const unlisted = new Set<string>();
            for (const { field: other, value: held } of fields) if (takesThreads(other)) {
              for (const id of other.multiple ? held as string[] : [held as string]) if (!channels.some(channel => channel.id === id)) unlisted.add(id);
              if (unlisted.size > PICKER_THREAD_CHECKS) {
                limitHit("page_thread_checks", bot, null, PICKER_THREAD_CHECKS);
                refuse(pagePickerProblem(other, held, targets), other.name);
              }
            }
            if (unlisted.size) {
              const known = await serverList(() => this.bots.pickerThreadsKnown(event.guild, bot, [...unlisted]));
              for (const id of unlisted) if (!known.has(id)) paid.add(id);
              if (paid.size) this.guard.take(bot, viewer.user.id, paid.size);
            }
          }
          if (takesThreads(field)) for (const id of field.multiple ? value as string[] : [value as string]) {
            if (channels.some(channel => channel.id === id)) continue;
            // A free one whose memory ended since is charged as its request goes out, as before. Held at the node's or
            // the address's ceiling: busy, as a member check past the bot's share for pages is (`present`).
            let thread: boolean;
            try { thread = await serverList(() => this.bots.pickerThread(event.guild, bot, id, waiting, paid.has(id) ? undefined : spend)); }
            catch (error) { throw error instanceof DiscordHeldError ? pageBusy(GUARD_BUSY_MS) : error; }
            if (!thread) break;
            targets.channels = channels = [...channels, { id, kind: "thread" }];
          }
        }
        if (field.type === "role" && !empty) targets.roles ??= await serverList(() => this.bots.pickerRoles(event.guild, bot, named("role"), spend, waiting));
        if (field.type === "member" && !scope.preview) targets.members ??= await this.present(bot, viewer.user.id, picked, names, member, waiting);
        if (field.type === "emoji" && pageEmojiId(value)) targets.emojis ??= scope.preview ? [] : await serverList(() => this.bots.pickerEmojis(event.guild, bot, emojis, spend, waiting));
        if (field.type === "picture") {
          waiting();
          await pagePictureProblem(field, value, this.pictures, { bot, guild: event.guild, preview: scope.preview });
        }
        refuse(pagePickerProblem(field, value, targets), field.name);
      }
    }
  }

  /** `turn`: the request's mention lookups, PAGE_MENTION_LOOKUPS at once across all its fetches. */
  private async prepareRun(viewer: GuildViewer, bot: string, scope: Scope, version: number, op: "data" | "method", name: string, args: Record<string, unknown>, id: string, names: PageUserNames = new Map(), turn = turns(PAGE_MENTION_LOOKUPS), request?: { load: () => Promise<Awaited<ReturnType<PageRoutes["load"]>>>; drop?: () => void; budget: PageNameBudget }): Promise<PageAnswer> {
    const { build, event, naming } = await this.checkedInvocation(viewer, bot, scope, version, op, name, args, id, names, request);
    const start = Date.now();
    let outcome;
    try { outcome = await this.bots.runPage(bot, viewer.user.id, build, event); }
    catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, op === "method" ? "outcome_unknown" : "page_unavailable", op === "method" ? "The answer was lost. Retry with the same call id." : "Couldn't load this. Try again.");
    }
    console.info(JSON.stringify({ type: "page_call", bot, method: name, rights: event.call.rights, durationMs: Date.now() - start,
      bytes: Buffer.byteLength(JSON.stringify(outcome.result ?? null)), outcome: outcome.ok ? "ok" : outcome.reason }));
    if (!outcome.ok) {
      // The bot's own no (call.refuse) is words for whoever pressed, so every viewer gets them: cleaned by the host
      // that ran the call, and here again, since this is where they leave. Any other failure's text is the owner's.
      const words = outcome.reason === "refused" ? refusalWords(outcome.error) : null;
      if (words !== null) throw new ApiError(400, "refused", words);
      // "refused" is only ever said with words: without them it is a failure like any other.
      const reason = outcome.reason === "refused" ? "code" : outcome.reason;
      // Busy for the bot's share of its Discord actions: try again once it has room (the dispatcher's 1 to 10 s); a full
      // page queue, in a second.
      const busyMs = reason === "page_calls_queued" ? outcome.retryAfterMs ?? 1_000 : undefined;
      const failed = new ApiError(reason === "outcome_unknown" || reason === "version_changed" ? 409 : reason === "page_forbidden" ? 403 : reason === "page_unavailable" ? 503 : reason === "page_calls_queued" ? 429 : 400, reason ?? "page_failed",
        event.call.rights === "owner" ? outcome.error ?? "Couldn't load this. Try again." : "Couldn't load this. Try again.", undefined,
        reason === "page_unavailable" ? 5 : busyMs !== undefined ? Math.ceil(busyMs / 1000) : undefined);
      throw busyMs !== undefined ? Object.assign(failed, { retryAfterMs: busyMs }) : failed;
    }
    if (op === "method") return { json: JSON.stringify(outcome.result ?? null) };
    const lookup = this.nameLookup(this.memberLookup(event, viewer.user), turn, naming.live, bot, viewer.user.id);
    const answer = this.nameData(outcome.result ?? null, naming, name, names, lookup, scope, viewer.user.id, bot, request?.budget ?? pageNameBudget());
    const ids = pagePictureIds(outcome.result, naming.picturePaths);
    if (ids.size) answer.pictures = { ids, bot, guild: event.guild, preview: scope.preview };
    return answer;
  }

  private nameData(raw: unknown, loaded: Pick<Awaited<ReturnType<PageRoutes["load"]>>, "nameFields" | "level" | "guild">, name: string, names: PageUserNames,
    lookup: (id: string) => Promise<string | null>, scope: Scope, user: string, bot: string, budget: PageNameBudget): PageAnswer {
    // User fields reserve names first, as in kit 3. Every format and every fetch spends the same walk budget.
    const prepared = preparePageUsers(loaded.nameFields, name, raw, names, lookup, budget);
    const ids = pageMentionIds(raw, messageNamePaths(loaded.nameFields, name), budget);
    for (const id of ids.users) pageUserName(names, id, lookup);
    const json = JSON.stringify(raw);
    if (!prepared.found.size && !ids.users.size && !ids.roles.size && !ids.channels.size) return { json };
    // Keep JSON, concrete positions and ids across the wait, not the parsed answer or a walk structure.
    return { json, naming: { prepared, ids, names, level: loaded.level, guild: loaded.guild.id, preview: scope.preview, user, bot } };
  }

  private async finishNames(answer: PageAnswer): Promise<{ json: string; mentions?: PageMentions; pictures?: Record<string, string> }> {
    const { json, naming } = answer;
    const pictures = answer.pictures && this.pictures
      ? await this.pictures.signIds(answer.pictures, answer.pictures.ids) : undefined;
    if (!naming) return { json, ...(pictures ? { pictures } : {}) };
    const { prepared, ids, names, level, guild, preview: isPreview, user, bot } = naming;
    const spend = this.spend(bot, user);
    const resolved = await resolvePageUsers(prepared.found);
    const mentions: PageMentions = {};
    for (const id of ids.users) {
      const found = names.has(id) ? await names.get(id)! : id;
      if (found.startsWith("@")) (mentions.users ??= {})[id] = found.slice(1);
    }
    const preview = isPreview && (ids.roles.size || ids.channels.size)
      ? await this.bots.previewConfigTargets(user, bot).catch(() => null) : null;
    // Read as a picker check reads them (security review A3, finding 1): the pickers' copy, short waits, each request
    // charged to this viewer. Names need no fresh list, so no ids are passed: a mention the copy lacks (a thread, a
    // deleted channel, a made-up id) never makes Discord be asked again before the copy runs out. Discord failing leaves
    // the names out: the fetch still answers.
    if (ids.roles.size) {
      const roles = isPreview ? preview?.displayRoles ?? preview?.roles ?? [] : await this.bots.pageRoles(guild, bot, spend).catch(() => []);
      for (const id of ids.roles) {
        const role = roles.find(role => role.id === id);
        if (role) (mentions.roles ??= {})[id] = { name: role.name, color: role.color };
      }
    }
    if (ids.channels.size) {
      const channels = isPreview ? preview?.channels ?? [] : await this.bots.pickerChannels(guild, bot, [], spend).catch(() => []);
      for (const id of ids.channels) {
        const channel = channels.find(channel => channel.id === id);
        (mentions.channels ??= {})[id] = channel && (level !== "member" || channel.everyoneCanView === true) ? channel.name : null;
      }
    }
    return { ...(pictures ? { pictures } : {}), json: prepared.positions.length ? JSON.stringify(patchPageNames(JSON.parse(json), prepared.positions, resolved)) : json,
      ...(Object.keys(mentions).length ? { mentions } : {}) };
  }

  /**
   * Which of `ids` are in the server, for a call's member fields. Someone the page found in the last minute (`names`,
   * from this viewer's own lookups in this server) counts as found; the rest are asked of Discord one by one, each
   * charged to the viewer before any is asked. Discord failing fails the call, never passes it. What is asked is kept in
   * `names` too, within its 100.
   */
  private async present(bot: string, user: string, ids: ReadonlySet<string>, names: PageUserNames, member: (id: string) => Promise<string | null>, waiting: () => void): Promise<Set<string>> {
    const found = new Set<string>(), ask: string[] = [];
    for (const id of ids) {
      const known = names.get(id);
      if (known !== undefined && typeof known !== "string") waiting();
      if ((await known ?? "").startsWith("@")) found.add(id);
      else ask.push(id);
    }
    if (ask.length) {
      this.guard.take(bot, user, ask.length);
      waiting();
    }
    for (const id of ask) {
      let name: string | null;
      try { name = await member(id); }
      catch (error) {
        // Past the bot's share for pages or the viewer's slice of it: busy, as a call past it is, not a failure to check.
        if (error instanceof PageBusyError) throw pageBusy(error.retryAfterMs);
        throw new ApiError(503, "page_unavailable", "Couldn't check that. Try again shortly.");
      }
      if (name !== null) found.add(id);
      if (!names.has(id) && names.size < 100 && (!names.allowLookup || names.allowLookup())) names.set(id, name ? `@${name}` : id);
    }
    return found;
  }

  /** Emoji browsing costs one page token per request, with the role picker's rights and the field check's shared read. */
  async emojis(source: Viewer, guild: string, bot: string) {
    const viewer = this.asViewer(source);
    this.guard.take(bot, viewer.user.id);
    return this.access.emojis(viewer, guild, bot);
  }

  /**
   * The member search pickers use (GuildAccess.members), charged to the viewer like a page call, before its checks. The
   * same words in the same server are answered from Bots.configMembers' copy for MEMBER_SEARCH_MS.
   */
  async members(source: Viewer, guild: string, bot: string, q: string) {
    const viewer = this.asViewer(source);
    this.guard.take(bot, viewer.user.id);
    return this.access.members(viewer, guild, bot, q);
  }

  async data(source: Viewer, bot: string, input: z.infer<typeof PageDataInput>) {
    const viewer = this.asViewer(source);
    // Here too, so the request answers 400 and not one error for each fetch.
    refuseLiveAs(input);
    this.guard.take(bot, viewer.user.id, Math.max(1, input.fetches.length));
    if (!input.fetches.length) return [];
    const prepared = await this.prepareData(viewer, bot, input);
    const answers = await Promise.all(prepared.map(async answer => answer.ok
      ? { ok: true as const, ...await this.finishNames(answer) } : answer));
    return answers.map(answer => answer.ok ? { ok: true as const, value: JSON.parse(answer.json),
      ...(answer.mentions ? { mentions: answer.mentions } : {}), ...(answer.pictures ? { pictures: answer.pictures } : {}) } : answer);
  }

  private async prepareData(viewer: GuildViewer, bot: string, input: z.infer<typeof PageDataInput>) {
    const names = this.userNames(viewer, bot, input, input.version), turn = turns(PAGE_MENTION_LOOKUPS);
    let loaded: Promise<Awaited<ReturnType<PageRoutes["load"]>>> | undefined;
    const request = { load: () => loaded ??= this.load(viewer, bot, input), drop: () => { loaded = undefined; }, budget: pageNameBudget(input.fetches.length) };
    return Promise.all(input.fetches.map(async fetch => {
      try {
        const answer = await this.prepareRun(viewer, bot, input, input.version, "data", fetch.name, fetch.args, randomUUID(), names, turn, request);
        return { ok: true as const, ...answer };
      }
      catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return { ok: false as const, error: { status: error.status, code: error.code, message: error.message,
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs }
            : error.retryAfter ? { retryAfterMs: error.retryAfter * 1000 } : {}) } };
      }
    }));
  }
  async call(source: Viewer, bot: string, input: z.infer<typeof PageCallInput>) {
    const viewer = this.asViewer(source);
    this.guard.take(bot, viewer.user.id);
    return { ok: true, result: (await this.run(viewer, bot, input, input.version, "method", input.method, input.args, input.id, this.userNames(viewer, bot, input, input.version))).value };
  }
}

/** The pages a viewer at `level` may see of a build, pruned for it (docs/design/pages.md §3, "Pruning"), in order. */
/** `closed` (P8): only the generated Settings page, with no data or methods to reach. */
function viewerPages(build: { pages?: PageTree[]; manifest: import("../types.ts").BotManifest }, level: "owner" | "guildAdmin" | "member", closed = false): PageTree[] {
  const access = closed ? { data: {}, methods: {} } : {
    data: Object.fromEntries(Object.entries(build.manifest.ui?.data ?? {}).map(([name, spec]) => [name, spec.access ?? "owner"])),
    methods: Object.fromEntries(Object.entries(build.manifest.ui?.methods ?? {}).map(([name, spec]) => [name, spec.access ?? "owner"])),
  };
  return sortPages(closed ? compilePages({}, build.manifest).pages : build.pages ?? compilePages({}, build.manifest).pages)
    .map(tree => prunePage(tree, level, access)).filter((tree): tree is PageTree => tree !== null);
}

/**
 * A later check of one request judges by the servers its first check judged by. A request whose first check needed
 * none (an owner) has none, never an empty list: a later check that needs them means its rights changed, so it is
 * refused, and Discord is not asked again with the request's build or inside the bot's turn.
 */
function judgedServers(servers: ListedGuild[] | undefined) {
  return async () => {
    if (!servers) throw new ApiError(403, "page_forbidden", "You no longer have access");
    return servers;
  };
}

/** Runs the calls it is given, at most `most` at once, the rest in the order given as each ends. */
function turns(most: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(call: () => Promise<T>): Promise<T> => {
    // A call that ends hands its place to the next waiting one, so no newcomer slips in between.
    if (running < most) running++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await call(); }
    finally { const next = waiting.shift(); if (next) next(); else running--; }
  };
}

/**
 * A picker check's list of the server's channels or roles. Discord saying the bot's app is no longer there is words for
 * the person (a 409 would have the page offer a reload, which changes nothing); another 409, Discord rate limiting or
 * slow (past the check's short waits: PICKER_WAIT_MS, PICKER_READ_MS), is a failure to check, 503. Anything else (a
 * Discord error, 502) passes as it came.
 */
/** The page's busy answer, as for a call past the bot's share for pages: 429 `page_calls_queued`, with when to ask again. */
const pageBusy = (retryAfterMs: number) => Object.assign(new ApiError(429, "page_calls_queued", "The bot is busy. Try again in a moment.", undefined, Math.ceil(retryAfterMs / 1000)), { retryAfterMs });
/** When a thread check held at the node's or the address's ceiling may ask again: the guard's count falls as refusals age out. */
const GUARD_BUSY_MS = 5_000;

async function serverList<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 409 && error.code === "app_not_installed") throw new ApiError(400, "field_invalid", "The bot isn't in this server any more.");
    if (error.status === 409 || error.code === "rate_limited" || error.code === "discord_unavailable") throw new ApiError(503, "page_unavailable", "Couldn't check that. Try again shortly.", undefined, 5);
    throw error;
  }
}

/** What a tab from before kits is told on a page that needs one: an ordinary Text, as the compiler writes one. */
const RELOAD_LINE: PageNode = { t: "Text", p: {}, c: [{ lit: "Reload this tab to see the whole page." }] };
/** The kit a tab draws. Missing, empty or invalid values mean a tab from before kits. */
export function pageKit(request: Request): number {
  const kit = Number(new URL(request.url).searchParams.get("kit"));
  return Number.isInteger(kit) && kit >= 1 ? kit : 1;
}

export function pageScope(request: Request): Scope {
  const query = new URL(request.url).searchParams;
  const preview = query.get("preview");
  if (preview !== null && preview !== "true" && preview !== "false") throw badRequest("preview must be true or false");
  const as = query.has("as") ? viewAs.safeParse(query.get("as")) : null;
  if (as && !as.success) throw badRequest("as must be owner, admin or member");
  return { guild: query.get("guild") || null, preview: preview === "true", ...(as ? { as: as.data } : {}) };
}

export function publicPageScope(request: Request): Scope {
  const scope = pageScope(request);
  refusePublicPreview(scope);
  return scope;
}

export const PageSummary = z.object({
  id: z.string(), title: z.string(),
  access: z.enum(["owner", "guildAdmin", "member"]).describe("Who the page is for: the bot's owner, its servers' admins, or their members"),
  sourceHash: z.string().describe("The page's change id, the same as its tree's sourceHash: it is new whenever the page's file changes"),
  generated: z.boolean().optional().describe("true on the Settings page made from the bot's settings, when its code has no page of its own"),
  activity: z.literal(true).optional().describe("true on the page that opens first when someone opens the bot inside Discord"),
}).meta({ id: "PageSummary" });
export const PageView = z.object({ tree: z.unknown(), version: z.number(), config: z.record(z.string(), z.unknown()), warnings: z.array(z.string()).optional(), imageHost: z.string().optional(), pictureHost: z.string().optional(), pictures: z.boolean() }).meta({ id: "PageView" });
export const PageDataResult = z.union([
  z.object({ ok: z.literal(true), value: z.unknown(), pictures: z.record(z.string(), z.string()).optional(), mentions: z.object({
    users: z.record(z.string(), z.string()).optional(),
    roles: z.record(z.string(), z.object({ name: z.string(), color: z.number().int() })).optional(),
    channels: z.record(z.string(), z.string().nullable()).optional(),
  }).optional().describe("Names from this server for Message, markdown text and role displays. Missing people and roles are left out. A channel this viewer cannot see is null.") }),
  z.object({ ok: z.literal(false), error: z.object({ status: z.number(), code: z.string(), message: z.string(), retryAfterMs: z.number().optional() }) }),
]).meta({ id: "PageDataResult" });
export const PageCallResult = z.object({ ok: z.literal(true), result: z.unknown().optional() }).meta({ id: "PageCallResult" });
