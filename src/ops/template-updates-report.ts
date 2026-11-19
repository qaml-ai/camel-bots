import type { PagePlan, TemplateUpdates } from "../templates/update.ts";

export type TemplateUpdatesPage = Awaited<ReturnType<TemplateUpdates["dryRun"]>> & {
  enabled: boolean;
  templatesVersion: number;
  totals: { byWouldDo: Record<"apply" | "notice" | "nothing", number>; byReason: Record<string, number>; byPages: Record<string, number> };
};

/**
 * What a bot counts toward `byPages`: `add` (an owner's request would add a module's page), `export` (and bot.ts's
 * export with it), `generated` (into a bot.ts as generated), `has` (bot.ts has the export already), and each reason a
 * page would not be added (PageSkip.reason). Each once a bot.
 */
export function pageCounts(pages: Pick<PagePlan, "add" | "botTs" | "generated" | "skipped"> | null | undefined): string[] {
  if (!pages) return [];
  const keys = [...pages.add.length ? ["add"] : [], ...pages.botTs === "added" ? ["export"] : [], ...pages.generated ? ["generated"] : [], ...pages.botTs === "has" ? ["has"] : []];
  return [...keys, ...new Set(pages.skipped.map(skip => skip.reason))];
}

/** The CLI reads every page before printing its combined totals and bot lines. */
export async function templateUpdatesReport(get: (path: string) => Promise<TemplateUpdatesPage>, bot?: string): Promise<TemplateUpdatesPage> {
  const result = await get(`template-updates${bot ? `?bot=${encodeURIComponent(bot)}` : ""}`);
  result.totals.byPages ??= {};
  while (result.next) {
    const query = new URLSearchParams({ after: result.next, ...(bot ? { bot } : {}) });
    const page = await get(`template-updates?${query}`);
    result.bots.push(...page.bots);
    for (const action of ["apply", "notice", "nothing"] as const) result.totals.byWouldDo[action] += page.totals.byWouldDo[action];
    for (const [reason, count] of Object.entries(page.totals.byReason)) result.totals.byReason[reason] = (result.totals.byReason[reason] ?? 0) + count;
    for (const [key, count] of Object.entries(page.totals.byPages ?? {})) result.totals.byPages[key] = (result.totals.byPages[key] ?? 0) + count;
    result.next = page.next;
  }
  return result;
}
