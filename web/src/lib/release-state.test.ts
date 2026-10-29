import { describe, expect, it } from "vitest";
import { botBehind, liveVersion, notPublished, pendingChanges, versionsBehind } from "./release-state";

const v = (version: number, released = false) => ({ version, released });

describe("release state across the bot and its versions (#453)", () => {
  // Tab B: the bot still says v2 is live, its versions (read later) say v3 went out from tab A.
  const staleBot = { releasedVersion: 2, draftChanged: true };
  const fresher = [v(3, true), v(2), v(1)];

  it("never calls the live version not published, nor counts it as a change", () => {
    const live = liveVersion(staleBot, fresher);
    expect(live).toBe(3);
    expect(fresher.filter((version) => notPublished(version, live))).toEqual([]);
    expect(pendingChanges(staleBot, fresher)).toBe(0);
    expect(botBehind(staleBot, fresher)).toBe(true);
  });

  it("takes the bot's word when its versions are the stale ones (this tab published)", () => {
    const bot = { releasedVersion: 3, draftChanged: false };
    const stale = [v(2, true), v(1)];
    expect(liveVersion(bot, stale)).toBe(3);
    expect(versionsBehind(bot, stale)).toBe(true);
    expect(botBehind(bot, stale)).toBe(false);
    expect(pendingChanges(bot, stale)).toBe(0);
  });

  it("still counts real unpublished work once both agree", () => {
    expect(pendingChanges({ releasedVersion: 3, draftChanged: true }, fresher)).toBe(1);
    // A newer version whose release didn't go out, with or without draft changes.
    const failed = [v(4), v(3, true), v(2)];
    expect(pendingChanges({ releasedVersion: 3, draftChanged: false }, failed)).toBe(1);
    expect(pendingChanges({ releasedVersion: 3, draftChanged: true }, failed)).toBe(1);
    expect(notPublished(v(4), liveVersion({ releasedVersion: 3 }, failed))).toBe(true);
  });

  it("knows nothing is live before the first release", () => {
    expect(liveVersion({ releasedVersion: null }, [v(1)])).toBeNull();
    expect(notPublished(v(1), null)).toBe(false);
    expect(versionsBehind({ releasedVersion: null }, [v(1)])).toBe(false);
    expect(pendingChanges({ releasedVersion: null, draftChanged: true }, [v(1)])).toBe(1);
  });
});
