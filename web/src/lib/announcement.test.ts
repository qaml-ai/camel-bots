import { describe, expect, it } from "vitest";
import { meSchema } from "@/api/types";
import { DASHBOARDS_ANNOUNCEMENT, INVITE_ANNOUNCEMENT, PLANS_ANNOUNCEMENT, PLANS_ANNOUNCEMENT_ENDS, VOICE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT_ENDS } from "@shared/announcements";
import { activeWindowAnnouncement, ANNOUNCEMENT_COPY, boxBar, windowMoment, withPrompt } from "./announcement";

const me = (announcements: unknown) => meSchema.parse({ id: "u1", name: "Rowan", announcements });
const NOW = Date.parse("2026-10-20T12:00:00Z");
const none = new Set<string>();
const settled = { bar: null, settled: true };
const publish = { text: "has a change not live yet: Discord still runs version 2.", action: "publish" as const };

describe("boxBar", () => {
  it("shows the announcement the server says they get (a live bot, none that uses voice), once LiveBar has nothing", () => {
    expect(boxBar({ windowLoad: false, usage: null, live: settled, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: NOW })).toEqual({ kind: "announcement", announcement: VOICE_ANNOUNCEMENT });
  });
  it("lets LiveBar win: a must-do (Publish, Add to a channel) goes first", () => {
    expect(boxBar({ windowLoad: false, usage: null, live: { bar: publish, settled: true }, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: NOW })).toEqual({ kind: "live", bar: publish });
    expect(boxBar({ windowLoad: false, usage: null, live: { bar: publish, settled: true }, me: me([]), closed: none, now: NOW })).toEqual({ kind: "live", bar: publish });
  });
  it("waits while what LiveBar reads is still loading, so it never shows only to give way", () => {
    expect(boxBar({ windowLoad: false, usage: null, live: { bar: null, settled: false }, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: NOW })).toBeNull();
  });
  it("shows nothing when the server says none: no live bot yet, a voice bot already, closed on another device", () => {
    expect(boxBar({ windowLoad: false, usage: null, live: settled, me: me([]), closed: none, now: NOW })).toBeNull();
    // A server from before announcements sends none.
    expect(boxBar({ windowLoad: false, usage: null, live: settled, me: me(undefined), closed: none, now: NOW })).toBeNull();
    expect(boxBar({ windowLoad: false, usage: null, live: settled, me: null, closed: none, now: NOW })).toBeNull();
  });
  it("is gone once closed in this tab (Try it or ×), before /api/me says so", () => {
    expect(boxBar({ windowLoad: false, usage: null, live: settled, me: me([VOICE_ANNOUNCEMENT]), closed: new Set([VOICE_ANNOUNCEMENT]), now: NOW })).toBeNull();
  });
  it("ends by itself on 2026-11-10, even in a page left open", () => {
    expect(boxBar({ windowLoad: false, usage: null, live: settled, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: VOICE_ANNOUNCEMENT_ENDS - 1 })?.kind).toBe("announcement");
    expect(boxBar({ windowLoad: false, usage: null, live: settled, me: me([VOICE_ANNOUNCEMENT]), closed: none, now: VOICE_ANNOUNCEMENT_ENDS })).toBeNull();
  });
  it("leaves out announcements this page doesn't know (a later node's)", () => {
    expect(me(["later-2027-01", VOICE_ANNOUNCEMENT]).announcements).toEqual([VOICE_ANNOUNCEMENT]);
    expect(me("nonsense").announcements).toEqual([]);
    expect(boxBar({ windowLoad: false, usage: null, live: settled, me: me(["later-2027-01"]), closed: none, now: NOW })).toBeNull();
  });
});

describe("usage and invite bars", () => {
  it("orders settled LiveBar, usage, then announcements", () => {
    const person = { ...me([INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]), referrals: true };
    const input = { windowLoad: false, live: settled, me: person, usage: "low" as const, closed: none, now: NOW };
    expect(boxBar(input)).toEqual({ kind: "usage", level: "low" });
    expect(boxBar({ ...input, usage: "out" })).toEqual({ kind: "usage", level: "out" });
    expect(boxBar({ ...input, live: { bar: publish, settled: true } })).toEqual({ kind: "live", bar: publish });
    expect(boxBar({ ...input, live: { bar: publish, settled: false } })).toBeNull();
    expect(boxBar({ ...input, usage: null })).toEqual({ kind: "announcement", announcement: INVITE_ANNOUNCEMENT });
    expect(boxBar({ ...input, usage: null, me: { ...person, referrals: false } })).toEqual({ kind: "announcement", announcement: VOICE_ANNOUNCEMENT });
    expect(ANNOUNCEMENT_COPY[INVITE_ANNOUNCEMENT].opens).toBe("gift");
  });
});

describe("the voice announcement's Try it", () => {
  const copy = ANNOUNCEMENT_COPY[VOICE_ANNOUNCEMENT];
  const bots = [{ id: "bot_mochi", name: "mochi" }, { id: "bot_penny", name: "penny" }];
  const prompt = copy.prompt(bots[0]);
  it("asks about the bot the chat is about, or for a new voice bot", () => {
    expect(prompt).toBe("Make @mochi talk in voice chat. It should join our voice channel and answer out loud.");
    expect(copy.prompt(null)).toBe("Make me a voice chat bot. It joins our voice channel and answers out loud when someone says its name.");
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

describe("window announcements", () => {
  const input = { live: settled, me: me([DASHBOARDS_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]), usage: null, closed: none, now: NOW, windowLoad: false };
  it("never picks a window as a bar", () => {
    expect(boxBar(input)).toEqual({ kind: "announcement", announcement: VOICE_ANNOUNCEMENT });
    expect(boxBar({ ...input, me: me([DASHBOARDS_ANNOUNCEMENT]) })).toBeNull();
    expect(boxBar({ ...input, me: me([PLANS_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]) })).toEqual({ kind: "announcement", announcement: VOICE_ANNOUNCEMENT });
    expect(boxBar({ ...input, me: me([PLANS_ANNOUNCEMENT]) })).toBeNull();
  });
  it("suppresses announcement bars while a window can show and after it showed on this load", () => {
    expect(boxBar({ ...input, windowLoad: true })).toBeNull();
    expect(boxBar({ ...input, windowLoad: true, live: { bar: publish, settled: true } })).toEqual({ kind: "live", bar: publish });
    expect(boxBar({ ...input, windowLoad: true, usage: "out" })).toEqual({ kind: "usage", level: "out" });
    expect(boxBar({ ...input, windowLoad: true, credits: "credits_low" })).toEqual({ kind: "credits", level: "credits_low" });
  });
  it("prioritizes plans-2026-12 ahead of dashboards-2026-11 and respects closed/end times", () => {
    const dec = Date.parse("2026-12-02T12:00:00Z");
    expect(activeWindowAnnouncement([DASHBOARDS_ANNOUNCEMENT, PLANS_ANNOUNCEMENT], none, dec)).toBe(PLANS_ANNOUNCEMENT);
    expect(activeWindowAnnouncement([DASHBOARDS_ANNOUNCEMENT, PLANS_ANNOUNCEMENT], new Set([PLANS_ANNOUNCEMENT]), dec)).toBe(DASHBOARDS_ANNOUNCEMENT);
    expect(activeWindowAnnouncement([PLANS_ANNOUNCEMENT], none, PLANS_ANNOUNCEMENT_ENDS - 1)).toBe(PLANS_ANNOUNCEMENT);
    expect(activeWindowAnnouncement([PLANS_ANNOUNCEMENT], none, PLANS_ANNOUNCEMENT_ENDS)).toBeNull();
    expect(activeWindowAnnouncement([VOICE_ANNOUNCEMENT, INVITE_ANNOUNCEMENT], none, dec)).toBeNull();
  });
});

describe("windowMoment", () => {
  const calm: Parameters<typeof windowMoment>[0] = {
    eligible: true, botsLoaded: true, historyRead: true, connected: true, builderPending: false, status: "ready",
    request: false, waitingCard: false, boxFilled: false, kickoff: false, copyServer: false, templateWaiting: false, trying: false, paywall: false,
    termsAgreed: true, termsChanged: false, draft: { text: "" }, visible: true, dialog: false,
  };
  it("shows at a calm moment, with an empty box or only the app's words", () => {
    expect(windowMoment(calm)).toBe(true);
    expect(windowMoment({ ...calm, draft: { text: "  " } })).toBe(true);
    expect(windowMoment({ ...calm, draft: { text: "@penny ", generated: "@penny " } })).toBe(true);
  });
  for (const key of ["eligible", "botsLoaded", "historyRead", "connected", "termsAgreed", "visible"] as const) {
    it(`waits for ${key}`, () => expect(windowMoment({ ...calm, [key]: false })).toBe(false));
  }
  for (const key of ["builderPending", "request", "waitingCard", "boxFilled", "kickoff", "copyServer", "templateWaiting", "trying", "paywall", "termsChanged", "dialog"] as const) {
    it(`doesn't interrupt ${key}`, () => expect(windowMoment({ ...calm, [key]: true })).toBe(false));
  }
  for (const status of ["connecting", "error", "submitted", "streaming"]) {
    it(`doesn't interrupt a chat with status ${status}`, () => expect(windowMoment({ ...calm, status })).toBe(false));
  }
  it("leaves typed words and mentions alone, including changed app text", () => {
    for (const draft of [{ text: "hello" }, { text: "@penny" }, { text: "@penny add stats", generated: "@penny " }]) {
      expect(windowMoment({ ...calm, draft })).toBe(false);
    }
  });
});
