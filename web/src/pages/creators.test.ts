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
  activeUntil: null, declineReason: null, suggestedCode: "ROWAN", profiles: [], videos: [], stats: { views: 0, signups: 0, makers: 0 }, dailyCredits: 875,
};
const applied = {
  code: "SKY", socialUrl: "https://www.tiktok.com/@sky", videoUrl: "https://www.tiktok.com/@sky/video/1", appliedAt: "2026-11-01T00:00:00Z",
  profiles: [{ platform: "tiktok" as const, handle: "sky", url: "https://www.tiktok.com/@sky" }, { platform: "youtube" as const, handle: "skymakes", url: "https://www.youtube.com/@skymakes" }],
};
const videos = [
  { id: "2", url: "https://www.tiktok.com/@sky/video/2", addedAt: "2026-11-08T09:00:00Z", rejected: true, reason: "not_new" as const, author: "sky", authorCheck: "link" as const },
  { id: "1", url: applied.videoUrl, addedAt: "2026-11-02T09:00:00Z", rejected: false, reason: null, author: "sky", authorCheck: "link" as const },
];
const live = { ...applied, link: "https://bots.camelai.com/r/SKY", activeUntil: "2026-12-20T12:00:00Z", videos, stats: { views: 41, signups: 6, makers: 2 } };
const html = (creator: CreatorMe) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(CreatorsView, { creator }))).replaceAll("&#x27;", "'");

test("the offer has the numbers, how it works, ideas and the form", () => {
  const page = html(base);
  expect(page).toContain(copy.offer.title);
  expect(page).toContain("875");
  expect(page).toContain(copy.how.title);
  expect(page).toContain(copy.ideas.title);
  expect(page).toContain(copy.form.sponsored);
  expect(page).toContain('value="ROWAN"');
});

test("someone sent to the page before the offer shows can still apply; nobody can while it's off", () => {
  expect(html({ ...base, status: "locked" })).toContain(copy.form.sponsored);
  expect(html({ ...base, enabled: false })).toContain(copy.closed);
  expect(html({ ...base, enabled: false })).not.toContain(copy.form.sponsored);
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
  expect(page).toContain("TikTok @sky");
  expect(page).toContain("YouTube @skymakes");
  expect(page).not.toContain(copy.form.sponsored);
  expect(page).toContain(copy.pending.change);
  expect(page).toContain(copy.pending.withdraw);
});

test("a creator sees their date, code, link and numbers", () => {
  const page = html({ ...base, ...live, status: "approved" });
  expect(page).toContain(copy.approved.lead("December 20"));
  expect(page).toContain(live.link);
  expect(page).toContain(">41<");
  expect(page).toContain("875");
  expect(page).toContain(copy.code.line);
});

test("a creator adds this week's video and sees which ones counted", () => {
  const page = html({ ...base, ...live, status: "approved" });
  expect(page).toContain(copy.videos.title);
  expect(page).toContain(copy.videos.add);
  expect(page).toContain(applied.videoUrl);
  expect(page).toContain(`${copy.videos.notCounted} That isn't a new video.`);
  expect(page.indexOf(copy.videos.title)).toBeLessThan(page.indexOf(copy.code.title));
});

test("ended keeps the code and says what brings the limits back, without showing limits they no longer have", () => {
  const page = html({ ...base, ...live, status: "ended", activeUntil: "2026-10-20T12:00:00Z" });
  expect(page).toContain(copy.ended.title);
  expect(page).toContain(live.link);
  expect(page).not.toContain(copy.tiles[0].what);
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
