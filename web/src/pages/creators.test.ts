import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
import { ApiError, type CreatorMe } from "@/api/types";
import { CREATOR_WORDS as copy } from "@/lib/creators-copy";
import { AddVideo, ApplyAnswer, CreatorsView, withAccount, type AddBox } from "./creators";

vi.stubGlobal("window", { location: { host: "bots.test" } });

// The November deadline has passed, but the live creator still has until December 20.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-15T12:00:00Z") });
});
afterEach(() => { vi.useRealTimers(); });

const base: CreatorMe = {
  enabled: true, status: "offer", activeDays: 4, needDays: 3, live: true, code: null, link: null, socialUrl: null, videoUrl: null, appliedAt: null,
  activeUntil: null, declineReason: null, declineNote: null, suggestedCode: "ROWAN", profiles: [], videos: [], stats: { views: 0, signups: 0, makers: 0 }, freeAiMultiplier: 5,
};
const applied = {
  code: "SKY", socialUrl: "https://www.tiktok.com/@sky", videoUrl: "https://www.tiktok.com/@sky/video/1", appliedAt: "2026-11-01T00:00:00Z",
  profiles: [{ platform: "tiktok" as const, handle: "sky", url: "https://www.tiktok.com/@sky" }, { platform: "youtube" as const, handle: "skymakes", url: "https://www.youtube.com/@skymakes" }],
};
const videos = [
  { id: "2", url: "https://www.tiktok.com/@sky/video/2", addedAt: "2026-11-08T09:00:00Z", rejected: true, reason: "not_new" as const, state: "rejected" as const, note: "Same clip as last week.", author: "sky", authorCheck: "link" as const },
  { id: "1", url: applied.videoUrl, addedAt: "2026-11-02T09:00:00Z", rejected: false, reason: null, state: "approved" as const, note: null, author: "sky", authorCheck: "link" as const },
];
const live = { ...applied, link: "https://bots.camelai.com/r/SKY", activeUntil: "2026-12-20T12:00:00Z", videos, stats: { views: 41, signups: 6, makers: 2 } };
const html = (creator: CreatorMe) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(CreatorsView, { creator }))).replaceAll("&#x27;", "'");
/** What the page says, without its markup: a date set apart in the lead still reads as one sentence, a kept-together emoji as written. */
const text = (creator: CreatorMe) => html(creator).replace(/<[^>]+>/g, "").replaceAll("\u00a0", " ");

test("the offer has the numbers, how it works, the basics, the recipe and the form", () => {
  const page = html(base);
  expect(page).toContain(copy.offer.title);
  expect(page).toContain("5 times the free AI");
  expect(page).toContain(copy.how.title);
  expect(page).toContain(copy.basics.title);
  expect(page).toContain(copy.recipe.title);
  expect(page).toContain(copy.form.sponsored);
  expect(page).toContain('value="ROWAN"');
  const at = text(base);
  expect(at.indexOf(copy.how.title)).toBeLessThan(at.indexOf(copy.basics.title));
  expect(at.indexOf(copy.basics.title)).toBeLessThan(at.indexOf(copy.recipe.title));
  expect(at.indexOf(copy.recipe.title)).toBeLessThan(at.indexOf(copy.form.sponsored));
});

test("the offer shows every basic in full, and the code is for once they're in", () => {
  const offer = text(base);
  for (const basic of [copy.basics.say, copy.basics.tag, copy.basics.ad]) expect(offer).toContain(basic.title + basic.line);
  // A space between the title and its badge, so a screen reader doesn't run them together.
  expect(offer).toContain(`${copy.basics.code.title} ${copy.basics.later.tag}${copy.basics.later.line}`);
  // The caption has the tag and #ad, and no code: theirs only works once they're approved.
  expect(offer).toContain(copy.basics.caption.before);
  expect(offer).toContain(copy.basics.caption.covers);
  expect(offer).not.toContain("Use code");
});

/** A fold's button, closed: its title and nothing open under it. */
const closedFold = (title: string) => new RegExp(`<button type="button" aria-expanded="false" aria-controls="[^"]+"[^>]*><span[^>]*>${title.replace("?", "\\?")}</span>`);

test("on the offer the beats and habits show; the script and ideas are one press away, with no code before approval", () => {
  const offer = html(base);
  for (const beat of copy.recipe.beats) expect(text(base)).toContain(beat.title + beat.line);
  for (const habit of copy.recipe.habits) expect(text(base)).toContain(`${habit.lead} ${habit.line}`);
  // Before approval the last beat and the script's end have no code to say.
  expect(text(base)).toContain(copy.recipe.lastBefore.title + copy.recipe.lastBefore.line);
  expect(text(base)).not.toContain(copy.recipe.last.title);
  expect(text(base)).toContain(copy.recipe.script.sayBefore("bots.test"));
  expect(offer).not.toMatch(closedFold(copy.recipe.tips));
  for (const title of [copy.recipe.script.title, copy.ideas.title]) expect(offer).toMatch(closedFold(title));
  for (const idea of copy.ideas.list) expect(text(base)).toContain(idea.title + idea.line);
});

test("for a creator the recipe is folded, its last beat and script ending with the link the server gave them", () => {
  const page = html({ ...base, ...live, status: "approved" });
  for (const title of [copy.recipe.tips, copy.recipe.script.title, copy.ideas.title]) expect(page).toMatch(closedFold(title));
  const approved = text({ ...base, ...live, status: "approved" });
  expect(approved).toContain(copy.recipe.last.title + copy.recipe.last.line("SKY"));
  expect(approved).toContain(copy.recipe.script.sayLive("bots.camelai.com/r/SKY"));
  expect(approved.indexOf(copy.numbers.title)).toBeLessThan(approved.indexOf(copy.recipe.title));
  // Their link is the server's, never this page's host.
  expect(approved).not.toContain("bots.test/r/");
});

test("the caption starts with #ad and tags us; once they're in it has their code and link", () => {
  expect(copy.basics.caption.before.startsWith("#ad ")).toBe(true);
  expect(copy.basics.caption.before).toContain("@usecamelAI");
  const live = copy.basics.caption.live("SKY", "bots.test/r/SKY");
  expect(live.startsWith(copy.basics.caption.before)).toBe(true);
  expect(live).toContain("code SKY");
  expect(live).toContain("bots.test/r/SKY");
});

test("the form's agreement is to the basics, and a declined applicant sees no code in the words to say", () => {
  expect(copy.form.sponsored).toContain("Discord bot builder");
  expect(copy.form.sponsored).toContain("@usecamelAI");
  expect(copy.form.sponsored).toContain("#ad or #sponsored");
  // With a link set as well, so it's the status that keeps the code out, not a missing link.
  const again = { ...base, ...applied, link: "https://bots.camelai.com/r/SKY", status: "declined" as const, declineReason: "not_found" as const };
  expect(html(again)).toContain('value="SKY"');
  expect(text(again)).toContain(copy.basics.later.line);
  expect(text(again)).toContain(copy.recipe.script.sayBefore("bots.test"));
  for (const live of ["Use code", copy.recipe.last.title, copy.basics.code.item]) expect(text(again)).not.toContain(live);
});

test("a pending applicant sees no code in the caption, the basics or the tips, even with a link set", () => {
  const pending = text({ ...base, ...applied, link: "https://bots.camelai.com/r/SKY", status: "pending" });
  expect(pending).toContain(copy.basics.caption.before);
  for (const live of ["Use code", copy.recipe.last.title, copy.basics.code.item]) expect(pending).not.toContain(live);
});

test("after a decline, the reason comes before the Apply button that takes them to the form", () => {
  const page = text({ ...base, ...applied, status: "declined", declineReason: "not_found" });
  expect(page.indexOf(copy.declined.again)).toBeLessThan(page.indexOf(copy.form.title));
});

test("someone sent to the page before the offer shows can still apply; nobody can while it's off", () => {
  expect(html({ ...base, status: "locked" })).toContain(copy.form.sponsored);
  expect(html({ ...base, enabled: false })).toContain(copy.closed);
  expect(html({ ...base, enabled: false })).not.toContain(copy.form.sponsored);
});

test("a decline's note shows under the reason; with other, the note stands alone", () => {
  const page = html({ ...base, ...applied, status: "declined", declineReason: "not_found", declineNote: "The link opens a private video." });
  expect(page).toContain("Check that it's public.");
  expect(page).toContain(copy.note);
  expect(page).toContain("The link opens a private video.");
  const other = html({ ...base, ...applied, status: "declined", declineReason: "other", declineNote: "Show the bot working in your server." });
  expect(other).not.toContain("It wasn't the right fit this time.");
  expect(other).toContain("Show the bot working in your server.");
});

test("declined says why, and they can apply again with their profile and code kept but not the old video", () => {
  const page = html({ ...base, ...applied, status: "declined", declineReason: "not_found" });
  expect(page).toContain(copy.declined.title);
  expect(page).toContain("Check that it's public.");
  expect(page).toContain(copy.form.sponsored);
  expect(page).toContain(`value="@sky"`);
  expect(page).toContain('value="SKY"');
  expect(page).not.toContain(`value="${applied.videoUrl}"`);
});

test("the form starts with one TikTok profile row, and a declined applicant keeps their claimed profiles", () => {
  expect(html(base)).toContain(`aria-label="${copy.form.handleLabel(1)}"`);
  expect(html(base)).not.toContain(copy.form.handleLabel(2));
  const again = html({ ...base, ...applied, status: "declined", declineReason: "not_found" });
  expect(again).toContain('value="@sky"');
  expect(again).toContain('value="@skymakes"');
  expect(again).toContain(copy.form.addProfile);
});

test("profile prefills keep YouTube aliases and Other profiles as URLs, with plain handles still prefixed by @", () => {
  for (const handle of ["channel/UCabc", "c/name", "user/name"]) {
    const url = `https://www.youtube.com/${handle}`;
    const page = html({ ...base, ...applied, status: "declined", profiles: [
      { platform: "youtube", handle, url }, { platform: "other", handle: "example.org", url: "https://example.org" }, applied.profiles[0],
    ] });
    expect(page).toContain(`value="${url}"`);
    expect(page).not.toContain(`value="@${handle}"`);
    expect(page).toContain('value="https://example.org"');
    expect(page).toContain('value="@sky"');
  }
});

test("pending shows what they sent, with no form, and lets them change or withdraw it", () => {
  const page = html({ ...base, ...applied, status: "pending" });
  expect(page).toContain(copy.pending.title);
  expect(page).toContain(applied.videoUrl);
  expect(text({ ...base, ...applied, status: "pending" })).toContain("TikTok @sky");
  expect(text({ ...base, ...applied, status: "pending" })).toContain("YouTube @skymakes");
  expect(page).not.toContain(copy.form.sponsored);
  expect(page).toContain(copy.pending.change);
  expect(page).toContain(copy.pending.withdraw);
  // Withdrawing asks first, in a dialog that only opens on the press.
  expect(page).not.toContain(copy.pending.confirm.title);
});

test("a creator sees their date, code, link and numbers", () => {
  const page = html({ ...base, ...live, status: "approved" });
  expect(text({ ...base, ...live, status: "approved" })).toContain(copy.approved.lead("December 20"));
  expect(text({ ...base, ...live, status: "approved" })).toContain("bots.camelai.com/r/SKY");
  expect(page).toContain(">41<");
  expect(page).toContain("5 times the free AI");
  expect(page).toContain(copy.code.line);
});

test("a creator sees the basics right above where they add a video: four short lines, the caption they copy, the rows a press away", () => {
  const page = html({ ...base, ...live, status: "approved" });
  for (const item of [copy.basics.say.item, copy.basics.tag.item, copy.basics.ad.item, copy.basics.code.item]) expect(page).toContain(`${item}</span></li>`);
  expect(page).toMatch(new RegExp(`aria-expanded="false"[^>]*>${copy.basics.more}`));
  expect(page.indexOf(copy.basics.title)).toBeLessThan(page.indexOf(copy.videos.add));
  // The caption is in view where its Copy is, once, with their code and the server's link; the box says what it is.
  const words = text({ ...base, ...live, status: "approved" });
  expect(words.split(copy.basics.caption.live("SKY", "bots.camelai.com/r/SKY")).length).toBe(2);
  expect(words).toContain(copy.basics.caption.coversLive);
  expect(page).not.toContain(`>${copy.basics.caption.title}<`);
  expect(html(base)).toContain(`>${copy.basics.caption.title}<`);
  expect(page).toContain(`aria-label="${copy.basics.caption.copy}"`);
  // Ended creators' code still works, so the same.
  expect(html({ ...base, ...live, status: "ended", activeUntil: "2026-10-20T12:00:00Z" })).toContain(`${copy.basics.code.item}</span></li>`);
  // While their limits run, what adding the next one early does; with one waiting, that it holds them. The header has the date.
  expect(words).toContain(`${copy.videos.line} ${copy.videos.early}`);
  const waiting = { id: "3", url: "https://www.tiktok.com/@sky/video/3", addedAt: "2026-11-09T09:00:00Z", rejected: false, reason: null, state: "waiting" as const, note: null, author: "sky", authorCheck: "link" as const };
  expect(text({ ...base, ...live, status: "approved", videos: [waiting, ...videos] })).toContain(`${copy.videos.line} ${copy.videos.held}`);
  expect(text({ ...base, ...live, status: "ended", activeUntil: "2026-10-20T12:00:00Z" })).not.toContain(copy.videos.early);
});

test("pending keeps it light: three short lines, as the code isn't asked for until they're in, and the recipe folded", () => {
  const page = html({ ...base, ...applied, status: "pending" });
  expect(page).toContain(copy.basics.title);
  for (const item of [copy.basics.say.item, copy.basics.tag.item, copy.basics.ad.item]) expect(page).toContain(`${item}</span></li>`);
  expect(page).not.toContain(`${copy.basics.code.item}</span></li>`);
  expect(text({ ...base, ...applied, status: "pending" })).toContain(copy.basics.caption.before);
  expect(page).toMatch(closedFold(copy.recipe.tips));
});

test("a creator adds this week's video and sees what we thought of each, with the team's note", () => {
  const page = html({ ...base, ...live, status: "approved" });
  expect(page).toContain(copy.videos.title);
  expect(page).toContain(copy.videos.add);
  expect(page).toContain(`href="${applied.videoUrl}"`);
  // The link as people read it, without https or www (its arrow is kept with its last letter, so read the text).
  expect(text({ ...base, ...live, status: "approved" })).toContain("tiktok.com/@sky/video/1");
  expect(text({ ...base, ...live, status: "approved" })).not.toContain("www.tiktok.com");
  expect(page).toContain(copy.videos.notCounted);
  expect(page).toContain("That isn't a new video.");
  expect(page).toContain(copy.videos.approved);
  expect(page).toContain(copy.note);
  expect(page).toContain("Same clip as last week.");
  expect(page.indexOf(copy.videos.title)).toBeLessThan(page.indexOf(copy.code.title));
});

test("a waiting video says so, and past the date it says the limits stay on until we're done", () => {
  const waiting = { id: "3", url: "https://www.tiktok.com/@sky/video/3", addedAt: "2026-11-09T09:00:00Z", rejected: false, reason: null, state: "waiting" as const, note: null, author: "sky", authorCheck: "link" as const };
  const ahead = html({ ...base, ...live, status: "approved", videos: [waiting, ...videos] });
  expect(text({ ...base, ...live, status: "approved", videos: [waiting, ...videos] })).toContain(copy.approved.waiting("December 20"));
  expect(ahead).toContain(copy.videos.waiting);
  // One waits at a time: no form to add another, and the page says why.
  expect(ahead).toContain(copy.videos.oneAtATime);
  expect(ahead).not.toContain(copy.videos.add);
  const held = html({ ...base, ...live, status: "approved", activeUntil: "2026-11-01T00:00:00Z", videos: [waiting, ...videos] });
  expect(held).toContain(copy.approved.held);
  expect(held).not.toContain("November 1.");
  const ended = html({ ...base, ...live, status: "ended", activeUntil: "2026-10-20T12:00:00Z", videos: [waiting, ...videos] });
  expect(ended).toContain(copy.ended.waiting);
});

test("a long history shows the three newest videos and folds the rest", () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ ...videos[1], id: String(10 + i), url: `https://www.tiktok.com/@sky/video/${100 + i}`, addedAt: `2026-10-${String(30 - i).padStart(2, "0")}T09:00:00Z` }));
  const page = html({ ...base, ...live, status: "approved", videos: many });
  expect(page).toContain("video/100"); expect(page).toContain("video/102");
  expect(page).not.toContain("video/103");
  expect(page).toContain(copy.videos.older(4));
});

test("an older node's videos, with no state or note, read as counted", () => {
  const creator: CreatorMe = { ...base, ...live, status: "approved", videos: [{ id: "1", url: applied.videoUrl, addedAt: "2026-11-02T09:00:00Z", rejected: false, reason: null, note: null, author: null, authorCheck: "unchecked" }] };
  expect(html(creator)).toContain(copy.videos.approved);
  expect(text(creator)).toContain(copy.approved.lead("December 20"));
});

test("ended keeps the code, says what brings the limits back and shows what they'd get again", () => {
  const page = html({ ...base, ...live, status: "ended", activeUntil: "2026-10-20T12:00:00Z" });
  expect(page).toContain(copy.ended.title);
  expect(text({ ...base, ...live, status: "ended", activeUntil: "2026-10-20T12:00:00Z" })).toContain("bots.camelai.com/r/SKY");
  expect(page).toContain(copy.tiles[0].what);
  expect(page).toContain(copy.videos.add);
});

/** An element's markup, with apostrophes as written. */
const markup = (element: ReactElement) => renderToStaticMarkup(element).replaceAll("&#x27;", "'");
const words = (element: ReactElement) => markup(element).replace(/<[^>]+>/g, "");
/** The elements a component returned, without drawing the components in it: their props are what they'd be handed. */
const elements = (node: ReactNode): ReactElement<Record<string, unknown>>[] =>
  Array.isArray(node) ? node.flatMap(elements) : isValidElement<{ children?: ReactNode }>(node) ? [node as ReactElement<Record<string, unknown>>, ...elements(node.props.children)] : [];
const rio = { platform: "tiktok" as const, handle: "Rio_Clips", url: "https://www.tiktok.com/@Rio_Clips" };
const rioVideo = "https://www.tiktok.com/@Rio_Clips/video/7434518829301427478";
type Add = Parameters<typeof AddVideo>[0]["add"];
const adding = (error: unknown = null) => ({ mutate: vi.fn(), reset: vi.fn(), error, isPending: false }) as unknown as Add & { mutate: ReturnType<typeof vi.fn>; reset: ReturnType<typeof vi.fn> };
const asked: AddBox = { url: rioVideo, asking: rio, notMine: false };

test("a video from an account that isn't on their profiles asks first, and Yes adds it with that account's key", () => {
  const add = adding(new ApiError(409, "video_new_profile", "That video is from @Rio_Clips on TikTok.", undefined, rio)), onBox = vi.fn();
  const card = words(createElement(AddVideo, { code: "RIO", box: asked, onBox, add }));
  expect(card).toContain(copy.videos.ask.title("Rio_Clips", "TikTok"));
  expect(card).toContain(copy.videos.ask.line("RIO"));
  expect(card).toContain(copy.videos.ask.yes);
  // Add video waits for the answer, and the question stands where the error line would.
  expect(card).not.toContain(copy.videos.add);
  expect(card).not.toContain("That video is from");
  const question = elements(AddVideo({ code: "RIO", box: asked, onBox, add })).find((element) => "onYes" in element.props)!.props as { onYes: () => void };
  question.onYes();
  expect(add.mutate).toHaveBeenCalledExactlyOnceWith({ url: rioVideo, profile: "tiktok:rio_clips" }, expect.anything());
  // Added: the box clears, and the card shows the video waiting.
  (add.mutate.mock.calls[0][1] as { onSuccess: () => void }).onSuccess();
  expect(onBox).toHaveBeenCalledWith({ url: "", asking: null, notMine: false });
  // Yes shows the add's progress.
  expect(words(createElement(AddVideo, { code: "RIO", box: asked, onBox, add: { ...add, error: null, isPending: true } }))).toContain(copy.videos.adding);
});

test("No clears the link and says which videos count, in grey, until they type", () => {
  const add = adding(new ApiError(409, "video_new_profile", "That video is from @Rio_Clips on TikTok.", undefined, rio)), onBox = vi.fn();
  const question = elements(AddVideo({ code: "RIO", box: asked, onBox, add })).find((element) => "onNo" in element.props)!.props as { onNo: () => void };
  question.onNo();
  expect(add.mutate).not.toHaveBeenCalled();
  expect(add.reset).toHaveBeenCalled();
  expect(onBox).toHaveBeenCalledWith({ url: "", asking: null, notMine: true });
  const after: AddBox = { url: "", asking: null, notMine: true };
  const card = markup(createElement(AddVideo, { code: "RIO", box: after, onBox, add: adding() }));
  expect(card).toContain(`<p role="status" class="text-sm leading-5 text-dc-subtle">${copy.videos.ask.notMine}</p>`);
  expect(card).not.toContain(copy.videos.ask.yes);
  expect(card).toContain(copy.videos.add);
  const input = elements(AddVideo({ code: "RIO", box: after, onBox, add: adding() })).find((element) => element.type === "input")!.props as { onChange: (event: { target: { value: string } }) => void };
  input.onChange({ target: { value: "t" } });
  expect(onBox).toHaveBeenLastCalledWith({ url: "t", asking: null, notMine: false });
});

test("an account another creator has is a red line that opens Get help", () => {
  const taken = new ApiError(409, "profile_taken", "Someone else already claimed @Rio_Clips on TikTok.", undefined, rio);
  const card = markup(createElement(AddVideo, { code: "RIO", box: { url: rioVideo, asking: null, notMine: false }, onBox: vi.fn(), add: adding(taken) }));
  expect(card).toContain('role="alert"');
  expect(card.replace(/<[^>]+>/g, "")).toContain(copy.profileTaken("Rio_Clips", "TikTok", copy.getHelp));
  expect(card).toMatch(/<button type="button" aria-haspopup="dialog" aria-expanded="false" class="[^"]*">Get help<\/button>/);
  expect(card).not.toContain("Someone else already claimed");
  // Applying says the same.
  expect(words(createElement(ApplyAnswer, { error: taken, added: null, rows: [], onAdd: vi.fn() }))).toContain(copy.profileTaken("Rio_Clips", "TikTok", copy.getHelp));
});

test("while a video that added an account waits, the card says we'll check that account", () => {
  const waiting = { id: "3", url: rioVideo, addedAt: "2026-11-09T09:00:00Z", rejected: false, reason: null, state: "waiting" as const, note: null, author: "Rio_Clips", authorCheck: "link" as const, newProfile: rio };
  const page = text({ ...base, ...live, status: "approved", videos: [waiting, ...videos] });
  expect(page).toContain(copy.videos.checkAccount("Rio_Clips"));
  expect(page).not.toContain(copy.videos.oneAtATime);
  expect(text({ ...base, ...live, status: "approved", videos: [{ ...waiting, newProfile: null }, ...videos] })).toContain(copy.videos.oneAtATime);
});

test("applying with a video from an account not in the form offers to add it, then says it's added", () => {
  const error = new ApiError(400, "video_not_yours", "That video is from @Rio_Clips on TikTok, not one of your profiles.", undefined, rio);
  const rows = [{ platform: "youtube" as const, handle: "@rio_edits" }], onAdd = vi.fn();
  expect(words(createElement(ApplyAnswer, { error, added: null, rows, onAdd }))).toBe(`${copy.form.notYours("TikTok", "Rio_Clips")} ${copy.form.addAccount("Rio_Clips")}`);
  const button = elements(ApplyAnswer({ error, added: null, rows, onAdd })).find((element) => element.type === "button")!.props as { onClick: () => void };
  button.onClick();
  expect(onAdd).toHaveBeenCalledExactlyOnceWith(rio);
  // The account goes in the empty row, or in a new one: that app, and its @name.
  expect(withAccount(rows, rio)).toEqual([...rows, { platform: "tiktok", handle: "@Rio_Clips" }]);
  expect(withAccount([rows[0], { platform: "youtube", handle: " " }, { platform: "x", handle: "@rio" }], rio)).toEqual([rows[0], { platform: "tiktok", handle: "@Rio_Clips" }, { platform: "x", handle: "@rio" }]);
  expect(markup(createElement(ApplyAnswer, { error: null, added: rio, rows: withAccount(rows, rio), onAdd }))).toBe(`<p role="status" class="text-sm leading-5 text-dc-green-text">${copy.form.accountAdded("TikTok", "Rio_Clips")}</p>`);
});

test("with three profiles filled, the refusal says to change one; an empty one of the three is room", () => {
  const error = new ApiError(400, "video_not_yours", "That video is from @Rio_Clips on TikTok, not one of your profiles.", undefined, rio);
  const full = [{ platform: "youtube" as const, handle: "@rio_edits" }, { platform: "instagram" as const, handle: "@rio.edits" }, { platform: "x" as const, handle: "@rio_edits" }];
  expect(words(createElement(ApplyAnswer, { error, added: null, rows: full, onAdd: vi.fn() }))).toBe(copy.form.notYoursFull("TikTok", "Rio_Clips"));
  expect(words(createElement(ApplyAnswer, { error, added: null, rows: [full[0], full[1], { platform: "x", handle: "" }], onAdd: vi.fn() }))).toContain(copy.form.addAccount("Rio_Clips"));
});

test("removed has no code and no form", () => {
  const page = html({ ...base, ...applied, status: "removed" });
  expect(page).toContain(copy.removed.title);
  expect(page).not.toContain("SKY");
  expect(page).not.toContain(copy.form.sponsored);
});

vi.mock("@/i18n", async (original) => {
  const actual = await original<typeof import("@/i18n")>();
  return {
    ...actual,
    useI18n: () => ({
      locale: "en", t: actual.formatMessage,
      number: (value: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat("en", options).format(value),
      date: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en", options).format(new Date(value)),
    }),
  };
});
