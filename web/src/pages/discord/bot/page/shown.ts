import { isPageNode, resolveValue, type PageNode, type PageProp } from "@shared/pages";
import { isSomething } from "./format";
import { dataIndexOf, useFetchRow, usePageHost } from "./host";

/**
 * `when` (docs/design/pages.md, Kit 2; spec 7.2): which of these parts show. A part shows while its `when` is
 * something; while that value's data loads, or when its fetch fails, the part is hidden: no loading shape, no error,
 * so a block that may not be there never flashes. A Section whose every part is hidden is hidden too (with a title or
 * without), so no heading stands over nothing and nothing leaves a gap. `when` is for looks, never a permission: the
 * method checks again.
 *
 * `unless` (kit 3, what `when={!value}` compiles to) is the other way round: the part hides while its value is
 * something. While that value loads or fails the part is hidden too, as with `when`. A part has one or the other.
 */

const kids = (node: PageNode) => (node.c ?? []).filter(isPageNode);

/** The props that show or hide a part. They are read before the part is, so they are never its own data. */
export const isCondition = (name: string) => name === "when" || name === "unless";

/** A part's `when` or `unless`, and which it is. */
export function conditionOf(node: PageNode): { prop: PageProp; unless: boolean } | null {
  const when = node.p?.when, unless = node.p?.unless;
  if (when !== undefined) return { prop: when, unless: false };
  if (unless !== undefined) return { prop: unless, unless: true };
  return null;
}

/** Whether a part says when it shows (`when` or `unless`), so it may not show. */
export const isConditional = (node: PageNode) => conditionOf(node) !== null;

/** Whether a resolved `when` (or `unless`) value shows its part. */
export const conditionShows = (unless: boolean, value: unknown) => isSomething(value) !== unless;

/**
 * Kit 3: a fold (`<Section title fold>`). What is inside one is read when it opens, its parts' `when`s too, so it is
 * not looked into here: a fold shows by its own `when`, never because its parts all hide.
 */
const isFold = (node: PageNode) => node.t === "Section" && node.p?.fold !== undefined && "lit" in node.p.fold && node.p.fold.lit === true;

/** The data the `when`s and `unless`es of these parts read, and of the parts of the Sections among them, at any depth. */
function whenIndexes(nodes: readonly PageNode[], into = new Set<number>()): Set<number> {
  for (const node of nodes) {
    const index = dataIndexOf(conditionOf(node)?.prop);
    if (index !== undefined) into.add(index);
    if (node.t === "Section" && !isFold(node)) whenIndexes(kids(node), into);
  }
  return into;
}

/** Whether a part is hidden, given the data its `when`s read (absent: not in yet, or failed). */
export function isHidden(node: PageNode, at: { data: readonly unknown[]; ready: ReadonlySet<number>; config: Readonly<Record<string, unknown>>; row?: unknown }): boolean {
  const condition = conditionOf(node);
  if (condition && !("args" in condition.prop)) {
    const index = dataIndexOf(condition.prop);
    if (index !== undefined && !at.ready.has(index)) return true;
    if (!conditionShows(condition.unless, resolveValue(condition.prop, { data: at.data, config: at.config, row: at.row }))) return true;
  }
  if (node.t === "Section" && !isFold(node)) {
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
