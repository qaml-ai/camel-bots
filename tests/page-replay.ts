// Recorded answers for pictures of a template module's dashboard page (templates/README.md, "Pictures of a module's
// page"). `recordPage` runs the module's real handlers on a seeded server in TemplateRig, as camel calls them for the
// bot's owner, and keeps every answer the page would fetch: its first state, each filter's choices and a second page,
// and each Window's fetches for every row of every list that opens it. The web mock serves the compiled page with them
// (`?mockPages=replay-<module>`, web/src/api/mock/pages-replay.ts). `replayProblems` says when a recording no longer fits
// its module (tests/page-replay.test.ts). Seeds are tests/page-replay-seeds/<module>.ts; scripts/replay-record.ts writes
// the files.
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { messageNamePaths, pageMentionIds, type PageMentions } from "../src/api/page-fields.ts";
import { pageNameBudget, pageNames, patchPageNames } from "../src/api/page-paths.ts";
import { pageUserName, preparePageUsers, resolvePageUsers, type PageUserNames } from "../src/api/page-users.ts";
import { PREVIEW_ROLES } from "../src/app/preview.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { jsonValueProblem, type JsonSchema } from "../src/shared/bot-ui.ts";
import { CONFIG_CHANNEL_KINDS } from "../src/shared/bot-config.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolvePath, resolveValue, type PageAccess, type PageDataFetch, type PageNode, type PageProp, type PageTree } from "../src/shared/pages/tree.ts";
import { assembleTemplate, TEMPLATES } from "../src/templates/assemble.ts";
import type { ReleasedHandler, ReleasedUi } from "../src/templates/released-ui.ts";
import { checkBotClean, IDS, PAGE_PEOPLE, TemplateRig } from "./template-harness.ts";

export type Args = Record<string, unknown>;
/** One `bot.data(name, args)` the page sends, its args as sent. */
export interface ReplayFetch { name: string; args: Args }
/** One method a seed presses after every read is recorded, to keep its `{ done }` words. */
export interface ReplayPress { method: string; args: Args }
/**
 * Names the server adds for ids in answers (`format="user"` fields, and mentions in messages, markdown, roles and
 * channels), beyond the rig's own: its people (PAGE_PEOPLE) and the test server's roles (PREVIEW_ROLES). The rig's
 * server names no channels, so a channel the seed doesn't name is one the viewer can't see (null), as live.
 * The rest is the server's own lists, which the web mock's pickers answer with (`Replay.server`): `channels` (all of
 * them, in order; `kinds` says which aren't text), `roles`, `members` (everyone still in the server, by id; the rig's
 * own people when a seed names none; their names stay out of the answers, which keep the ids a page sends back) and `emojis`.
 */
export type ReplayChannelKind = (typeof CONFIG_CHANNEL_KINDS)[number];
export interface ReplayNames {
  users?: Record<string, string>; roles?: Record<string, { name: string; color: number }>; channels?: Record<string, string>;
  kinds?: Record<string, ReplayChannelKind>; members?: Record<string, string>; emojis?: Array<{ id: string; name: string; animated?: boolean }>;
}
/** The recorded server's lists, as the mock's channel, role, member and emoji pickers answer (web/src/api/types.ts ConfigTargets). */
export interface ReplayServer {
  channels: Array<{ id: string; name: string; kind: ReplayChannelKind; category: string | null }>;
  roles: Array<{ id: string; name: string; color: number }>;
  members: Array<{ id: string; name: string; username: string; avatar: string | null }>;
  emojis: Array<{ id: string; name: string; animated: boolean }>;
}
/** What a seed gives beside its server, once it knows the ids it made. */
export interface SeedResult { extra?: ReplayFetch[]; press?: ReplayPress[]; names?: ReplayNames }

/** A module's seed (tests/page-replay-seeds/<module>.ts: default export, and another recording of it by name, `<module>-<variant>`). */
export interface ReplaySeed {
  /** The catalog module whose page is pictured: the page's id is the same. */
  module: string;
  /** Other catalog modules the bot needs beside it. */
  modules?: string[];
  /** Makes a busy server: events where cheap, `rig.exec` for bulk. Enough for a page and a half of each list. */
  seed(rig: TemplateRig): Promise<SeedResult | void>;
  /** More fetches to record than the page makes by itself (a search word, say). */
  extra?: ReplayFetch[];
  /** Presses, run after every read; their `{ done }` words are kept. */
  press?: ReplayPress[];
  /** Words typed into every searchable list's search box: each list's fetch with that `q` is recorded, and the pictures show the result ("no match" included). */
  search?: string[];
  names?: ReplayNames;
}

export interface ReplayAnswer { name: string; args: Args; value: unknown; mentions?: PageMentions }
export interface ReplayDone { method: string; args: Args; done: string }
/** A recording, as web/src/api/mock/replay/<module>.json holds it. */
export interface Replay {
  module: string;
  /** Present when the bot has other modules beside it. */
  modules?: string[];
  /** When the reads were made (epoch ms): the mock moves every time in the answers by how long ago that was. */
  recordedAt: number;
  tree: PageTree;
  /** The words searched (ReplaySeed.search): the pictures type each into every list with a search box. */
  search?: string[];
  /** The test server's channels, roles, people and emojis, for the mock's pickers: a Form's channel and role Fields name what they hold. */
  server: ReplayServer;
  /** Who may call each handler the page uses, as the bot's manifest says (core's compose: guildAdmin with Manage Server). */
  access: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> };
  /** Each data handler's answer before the module's tables exist: what the mock gives a fetch it has no recording for. */
  empty: Record<string, unknown>;
  answers: ReplayAnswer[];
  done: ReplayDone[];
}

export const REPLAY_DIR = fileURLToPath(new URL("../web/src/api/mock/replay/", import.meta.url));
export const replayFile = (module: string) => posix.join(REPLAY_DIR, `${module}.json`);
/**
 * The one command that records a module again (every recording of it, variants too), on the pool, and brings its files
 * back (all of them without a module). `<module>-<variant>` records that one.
 */
export const recordCommand = (module = "") =>
  `scripts/sprite-test --dirty --artifacts=web/src/api/mock/replay --output=/tmp/replay HEAD npm run replay:record${module ? ` -- ${module}` : ""} && cp /tmp/replay/shard-1/${module ? `${module}*` : "*"}.json web/src/api/mock/replay/`;
/** As the recordings are kept: two spaces, one newline at the end. */
export const replayJson = (replay: Replay) => `${JSON.stringify(replay, null, 2)}\n`;
export const readReplay = (module: string): Replay => JSON.parse(readFileSync(replayFile(module), "utf8")) as Replay;

/** A value with its object keys sorted, at every depth: args compare as this. */
export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted((value as Record<string, unknown>)[key])]));
}
export const keyOf = (name: string, args: Args) => `${name} ${JSON.stringify(sorted(args))}`;

// ── The fetches a page makes, as the web's renderer makes them (web/src/pages/discord/bot/page: host.ts fetchArgs,
//    controls.tsx controlsOf, firstState and listArgs). web/src/api/mock/pages-replay.test.ts holds the mock to the
//    renderer's own functions. ──

const lit = (prop: PageProp | undefined) => (prop && "lit" in prop ? prop.lit : undefined);
const dataIndexOf = (prop: PageProp | undefined) => (prop && !("args" in prop) && "data" in prop ? prop.data : undefined);

/** A fetch's compiled args resolved (in a Window, its row): null when a row field it needs is missing, so it isn't sent. */
export function fetchArgsOf(fetch: PageDataFetch, row?: unknown): Args | null {
  const args: Args = {};
  for (const [name, value] of Object.entries(fetch.args)) {
    // Template pages read no settings: a `config.KEY` is resolved against none, as a bot without settings has.
    const resolved = resolveValue(value, { config: {}, row });
    if (value && typeof value === "object" && "row" in value && resolved === undefined) return null;
    if (resolved !== undefined) args[name] = resolved;
  }
  return args;
}

interface Controls { searchable: boolean; paged: boolean; limit: number; filters: Array<{ name: string; values: unknown[]; from?: string }> }
/** A List's or Table's search, filters and pages (controls.tsx controlsOf), or null: it fetches as compiled. */
function controlsOf(node: PageNode): Controls | null {
  const props: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(node.p ?? {})) if (!("args" in prop)) props[name] = resolveValue(prop, { config: {} });
  const paged = props.paged === true;
  const search = typeof props.search === "string" || props.search === true;
  const filters = (Array.isArray(props.filters) ? props.filters : []).flatMap((filter: unknown) => {
    if (!filter || typeof filter !== "object") return [];
    const f = filter as Record<string, unknown>;
    if (typeof f.name !== "string") return [];
    if (typeof f.choices === "string" && f.choices) return [{ name: f.name, values: [], from: f.choices }];
    const values = (Array.isArray(f.choices) ? f.choices : []).flatMap((choice: unknown) => (choice && typeof choice === "object" && "value" in choice ? [(choice as { value: unknown }).value] : [])).slice(0, PAGE_LIMITS.filterChoices);
    return values.length ? [{ name: f.name, values }] : [];
  });
  if (!paged && !search && !filters.length) return null;
  const given = typeof props.limit === "number" && Number.isFinite(props.limit) ? Math.floor(props.limit) : paged ? PAGE_LIMITS.pageRows : PAGE_LIMITS.rowsDefault;
  return { searchable: search, paged, limit: Math.min(PAGE_LIMITS.rows, Math.max(1, given)), filters };
}
/** What a list's controls write over its fetch's args (controls.tsx listArgs): each filter's pick (its first choice), and the page. */
function listArgs(controls: Controls, picks: Args = {}, page = 1): Args {
  const args: Args = {};
  for (const filter of controls.filters) {
    if (Object.hasOwn(picks, filter.name)) args[filter.name] = picks[filter.name];
    else if (!filter.from) args[filter.name] = filter.values[0];
  }
  if (controls.paged) Object.assign(args, { page, limit: controls.limit });
  return args;
}
const rowsAt = (value: unknown, path: readonly (string | number)[]) => {
  const rows = resolvePath(value, path);
  return Array.isArray(rows) ? rows : [];
};
/** A paged list's `total`, beside its `rows`. */
function totalAt(value: unknown, path: readonly (string | number)[]): number {
  const total = path.at(-1) === "rows" ? resolvePath(value, [...path.slice(0, -1), "total"]) : undefined;
  return typeof total === "number" ? total : 0;
}
/** Kit 4: a filter whose choices the answer names (`choices: "items"`), beside its rows. */
function choicesAt(value: unknown, path: readonly (string | number)[], field: string): unknown[] {
  const at = path.at(-1) === "rows" ? resolvePath(value, [...path.slice(0, -1), field]) : undefined;
  return (Array.isArray(at) ? at : []).flatMap((choice: unknown) => (choice && typeof choice === "object" && "value" in choice ? [(choice as { value: unknown }).value] : [])).slice(0, PAGE_LIMITS.filterChoices);
}
/** Every `tree.data` index a subtree reads, at any depth (props, args, values, row templates). */
function indexesIn(node: PageNode, into = new Set<number>()): Set<number> {
  const value = (prop: PageProp) => {
    if ("args" in prop) { for (const one of Object.values(prop.args)) if ("data" in one) into.add(one.data); }
    else if ("data" in prop) into.add(prop.data);
  };
  for (const prop of Object.values(node.p ?? {})) value(prop);
  for (const child of node.c ?? []) isPageNode(child) ? indexesIn(child, into) : value(child);
  if (node.row) indexesIn(node.row, into);
  return into;
}
/** The Lists and Tables in a subtree, Windows left out. */
function listsIn(node: PageNode, into: PageNode[] = []): PageNode[] {
  if (node.t === "Window") return into;
  if (node.t === "List" || node.t === "Table") into.push(node);
  for (const child of node.c ?? []) if (isPageNode(child)) listsIn(child, into);
  if (node.row) listsIn(node.row, into);
  return into;
}
function windowsIn(node: PageNode, into = new Map<string, PageNode>()): Map<string, PageNode> {
  const id = node.t === "Window" ? lit(node.p?.id) : undefined;
  if (typeof id === "string") into.set(id, node);
  for (const child of node.c ?? []) if (isPageNode(child)) windowsIn(child, into);
  if (node.row) windowsIn(node.row, into);
  return into;
}

/** Why the page needs a fetch, and whether it must have a recording (its first state and its Windows) or may not. */
export interface Need { required: boolean; why: string }
/** Where the walk gets its answers: recorded as it goes (recordPage), or looked up in a recording (replayProblems). */
export interface PageStore {
  get(fetch: ReplayFetch, need: Need): Promise<unknown>;
  answers(): readonly ReplayAnswer[];
}

/**
 * Every fetch the page makes, asked of `store` in order: each fetch at the page's first state (each list's with its
 * first filters and page one); with `variants`, each list's second page when its total says there is one, and each of
 * its filters' other choices at page one and two; `extra`; then, for each row of every answer held for a list that
 * opens a Window, that Window's fetches with the row (its lists at their first state).
 */
export async function walkPage(tree: PageTree, store: PageStore, options: { variants?: boolean; extra?: readonly ReplayFetch[]; search?: readonly string[] } = {}): Promise<void> {
  const lists = listsIn(tree.root), windows = windowsIn(tree.root);
  const show = (fetch: ReplayFetch) => `${fetch.name} ${JSON.stringify(sorted(fetch.args))}`;
  for (const fetch of tree.data) {
    const args = fetchArgsOf(fetch);
    if (args) await store.get({ name: fetch.name, args }, { required: true, why: `${show({ name: fetch.name, args })}, a fetch of the page as it opens` });
  }
  const at = (list: PageNode) => {
    const of = list.p?.of, index = dataIndexOf(of), fetch = index === undefined ? undefined : tree.data[index];
    const base = fetch ? fetchArgsOf(fetch) : null;
    return fetch && base && of && "data" in of ? { fetch, base, path: of.path, controls: controlsOf(list) } : null;
  };
  for (const list of lists) {
    const found = at(list);
    if (!found?.controls) continue;
    const { fetch, base, path, controls } = found;
    const get = (picks: Args, page: number, need: Need | ((args: ReplayFetch) => Need)) => {
      const asked = { name: fetch.name, args: { ...base, ...listArgs(controls, picks, page) } };
      return store.get(asked, typeof need === "function" ? need(asked) : need);
    };
    const first = await get({}, 1, asked => ({ required: true, why: `${show(asked)}, a list as the page opens` }));
    if (!options.variants) continue;
    const variant = { required: false, why: "a filter or page" };
    const more = (value: unknown) => controls.paged && totalAt(value, path) > controls.limit;
    if (more(first)) await get({}, 2, variant);
    for (const filter of controls.filters) {
      for (const value of filter.from ? choicesAt(first, path, filter.from) : filter.values.slice(1)) {
        const one = await get({ [filter.name]: value }, 1, variant);
        if (more(one)) await get({ [filter.name]: value }, 2, variant);
      }
    }
  }
  for (const list of lists) {
    const found = at(list);
    if (!found?.controls?.searchable) continue;
    for (const q of options.search ?? []) await store.get({ name: found.fetch.name, args: { ...found.base, ...listArgs(found.controls), q } }, { required: false, why: "a seed's search word" });
  }
  for (const fetch of options.extra ?? []) await store.get(fetch, { required: false, why: "a seed's extra fetch" });
  for (const list of lists) {
    const opens = lit(list.p?.opens), window = typeof opens === "string" ? windows.get(opens) : undefined, found = at(list);
    if (!window?.row || !found) continue;
    const { fetch, base, path, controls } = found;
    // The answers of this list: its fetch, with its own args (anything else is another list's) and its controls' any.
    const own = new Set(["page", "limit", "q", ...(controls?.filters.map(filter => filter.name) ?? [])]);
    const mine = (args: Args) => Object.keys(args).every(key => own.has(key) || Object.hasOwn(base, key))
      && Object.keys(base).every(key => own.has(key) || JSON.stringify(sorted(args[key])) === JSON.stringify(sorted(base[key])));
    const answers = store.answers().filter(answer => answer.name === fetch.name && mine(answer.args));
    const indexes = [...indexesIn(window.row)].sort((a, b) => a - b), inside = listsIn(window.row);
    for (const answer of answers) {
      for (const row of rowsAt(answer.value, path)) {
        const why = (asked: ReplayFetch) => ({ required: true, why: `${show(asked)}, the ${opens} window for a row of ${show(answer)}` });
        for (const index of indexes) {
          const args = fetchArgsOf(tree.data[index]!, row);
          if (args) await store.get({ name: tree.data[index]!.name, args }, why({ name: tree.data[index]!.name, args }));
        }
        for (const inner of inside) {
          const index = dataIndexOf(inner.p?.of), controls = controlsOf(inner);
          const args = index === undefined || !controls ? null : fetchArgsOf(tree.data[index]!, row);
          if (!args || !controls || index === undefined) continue;
          const asked = { name: tree.data[index]!.name, args: { ...args, ...listArgs(controls) } };
          await store.get(asked, why(asked));
        }
      }
    }
  }
}

// ── The module, compiled ──

/** The bot of a module (and the modules it needs), checked as camel-builder checks it: its page, and what camel knows of each handler. */
export async function compiledPage(module: string, modules: readonly string[], pool: LocalWorkerdExec) {
  const { files } = await assembleTemplate([module, ...modules]);
  const checked = await checkBotClean(files, { pool });
  if (checked.problems.length) throw new Error(`${module}'s bot doesn't pass its check:\n${checked.problems.join("\n")}`);
  const tree = checked.pages?.find(page => page.id === module);
  if (!tree) throw new Error(`${module} has no dashboard page (templates/lib/${module}/page.tsx)`);
  const ui = checked.manifest?.ui ?? { data: {}, methods: {} };
  const access = {
    data: Object.fromEntries([...new Set(tree.data.map(fetch => fetch.name))].sort().map(name => [name, ui.data[name]?.access ?? "owner"])),
    methods: Object.fromEntries([...tree.methods].sort().map(name => [name, ui.methods[name]?.access ?? "owner"])),
  };
  const empty: Record<string, unknown> = {};
  for (const name of Object.keys(access.data)) {
    const [id, own] = ownerOf(name, [module, ...modules]);
    const entry = id ? (await moduleUi(id)).data?.[own] : undefined;
    if (entry && "empty" in entry) empty[name] = JSON.parse(JSON.stringify(entry.empty));
  }
  return { files, tree, access, empty };
}

/** A bot's handler name (`moderation_cases`) as its module's id and its own name there (`cases`). */
function ownerOf(name: string, modules: readonly string[]): [string | undefined, string] {
  const id = [...modules].sort((a, b) => b.length - a.length).find(one => name.startsWith(`${one}_`));
  return [id, id ? name.slice(id.length + 1) : name];
}
type ModuleUi = { data?: Record<string, { empty?: unknown }>; methods?: Record<string, unknown> };
/** A module's page handlers as its index.ts declares them (as src/templates/released-ui.ts currentUi reads them). */
async function moduleUi(id: string): Promise<ModuleUi> {
  const module = (await import(pathToFileURL(posix.join(TEMPLATES, "lib", id, "index.ts")).href)).default as { ui?: ModuleUi } | undefined;
  return module?.ui ?? {};
}

// ── Recording ──

/** The rig's own people in its first server, by id (PAGE_PEOPLE), as the server names them for a page. */
const RIG_PEOPLE: Record<string, string> = Object.fromEntries(Object.values(PAGE_PEOPLE).filter(person => person.guild === IDS.guildA && person.holds !== null).map(person => [person.user.id, person.user.name]));
const RIG_ROLES: Record<string, { name: string; color: number }> = Object.fromEntries(PREVIEW_ROLES.map(role => [role.id, { name: role.name, color: role.color }]));

type Names = Required<Pick<ReplayNames, "users" | "roles" | "channels">>;

/** The server's lists for the mock's pickers: its channels and roles as `names` has them, and the people in it. */
export function serverOf(names: ReplayNames & Names): ReplayServer {
  return {
    channels: Object.entries(names.channels).map(([id, name]) => ({ id, name, kind: names.kinds?.[id] ?? "text", category: null })),
    roles: Object.entries(names.roles).map(([id, role]) => ({ id, name: role.name, color: role.color })),
    members: Object.entries(names.members ?? RIG_PEOPLE).map(([id, name]) => ({ id, name, username: name.toLowerCase().replace(/\s+/g, "_"), avatar: null })),
    emojis: (names.emojis ?? []).map(emoji => ({ id: emoji.id, name: emoji.name, animated: emoji.animated ?? false })),
  };
}

/**
 * An answer as the server sends it to the page (src/api/page-routes.ts nameData and finishNames, through its own pure
 * functions): ids in `format="user"` fields become "@name", and the ids mentioned in messages, markdown, roles and
 * channels are named beside it (`mentions`). Someone the server can't name keeps their id, as live.
 */
async function named(tree: PageTree, name: string, raw: unknown, names: Names): Promise<{ value: unknown; mentions?: PageMentions }> {
  const fields = pageNames([tree]), budget = pageNameBudget(), cache: PageUserNames = new Map();
  const lookup = async (id: string) => names.users[id] ?? null;
  const prepared = preparePageUsers(fields, name, raw, cache, lookup, budget);
  const ids = pageMentionIds(raw, messageNamePaths(fields, name), budget);
  for (const id of ids.users) pageUserName(cache, id, lookup);
  const resolved = await resolvePageUsers(prepared.found);
  const mentions: PageMentions = {};
  for (const id of ids.users) {
    const found = cache.has(id) ? await cache.get(id)! : id;
    if (found.startsWith("@")) (mentions.users ??= {})[id] = found.slice(1);
  }
  for (const id of ids.roles) if (names.roles[id]) (mentions.roles ??= {})[id] = names.roles[id]!;
  for (const id of ids.channels) (mentions.channels ??= {})[id] = names.channels[id] ?? null;
  const value = prepared.positions.length ? patchPageNames(JSON.parse(JSON.stringify(raw)), prepared.positions, resolved) : raw;
  return { value, ...(Object.keys(mentions).length ? { mentions } : {}) };
}

/** The recorder's store: each fetch asked of the module's real handler once, as the bot's owner (Ada) in the first server. */
class Recording implements PageStore {
  readonly held = new Map<string, ReplayAnswer>();
  private readonly rig: TemplateRig;
  private readonly tree: PageTree;
  private readonly names: Names;
  constructor(rig: TemplateRig, tree: PageTree, names: Names) {
    this.rig = rig;
    this.tree = tree;
    this.names = names;
  }
  async get(fetch: ReplayFetch): Promise<unknown> {
    const key = keyOf(fetch.name, fetch.args), had = this.held.get(key);
    if (had) return had.value;
    const run = await this.rig.pageAs("owner", "data", fetch.name, fetch.args);
    if (!run.outcome.ok) throw new Error(`${key}: ${run.outcome.reason ?? "failed"}: ${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
    const answer = await named(this.tree, fetch.name, run.outcome.result ?? null, this.names);
    this.held.set(key, { name: fetch.name, args: sorted(fetch.args) as Args, ...answer });
    return answer.value;
  }
  answers() { return [...this.held.values()]; }
}

/**
 * A module's page and its real handlers' answers on the server `seed` makes, as camel calls them: never typed by hand.
 * Every read is made first; the presses after, on the same server.
 */
export async function recordPage(spec: ReplaySeed, options: { pool?: LocalWorkerdExec } = {}): Promise<Replay> {
  const pool = options.pool ?? new LocalWorkerdExec();
  const modules = spec.modules ?? [];
  try {
    const { files, tree, access, empty } = await compiledPage(spec.module, modules, pool);
    const rig = await TemplateRig.start(files, pool);
    try {
      const made = (await spec.seed(rig)) ?? {};
      const names: ReplayNames & Names = {
        users: { ...RIG_PEOPLE, ...spec.names?.users, ...made.names?.users },
        roles: { ...RIG_ROLES, ...spec.names?.roles, ...made.names?.roles },
        channels: { ...spec.names?.channels, ...made.names?.channels },
        kinds: { ...spec.names?.kinds, ...made.names?.kinds },
        members: made.names?.members ?? spec.names?.members,
        emojis: made.names?.emojis ?? spec.names?.emojis,
      };
      const recordedAt = Date.now();
      const store = new Recording(rig, prunePage(tree, "owner", access) ?? tree, names);
      await walkPage(tree, store, { variants: true, extra: [...spec.extra ?? [], ...made.extra ?? []], search: spec.search });
      const done: ReplayDone[] = [];
      for (const press of [...spec.press ?? [], ...made.press ?? []]) {
        const run = await rig.pageAs("owner", "method", press.method, press.args);
        const words = (run.outcome.result as { done?: unknown } | null | undefined)?.done;
        if (!run.outcome.ok || typeof words !== "string") throw new Error(`press ${keyOf(press.method, press.args)}: ${run.outcome.ok ? `answered ${JSON.stringify(run.outcome.result)}, not { done }` : `${run.outcome.reason}: ${run.outcome.error}`}`);
        done.push({ method: press.method, args: sorted(press.args) as Args, done: words });
      }
      return { module: spec.module, ...(modules.length ? { modules: [...modules] } : {}), recordedAt, tree, ...(spec.search?.length ? { search: spec.search } : {}), server: serverOf(names), access, empty, answers: store.answers(), done };
    } finally {
      rig.close();
    }
  } finally {
    if (!options.pool) pool.close();
  }
}

// ── Staleness ──

/** The check's store: the recording's answers, and a problem for each fetch the page needs that it has none for. */
class Lookup implements PageStore {
  readonly missing = new Set<string>();
  private readonly replay: Replay;
  private readonly index: Map<string, ReplayAnswer>;
  constructor(replay: Replay) {
    this.replay = replay;
    this.index = new Map(replay.answers.map(answer => [keyOf(answer.name, answer.args), answer]));
  }
  async get(fetch: ReplayFetch, need: Need): Promise<unknown> {
    const found = this.index.get(keyOf(fetch.name, fetch.args));
    if (!found && need.required) this.missing.add(`no answer recorded for ${need.why}`);
    return found?.value;
  }
  answers() { return this.replay.answers; }
}

const NO_INPUT: JsonSchema = { type: "object", properties: {} };
/** A bot's handler, as currentUi has its module's: by the module's own name. */
function handlerOf(ui: ReleasedUi, modules: readonly string[], op: "data" | "methods", name: string): ReleasedHandler | undefined {
  const [id, own] = ownerOf(name, modules);
  return id ? ui[id]?.[op]?.[own] : undefined;
}

/** What is wrong with a recording's server lists: none, a kind that isn't one, a repeated id, or a name in an answer's mentions that the lists don't hold. */
export function serverProblems(replay: Replay): string[] {
  const server = replay.server, problems: string[] = [];
  if (!server) return ["the recording has no server lists (channels, roles, people) for the pickers"];
  const kinds: readonly string[] = CONFIG_CHANNEL_KINDS;
  for (const [what, list] of Object.entries({ channels: server.channels, roles: server.roles, members: server.members, emojis: server.emojis })) {
    if (!Array.isArray(list)) { problems.push(`the server's ${what} aren't a list`); continue; }
    if (what !== "emojis" && !list.length) problems.push(`the server has no ${what}`);
    if (new Set(list.map(one => one.id)).size !== list.length) problems.push(`the server's ${what} repeat an id`);
  }
  for (const channel of server.channels ?? []) if (!kinds.includes(channel.kind)) problems.push(`channel ${channel.id} has the kind ${JSON.stringify(channel.kind)}`);
  for (const answer of replay.answers) {
    const at = keyOf(answer.name, answer.args);
    for (const [id, name] of Object.entries(answer.mentions?.channels ?? {})) {
      if (name !== null && !server.channels?.some(channel => channel.id === id && channel.name === name)) problems.push(`${at} names channel ${id} ${name}, which the server's channels don't hold`);
    }
    for (const [id, role] of Object.entries(answer.mentions?.roles ?? {})) {
      if (!server.roles?.some(one => one.id === id && one.name === role.name && one.color === role.color)) problems.push(`${at} names role ${id} ${role.name}, which the server's roles don't hold`);
    }
  }
  return problems;
}

/**
 * What no longer fits in a recording, against its module now (`current`: compiledPage's answer, and currentUi()):
 * the page's compiled tree, the handlers' access and empty answers, each recorded answer against its handler's output
 * and its args against its input, each press likewise, and a recording for every fetch the page makes at its first
 * state and for every Window fetch of each recorded row that opens one. Empty when it all still fits.
 */
export async function replayProblems(replay: Replay, current: { tree: PageTree; access: Replay["access"]; empty: Replay["empty"] }, ui: ReleasedUi): Promise<string[]> {
  const modules = [replay.module, ...replay.modules ?? []];
  const problems: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
  if (!same(replay.tree, current.tree)) problems.push(`the page's compiled tree changed (templates/lib/${replay.module}/page.tsx)`);
  if (!same(replay.access, current.access)) problems.push(`who may call the page's handlers changed: ${JSON.stringify(current.access)}`);
  if (!same(replay.empty, current.empty)) problems.push(`a data handler's empty answer changed: ${JSON.stringify(current.empty)}`);
  problems.push(...serverProblems(replay));
  for (const answer of replay.answers) {
    const handler = handlerOf(ui, modules, "data", answer.name), at = keyOf(answer.name, answer.args);
    if (!handler) { problems.push(`${at}: there is no data handler ${answer.name} now`); continue; }
    const takes = jsonValueProblem((handler.input ?? NO_INPUT) as unknown as JsonSchema, answer.args);
    if (takes) problems.push(`${at}: its args don't fit the handler's input now: ${takes}`);
    const gives = handler.output ? jsonValueProblem(handler.output as unknown as JsonSchema, answer.value, Infinity) : null;
    if (gives) problems.push(`${at}: its answer doesn't fit the handler's output now: ${gives}`);
  }
  for (const press of replay.done) {
    const handler = handlerOf(ui, modules, "methods", press.method), at = keyOf(press.method, press.args);
    if (!handler) { problems.push(`${at}: there is no method ${press.method} now`); continue; }
    const takes = jsonValueProblem((handler.input ?? NO_INPUT) as unknown as JsonSchema, press.args);
    if (takes) problems.push(`${at}: its args don't fit the method's input now: ${takes}`);
    const gives = handler.output ? jsonValueProblem(handler.output as unknown as JsonSchema, { done: press.done }, Infinity) : null;
    if (gives) problems.push(`${at}: { done } doesn't fit the method's output now: ${gives}`);
  }
  const lookup = new Lookup(replay);
  await walkPage(current.tree, lookup);
  problems.push(...lookup.missing);
  return problems;
}
