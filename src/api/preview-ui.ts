import { prunePage, resolveValue, isPageNode, type PageNode, type PageTree } from "../shared/pages/tree.ts";
import type { BotManifest, PageEvent, PageRights, EventOutcome } from "../types.ts";
import { pageEvent } from "../app/page-calls.ts";
import { randomUUID } from "node:crypto";

export type PreviewUiStep =
  | { type: "click"; label: string }
  | { type: "type"; label: string; text: string }
  | { type: "viewport"; width: number; height: number }
  | { type: "assert"; text: string; visible?: boolean };
export interface PreviewUiInput { page?: string; as?: PageRights; steps?: PreviewUiStep[]; viewport?: { width: number; height: number } }

/** Browserless evidence only: no method, browser, external effect or released data is used. */
export async function previewPage(input: PreviewUiInput, build: {
  pages: PageTree[]; manifest: BotManifest; config: Record<string, unknown>; guild: { id: string; name: string };
}, bot: string, user: { id: string; name: string }, run: (event: PageEvent) => Promise<EventOutcome>) {
  const persona = input.as ?? "owner";
  const level = persona === "manager" ? "guildAdmin" : persona;
  const access = {
    data: Object.fromEntries(Object.entries(build.manifest.ui?.data ?? {}).map(([name, spec]) => [name, spec.access])),
    methods: Object.fromEntries(Object.entries(build.manifest.ui?.methods ?? {}).map(([name, spec]) => [name, spec.access])),
  };
  const pages = build.pages.map(page => prunePage(page, level, access)).filter((page): page is PageTree => page !== null);
  const tree = pages.find(page => page.id === (input.page ?? "index")) ?? (!input.page ? pages[0] : undefined);
  const data: Array<{ name: string; args: Record<string, unknown>; value?: unknown; error?: string }> = [];
  const dataErrors: Array<{ name: string; message: string }> = [];
  const callErrors: Array<{ step: number; message: string }> = [];
  const stepErrors: Array<{ step: number; message: string }> = [];
  const assertions: Array<{ step: number; text: string; visible: boolean; passed: boolean }> = [];
  if (input.viewport) stepErrors.push({ step: -1, message: "Browserless preview does not type into fields or change the viewport." });
  // Pruning also removes stale config-key metadata; no hidden key names cross this boundary.
  if (tree) {
    const keys = new Set<string>();
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object" || "lit" in value) return;
      if ("config" in value && typeof value.config === "string") keys.add(value.config);
      for (const child of Object.values(value)) visit(child);
    };
    visit(tree.root); visit(tree.data);
    tree.configKeys = [...keys];
    for (const fetch of tree.data) {
      const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, resolveValue(value, { config: build.config })]));
      try {
        const event = pageEvent({ bot, op: "data", name: fetch.name, args, callId: randomUUID() }, {
          user, rights: persona, guild: build.guild, surface: "web", preview: true,
        });
        const outcome = await run(event);
        if (!outcome.ok) throw new Error(outcome.error ?? outcome.reason ?? "Page data failed.");
        data.push({ name: fetch.name, args, value: outcome.result ?? null });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        data.push({ name: fetch.name, args, error: message });
        dataErrors.push({ name: fetch.name, message });
      }
    }
  }
  const outline = tree ? pageOutline(tree, build.config, data.map(entry => entry.value)) : "This page is not available to this persona.";
  for (const [step, request] of (input.steps ?? []).entries()) {
    if (request.type === "assert") {
      const visible = request.visible ?? true;
      assertions.push({ step, text: request.text, visible, passed: outline.includes(request.text) === visible });
    } else if (request.type === "click") callErrors.push({ step, message: "Browserless preview does not click buttons or run methods." });
    else stepErrors.push({ step, message: "Browserless preview does not type into fields or change the viewport." });
  }
  return { mode: "browserless" as const, as: persona, pages: pages.map(page => page.id), tree: tree ?? null, data, dataErrors, callErrors, stepErrors, assertions, outline };
}

/** A short structural outline, not a claim about browser layout or exact formatting. */
function pageOutline(tree: PageTree, config: Record<string, unknown>, data: unknown[]): string {
  const lines: string[] = [];
  const text = (value: unknown): string => value === undefined ? "—" : value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  const visit = (node: PageNode, depth: number, row?: unknown): void => {
    const values = { config, data, row };
    const prop = (key: string) => { const value = node.p?.[key]; return value && !("args" in value) ? resolveValue(value, values) : undefined; };
    const labels = ["title", "label", "description", "value", "hint", "alt", "submit"].map(prop).filter(value => value !== undefined).map(text);
    if (node.t === "Text") for (const child of node.c ?? []) if (!isPageNode(child)) labels.push(text(resolveValue(child, values)));
    const rows = ["List", "Table", "Chart"].includes(node.t) ? prop("of") : undefined;
    if (Array.isArray(rows)) labels.push(`${rows.length} rows`);
    lines.push(`${"  ".repeat(depth)}${node.t}${labels.length ? `: ${labels.join(" | ")}` : ""}`);
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child, depth + 1, row);
    // Keep the outline short even for a large table; all fetched rows remain available in data.
    if (node.row && Array.isArray(rows)) for (const item of rows.slice(0, 3)) visit(node.row, depth + 1, item);
  };
  visit(tree.root, 0);
  return lines.join("\n");
}
