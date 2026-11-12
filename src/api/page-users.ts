import { pageNameFields, pageNames, type PageNameField } from "../shared/pages/name-paths.ts";
import { pageNameBudget, patchPageNames, walkPagePaths, type PageNameBudget, type PagePosition } from "./page-paths.ts";
import { isPageNode, type PageNode, type PageTree, type PageValue } from "../shared/pages/tree.ts";

export function pageUserPaths(trees: readonly PageTree[], name: string) {
  return pageNames(trees).filter(field => field.name === name && field.format === "user").map(field => field.path);
}

/** One page load's bounded name lookup, shared across a batch. Missing members keep their original id. */
export type PageUserNames = Map<string, Promise<string>> & { allowLookup?: () => boolean };
/** Reserve before starting a lookup so concurrent fetches share both the promise and the viewer's budget. */
export function pageUserName(names: PageUserNames, id: string, lookup: (id: string) => Promise<string | null>): Promise<string> | undefined {
  const cached = names.get(id);
  if (cached) return cached;
  if (names.size >= 100 || names.allowLookup && !names.allowLookup()) return;
  const pending = lookup(id).then(name => name ? `@${name}` : id).catch(() => id);
  names.set(id, pending);
  return pending;
}
/** Record only ids we can name, with their concrete positions. Never keep a path index across a lookup wait. */
export function preparePageUsers(fields: readonly PageNameField[], name: string, value: unknown, names: PageUserNames,
  lookup: (id: string) => Promise<string | null>, budget: PageNameBudget) {
  const positions: Array<{ path: PagePosition; id: string }> = [], found = new Map<string, Promise<string>>();
  for (const field of fields) {
    if (!budget.remaining) break;
    if (field.name !== name || field.format !== "user") continue;
    walkPagePaths(value, field.path, budget, (entry, path) => {
      if (typeof entry !== "string" || !/^\d{15,21}$/.test(entry)) return;
      const pending = found.get(entry) ?? pageUserName(names, entry, lookup);
      if (!pending) return;
      found.set(entry, pending);
      positions.push({ path: [...path], id: entry });
    });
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
export async function formatPageTreeUsers(tree: PageTree, config: Record<string, unknown>, names: PageUserNames, lookup: (id: string) => Promise<string | null>, fields: readonly PageNameField[] = pageNameFields(tree)): Promise<PageTree> {
  const allowed = new Set(fields.filter(field => field.format === "user").map(field => field.value));
  const label = async (value: PageValue): Promise<PageValue> => {
    if (!allowed.has(value)) return value;
    const id = "lit" in value ? value.lit : "config" in value ? config[value.config] : undefined;
    if (typeof id !== "string" || !/^\d{15,21}$/.test(id)) return value;
    const pending = pageUserName(names, id, lookup);
    return pending ? { lit: await pending } : value;
  };
  const walk = async (node: PageNode): Promise<PageNode> => {
    const copy: PageNode = { ...node, p: { ...node.p } };
    const format = node.p?.format;
    const user = format && "lit" in format && format.lit === "user";
    if (user && copy.p?.value && !("args" in copy.p.value)) copy.p.value = await label(copy.p.value);
    if (node.c) copy.c = await Promise.all(node.c.map(child => isPageNode(child) ? walk(child) : user ? label(child) : child));
    if (node.row) copy.row = await walk(node.row);
    return copy;
  };
  return { ...tree, root: await walk(tree.root) };
}
