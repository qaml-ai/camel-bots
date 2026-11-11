import { isPageNode, resolveValue, type PageNode } from "@shared/pages";
import { isSomething } from "./format";
import { dataIndexOf, useFetchRow, usePageHost } from "./host";

/**
 * `when` (docs/design/pages.md, Kit 2; spec 7.2): which of these parts show. A part shows while its `when` is
 * something; while that value's data loads, or when its fetch fails, the part is hidden: no loading shape, no error,
 * so a block that may not be there never flashes. A Section whose every part is hidden is hidden too (with a title or
 * without), so no heading stands over nothing and nothing leaves a gap. `when` is for looks, never a permission: the
 * method checks again.
 */

const kids = (node: PageNode) => (node.c ?? []).filter(isPageNode);

/** The data the `when`s of these parts read, and of the parts of the Sections among them, at any depth. */
function whenIndexes(nodes: readonly PageNode[], into = new Set<number>()): Set<number> {
  for (const node of nodes) {
    const index = dataIndexOf(node.p?.when);
    if (index !== undefined) into.add(index);
    if (node.t === "Section") whenIndexes(kids(node), into);
  }
  return into;
}

/** Whether a part is hidden, given the data its `when`s read (absent: not in yet, or failed). */
export function isHidden(node: PageNode, at: { data: readonly unknown[]; ready: ReadonlySet<number>; config: Readonly<Record<string, unknown>>; row?: unknown }): boolean {
  const when = node.p?.when;
  if (when && !("args" in when)) {
    const index = dataIndexOf(when);
    if (index !== undefined && !at.ready.has(index)) return true;
    if (!isSomething(resolveValue(when, { data: at.data, config: at.config, row: at.row }))) return true;
  }
  if (node.t === "Section") {
    const parts = kids(node);
    if (parts.length && parts.every(part => isHidden(part, at))) return true;
  }
  return false;
}

/** The parts that show, in order. `row`: the template's row they read. */
export function useShown(nodes: readonly PageNode[], row?: unknown): PageNode[] {
  const host = usePageHost();
  const indexes = [...whenIndexes(nodes)].sort((a, b) => a - b);
  const { states } = host.useData(indexes, useFetchRow());
  const data: unknown[] = [];
  const ready = new Set<number>();
  for (const [index, state] of states) if (state.status === "ready") { data[index] = state.value; ready.add(index); }
  return nodes.filter(node => !isHidden(node, { data, ready, config: host.config, row }));
}
