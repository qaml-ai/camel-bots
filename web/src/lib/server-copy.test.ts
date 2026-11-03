import { describe, expect, it } from "vitest";
import { previewServerSchema, type PreviewServer } from "@/api/types";
import { appName, copyMenuLabel, copyMenuNote, failedCopyLine, lockText, madeUpInUse, pickKey, pickerRows, welcomeCopyLine } from "./server-copy";

const COZY = { guild: "900000000000000001", name: "Cozy Corner", iconUrl: null };
const STUDY = { guild: "900000000000000003", name: "Study Hall", iconUrl: null, ready: false, addUrl: "https://discord.com/oauth2/authorize?guild_id=900000000000000003" };
const copying: PreviewServer = { copying: { ...COZY, chosen: false }, madeUpChosen: false, choices: [{ ...COZY, ready: true }, STUDY] };
const madeUp: PreviewServer = { copying: null, madeUpChosen: false, choices: [{ ...COZY, ready: true }, STUDY] };

describe("a test channel that copies a server", () => {
  it("names the server it copies in the menu, the lock and the welcome", () => {
    expect(copyMenuLabel(copying)).toBe("Test copy of Cozy Corner");
    expect(copyMenuNote(copying)).toBe("Your real server isn't changed.");
    expect(lockText(copying)).toBe("Only you see this. Its channels and roles come from Cozy Corner. Nothing goes to Discord.");
    expect(welcomeCopyLine(copying)).toBe("Its channels and roles come from Cozy Corner.");
    expect(welcomeCopyLine({ ...copying, copying: { ...COZY, name: "Dice Goblins", chosen: true } })).toBe("Its channels and roles come from Dice Goblins.");
  });
  it("reads as before on the made-up server, and while it isn't known", () => {
    for (const server of [madeUp, undefined]) {
      expect(copyMenuLabel(server)).toBe("Copy your server");
      expect(copyMenuNote(server)).toBe("Test with its real channels and roles.");
      expect(lockText(server)).toBe("Only you see this. Nothing goes to Discord.");
      expect(welcomeCopyLine(server)).toBeNull();
    }
  });
  it("says which copy failed, and why, in one sentence", () => {
    expect(failedCopyLine(madeUp)).toBeNull();
    const problem = "camelBot isn't in Study Hall anymore";
    expect(failedCopyLine({ ...madeUp, problem, tried: { name: "Study Hall", app: "camelBot", gone: true } })).toBe(
      "camelBot isn't in Study Hall anymore, so this test used the made-up server.",
    );
    expect(failedCopyLine({ ...madeUp, problem: "Couldn't copy Study Hall just now", tried: { name: "Study Hall", app: "camelBot", gone: false } })).toBe(
      "Couldn't copy Study Hall just now, so this test used the made-up server.",
    );
    expect(failedCopyLine({ ...madeUp, problem: `${problem}.` })).toBe("camelBot isn't in Study Hall anymore, so this test used the made-up server.");
    expect(failedCopyLine({ ...madeUp, problem: " " })).toBe("Couldn't copy your server just now, so this test used the made-up server.");
  });
  it("lists the servers they manage with the copied one marked, and one copied they don't manage first", () => {
    expect(pickerRows(copying).map((row) => [row.name, row.copying])).toEqual([["Cozy Corner", true], ["Study Hall", false]]);
    const elsewhere: PreviewServer = { ...copying, copying: { guild: "900000000000000005", name: "Book Club", iconUrl: null, chosen: false } };
    expect(pickerRows(elsewhere).map((row) => [row.name, row.copying, row.ready])).toEqual([["Book Club", true, true], ["Cozy Corner", false, true], ["Study Hall", false, false]]);
    expect(pickerRows({ ...madeUp, choices: [] })).toEqual([]);
  });
  it("lets them pick the made-up server after a failed copy, even though the test already uses it", () => {
    expect(madeUpInUse(copying)).toBe(false);
    expect(madeUpInUse(madeUp)).toBe(true);
    expect(madeUpInUse({ ...madeUp, madeUpChosen: true })).toBe(true);
    for (const madeUpChosen of [false, true]) {
      expect(madeUpInUse({ ...madeUp, madeUpChosen, problem: "Couldn't copy Cozy Corner just now" })).toBe(false);
    }
  });
  it("compares only the person's pick, ignoring failed copies", () => {
    expect(pickKey(undefined)).toBeUndefined();
    expect(pickKey(madeUp)).toBe("none");
    expect(pickKey(copying)).toBe("none");
    const picked: PreviewServer = { ...copying, copying: { ...COZY, chosen: true } };
    expect(pickKey(picked)).toBe(`copy:${COZY.guild}`);
    expect(pickKey({ ...copying, copying: { ...STUDY, chosen: true } })).toBe(`copy:${STUDY.guild}`);
    expect(pickKey({ ...picked, copying: { ...COZY, name: "New name", chosen: true } })).toBe(pickKey(picked));
    expect(pickKey({ ...madeUp, madeUpChosen: true })).toBe("made-up");
    for (const server of [madeUp, { ...madeUp, madeUpChosen: true }, picked]) {
      expect(pickKey({ ...server, problem: "Couldn't copy Cozy Corner just now" })).toBeUndefined();
    }
  });
  it("keeps the lost-manager reason from the API and says it before other copy failures", () => {
    for (const gone of [false, true]) {
      const server = previewServerSchema.parse({
        ...madeUp, problem: "You don't manage Study Hall anymore",
        tried: { name: "Study Hall", app: "camelBot", gone, notManager: true },
      });
      expect(server.tried?.notManager).toBe(true);
      expect(failedCopyLine(server)).toBe("You don't manage Study Hall anymore, so this test used the made-up server.");
    }
  });
  it("adds camelBot, or the bot's own app", () => {
    expect(appName({ app: null })).toBe("camelBot");
    expect(appName({ app: { id: "1300000000000000001", name: "Pebble", avatarUrl: null, status: "ready" } })).toBe("Pebble");
  });
});
