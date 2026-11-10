import { expect, it } from "vitest";
import { holdLanguageSelection, trackLanguageSave, waitForLanguageSave } from "./preference-save";

it("holds a builder submission until the latest queued language is saved", async () => {
  let finishFirst!: () => void;
  let finishLast!: () => void;
  trackLanguageSave(() => new Promise<void>(resolve => { finishFirst = resolve; }));
  let sent = false;
  const send = waitForLanguageSave().then(() => { sent = true; });
  trackLanguageSave(() => new Promise<void>(resolve => { finishLast = resolve; }));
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
  trackLanguageSave(() => Promise.reject(failure));
  await expect(waitForLanguageSave()).rejects.toBe(failure);
  trackLanguageSave(() => Promise.resolve());
  await expect(waitForLanguageSave()).resolves.toBeUndefined();
});

it("tries a failed save again at the next turn, so one failure does not fail every turn after it", async () => {
  const failure = new Error("offline");
  let online = false;
  const saves: boolean[] = [];
  trackLanguageSave(async () => { saves.push(online); if (!online) throw failure; });
  await expect(waitForLanguageSave()).rejects.toBe(failure);
  online = true;
  await expect(waitForLanguageSave()).resolves.toBeUndefined();
  await expect(waitForLanguageSave()).resolves.toBeUndefined();
  // The pick's save, one retry per turn while offline, then nothing once it is saved.
  expect(saves).toEqual([false, false, true]);
});


it("blocks immediately when a picker catalog starts loading, before the API save begins", async () => {
  holdLanguageSelection();
  let sent = false;
  const send = waitForLanguageSave().then(() => { sent = true; });
  await Promise.resolve();
  expect(sent).toBe(false);
  holdLanguageSelection(); // A newer choice replaces a slow catalog.
  await Promise.resolve();
  expect(sent).toBe(false);
  trackLanguageSave(() => Promise.resolve());
  await send;
  expect(sent).toBe(true);
});
