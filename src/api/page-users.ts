import { pageNameFields, pageNames, type PageNameField } from "../shared/pages/name-paths.ts";
import { PAGE_NAME_POSITIONS, pageNameBudget, patchPageNames, walkPagePaths, type PageNameBudget, type PagePosition } from "./page-paths.ts";
import { isPageNode, type PageNode, type PageTree, type PageValue } from "../shared/pages/tree.ts";

export function pageUserPaths(trees: readonly PageTree[], name: string) {
  return trees.slice(0, 10).flatMap(tree => pageNameFields(tree)).filter(field => field.name === name && field.format === "user").map(field => field.path);
}

/** One page load's bounded name lookup, shared across a batch. Missing members keep their original id. */
export type PageUserNames = Map<string, string | Promise<string>> & { allowLookup?: () => boolean };
/** Reserve before starting a lookup so concurrent fetches share both the promise and the viewer's budget. */
export function pageUserName(names: PageUserNames, id: string, lookup: (id: string) => Promise<string | null>): Promise<string> | undefined {
  const cached = names.get(id);
  if (cached) return Promise.resolve(cached);
  if (names.size >= 100 || names.allowLookup && !names.allowLookup()) return;
  const pending = lookup(id).then(name => name ? `@${name}` : id).catch(() => id).then(name => {
    // A field check can use a settled name without releasing and reloading its build.
    if (names.get(id) === pending) names.set(id, name);
    return name;
  });
  names.set(id, pending);
  return pending;
}
/** Record only ids we can name, with their concrete positions. Never keep a path index across a lookup wait. */
export function preparePageUsers(fields: readonly PageNameField[], name: string, value: unknown, names: PageUserNames,
  lookup: (id: string) => Promise<string | null>, budget: PageNameBudget) {
  const positions: Array<{ path: PagePosition; id: string }> = [], found = new Map<string, Promise<string>>();
  const seen = new Set<string>();
  budget.positions ??= PAGE_NAME_POSITIONS;
  const full = () => !budget.remaining || !budget.positions;
  for (const field of fields) {
    if (full()) break;
    if (field.name !== name || field.format !== "user") continue;
    walkPagePaths(value, field.path, budget, (entry, path) => {
      if (typeof entry !== "string" || !/^\d{15,21}$/.test(entry)) return;
      // Distinct paths can overlap (a List row and a Table column, or numeric and string indices).
      const key = JSON.stringify(path.map(String));
      if (seen.has(key)) return;
      const pending = found.get(entry) ?? pageUserName(names, entry, lookup);
      if (!pending) return;
      seen.add(key); budget.positions = budget.positions! - 1;
      found.set(entry, pending);
      positions.push({ path: [...path], id: entry });
    }, full);
  }
  return { positions, found };
}

export async function resolvePageUsers(found: ReadonlyMap<string, Promise<string>>): Promise<Map<string, string>> {
  return new Map(await Promise.all([...found].map(async ([id, promise]) => [id, await promise] as const)));
}
async function finishUsers(json: string, prepared: ReturnType<typeof preparePageUsers>) {
  const resolved = await resolvePageUsers(prepared.found);
  return patchPageNames(JSON.parse(json), prepared.positions, resolved);
}
export function formatPageUsers(trees: readonly PageTree[], name: string, value: unknown, names: PageUserNames,
  lookup: (id: string) => Promise<string | null>, budget = pageNameBudget()): Promise<unknown> {
  const prepared = preparePageUsers(pageNames(trees), name, value, names, lookup, budget);
  return prepared.found.size ? finishUsers(JSON.stringify(value), prepared) : Promise.resolve(value);
}

/** Static and config-bound user labels can be resolved with the tree; data/row references wait for data. */
export function formatPageTreeUsers(tree: PageTree, config: Record<string, unknown>, names: PageUserNames, lookup: (id: string) => Promise<string | null>, fields: readonly PageNameField[] = pageNameFields(tree)): Promise<PageTree> {
  const allowed = new Set(fields.filter(field => field.format === "user").map(field => field.value));
  const positions: Array<{ path: PagePosition; id: string }> = [], found = new Map<string, Promise<string>>();
  const label = (value: PageValue, path: PagePosition): void => {
    if (!allowed.has(value)) return;
    const id = "lit" in value ? value.lit : "config" in value ? config[value.config] : undefined;
    if (typeof id !== "string" || !/^\d{15,21}$/.test(id)) return;
    const pending = pageUserName(names, id, lookup);
    if (pending) { positions.push({ path, id }); found.set(id, pending); }
  };
  const walk = (node: PageNode, path: PagePosition): void => {
    const format = node.p?.format;
    const user = format && "lit" in format && format.lit === "user";
    if (user && node.p?.value && !("args" in node.p.value)) label(node.p.value, [...path, "p", "value"]);
    node.c?.forEach((child, index) => {
      if (isPageNode(child)) walk(child, [...path, "c", index]);
      else if (user) label(child, [...path, "c", index]);
    });
    if (node.row) walk(node.row, [...path, "row"]);
  };
  walk(tree.root, ["root"]);
  return finishTreeUsers(JSON.stringify(tree), positions, found);
}

async function finishTreeUsers(json: string, positions: Array<{ path: PagePosition; id: string }>, found: Map<string, Promise<string>>): Promise<PageTree> {
  const names = await resolvePageUsers(found);
  const tree = JSON.parse(json);
  for (const { path, id } of positions) {
    const name = names.get(id);
    if (!name) continue;
    let at = tree;
    for (const part of path.slice(0, -1)) at = at[part];
    at[path[path.length - 1]!] = { lit: name };
  }
  return tree;
}
