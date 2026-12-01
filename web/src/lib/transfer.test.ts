import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, BotTransfer } from "@/api/types";
import { ApiError, TRANSFER_PROBLEMS, botSharingSchema, botTransferSchema, transferCheckSchema } from "@/api/types";
import { acceptOnly, confirmMatches, confirmOffTrack, confirmWord, endedReason, markOutcomeSeen, namesList, outcomeKey, outcomeSeen, outcomeWords, ownerLines, personName, problemWords, recipientLines, refusalWords, endsOn, shortDate, transferLink } from "./transfer";

const mochi: Pick<Bot, "name" | "app"> = { name: "mochi", app: null };
const pebble: Pick<Bot, "name" | "app"> = { name: "pebble", app: { id: "123", name: "Pebble", status: "ready", avatarUrl: null } as Bot["app"] };
const plain = { others: [], secrets: 0, links: false, madeWithHidden: false };
const facts = (patch: Partial<BotTransfer["facts"]> = {}): BotTransfer["facts"] => ({ secrets: 0, senderSecrets: patch.secrets ?? 0, appName: null, madeWithReturns: false, credits7d: null, ...patch });
const icons = (lines: Array<{ icon: string }>) => lines.map((line) => line.icon);

describe("what changes, for its owner", () => {
  it("says who owns it, that you stay an editor, whose AI it uses and what goes with it", () => {
    expect(ownerLines(mochi, "Sam", plain).map((line) => line.text)).toEqual([
      "Sam becomes the owner of mochi.",
      "You stay an editor and can still build and publish it. Only Sam can delete it or change its editors and secrets, and they can remove you.",
      "Its AI uses Sam's free AI and credits, not yours.",
      "Its Discord servers, settings, data and code go with it.",
    ]);
  });
  it("names the other editors who stay with you, two at most, then how many more", () => {
    expect(ownerLines(mochi, "Sam", { ...plain, others: ["Mia"] })[1]!.text).toMatch(/^You and Mia stay editors and can still build and publish it\. .*, and they can remove any of you\.$/);
    expect(ownerLines(mochi, "Sam", { ...plain, others: ["Mia", "Max"] })[1]!.text).toMatch(/^You, Mia, and Max stay editors/);
    expect(ownerLines(mochi, "Sam", { ...plain, others: ["Mia", "Max", "Leo"] })[1]!.text).toMatch(/^You, Mia, and 2 others stay editors/);
  });
  it("only the lines that apply: its secrets (with Open Secrets), its own app, unused links, the line that comes back", () => {
    const two = ownerLines(mochi, "Sam", { ...plain, secrets: 2 }).find((line) => line.icon === "secrets")!;
    // Their money is the point, and the keys stay theirs to remove later.
    expect(two).toMatchObject({ action: "secrets", text: "Its 2 secrets (like API keys) are yours. mochi keeps using them after Sam accepts, so you pay for anything they cost until Sam replaces them. You can remove them any time in Settings, and they're removed if you stop being an editor. Sam can't see them." });
    expect(ownerLines(mochi, "Sam", { ...plain, secrets: 1 }).find((line) => line.icon === "secrets")!.text).toMatch(/^Its secret \(like an API key\) is yours\./);
    // Keys someone else added (an earlier owner, after A→B→A) aren't called theirs.
    expect(ownerLines(mochi, "Sam", { ...plain, secrets: 1, otherSecrets: 1 }).find((line) => line.icon === "secrets")!.text).toMatch(/is yours\..* 1 more secret, added by someone else, also stays\.$/);
    expect(ownerLines(mochi, "Sam", { ...plain, secrets: 0, otherSecrets: 2 }).find((line) => line.icon === "secrets")!.text).toBe("Its 2 secrets (like API keys) were added by someone else, and they stay with mochi.");
    expect(ownerLines(pebble, "Sam", plain).find((line) => line.icon === "app")!.text).toBe("Its Discord app, Pebble, becomes Sam's here. Nothing changes in the Discord Developer Portal.");
    expect(icons(ownerLines(pebble, "Sam", { ...plain, links: true, madeWithHidden: true }))).toEqual(["owner", "editor", "ai", "moves", "app", "links", "madeWith"]);
    // Whether it comes back is their plan's business: the owner hears it may.
    expect(ownerLines(mochi, "Sam", { ...plain, madeWithHidden: true }).at(-1)!.text).toBe("The “Made with camelAI” line may come back, depending on Sam's plan.");
    expect(icons(ownerLines(mochi, "Sam", plain))).not.toContain("secrets");
  });
});

describe("what the editor it's for takes on", () => {
  it("who owns it, that it can't be undone, who stays, who pays for its AI, in that order", () => {
    const lines = recipientLines(mochi, "Rowan", facts({ credits7d: 120.4 }), { others: ["Leo"], freeAi: 45 });
    expect(lines.map((line) => line.text)).toEqual([
      "You own mochi. Only you can delete it or change its editors and secrets.",
      "Rowan can't undo this. 7 days after you accept, you can transfer it to someone else, or back to Rowan.",
      "Rowan and Leo stay editors, so they can still change and publish mochi. You can remove them.",
      "You pay for its AI from now on. It uses your free AI first (45 credits a day across your bots), then your credits. In the last 7 days it used about 120 credits (about 17 a day).",
      "Its Discord servers, settings, data and code come with it.",
    ]);
    // Without the free AI the page knows, with too little for a day's share, none, or nothing known.
    expect(recipientLines(mochi, "Rowan", facts({ credits7d: 3 }), { others: [] })[3]!.text).toBe("You pay for its AI from now on. It uses your free AI first, then your credits. In the last 7 days it used about 3 credits.");
    expect(recipientLines(mochi, "Rowan", facts({ credits7d: 0 }), { others: [] })[3]!.text).toMatch(/It hasn't used any AI in the last 7 days\.$/);
    expect(recipientLines(mochi, "Rowan", facts(), { others: [] })[3]!.text).toBe("You pay for its AI from now on. It uses your free AI first, then your credits.");
    expect(recipientLines(mochi, "Rowan", facts(), { others: [] })[2]!.text).toBe("Rowan stays an editor, so they can still change and publish mochi. You can remove them.");
  });
  it("with monthly free AI: a month's, shared with camel-builder; a paid plan's holder (no free AI) pays with credits", () => {
    const ai = (freeAi: number | null) => recipientLines(mochi, "Rowan", facts(), { others: [], freeAi, period: "month" })[3]!.text;
    expect(ai(100)).toBe("You pay for its AI from now on. It uses your free AI first (100 credits a month, shared by camel-builder and your bots), then your credits.");
    expect(ai(0)).toBe("You pay for its AI from now on. It uses your credits.");
    expect(ai(null)).toBe("You pay for its AI from now on. It uses your free AI first, then your credits.");
  });
  it("the owner's keys, its own app, and the line that comes back, when they apply", () => {
    const lines = recipientLines(mochi, "Rowan", facts({ secrets: 2, appName: "Pebble", madeWithReturns: true }), { others: [] });
    expect(icons(lines)).toEqual(["owner", "undo", "editor", "ai", "moves", "secrets", "app", "madeWith"]);
    expect(lines[5]!.text).toBe("Its 2 secrets (like API keys) belong to Rowan. mochi keeps using them, and nobody can see their values. Rowan can remove them, and they go if Rowan stops being an editor. Replace them with your own soon.");
    expect(lines[6]!.text).toMatch(/Rowan can still change it in the Developer Portal, including turning it off/);
    // Only the sender's are named theirs.
    const chain = recipientLines(mochi, "Rowan", facts({ secrets: 3, senderSecrets: 1 }), { others: [] }).find((line) => line.icon === "secrets")!;
    expect(chain.text).toMatch(/^Its secret \(like an API key\) belongs to Rowan\..* 2 more secrets, added by someone else, also stay\.$/);
  });
});

describe("problems, each with its way out", () => {
  const names = { name: "mochi", person: "Sam", handle: "@sam_rolls", app: "Pebble", command: true, date: "Dec 5" };
  it("has words for every problem, on both sides, never joined with a colon", () => {
    for (const code of TRANSFER_PROBLEMS) {
      for (const side of ["owner", "recipient"] as const) {
        const words = problemWords({ code }, side, names);
        expect(words.title.length).toBeGreaterThan(0);
        expect(words.text).toMatch(/\.$/);
        expect(`${words.title} ${words.text} ${words.short}`).not.toMatch(/: /);
      }
    }
  });
  it("tells the editor the counts in plain words, and the owner only yes or no", () => {
    // With this bot's own share: what it brings, what they have, the cap, how many to remove.
    expect(problemWords({ code: "over_feeds", count: 112, limit: 100, adds: 12 }, "recipient", names).text).toBe("mochi watches 12 feeds (sites it checks for new posts). Your bots already watch 100, and one account can have 100 in all. Remove 12 from your bots, then check again.");
    expect(problemWords({ code: "over_feeds", count: 101, limit: 100, adds: 1 }, "recipient", names).text).toMatch(/^mochi watches 1 feed \(a site/);
    expect(problemWords({ code: "over_apps", count: 26, limit: 25, adds: 1 }, "recipient", names).text).toBe("mochi has its own Discord app. You already have 25 here, and one account can have 25. Remove one you don't use, then check again.");
    // The cap for other people's servers and DMs.
    expect(problemWords({ code: "over_feeds", count: 59, limit: 50, adds: 12, scope: "others" }, "recipient", names).text).toBe("mochi watches 12 feeds for other people's servers and DMs. Your bots already watch 47 there, and one account can have 50 in all for other people. Remove 9 from your bots, then check again.");
    expect(problemWords({ code: "over_twitch", count: 151, limit: 150, adds: 1, scope: "others" }, "recipient", names).text).toMatch(/^mochi follows 1 Twitch channel for other people's servers and DMs\./);
    // From a server before `adds`.
    expect(problemWords({ code: "over_feeds", count: 112, limit: 100 }, "recipient", names).text).toBe("With mochi, your bots would check 112 feeds (sites they watch for new posts). One account can have 100. Remove some, then check again.");
    expect(problemWords({ code: "over_apps", count: 26, limit: 25 }, "recipient", names).text).toMatch(/you'd have 26 Discord apps here\. One account can have 25\./);
    // Even from a server that still sends them.
    const owner = problemWords({ code: "over_feeds", count: 112, limit: 100, adds: 12 }, "owner", names);
    expect(`${owner.text} ${owner.short}`).not.toMatch(/\d/);
    expect(owner.short).toBe("Would have too many feeds with mochi.");
    expect(owner.text).toBe("With mochi, Sam would have too many feeds. They'll need to remove some before they can accept.");
  });
  it.each([
    {
      code: "plan_live_bots", count: 1, limit: 1, resource: "live bot",
      counted: "You've reached your Free plan limit of 1 live bot. Existing bots stay online. Upgrade to camelBot Plus for up to 5, or camelBot Pro for up to 15. Then check again.",
      fallback: "Pause a bot or upgrade your plan, then check again.",
      owner: "mochi is live, so it would count toward Sam's live bots. They'll need to pause a bot or upgrade their plan before they can accept.",
    },
    {
      code: "plan_apps", count: 1, limit: 1, resource: "Discord app",
      counted: "You've reached your Free plan limit of 1 custom Discord app. Existing apps stay online. Upgrade to camelBot Plus for up to 5, or camelBot Pro for up to 15. Then check again.",
      fallback: "Remove a Discord app you don't use or upgrade your plan, then check again.",
      owner: "mochi has its own Discord app, which would count toward Sam's plan. They'll need to remove an app or upgrade their plan before they can accept.",
    },
  ] as const)("explains $code with the recipient's counts, and keeps them private on the owner's side", ({ code, count, limit, resource, counted, fallback, owner }) => {
    const detail = { code, count, limit, tier: "free" as const };
    const recipient = { title: `Your plan has no room for another ${resource}`, short: "", fix: "retry" };
    expect(problemWords(detail, "recipient", names)).toEqual({ ...recipient, text: counted });
    expect(problemWords({ ...detail, adds: 1 }, "recipient", names)).toEqual({ ...recipient, text: counted });
    for (const partial of [{ code }, { code, count, limit }, { code, tier: detail.tier, count }, { code, tier: detail.tier, limit }]) {
      expect(problemWords(partial, "recipient", names)).toEqual({ ...recipient, text: fallback });
    }
    for (const problem of [{ code }, detail]) {
      expect(problemWords(problem, "owner", names)).toEqual({
        title: `Sam's plan has no room for another ${resource}`, text: owner, short: `No room for another ${resource} on their plan.`,
      });
    }
    expect(transferCheckSchema.parse({ problems: [detail] }).problems).toEqual([detail]);
    const error = new ApiError(409, code, "refused", undefined, undefined, undefined, detail);
    expect(error.extra).toEqual({ tier: "free", count, limit });
  });
  it("points each side at what they can fix", () => {
    expect(problemWords({ code: "name_taken" }, "owner", names)).toMatchObject({ text: "Sam will need to rename their bot named mochi before they can accept, or you can rename mochi (its /mochi command changes too).", short: "Already has a bot named mochi.", fix: "rename" });
    expect(problemWords({ code: "name_taken" }, "owner", { ...names, command: false }).text).toMatch(/its name in Discord changes too/);
    expect(problemWords({ code: "name_taken" }, "recipient", names)).toMatchObject({ fix: "rename", text: "Each of your bots needs its own name. Rename your mochi, or ask Sam to rename this one, then check again." });
    expect(problemWords({ code: "not_on_app_team" }, "owner", names)).toMatchObject({ title: "Sam isn't on Pebble's team in Discord", fix: "portal" });
    expect(problemWords({ code: "not_on_app_team" }, "owner", names).text).toBe("Sam needs to be on Pebble's team in the Discord Developer Portal before they can accept. Add @sam_rolls to it as an admin or developer.");
    // Only the editor can fix their limits: no way out for the owner, who sends anyway.
    expect(problemWords({ code: "over_feeds" }, "owner", names).fix).toBeUndefined();
    expect(problemWords({ code: "voice_live" }, "owner", names).wait && problemWords({ code: "voice_live" }, "recipient", names).wait).toBe(true);
    expect(problemWords({ code: "too_soon" }, "owner", names).text).toMatch(/You can transfer mochi again on Dec 5\./);
    expect(acceptOnly("voice_live") && acceptOnly("made_with_renewing") && !acceptOnly("name_taken")).toBe(true);
  });
  it("says why a send was refused for another reason, or nothing for one it doesn't know", () => {
    expect(refusalWords("not_editor", names)?.title).toBe("Sam isn't an editor anymore");
    expect(refusalWords("rate_limited", names)?.text).toBe("You can send 5 transfers of mochi a day. Try again tomorrow.");
    expect(refusalWords("transfers_unavailable", names)?.text).toBe("Nothing was sent. Try again later.");
    expect(refusalWords("something_new", names)).toBeNull();
  });
});

describe("how it ended", () => {
  it("tells the old owner once, by outcome (not a cancel, which they did), and the new owner that it's theirs", () => {
    const names = { name: "mochi", person: "Sam", date: "Dec 5", secrets: 2 };
    expect(outcomeWords("accepted", "owner", names)).toBe("Sam accepted. mochi is Sam's now, and you're an editor.");
    expect(outcomeWords("declined", "owner", names)).toBe("Sam declined. mochi stays yours.");
    expect(outcomeWords("expired", "owner", names)).toBe("Your transfer to Sam ended on Dec 5. mochi stays yours.");
    expect(outcomeWords("cancelled", "owner", names)).toBeNull();
    expect(outcomeWords("accepted", "recipient", { ...names, person: "Rowan" })).toBe("You're the owner of mochi now. It still uses Rowan's 2 secrets. Replace them with your own.");
    expect(outcomeWords("accepted", "recipient", { ...names, person: "Rowan", secrets: 0 })).toBe("You're the owner of mochi now.");
    // Its list didn't load: no count it can't be sure of.
    expect(outcomeWords("accepted", "recipient", { ...names, person: "Rowan", secrets: null })).toBe("You're the owner of mochi now. It may still use Rowan's secrets. Replace them with your own.");
    expect(outcomeWords("declined", "recipient", names)).toBeNull();
  });
  it("tells the editor why it closed", () => {
    expect(endedReason("cancelled", { owner: "Rowan", date: "Dec 4" })).toBe("Rowan canceled this transfer.");
    expect(endedReason("expired", { owner: "Rowan", date: "Dec 4" })).toBe("This transfer ran out on Dec 4.");
    expect(endedReason("accepted", { owner: "Rowan", date: "" })).toBe("You accepted this transfer.");
    expect(endedReason(null, { owner: "Rowan", date: "" })).toBeNull();
  });
  it("remembers what was said in this browser, and shrugs when storage is off", () => {
    // The tests run in Node: a browser's storage, in memory, then one that throws (a private window, blocked data).
    const items = new Map<string, string>();
    globalThis.localStorage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) } as Storage;
    const key = outcomeKey("bot_mochi", { outcome: "declined", endedAt: "2026-11-28T10:00:00Z" });
    expect(outcomeSeen(key)).toBe(false);
    markOutcomeSeen(key);
    expect(outcomeSeen(key)).toBe(true);
    globalThis.localStorage = { getItem: () => { throw new Error("off"); }, setItem: () => { throw new Error("off"); } } as unknown as Storage;
    expect(outcomeSeen(key)).toBe(false);
    expect(() => markOutcomeSeen(key)).not.toThrow();
  });
});

describe("the typed confirmation", () => {
  it("is their username, any case, an @ before it; the bot's name for someone without one", () => {
    expect(confirmWord({ username: "sam_rolls" }, "mochi")).toBe("sam_rolls");
    expect(confirmWord({ username: null }, "mochi")).toBe("mochi");
    expect(confirmMatches(" @Sam_Rolls ", "sam_rolls")).toBe(true);
    expect(confirmMatches("sam_roll", "sam_rolls")).toBe(false);
    expect(confirmOffTrack("sam_r", "sam_rolls")).toBe(false);
    expect(confirmOffTrack("sam_x", "sam_rolls")).toBe(true);
    expect(confirmOffTrack("", "sam_rolls")).toBe(false);
  });
});

describe("names, links, days and the server's shapes", () => {
  it("names", () => {
    expect(personName({ name: "Sam", username: "sam_rolls" })).toBe("Sam");
    expect(personName({ name: null, username: "sam_rolls" })).toBe("@sam_rolls");
    expect(personName({ name: null, username: null })).toBe("Discord user");
    expect(namesList(["Rowan"])).toBe("Rowan");
    expect(namesList(["Rowan", "Leo"])).toBe("Rowan and Leo");
  });
  it("links", () => {
    expect(transferLink("bot_mochi", "https://bots.example")).toBe("https://bots.example/bots/bot_mochi?open=transfer");
  });
  it("reads problems as plain codes or objects, and facts or none", () => {
    const base = { id: "t", direction: "incoming", from: { id: "1", name: "Rowan", username: "rowan", avatarUrl: null }, to: { id: "2", name: "Sam", username: "sam_rolls", avatarUrl: null }, createdAt: "x", expiresAt: "y" };
    expect(botTransferSchema.parse({ ...base, problems: ["name_taken", "unknown_new"] })).toMatchObject({ problems: [{ code: "name_taken" }], facts: { secrets: 0, senderSecrets: 0, credits7d: null } });
    // The sender's own keys: as the server says, else all of them.
    expect(botTransferSchema.parse({ ...base, problems: [], facts: { secrets: 3 } }).facts.senderSecrets).toBe(3);
    expect(botTransferSchema.parse({ ...base, problems: [], facts: { secrets: 3, senderSecrets: 1 } }).facts.senderSecrets).toBe(1);
    expect(botTransferSchema.parse({ ...base, problems: [{ code: "over_feeds", count: 112, limit: 100 }], facts: { secrets: 2, appName: null, madeWithReturns: false, credits7d: 9 } }).problems).toEqual([{ code: "over_feeds", count: 112, limit: 100 }]);
    const sharing = botSharingSchema.parse({ bot: "b", shared: true, role: "owner", owner: base.from, collaborators: [{ ...base.to, joinedAt: "z" }], invites: [] });
    expect(sharing.collaborators[0]).toMatchObject({ transferProblems: [] });
    expect(sharing.transferAvailableAt).toBeNull();
    expect(sharing.lastTransfer).toBeNull();
    const last = { outcome: "declined", from: base.from, to: base.to, endedAt: "e" };
    expect(botSharingSchema.parse({ bot: "b", shared: true, role: "owner", owner: base.from, collaborators: [], invites: [], lastTransfer: last }).lastTransfer).toMatchObject({ outcome: "declined" });
    expect(botSharingSchema.parse({ bot: "b", shared: true, role: "owner", owner: base.from, collaborators: [], invites: [], lastTransfer: { ...last, outcome: "new_kind" } }).lastTransfer).toBeNull();
    // A limit's scope: known ones kept, a new one left out; the owner's check, with or without problems.
    expect(botTransferSchema.parse({ ...base, problems: [{ code: "over_feeds", scope: "others" }, { code: "over_twitch", scope: "planet" }] }).problems).toEqual([{ code: "over_feeds", scope: "others" }, { code: "over_twitch" }]);
    expect(transferCheckSchema.parse({ problems: ["not_on_app_team"] }).problems).toEqual([{ code: "not_on_app_team" }]);
    expect(transferCheckSchema.parse({}).problems).toEqual([]);
  });
});

describe("the day it ends", () => {
  afterEach(() => vi.useRealTimers());
  it("is the day, with the time too before 6 in the morning, the same on both sides", () => {
    // Sent at 23:59 on Nov 28 (this computer's time): it ends Dec 5 at 23:59, a whole day.
    const late = new Date(2026, 10, 28, 23, 59, 30);
    const ends = new Date(late.getTime() + 7 * 86_400_000).toISOString();
    expect(endsOn(ends, "en")).toBe("Dec\u00a05");
    expect(endsOn(ends, "pt-BR")).toBe("5\u00a0de\u00a0dez");
    // Sent at 00:30: it ends Dec 5 at 00:30, so the time says how little of Dec 5 there is.
    const early = new Date(new Date(2026, 10, 28, 0, 30).getTime() + 7 * 86_400_000).toISOString();
    expect(endsOn(early, "en")).toMatch(/^Dec\u00a05,\u00a012:30\u00a0AM$/);
    expect(shortDate(early, "en")).toBe("Dec\u00a05");
  });
});

describe("the real client's errors", () => {
  it("keeps a refusal's counts and scope, and drops what isn't one", () => {
    const error = new ApiError(409, "over_feeds", "Too many", undefined, undefined, undefined, { code: "over_feeds", message: "Too many", count: 59, limit: 50, adds: 12, scope: "others" });
    expect(error.extra).toEqual({ count: 59, limit: 50, adds: 12, scope: "others" });
    expect(new ApiError(409, "over_feeds", "x", undefined, undefined, undefined, { count: "12", scope: "planet" }).extra).toBeUndefined();
    expect(new ApiError(500, "internal", "x").extra).toBeUndefined();
  });
});
