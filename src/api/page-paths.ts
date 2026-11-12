import type { PagePath } from "../shared/pages/tree.ts";

/** One trie for all displayed paths. Wildcard and explicit array paths share a visit. */
export interface PagePaths<T> {
  values: Set<T>;
  children: Map<string, PagePaths<T>>;
  arrays: Map<string, PagePaths<T>>;
}
const empty = <T>(): PagePaths<T> => ({ values: new Set(), children: new Map(), arrays: new Map() });

/**
 * Nodes `prepare` may add when it merges a wildcard with numbered children. Pages hold far fewer; a page built to
 * multiply them (`*` beside numbers at many levels) stops here, and the walk then finds fewer names: ids stay ids, never
 * a wrong answer, and the event loop never waits on it.
 */
export const PAGE_PATH_MERGES = 20_000;

export function pagePaths<T>(paths: Iterable<{ path: PagePath; value: T }>): PagePaths<T> {
  const root = empty<T>();
  let budget = PAGE_PATH_MERGES;
  for (const { path, value } of paths) {
    let at = root;
    for (const key of path) {
      const next = at.children.get(String(key)) ?? empty<T>();
      at.children.set(String(key), next);
      at = next;
    }
    at.values.add(value);
  }
  const merge = (a: PagePaths<T>, b: PagePaths<T>): PagePaths<T> => {
    budget--;
    const result = empty<T>();
    result.values = new Set([...a.values, ...b.values]);
    result.children = new Map(a.children);
    for (const [key, child] of b.children) result.children.set(key, result.children.has(key) && budget > 0 ? merge(result.children.get(key)!, child) : result.children.get(key) ?? child);
    return result;
  };
  const prepare = (node: PagePaths<T>): void => {
    const wildcard = node.children.get("*");
    for (const [key, child] of node.children) {
      if (budget <= 0) return;
      prepare(child);
      if (wildcard && key !== "*" && /^(0|[1-9]\d*)$/.test(key) && budget > 0) {
        const both = merge(wildcard, child);
        prepare(both);
        node.arrays.set(key, both);
      }
    }
  };
  prepare(root);
  return root;
}

/** Work follows the answer's own keys, never paths × rows. Copies only branches whose values change. */
export function walkPagePaths<T>(value: unknown, paths: PagePaths<T>, visit: (value: unknown, kinds: ReadonlySet<T>) => unknown, stop: () => boolean = () => false): unknown {
  if (stop()) return value;
  const result = paths.values.size ? visit(value, paths.values) : value;
  if (!paths.children.size || !result || typeof result !== "object" || stop()) return result;
  const array = Array.isArray(result), wildcard = array ? paths.children.get("*") : undefined;
  let copy = result;
  for (const key of Object.keys(result)) {
    if (stop()) break;
    const next = (array ? paths.arrays.get(key) : undefined) ?? paths.children.get(key) ?? wildcard;
    if (!next) continue;
    const before = (result as Record<string, unknown>)[key];
    const after = walkPagePaths(before, next, visit, stop);
    if (after === before) continue;
    if (copy === result) copy = array ? [...result as unknown[]] : { ...result };
    Object.defineProperty(copy, key, { value: after, enumerable: true, configurable: true, writable: true });
  }
  return copy;
}
