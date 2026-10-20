import { describe, expect, it } from "vitest";
import { meSchema } from "@/api/types";
import { VOICE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT_ENDS } from "@shared/announcements";
import { ANNOUNCEMENT_COPY, boxBar, withPrompt } from "./announcement";

const me = (announcements: unknown) => meSchema.parse({ id: "u1", name: "Rowan", announcements });
const NOW = Date.parse("2026-10-20T12:00:00Z");
const none = new Set<string>();
const settled = { bar: null, settled: true };
const publish = { text: "has a change not live yet: Discord still runs version 2.", action: "publish" as const };

describe("boxBar", () => {
  it("shows the announcement the server says they get (a live bot, none that uses voice), once LiveBar has nothing", () => {
    expect(boxBar({ live: settled, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: NOW })).toEqual({ kind: "announcement", announcement: VOICE_ANNOUNCEMENT });
  });
  it("lets LiveBar win: a must-do (Publish, Add to a channel) goes first", () => {
    expect(boxBar({ live: { bar: publish, settled: true }, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: NOW })).toEqual({ kind: "live", bar: publish });
    expect(boxBar({ live: { bar: publish, settled: true }, me: me([]), closed: none, now: NOW })).toEqual({ kind: "live", bar: publish });
  });
  it("waits while what LiveBar reads is still loading, so it never shows only to give way", () => {
    expect(boxBar({ live: { bar: null, settled: false }, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: NOW })).toBeNull();
  });
  it("shows nothing when the server says none: no live bot yet, a voice bot already, closed on another device", () => {
    expect(boxBar({ live: settled, me: me([]), closed: none, now: NOW })).toBeNull();
    // A server from before announcements sends none.
    expect(boxBar({ live: settled, me: me(undefined), closed: none, now: NOW })).toBeNull();
    expect(boxBar({ live: settled, me: null, closed: none, now: NOW })).toBeNull();
  });
  it("is gone once closed in this tab (Try it or ×), before /api/me says so", () => {
    expect(boxBar({ live: settled, me: me([VOICE_ANNOUNCEMENT]), closed: new Set([VOICE_ANNOUNCEMENT]), now: NOW })).toBeNull();
  });
  it("ends by itself on 2026-11-10, even in a page left open", () => {
    expect(boxBar({ live: settled, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: VOICE_ANNOUNCEMENT_ENDS - 1 })?.kind).toBe("announcement");
    expect(boxBar({ live: settled, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: VOICE_ANNOUNCEMENT_ENDS })).toBeNull();
  });
  it("leaves out announcements this page doesn't know (a later node's)", () => {
    expect(me(["later-2027-01", VOICE_ANNOUNCEMENT]).announcements).toEqual([VOICE_ANNOUNCEMENT]);
    expect(me("nonsense").announcements).toEqual([]);
    expect(boxBar({ live: settled, me: me(["later-2027-01"]), closed: none, now: NOW })).toBeNull();
  });
});

describe("the voice announcement's Try it", () => {
  const copy = ANNOUNCEMENT_COPY[VOICE_ANNOUNCEMENT];
  const bots = [{ id: "bot_mochi", name: "mochi" }, { id: "bot_penny", name: "penny" }];
  const prompt = copy.prompt(bots[0]);
  it("asks about the bot the chat is about, or for a new voice bot", () => {
    expect(prompt).toBe("Make @mochi join our voice channel when we use /join, and talk out loud.");
    expect(copy.prompt(null)).toBe("Make me a voice chat bot that joins our voice channel when we use /join, and answers out loud when someone says its name.");
  });
  it("fills an empty box, or one with only what the app put there or a bare mention", () => {
    expect(withPrompt({ text: "", kept: {} }, prompt, bots)).toEqual({ text: prompt, kept: {}, generated: prompt });
    expect(withPrompt({ text: "  ", kept: {} }, prompt, bots).text).toBe(prompt);
    expect(withPrompt({ text: "@mochi ", kept: {}, generated: "@mochi " }, prompt, bots).text).toBe(prompt);
    expect(withPrompt({ text: "@mochi the roll command is failing, can you fix it?", kept: {}, generated: "@mochi the roll command is failing, can you fix it?" }, prompt, bots).text).toBe(prompt);
    expect(withPrompt({ text: "@penny", kept: {} }, prompt, bots).text).toBe(prompt);
  });
  it("never wipes what the person wrote: the prompt goes after it, on a new line", () => {
    expect(withPrompt({ text: "@penny add a rules command  ", kept: { bot_mochi: "later" } }, prompt, bots)).toEqual({ text: `@penny add a rules command\n${prompt}`, kept: { bot_mochi: "later" }, generated: null });
    // The app's words, changed since: theirs now.
    expect(withPrompt({ text: "@mochi make it louder", kept: {}, generated: "@mochi " }, prompt, bots).text).toBe(`@mochi make it louder\n${prompt}`);
  });
});
