import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  saveSetupDraft,
  takeSetupDraft,
  clearSetupDraft,
} from "../web/setup-draft.ts";

test("onboarding handoff is one-time, short-lived, owner/session/project-bound and preserves the original activation intent", () => {
  const items = new Map<string, string>();
  const prior = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      setItem: (key: string, value: string) => items.set(key, value),
      getItem: (key: string) => items.get(key) || null,
      removeItem: (key: string) => items.delete(key),
    },
  });
  const draft = {
    projectId: randomUUID(),
    owner: "synthetic-owner",
    csrf: "synthetic-session",
    text: "A mention counter",
    at: Date.now(),
    operationId: randomUUID(),
    allowDeployment: true,
    authorized: true,
  };
  try {
    saveSetupDraft(draft);
    assert.deepEqual(
      takeSetupDraft(draft.csrf, draft.owner, draft.projectId),
      draft,
    );
    assert.equal(
      takeSetupDraft(draft.csrf, draft.owner, draft.projectId),
      null,
    );
    for (const change of [
      { csrf: "another-session" },
      { owner: "another-owner" },
      { projectId: randomUUID() },
      { at: Date.now() - 11 * 60 * 1000 },
      { at: Date.now() + 60000 },
      { operationId: "not-an-operation" },
    ]) {
      saveSetupDraft({ ...draft, ...change });
      assert.equal(
        takeSetupDraft(draft.csrf, draft.owner, draft.projectId),
        null,
      );
      assert.equal(items.size, 0);
    }
    saveSetupDraft({ ...draft, allowDeployment: false, authorized: false });
    const unsent = takeSetupDraft(draft.csrf, draft.owner, draft.projectId)!;
    assert.equal(unsent.allowDeployment, false);
    assert.equal(unsent.authorized, false);
    for (const text of [
      "x".repeat(4001),
      "art_" + "x".repeat(30),
      "Bearer " + "x".repeat(30),
    ]) {
      saveSetupDraft({ ...draft, text });
      assert.equal(items.size, 0);
    }
    saveSetupDraft(draft);
    clearSetupDraft();
    assert.equal(items.size, 0);
  } finally {
    if (prior) Object.defineProperty(globalThis, "sessionStorage", prior);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});
