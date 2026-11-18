import { mapPictureMedia } from "../discord/picture-media.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { PICTURE_ID } from "./page-pictures.ts";
import { PAGE_EACH, pageNameBudget, walkPagePaths, type PageNamePath } from "./page-paths.ts";
import { isPageNode, type PageNode, type PageProp, type PageTree } from "../shared/pages/tree.ts";

export type PagePicturePath = { name: string; path: PageNamePath; message: boolean };
type Binding = { name: string; path: PageNamePath };
const literal = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;
export const PAGE_PICTURE_LIMITS = { paths: 256, nodes: 4096 } as const;
const pathKey = (path: PageNamePath) => path.map(part => part === PAGE_EACH ? null : part);

/** Follow data/row bindings once per Window opener. Past either budget, pictures stay unsigned. */
export function pagePicturePaths(trees: readonly PageTree[], bot: string | null = null): PagePicturePath[] {
  const paths = new Map<string, PagePicturePath>();
  for (const tree of trees) {
    const own = new Map<string, PagePicturePath>(), opened = new Set<string>();
    let visits = 0, stopped = false;
    const step = () => {
      if (stopped) return false;
      const limit = own.size >= PAGE_PICTURE_LIMITS.paths ? "paths" : visits >= PAGE_PICTURE_LIMITS.nodes ? "nodes" : undefined;
      if (limit) {
        stopped = true;
        limitHit(`page_picture_${limit}`, bot, null, PAGE_PICTURE_LIMITS[limit]);
        return false;
      }
      visits++; return true;
    };
    const windows = new Map<string, PageNode>();
    const find = (node: PageNode) => {
      if (!step()) return;
      if (node.t === "Window") { windows.set(String(literal(node.p?.id)), node); return; }
      for (const child of node.c ?? []) { if (stopped) break; if (isPageNode(child)) find(child); }
      if (node.row) find(node.row);
    };
    find(tree.root);
    const binding = (prop?: PageProp, row?: Binding): Binding | undefined => {
      if (prop && "data" in prop) {
        const name = tree.data[prop.data]?.name;
        if (name) return { name, path: prop.path };
      }
      if (prop && "row" in prop && row) return { name: row.name, path: [...row.path, ...prop.row] };
    };
    const visit = (node: PageNode, row?: Binding, depth = 0) => {
      if (!step()) return;
      if (node.t === "Window") return;
      const of = binding(node.p?.of, row);
      const shown = node.t === "Image" ? binding(node.p?.src, row) : node.t === "Message" ? of : undefined;
      if (shown) {
        const message = node.t === "Message";
        own.set(JSON.stringify([shown.name, pathKey(shown.path), message]), { ...shown, message });
      }
      for (const child of node.c ?? []) { if (stopped) break; if (isPageNode(child)) visit(child, row, depth); }
      const item: Binding | undefined = of && { name: of.name, path: [...of.path, PAGE_EACH] };
      if (node.row) visit(node.row, item, depth);
      const opens = literal(depth ? node.p?.opensOver : node.p?.opens);
      if (depth < 2 && item && typeof opens === "string" && (node.t === "List" || node.t === "Table")) {
        const window = windows.get(opens);
        // Inner lists bind to their own bot.data, so their key never includes the outer opener's row.
        const key = JSON.stringify([opens, item.name, pathKey(item.path), depth + 1]);
        if (window?.row && !opened.has(key)) {
          opened.add(key);
          visit(window.row, item, depth + 1);
        }
      }
    };
    visit(tree.root);
    for (const [key, path] of own) paths.set(key, path);
  }
  return [...paths.values()];
}

export function pagePictureIds(value: unknown, paths: readonly PagePicturePath[]): Set<string> {
  const ids = new Set<string>(), budget = pageNameBudget();
  const image = (value: unknown) => {
    if (typeof value === "string" && PICTURE_ID.test(value)) ids.add(value);
    return value;
  };
  for (const { path, message } of paths) walkPagePaths(value, path, budget, value => {
    if (!message) { image(value); return; }
    // Message renders its layout instead of embeds when both are present in a data answer.
    const layout = value && typeof value === "object" && "layout" in value ? value.layout : undefined;
    mapPictureMedia(Array.isArray(layout) ? { layout } : value, image);
  });
  return ids;
}
