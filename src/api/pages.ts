import type { BotManifest } from "../types.ts";
import { compilePage, type PageContext } from "../shared/pages/compile.ts";
import { PAGE_LIMITS, type PageTree } from "../shared/pages/tree.ts";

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
  if (!entries.length) entries.push(["ui/index.tsx", 'import { Page, Settings } from "@camel/ui"; export default (<Page title="Settings" access="guildAdmin"><Settings /></Page>);']);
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
  return { pages, problems, warnings };
}
