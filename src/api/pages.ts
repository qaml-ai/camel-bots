import type { BotManifest } from "../types.ts";
import { compilePage, type PageContext } from "../shared/pages/compile.ts";
import { PAGE_LIMITS, type PageTree } from "../shared/pages/tree.ts";

/** The page a bot with no `ui/` files gets: its settings, for its servers' admins. */
const GENERATED_PAGE = 'import { Page, Settings } from "@camel/ui"; export default (<Page title="Settings" access="guildAdmin"><Settings /></Page>);';

/** Compile against the loaded backend declaration, identically for checks, previews and releases. */
export function compilePages(files: Record<string, string>, manifest: BotManifest) {
  const pages: PageTree[] = [];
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
    if (result.ok) pages.push(result.tree);
    else problems.push(...result.problems.map(({ path, line, message }) => ({ file: path, line, message })));
  }
  // Pages with an `order` come first, low first; the rest follow by path. `ui/index.tsx` with no `order` counts as 0,
  // so it is the first page unless another page asks to be: that is only its place here, nothing is written into its
  // tree. The same order twice stays by path: the pages were compiled in path order and the sort keeps ties as they
  // were. The list is stored and sent in this order and the web shows it as it gets it, so a tab from before `order`
  // shows the new order too.
  const rank = (page: PageTree) => page.order ?? (page.id === "index" ? 0 : Number.POSITIVE_INFINITY);
  pages.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) < rank(b) ? -1 : 1));
  return { pages, problems, warnings };
}

let generatedHash: string | undefined;
/** Whether a page is the generated Settings page, not one the bot's code has: a stored release's too, by its source. */
export function isGeneratedPage(tree: Pick<PageTree, "id" | "sourceHash">): boolean {
  generatedHash ??= compilePages({}, {} as BotManifest).pages[0]?.sourceHash;
  return tree.id === "index" && tree.sourceHash === generatedHash;
}
