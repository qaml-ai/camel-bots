/** A page's strings are always field names. Only this private-to-the-server marker means every array item. */
export const PAGE_EACH = Symbol("page array item");
export type PageNamePath = readonly (string | number | typeof PAGE_EACH)[];
export const PAGE_NAME_PATHS = 2_000;
export const PAGE_NAME_DEPTH = 32;
export const PAGE_NAME_STEPS = 100_000;
export const PAGE_NAME_NODES = 20_000;
// Nodes include a Map and a Set. Leave room for those and the cache's reference counts.
export const PAGE_NAME_CACHE_NODES = 100_000;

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
  private work = 1; // The root is an allocation too.
  get full() { return this.root.count >= PAGE_NAME_PATHS || this.work >= PAGE_NAME_NODES; }

  private charge(): boolean {
    if (this.work >= PAGE_NAME_NODES) return false;
    this.work++;
    return true;
  }

  private empty(): PagePaths<T> | undefined {
    if (!this.charge()) return;
    const node = empty<T>();
    this.owned.add(node);
    return node;
  }

  private writable(node: PagePaths<T>): PagePaths<T> | undefined {
    if (this.owned.has(node)) return node;
    if (!this.charge()) return;
    const copy = { values: new Set(node.values), children: new Map(node.children), count: node.count, depth: node.depth };
    this.owned.add(copy);
    return copy;
  }

  add(path: PageNamePath, value: T): void {
    if (this.full || path.length > PAGE_NAME_DEPTH) return;
    const leaf = this.empty();
    if (!leaf) return;
    leaf.values.add(value); leaf.count = 1;
    this.attach(path, leaf);
  }

  /**
   * Share each whole suffix that fits. Only an overlapping prefix or the final cut needs new nodes. These are unions
   * at identical path keys, never the old wildcard/number specialization. Finish a source builder before attaching it.
   */
  attach(prefix: PageNamePath, paths: PagePaths<T>): void {
    // A Window's paths are attached whole, never cut to fit under a deep opener: the walk stops at
    // PAGE_NAME_DEPTH parts, so a part past it is never read, and counting it only means fewer names, never more work.
    if (this.full || prefix.length > PAGE_NAME_DEPTH || (prefix.length === PAGE_NAME_DEPTH && !paths.values.size) || !paths.count) return;
    const keep = (at: PagePaths<T> | undefined, source: PagePaths<T>, room: number, depth: number): PagePaths<T> | undefined => {
      // Charge even identical overlaps that add no paths. Guard stored, unchecked tries as well.
      if (depth > 2 * PAGE_NAME_DEPTH || !this.charge()) return at;
      if (at === source) return at;
      if (!at && source.count <= room && depth + source.depth <= 2 * PAGE_NAME_DEPTH) return source;
      const node = at ? this.writable(at) : this.empty();
      if (!node) return at;
      let added = 0;
      if (source.values.size) {
        if (!node.values.size) added++;
        for (const value of source.values) node.values.add(value);
      }
      for (const [key, child] of source.children) {
        if (added >= room || this.work >= PAGE_NAME_NODES || depth >= 2 * PAGE_NAME_DEPTH) break;
        const before = node.children.get(key), count = before?.count ?? 0;
        const after = keep(before, child, room - added, depth + 1);
        if (!after) continue;
        node.children.set(key, after);
        added += after.count - count;
        node.depth = Math.max(node.depth, after.depth + 1);
      }
      node.count += added;
      return node;
    };
    // A shared Window is immutable to its caller. Copy only the prefix nodes when another read lands there.
    const parents: PagePaths<T>[] = [];
    let at: PagePaths<T> | undefined = this.root;
    for (const part of prefix) {
      const parent: PagePaths<T> | undefined = at ? this.writable(at) : this.empty();
      if (!parent) return;
      if (parents.length) parents[parents.length - 1]!.children.set(keyOf(prefix[parents.length - 1]!), parent);
      else this.root = parent;
      parents.push(parent);
      at = parent.children.get(keyOf(part));
    }
    const count = at?.count ?? 0;
    const kept = keep(at, paths, PAGE_NAME_PATHS - this.root.count, prefix.length);
    if (!kept) return;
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

type PathCacheEntry = { owner: WeakRef<object>; key: string; root: PagePaths<unknown> };

/**
 * One LRU for message, user and Window tries across every view. The weak owner index never keeps an evicted trie.
 * Count incoming roots/edges, descending only on the first reference (and last release), so shared suffixes count
 * once and cache work never expands a Window into every opener. Finished tries must not be mutated after insertion.
 */
export class PagePathCache {
  private owners = new WeakMap<object, Map<string, PathCacheEntry>>();
  private entries = new Set<PathCacheEntry>();
  private refs = new Map<PagePaths<unknown>, number>();
  private limit: number;
  constructor(limit = PAGE_NAME_CACHE_NODES) { this.limit = limit; }
  get nodes() { return this.refs.size; }

  get<T>(owner: object, key: string): PagePaths<T> | undefined {
    const entry = this.owners.get(owner)?.get(key);
    if (!entry) return;
    this.entries.delete(entry); this.entries.add(entry);
    return entry.root as PagePaths<T>;
  }

  set<T>(owner: object, key: string, root: PagePaths<T>): void {
    const previous = this.owners.get(owner)?.get(key);
    if (previous) this.remove(previous);
    const entry = { owner: new WeakRef(owner), key, root };
    const index = this.owners.get(owner) ?? new Map<string, PathCacheEntry>();
    index.set(key, entry); this.owners.set(owner, index); this.entries.add(entry);
    this.reference(root, 1);
    // The entry bound also covers many keys pointing at exactly the same root.
    while (this.nodes > this.limit || this.entries.size > this.limit) this.remove(this.entries.values().next().value!);
  }

  private reference(root: PagePaths<unknown>, change: 1 | -1): void {
    const pending = [root];
    while (pending.length) {
      const node = pending.pop()!, before = this.refs.get(node) ?? 0, after = before + change;
      if (after) this.refs.set(node, after);
      else this.refs.delete(node);
      if (change === 1 ? before === 0 : after === 0) for (const child of node.children.values()) pending.push(child);
    }
  }

  private remove(entry: PathCacheEntry): void {
    this.entries.delete(entry);
    const owner = entry.owner.deref();
    if (owner) this.owners.get(owner)?.delete(entry.key);
    this.reference(entry.root, -1);
  }
}

export const pageNameCache = new PagePathCache();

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
