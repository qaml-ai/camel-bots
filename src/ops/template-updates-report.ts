import type { TemplateUpdates } from "../templates/update.ts";

export type TemplateUpdatesPage = Awaited<ReturnType<TemplateUpdates["dryRun"]>> & {
  enabled: boolean;
  templatesVersion: number;
  totals: { byWouldDo: Record<"apply" | "notice" | "nothing", number>; byReason: Record<string, number> };
};

/** The CLI reads every page before printing its combined totals and bot lines. */
export async function templateUpdatesReport(get: (path: string) => Promise<TemplateUpdatesPage>, bot?: string): Promise<TemplateUpdatesPage> {
  const result = await get(`template-updates${bot ? `?bot=${encodeURIComponent(bot)}` : ""}`);
  while (result.next) {
    const query = new URLSearchParams({ after: result.next, ...(bot ? { bot } : {}) });
    const page = await get(`template-updates?${query}`);
    result.bots.push(...page.bots);
    for (const action of ["apply", "notice", "nothing"] as const) result.totals.byWouldDo[action] += page.totals.byWouldDo[action];
    for (const [reason, count] of Object.entries(page.totals.byReason)) result.totals.byReason[reason] = (result.totals.byReason[reason] ?? 0) + count;
    result.next = page.next;
  }
  return result;
}
