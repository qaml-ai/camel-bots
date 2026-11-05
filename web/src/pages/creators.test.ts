import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
import type { CreatorMe } from "@/api/types";
import { CREATOR_WORDS as copy } from "@/lib/creators-copy";
import { CreatorsView } from "./creators";

vi.stubGlobal("window", { location: { host: "bots.test" } });

const base: CreatorMe = {
  enabled: true, status: "offer", activeDays: 4, needDays: 3, live: true, code: null, link: null, socialUrl: null, videoUrl: null, appliedAt: null,
  activeUntil: null, declineReason: null, declineNote: null, suggestedCode: "ROWAN", profiles: [], videos: [], stats: { views: 0, signups: 0, makers: 0 }, dailyCredits: 875,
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
/** What the page says, without its markup: a date set apart in the lead still reads as one sentence. */
const text = (creator: CreatorMe) => html(creator).replace(/<[^>]+>/g, "");

test("the offer has the numbers, how it works, ideas and the form", () => {
  const page = html(base);
  expect(page).toContain(copy.offer.title);
  expect(page).toContain("875");
  expect(page).toContain(copy.how.title);
  expect(page).toContain(copy.ideas.title);
  expect(page).toContain(copy.form.sponsored);
  expect(page).toContain('value="ROWAN"');
});

test("each idea is a title and a line, and the words to say carry their own link", () => {
  const offer = text(base);
  for (const idea of copy.ideas.list) expect(offer).toContain(idea.title + idea.line);
  expect(offer).toContain(copy.ideas.say.title);
  expect(offer).toContain(copy.ideas.quote("bots.test/r/ROWAN"));
  expect(text({ ...base, ...live, status: "approved" })).toContain(copy.ideas.quote("bots.test/r/SKY"));
});

test("after a decline, the words to say carry the code the form starts with, not a suggested one", () => {
  const again = { ...base, ...applied, status: "declined" as const, declineReason: "not_found" as const };
  expect(html(again)).toContain('value="SKY"');
  expect(text(again)).toContain(copy.ideas.quote("bots.test/r/SKY"));
  expect(text(again)).not.toContain("r/ROWAN");
  // With no code yet, nor one suggested, the words to say show the box's hint.
  expect(text({ ...base, suggestedCode: null })).toContain(copy.ideas.quote(`bots.test/r/${copy.form.codeHint}`));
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
  expect(page).toContain("875");
  expect(page).toContain(copy.code.line);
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
