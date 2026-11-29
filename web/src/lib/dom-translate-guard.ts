/**
 * Guard against React DOM reconciliation crashes when browser auto-translate (Google Translate, Chrome/Edge
 * built-in translation, or similar extensions) wraps text nodes in `<font>` tags and reparents them out from
 * under the parent node React expects (React issue #11538).
 *
 * Without this guard, `Node.prototype.removeChild` and `Node.prototype.insertBefore` throw `NotFoundError`
 * during commits and unmount the page. Imported at the top of browser entry points (`main.tsx`, `activity/main.tsx`).
 */

const GUARDED = Symbol.for("camel-bots:dom-translate-guard");

export type GuardableNodePrototype = Pick<Node, "removeChild" | "insertBefore"> & {
  [GUARDED]?: boolean;
};

/**
 * Patch `removeChild` and `insertBefore` on a `Node` prototype so reparented/detached child or reference nodes
 * return gracefully instead of throwing `NotFoundError`. Safe in non-DOM environments and idempotent.
 */
export function installDomTranslateGuard(
  proto: GuardableNodePrototype | null = typeof Node === "function" ? Node.prototype : null,
): boolean {
  if (!proto || proto[GUARDED]) return false;
  if (typeof proto.removeChild !== "function" || typeof proto.insertBefore !== "function") return false;

  const originalRemoveChild = proto.removeChild;
  const originalInsertBefore = proto.insertBefore;

  proto.removeChild = function removeChild<T extends Node>(this: Node, child: T): T {
    if (child && child.parentNode !== this) {
      return child;
    }
    return originalRemoveChild.apply(this, arguments as unknown as [T]) as T;
  };

  proto.insertBefore = function insertBefore<T extends Node>(this: Node, newNode: T, referenceNode: Node | null): T {
    if (referenceNode && referenceNode.parentNode !== this) {
      return newNode;
    }
    return originalInsertBefore.apply(this, arguments as unknown as [T, Node | null]) as T;
  };

  Object.defineProperty(proto, GUARDED, { value: true });
  return true;
}

installDomTranslateGuard();
