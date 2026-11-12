import { PAGE_EACH, PAGE_NAME_DEPTH, type PageNamePath } from "../shared/pages/name-paths.ts";
export { PAGE_EACH, PAGE_NAME_FIELDS, PAGE_NAME_DEPTH, pageNames, type PageNamePath, type PageNameField } from "../shared/pages/name-paths.ts";

export const PAGE_NAME_STEPS = 50_000;
export const PAGE_NAME_POSITIONS = 2_000;
export type PageNameBudget = { remaining: number; positions?: number };
export const pageNameBudget = (tokens = 1): PageNameBudget => ({
  remaining: Math.min(PAGE_NAME_STEPS, 2_000 * tokens), positions: PAGE_NAME_POSITIONS,
});
export function pageNameStep(budget: PageNameBudget): boolean {
  if (budget.remaining <= 0) return false;
  budget.remaining--;
  return true;
}
export type PagePosition = readonly (string | number)[];

/** Follow only the kept paths. Every probe, including an array slot or a miss, spends the request's shared budget. */
export function walkPagePaths(value: unknown, path: PageNamePath, budget: PageNameBudget,
  visit: (value: unknown, position: PagePosition) => void, stop: () => boolean = () => false): void {
  if (path.length > PAGE_NAME_DEPTH) return;
  const position: Array<string | number> = [];
  const walk = (value: unknown, depth: number): void => {
    if (stop() || !pageNameStep(budget)) return;
    if (depth === path.length) { visit(value, position); return; }
    if (!value || typeof value !== "object") return;
    const part = path[depth]!;
    if (part === PAGE_EACH) {
      if (!Array.isArray(value)) return;
      for (let i = 0; i < value.length && budget.remaining > 0 && !stop(); i++) {
        position.push(i); walk(value[i], depth + 1); position.pop();
      }
    } else if (Object.hasOwn(value, part)) {
      position.push(part); walk((value as Record<string | number, unknown>)[part], depth + 1); position.pop();
    }
  };
  walk(value, 0);
}

/** Patch recorded positions in a freshly decoded answer copy, after the lookups finish. No second walk. */
export function patchPageNames(copy: unknown, positions: readonly { path: PagePosition; id: string }[], names: ReadonlyMap<string, string>): unknown {
  let result = copy;
  for (const { path, id } of positions) {
    const name = names.get(id);
    if (!name || name === id) continue;
    if (!path.length) { result = name; continue; }
    let at = copy as Record<string | number, unknown>;
    for (let i = 0; i < path.length - 1; i++) at = at[path[i]!] as Record<string | number, unknown>;
    const key = path[path.length - 1]!;
    if (at[key] === id) Object.defineProperty(at, key, { value: name, enumerable: true, configurable: true, writable: true });
  }
  return result;
}
