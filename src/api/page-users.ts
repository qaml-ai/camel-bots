import { isPageNode, resolvePath, type PageNode, type PagePath, type PageTree, type PageValue } from "../shared/pages/tree.ts";

/** Paths rewritten for one data name, in the same order across all of the viewer's pages. */
export function pageUserPaths(trees: PageTree[], name: string): PagePath[] {
  const paths: PagePath[] = [];
  for (const tree of trees) {
    const visit = (node: PageNode, row?: PagePath) => {
      const path = (v: unknown): PagePath | undefined => {
        if (!v || typeof v !== "object") return;
        const ref = v as PageValue;
        if ("data" in ref && tree.data[ref.data]?.name === name) return ref.path;
        if ("row" in ref && row) return [...row, "*", ...ref.row];
      };
      const format = node.p?.format;
      if (format && "lit" in format && format.lit === "user") {
        for (const prop of [node.p?.value, ...(node.c ?? []).filter(child => !isPageNode(child))]) {
          const found = path(prop); if (found) paths.push(found);
        }
      }
      const of = path(node.p?.of);
      const columns = node.p?.columns;
      if (of && columns && "lit" in columns && Array.isArray(columns.lit)) for (const col of columns.lit) {
        if (col && typeof col === "object" && !Array.isArray(col) && col.format === "user" && typeof col.key === "string") paths.push([...of, "*", ...col.key.split(".")]);
      }
      for (const child of node.c ?? []) if (isPageNode(child)) visit(child, row);
      if (node.row) visit(node.row, of);
    };
    visit(tree.root);
  }
  return paths;
}

/** One page load's bounded name lookup, shared across a batch. Missing members keep their original id. */
export type PageUserNames = Map<string, Promise<string>>;
export async function formatPageUsers(trees: PageTree[], name: string, value: unknown, names: PageUserNames, lookup: (id: string) => Promise<string | null>) {
  const paths = pageUserPaths(trees, name);
  const display = async (v: unknown) => {
    if (typeof v !== "string" || !/^\d{15,21}$/.test(v)) return v;
    if (!names.has(v)) {
      if (names.size >= 100) return v;
      names.set(v, lookup(v).then(name => name ? `@${name}` : v).catch(() => v));
    }
    return names.get(v)!;
  };
  const replace = async (at: unknown, path: PagePath): Promise<unknown> => {
    if (!path.length) return display(at);
    const [key, ...rest] = path;
    if (key === "*" && Array.isArray(at)) return Promise.all(at.map(entry => replace(entry, rest)));
    if (!at || typeof at !== "object" || !Object.hasOwn(at, key)) return at;
    const copy = Array.isArray(at) ? [...at] : { ...at };
    (copy as Record<string, unknown>)[String(key)] = await replace(resolvePath(at, [Array.isArray(at) ? Number(key) : key]), rest);
    return copy;
  };
  for (const path of paths) value = await replace(value, path);
  return value;
}

/** Static and config-bound user labels can be resolved with the tree; data/row references wait for data. */
export async function formatPageTreeUsers(tree: PageTree, config: Record<string, unknown>, names: PageUserNames, lookup: (id: string) => Promise<string | null>): Promise<PageTree> {
  const label = async (value: PageValue): Promise<PageValue> => {
    const id = "lit" in value ? value.lit : "config" in value ? config[value.config] : undefined;
    if (typeof id !== "string" || !/^\d{15,21}$/.test(id)) return value;
    if (!names.has(id)) {
      if (names.size >= 100) return value;
      names.set(id, lookup(id).then(name => name ? `@${name}` : id).catch(() => id));
    }
    return { lit: await names.get(id)! };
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
