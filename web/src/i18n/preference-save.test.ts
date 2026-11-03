import { expect, it } from "vitest";
import { trackLanguageSave, waitForLanguageSave } from "./preference-save";

it("holds a builder submission until the latest queued language is saved", async () => {
  let finishFirst!: () => void;
  let finishLast!: () => void;
  trackLanguageSave(new Promise<void>(resolve => { finishFirst = resolve; }));
  let sent = false;
  const send = waitForLanguageSave().then(() => { sent = true; });
  trackLanguageSave(new Promise<void>(resolve => { finishLast = resolve; }));
  finishFirst();
  await Promise.resolve();
  await Promise.resolve();
  expect(sent).toBe(false);
  finishLast();
  await send;
  expect(sent).toBe(true);
});

it("does not start a turn with the old language when saving failed, and allows a successful retry", async () => {
  const failure = new Error("offline");
  trackLanguageSave(Promise.reject(failure));
  await expect(waitForLanguageSave()).rejects.toBe(failure);
  trackLanguageSave(Promise.resolve());
  await expect(waitForLanguageSave()).resolves.toBeUndefined();
});
