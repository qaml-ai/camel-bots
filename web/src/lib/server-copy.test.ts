import { describe, expect, it } from "vitest";
import type { PreviewServer } from "@/api/types";
import { appName, copyMenuLabel, failedCopyLine, lockText, pickerRows, welcomeCopyLine } from "./server-copy";

const COZY = { guild: "900000000000000001", name: "Cozy Corner", iconUrl: null };
const STUDY = { guild: "900000000000000003", name: "Study Hall", iconUrl: null, ready: false, addUrl: "https://discord.com/oauth2/authorize?guild_id=900000000000000003" };
const copying: PreviewServer = { copying: { ...COZY, chosen: false }, madeUpChosen: false, choices: [{ ...COZY, ready: true }, STUDY] };
const madeUp: PreviewServer = { copying: null, madeUpChosen: false, choices: [{ ...COZY, ready: true }, STUDY] };

describe("a test channel that copies a server", () => {
  it("names the server it copies in the menu, the lock and the welcome", () => {
    expect(copyMenuLabel(copying)).toBe("Copying Cozy Corner");
    expect(lockText(copying)).toBe("Only you see this. It copies Cozy Corner's channels and roles. Nothing goes to Discord.");
    expect(welcomeCopyLine(copying)).toBe("This channel copies Cozy Corner's channels and roles.");
    expect(welcomeCopyLine({ ...copying, copying: { ...COZY, name: "Dice Goblins", chosen: true } })).toBe("This channel copies Dice Goblins' channels and roles.");
  });
  it("reads as before on the made-up server, and while it isn't known", () => {
    for (const server of [madeUp, undefined]) {
      expect(copyMenuLabel(server)).toBe("Copy your server");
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
  it("adds camelBot, or the bot's own app", () => {
    expect(appName({ app: null })).toBe("camelBot");
    expect(appName({ app: { id: "1300000000000000001", name: "Pebble", avatarUrl: null, status: "ready" } })).toBe("Pebble");
  });
});
