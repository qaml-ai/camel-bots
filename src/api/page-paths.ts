/** A page's strings are always field names. Only this private-to-the-server marker means every array item. */
export const PAGE_EACH = Symbol("page array item");
export type PageNamePath = readonly (string | number | typeof PAGE_EACH)[];
export const PAGE_NAME_PATHS = 2_000;
export const PAGE_NAME_DEPTH = 32;
export const PAGE_NAME_STEPS = 100_000;

/** The plain trie of kept paths. Window subtrees may be shared; wildcard and numeric children stay separate. */
export interface PagePaths<T> {
  values: Set<T>;
  children: Map<string | typeof PAGE_EACH, PagePaths<T>>;
  /** Distinct terminal paths below this node, including this node. Formats at the same path count once. */
  count: number;
  /** Longest kept suffix, in path parts. */
  depth: number;
}
const empty = <T>(): PagePaths<T> => ({ values: new Set(), children: new Map(), count: 0, depth: 0 });
const keyOf = (part: PageNamePath[number]): string | typeof PAGE_EACH => part === PAGE_EACH ? part : String(part);
export const pageNamePathKey = (path: PageNamePath) => JSON.stringify(path.map(part => part === PAGE_EACH ? null : String(part)));

/** Check before copying a list prefix or splitting an unbounded column key. */
export function pageColumnPath(of: PageNamePath, key: string): PageNamePath | undefined {
  const room = PAGE_NAME_DEPTH - of.length - 1;
  if (room < 1) return;
  const parts = key.split(".", room + 1);
  if (parts.length <= room) return [...of, PAGE_EACH, ...parts];
}

/** Caps during insertion, before any opener × Window product exists. Attached subtrees are copied only on change. */
export class PagePathBuilder<T> {
  root = empty<T>();
  private owned = new WeakSet<PagePaths<T>>([this.root]);
  private trimmed = new WeakMap<PagePaths<T>, Map<number, PagePaths<T>>>();
  get full() { return this.root.count >= PAGE_NAME_PATHS; }

  private writable(node: PagePaths<T>): PagePaths<T> {
    if (this.owned.has(node)) return node;
    const copy = { values: new Set(node.values), children: new Map(node.children), count: node.count, depth: node.depth };
    this.owned.add(copy);
    return copy;
  }

  add(path: PageNamePath, value: T): void {
    if (this.full || path.length > PAGE_NAME_DEPTH) return;
    const leaf = empty<T>();
    leaf.values.add(value); leaf.count = 1;
    this.attach(path, leaf);
  }

  /** A Window can have many openers at the same depth. Trim its suffix once for each available depth. */
  private withinDepth(source: PagePaths<T>, depth: number): PagePaths<T> {
    if (source.depth <= depth) return source;
    const cached = this.trimmed.get(source)?.get(depth);
    if (cached) return cached;
    const node = empty<T>();
    node.values = source.values;
    node.count = node.values.size ? 1 : 0;
    if (depth > 0) for (const [key, child] of source.children) {
      const kept = this.withinDepth(child, depth - 1);
      if (!kept.count) continue;
      node.children.set(key, kept);
      node.count += kept.count;
      node.depth = Math.max(node.depth, kept.depth + 1);
    }
    const cache = this.trimmed.get(source) ?? new Map<number, PagePaths<T>>();
    cache.set(depth, node); this.trimmed.set(source, cache);
    return node;
  }

  /**
   * Share each whole suffix that fits. Only an overlapping prefix or the final cut needs new nodes. These are unions
   * at identical path keys, never the old wildcard/number specialization. Finish a source builder before attaching it.
   */
  attach(prefix: PageNamePath, paths: PagePaths<T>): void {
    if (this.full || prefix.length > PAGE_NAME_DEPTH || !paths.count) return;
    paths = this.withinDepth(paths, PAGE_NAME_DEPTH - prefix.length);
    if (!paths.count) return;
    const keep = (at: PagePaths<T> | undefined, source: PagePaths<T>, room: number): PagePaths<T> => {
      if (at === source) return at;
      if (!at && source.count <= room) return source;
      const node = at ? this.writable(at) : empty<T>();
      this.owned.add(node);
      let added = 0;
      if (source.values.size) {
        if (!node.values.size) added++;
        for (const value of source.values) node.values.add(value);
      }
      for (const [key, child] of source.children) {
        if (added >= room) break;
        const before = node.children.get(key), count = before?.count ?? 0;
        const after = keep(before, child, room - added);
        node.children.set(key, after);
        added += after.count - count;
        node.depth = Math.max(node.depth, after.depth + 1);
      }
      node.count += added;
      return node;
    };
    // A shared Window is immutable to its caller. Copy only the prefix nodes when another read lands there.
    this.root = this.writable(this.root);
    const parents: PagePaths<T>[] = [];
    let at: PagePaths<T> | undefined = this.root;
    for (const part of prefix) {
      const parent: PagePaths<T> = at ? this.writable(at) : empty<T>();
      this.owned.add(parent);
      if (parents.length) parents[parents.length - 1]!.children.set(keyOf(prefix[parents.length - 1]!), parent);
      else this.root = parent;
      parents.push(parent);
      at = parent.children.get(keyOf(part));
    }
    const count = at?.count ?? 0;
    const kept = keep(at, paths, PAGE_NAME_PATHS - this.root.count);
    const added = kept.count - count;
    if (!parents.length) this.root = kept;
    else parents[parents.length - 1]!.children.set(keyOf(prefix[prefix.length - 1]!), kept);
    for (let i = 0; i < parents.length; i++) {
      const parent = parents[i]!;
      parent.count += added;
      parent.depth = Math.max(parent.depth, prefix.length - i + kept.depth);
    }
  }
}

export function pagePaths<T>(paths: Iterable<{ path: PageNamePath; value: T }>): PagePaths<T> {
  const builder = new PagePathBuilder<T>();
  for (const { path, value } of paths) {
    builder.add(path, value);
    if (builder.full) break;
  }
  return builder.root;
}

/**
 * Charge every trie-node × answer-node visit, including child probes, before doing work. Numeric and wildcard paths
 * make separate visits; only their leaf formats join. Copies only changed answer branches, even on a budget cut.
 */
export function walkPagePaths<T>(value: unknown, paths: PagePaths<T>, visit: (value: unknown, kinds: ReadonlySet<T>) => unknown, stop: () => boolean = () => false): unknown {
  let steps = 0;
  const done = () => steps >= PAGE_NAME_STEPS || stop();
  const walk = (value: unknown, nodes: readonly PagePaths<T>[], depth: number): unknown => {
    if (depth > PAGE_NAME_DEPTH) return value;
    const active: PagePaths<T>[] = [], kinds = new Set<T>();
    for (const node of nodes) {
      if (done()) break;
      steps++;
      active.push(node);
      for (const kind of node.values) kinds.add(kind);
    }
    const result = kinds.size ? visit(value, kinds) : value;
    if (!result || typeof result !== "object" || depth >= PAGE_NAME_DEPTH || done() || !active.some(node => node.children.size)) return result;
    const array = Array.isArray(result);
    let copy = result;
    for (const key of Object.keys(result)) {
      if (done()) break;
      const next: PagePaths<T>[] = [];
      const index = array && /^(0|[1-9]\d*)$/.test(key);
      for (const node of active) {
        if (done()) break;
        steps++; // Missing children cost work too; a wide answer cannot multiply free probes by overlapping paths.
        const explicit = node.children.get(key), wildcard = index ? node.children.get(PAGE_EACH) : undefined;
        if (explicit) next.push(explicit);
        if (wildcard) next.push(wildcard);
      }
      if (!next.length || done()) continue;
      const before = (result as Record<string, unknown>)[key];
      const after = walk(before, next, depth + 1);
      if (after === before) continue;
      if (copy === result) copy = array ? [...result as unknown[]] : { ...result };
      Object.defineProperty(copy, key, { value: after, enumerable: true, configurable: true, writable: true });
    }
    return copy;
  };
  return walk(value, [paths], 0);
}
