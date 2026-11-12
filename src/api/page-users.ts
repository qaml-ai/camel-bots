import { PAGE_EACH, PAGE_NAME_PATHS, pageNamePathKey, pagePaths, walkPagePaths, type PageNamePath, type PagePaths } from "./page-paths.ts";
import { isPageNode, type PageNode, type PageTree, type PageValue } from "../shared/pages/tree.ts";

const userPaths = new WeakMap<readonly PageTree[], Map<string, PageNamePath[]>>();
const userTries = new WeakMap<readonly PageNamePath[], PagePaths<boolean>>();

/** Paths rewritten for one data name, in the same order across all of the viewer's pages. */
export function pageUserPaths(trees: readonly PageTree[], name: string): PageNamePath[] {
  const cached = userPaths.get(trees)?.get(name);
  if (cached) return cached;
  const unique = new Map<string, PageNamePath>();
  const full = () => unique.size >= PAGE_NAME_PATHS;
  const add = (path: PageNamePath) => { if (!full()) unique.set(pageNamePathKey(path), path); };
  for (const tree of trees) {
    if (full()) break;
    const visit = (node: PageNode, row?: PageNamePath) => {
      if (full()) return;
      const path = (v: unknown): PageNamePath | undefined => {
        if (!v || typeof v !== "object") return;
        const ref = v as PageValue;
        if ("data" in ref && tree.data[ref.data]?.name === name) return ref.path;
        if ("row" in ref && row) return [...row, PAGE_EACH, ...ref.row];
      };
      const format = node.p?.format;
      if (format && "lit" in format && format.lit === "user") {
        for (const prop of [node.p?.value, ...(node.c ?? []).filter(child => !isPageNode(child))]) {
          if (full()) break;
          const found = path(prop); if (found) add(found);
        }
      }
      const of = path(node.p?.of);
      const columns = node.p?.columns;
      if (of && columns && "lit" in columns && Array.isArray(columns.lit)) for (const col of columns.lit) {
        if (full()) break;
        if (col && typeof col === "object" && !Array.isArray(col) && col.format === "user" && typeof col.key === "string") add([...of, PAGE_EACH, ...col.key.split(".")]);
      }
      for (const child of node.c ?? []) { if (full()) break; if (isPageNode(child)) visit(child, row); }
      if (node.row) visit(node.row, of);
    };
    visit(tree.root);
  }
  const paths = [...unique.values()];
  const cache = userPaths.get(trees) ?? new Map<string, PageNamePath[]>();
  cache.set(name, paths); userPaths.set(trees, cache);
  return paths;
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
export async function formatPageUsers(trees: readonly PageTree[], name: string, value: unknown, names: PageUserNames, lookup: (id: string) => Promise<string | null>) {
  const paths = pageUserPaths(trees, name);
  let trie = userTries.get(paths);
  if (!trie) { trie = pagePaths(paths.map(path => ({ path, value: true }))); userTries.set(paths, trie); }
  const found = new Map<string, Promise<string>>();
  walkPagePaths(value, trie, entry => {
    if (typeof entry !== "string" || !/^\d{15,21}$/.test(entry) || found.has(entry)) return entry;
    const pending = pageUserName(names, entry, lookup);
    if (pending) found.set(entry, pending);
    return entry;
  });
  if (!found.size) return value;
  const resolved = new Map(await Promise.all([...found].map(async ([id, promise]) => [id, await promise] as const)));
  return walkPagePaths(value, trie, entry => typeof entry === "string" ? resolved.get(entry) ?? entry : entry);
}

/** Static and config-bound user labels can be resolved with the tree; data/row references wait for data. */
export async function formatPageTreeUsers(tree: PageTree, config: Record<string, unknown>, names: PageUserNames, lookup: (id: string) => Promise<string | null>): Promise<PageTree> {
  const label = async (value: PageValue): Promise<PageValue> => {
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
