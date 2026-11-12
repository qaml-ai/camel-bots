import { isPageNode, type PageNode, type PageProp, type PageTree, type PageValue } from "./tree.ts";

export const PAGE_NAME_FIELDS = 64;
export const PAGE_NAME_DEPTH = 16;
export const PAGE_NAME_LIMIT = {
  name_fields: 'A page shows at most 64 people, roles, channels or mentions by name. A Window counts once for each list that opens it. Return the name from the data handler for the rest, like { name: "…" }, or show the id without format.',
  name_depth: 'A name can be read at most 16 fields deep. Return it nearer the top of the data, like { owner: { name: "…" } }.',
};
/** Strings, including "*" and "00", are literal fields. Only this marker expands an array. */
export const PAGE_EACH = Symbol("page array item");
export type PageNamePath = readonly (string | number | typeof PAGE_EACH)[];
export type PageNameFormat = "user" | "message" | "markdown" | "role" | "channel";
export interface PageNameField {
  name?: string;
  path: PageNamePath;
  format: PageNameFormat;
  /** A literal/config label, resolved only when serving the tree. */
  value?: PageValue;
}
// An overlong binding has no path to copy. It still produces a compiler refusal at the part using it.
type Binding = { name?: string; row?: true; path?: PageNamePath; value?: PageValue };
type Read = Binding & { format: PageNameFormat; node: PageNode };
const literal = (value?: PageProp) => value && "lit" in value ? value.lit : undefined;
const formatOf = (value: unknown): value is PageNameFormat => ["user", "markdown", "role", "channel"].includes(String(value));
const append = (binding: Binding, suffix: PageNamePath): Binding => ({ ...binding,
  path: binding.path && binding.path.length + suffix.length <= PAGE_NAME_DEPTH ? [...binding.path, ...suffix] : undefined,
});

/**
 * One flat budget for all formats and data names. Windows are read in their opener's position, once per opener.
 * Window templates are temporary flat reads, released after this pass. Stored trees cannot follow Window chains.
 */
export function pageNameFields(tree: PageTree, refuse?: (code: keyof typeof PAGE_NAME_LIMIT, node: PageNode) => void): PageNameField[] {
  const fields: PageNameField[] = [], windows = new Map<string, PageNode>();
  const findWindows = (node: PageNode) => {
    if (node.t === "Window") {
      const id = literal(node.p?.id);
      if (typeof id === "string") windows.set(id, node);
      return;
    }
    for (const child of node.c ?? []) if (isPageNode(child)) findWindows(child);
    if (node.row) findWindows(node.row);
  };
  findWindows(tree.root);
  const templates = new Map<string, { reads: Read[]; minRowDepth: number; direct: boolean }>();
  const binding = (value: PageProp | undefined, row?: Binding): Binding | undefined => {
    if (!value || "args" in value) return;
    if ("data" in value) {
      const name = tree.data[value.data]?.name;
      if (name) return { name, path: value.path.length <= PAGE_NAME_DEPTH ? value.path : undefined };
    } else if ("row" in value) return row && append(row, value.row);
    else return { value, path: [] };
  };
  function* reads(node: PageNode, row?: Binding, inWindow = false): Generator<Read> {
    if (node.t === "Window") return;
    const of = binding(node.p?.of, row), format = literal(node.p?.format);
    if (node.t === "Message" && of) yield { ...of, format: "message", node };
    if (formatOf(format)) {
      if (node.p?.value) {
        const read = binding(node.p.value, row);
        if (read) yield { ...read, format, node };
      }
      for (const child of node.c ?? []) if (!isPageNode(child)) {
        const read = binding(child, row);
        if (read) yield { ...read, format, node };
      }
    }
    const columns = literal(node.p?.columns);
    if (node.t === "Table" && of && (refuse || of.path) && Array.isArray(columns)) for (const column of columns) {
      if (!column || typeof column !== "object" || Array.isArray(column) || typeof column.key !== "string" || !formatOf(column.format)) continue;
      // Limit split before copying either the column key or its of prefix.
      const parts = column.key.split(".", PAGE_NAME_DEPTH + 1);
      yield { ...append(of, [PAGE_EACH, ...parts]), format: column.format, node };
    }
    for (const child of node.c ?? []) if (isPageNode(child)) yield* reads(child, row, inWindow);
    if (node.row) yield* reads(node.row, of && append(of, [PAGE_EACH]), inWindow);
    const opens = literal(node.p?.opens);
    if (!inWindow && of && typeof opens === "string" && (node.t === "List" || node.t === "Table")) {
      const window = windows.get(opens);
      if (!window?.row) return;
      let template = templates.get(opens);
      if (!template) {
        const own = [...reads(window.row, { row: true, path: [] }, true)].filter(read => refuse || read.path);
        template = { reads: own, minRowDepth: Infinity, direct: false };
        for (const read of own) {
          if (!read.row) template.direct = true;
          else if (read.path) template.minRowDepth = Math.min(template.minRowDepth, read.path.length);
        }
        templates.set(opens, template);
      }
      const prefix = append(of, [PAGE_EACH]);
      // An impossible opener costs one comparison, not a scan of all the Window's reads. Every other expansion
      // keeps at least one field, so the page's 64-field budget also bounds the number of expansions.
      if (!refuse && !template.direct && (!prefix.path || prefix.path.length + template.minRowDepth > PAGE_NAME_DEPTH)) return;
      for (const read of template.reads) {
        if (!refuse && read.row && (!prefix.path || !read.path || prefix.path.length + read.path.length > PAGE_NAME_DEPTH)) continue;
        yield read.row ? { ...prefix, path: read.path ? append(prefix, read.path).path : undefined, format: read.format, node: read.node } : read;
      }
    }
  }
  for (const read of reads(tree.root)) {
    if (!read.path) {
      if (refuse) { refuse("name_depth", read.node); break; }
      continue;
    }
    if (fields.length === PAGE_NAME_FIELDS) {
      refuse?.("name_fields", read.node);
      break;
    }
    fields.push({ ...(read.name ? { name: read.name } : {}), path: read.path, format: read.format,
      ...(read.value ? { value: read.value } : {}) });
    if (!refuse && fields.length === PAGE_NAME_FIELDS) break;
  }
  return fields;
}

/** Called once when a version's viewer trees enter the view cache; at most ten pages × 64 short paths. */
export function pageNames(trees: readonly PageTree[]): PageNameField[] {
  const seen = new Set<string>();
  return trees.slice(0, 10).flatMap(tree => pageNameFields(tree)).filter(field => {
    // Static labels keep their value identity for tree formatting. Only data reads are walked.
    if (!field.name) return true;
    const key = JSON.stringify([field.name, field.format, field.path.map(part => part === PAGE_EACH ? null : part)]);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}
