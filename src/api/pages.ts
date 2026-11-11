import type { BotManifest } from "../types.ts";
import type { Db } from "../db.ts";
import { checkPageUserPaths, compilePage, type PageCompileResult, type PageContext } from "../shared/pages/compile.ts";
import { isServerField, type ConfigSchema } from "../shared/bot-config.ts";
import type { BotUi } from "../shared/bot-ui.ts";
import { PAGE_LIMITS, prunePage, type PageTree } from "../shared/pages/tree.ts";

type PageAvailability = { member: boolean; manager: boolean };
const releasedAvailability = new WeakMap<Db, Map<string, Promise<PageAvailability>>>();

/** About and shared-server lists share both levels by bot and release. Keep at most 500 entries per database, oldest first. */
export async function releasedPageAvailability(db: Db, bot: string, version: number | null): Promise<PageAvailability> {
  if (version === null) return { member: false, manager: false };
  let cache = releasedAvailability.get(db);
  if (!cache) { cache = new Map(); releasedAvailability.set(db, cache); }
  const key = JSON.stringify([bot, version]);
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = db.query<{ pages: PageTree[] | null; manifest: BotManifest }>(
    "select pages, manifest from bot_versions where bot = $1 and version = $2", [bot, version],
  ).then(({ rows: [release] }) => ({
    member: !!release && hasPageAt(release.pages, release.manifest.ui, release.manifest.config, "member"),
    manager: !!release && hasPageAt(release.pages, release.manifest.ui, release.manifest.config, "guildAdmin"),
  }));
  cache.set(key, pending);
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  try { return await pending; }
  catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}

/** Whether a released page survives for this viewer, or server settings supply the generated page. */
export function hasPageAt(pages: PageTree[] | null, ui: BotUi | null | undefined, config: ConfigSchema | null | undefined, level: "owner" | "guildAdmin" | "member"): boolean {
  const serverSettings = Object.values(config ?? {}).some(isServerField);
  return pages?.length
    ? pages.some(page => (!isGeneratedPage(page) || serverSettings) && prunePage(page, level, { data: Object.fromEntries(Object.entries(ui?.data ?? {}).map(([key, spec]) => [key, spec.access])), methods: Object.fromEntries(Object.entries(ui?.methods ?? {}).map(([key, spec]) => [key, spec.access])) }) !== null)
    : level !== "member" && serverSettings;
}

/** The page a bot with no `ui/` files gets: its settings, for its servers' admins. */
const GENERATED_PAGE = 'import { Page, Settings } from "@camel/ui"; export default (<Page title="Settings" access="guildAdmin"><Settings /></Page>);';

/** Compile against the loaded backend declaration, identically for checks, previews and releases. */
export function compilePages(files: Record<string, string>, manifest: BotManifest) {
  const pages: PageTree[] = [];
  const compiled: Array<{ path: string; result: Extract<PageCompileResult, { ok: true }> }> = [];
  const problems: { file: string; line: number; message: string }[] = [];
  const warnings: string[] = [];
  const entries = Object.entries(files).filter(([path]) => path.startsWith("ui/")).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > PAGE_LIMITS.pages) {
    problems.push({ file: entries[PAGE_LIMITS.pages][0], line: 1, message: `A bot can have at most ${PAGE_LIMITS.pages} pages; combine or remove pages.` });
    return { pages, problems, warnings };
  }
  if (!entries.length) entries.push(["ui/index.tsx", GENERATED_PAGE]);
  for (const [path, source] of entries) {
    // P2 has already validated these closed JSON schemas. The compiler accepts an open schema record.
    const result = compilePage(path, source, {
      config: Object.keys(manifest.config ?? {}),
      data: (manifest.ui?.data ?? {}) as unknown as PageContext["data"],
      methods: (manifest.ui?.methods ?? {}) as unknown as PageContext["methods"],
    });
    warnings.push(...result.warnings.map(warning => `${warning.path}:${warning.line}: ${warning.message}`));
    if (result.ok) { pages.push(result.tree); compiled.push({ path, result }); }
    else problems.push(...result.problems.map(({ path, line, message }) => ({ file: path, line, message })));
  }
  for (const sending of compiled) for (const showing of compiled) {
    if (sending === showing) continue;
    checkPageUserPaths(showing.result.shownUsers, sending.result.sentValues, (sent, message) => {
      problems.push({ file: sent.source.path, line: sent.source.line, message });
    }, showing.path);
  }
  return { pages: sortPages(pages), problems, warnings };
}

/** Order first (index defaults to 0), then path. Copy the list so stored versions stay untouched. */
export function sortPages(pages: readonly PageTree[]): PageTree[] {
  const rank = (page: PageTree) => page.order ?? (page.id === "index" ? 0 : Number.POSITIVE_INFINITY);
  return [...pages].sort((a, b) => rank(a) === rank(b) ? `ui/${a.id}.tsx`.localeCompare(`ui/${b.id}.tsx`) : rank(a) < rank(b) ? -1 : 1);
}

/** Generated Settings sources already stored in releases, before and after access="guildAdmin". */
export const GENERATED_PAGE_HASHES: readonly string[] = ["ea66914f68905f22", "be10f038197b9ee9"];
let generatedHash: string | undefined;
/** Whether a page is the generated Settings page, not one the bot's code has: a stored release's too, by its source. */
export function isGeneratedPage(tree: Pick<PageTree, "id" | "sourceHash">): boolean {
  generatedHash ??= compilePages({}, {} as BotManifest).pages[0]?.sourceHash;
  return tree.id === "index" && (tree.sourceHash === generatedHash || GENERATED_PAGE_HASHES.includes(tree.sourceHash));
}
