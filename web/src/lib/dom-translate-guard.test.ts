import { describe, expect, it, vi } from "vitest";
import { installDomTranslateGuard, type GuardableNodePrototype } from "./dom-translate-guard";

class FakeNode {
  readonly name: string;
  parentNode: FakeNode | null = null;
  children: FakeNode[] = [];

  constructor(name: string) {
    this.name = name;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const index = this.children.indexOf(child);
    if (index === -1) {
      throw new DOMException(
        "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
        "NotFoundError",
      );
    }
    this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  insertBefore<T extends FakeNode>(newNode: T, referenceNode: FakeNode | null): T {
    if (referenceNode === null) {
      return this.appendChild(newNode);
    }
    const index = this.children.indexOf(referenceNode);
    if (index === -1) {
      throw new DOMException(
        "Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
        "NotFoundError",
      );
    }
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    newNode.parentNode = this;
    this.children.splice(index, 0, newNode);
    return newNode;
  }
}

function makeFakeNodeClass() {
  class SubFakeNode extends FakeNode {}
  return SubFakeNode;
}

describe("dom-translate-guard", () => {
  it("preserves normal removeChild and insertBefore behavior", () => {
    const NodeCtor = makeFakeNodeClass();
    expect(installDomTranslateGuard(NodeCtor.prototype as unknown as GuardableNodePrototype)).toBe(true);

    const parent = new NodeCtor("div");
    const first = new NodeCtor("span-1");
    const second = new NodeCtor("span-2");
    const middle = new NodeCtor("span-mid");

    expect(parent.insertBefore(first, null)).toBe(first);
    expect(parent.insertBefore(second, null)).toBe(second);
    expect(parent.insertBefore(middle, second)).toBe(middle);
    expect(parent.children).toEqual([first, middle, second]);
    expect(middle.parentNode).toBe(parent);

    expect(parent.removeChild(middle)).toBe(middle);
    expect(parent.children).toEqual([first, second]);
    expect(middle.parentNode).toBeNull();
  });

  it("does not throw on removeChild when a translator reparents or detaches the child", () => {
    const NodeCtor = makeFakeNodeClass();
    const originalRemoveChild = vi.spyOn(NodeCtor.prototype, "removeChild");
    installDomTranslateGuard(NodeCtor.prototype as unknown as GuardableNodePrototype);

    const parent = new NodeCtor("p");
    const text = new NodeCtor("#text");
    const fontWrapper = new NodeCtor("font");
    parent.appendChild(text);

    // Simulate Google Translate wrapping `text` inside `<font>` inside `parent`.
    parent.removeChild(text);
    fontWrapper.appendChild(text);
    parent.appendChild(fontWrapper);
    originalRemoveChild.mockClear();

    expect(parent.removeChild(text)).toBe(text);
    expect(originalRemoveChild).not.toHaveBeenCalled();
    expect(text.parentNode).toBe(fontWrapper);

    // Simulate a detached node whose parentNode is null.
    const detached = new NodeCtor("#text-detached");
    expect(parent.removeChild(detached)).toBe(detached);
    expect(originalRemoveChild).not.toHaveBeenCalled();
  });

  it("does not throw on insertBefore when a translator reparents or detaches the reference node", () => {
    const NodeCtor = makeFakeNodeClass();
    const originalInsertBefore = vi.spyOn(NodeCtor.prototype, "insertBefore");
    installDomTranslateGuard(NodeCtor.prototype as unknown as GuardableNodePrototype);

    const parent = new NodeCtor("p");
    const refText = new NodeCtor("#text");
    const fontWrapper = new NodeCtor("font");
    fontWrapper.appendChild(refText);
    parent.appendChild(fontWrapper);
    originalInsertBefore.mockClear();

    const newNode = new NodeCtor("span");
    expect(parent.insertBefore(newNode, refText)).toBe(newNode);
    expect(originalInsertBefore).not.toHaveBeenCalled();
    expect(parent.children).toEqual([fontWrapper]);

    // Detached reference node (parentNode === null).
    const detachedRef = new NodeCtor("#text-detached");
    expect(parent.insertBefore(newNode, detachedRef)).toBe(newNode);
    expect(originalInsertBefore).not.toHaveBeenCalled();
  });

  it("is idempotent and does not double-wrap when installed multiple times", () => {
    const NodeCtor = makeFakeNodeClass();
    const proto = NodeCtor.prototype as unknown as GuardableNodePrototype;

    expect(installDomTranslateGuard(proto)).toBe(true);
    const wrappedRemoveChild = proto.removeChild;
    const wrappedInsertBefore = proto.insertBefore;

    expect(installDomTranslateGuard(proto)).toBe(false);
    expect(proto.removeChild).toBe(wrappedRemoveChild);
    expect(proto.insertBefore).toBe(wrappedInsertBefore);
  });

  it("is a safe no-op in SSR / non-DOM environments", () => {
    expect(installDomTranslateGuard(null)).toBe(false);
    expect(installDomTranslateGuard({} as unknown as GuardableNodePrototype)).toBe(false);
    expect(installDomTranslateGuard()).toBe(false);
  });

  it("auto-installs on global Node.prototype on module import", async () => {
    const NodeCtor = makeFakeNodeClass();
    vi.stubGlobal("Node", NodeCtor);
    vi.resetModules();
    try {
      await import("./dom-translate-guard");
      const parent = new NodeCtor("div");
      const foreign = new NodeCtor("#text");
      const other = new NodeCtor("font");
      other.appendChild(foreign);

      expect(parent.removeChild(foreign)).toBe(foreign);
      const inserted = new NodeCtor("span");
      expect(parent.insertBefore(inserted, foreign)).toBe(inserted);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
