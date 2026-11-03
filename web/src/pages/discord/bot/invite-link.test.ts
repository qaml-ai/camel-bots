import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discordAppSchema, type Bot } from "@/api/types";
import { CopyButton } from "@/components/discord/copy-button";
import { InviteLink } from "./invite-link";

// Exercise the Copy button's click handler without a DOM; state updates are inert here.
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
}));

const url = "https://discord.com/oauth2/authorize?client_id=123&scope=bot";
const app = discordAppSchema.parse({
  id: "123", botUserId: "456", name: "Mochi", avatarUrl: null, bannerUrl: null,
  description: "", activity: null, status: "ready", statusDetail: null, botId: "mochi",
  messageContent: true, interactionsUrl: "https://bots.example/interactions", installUrl: url,
  portalUrl: "https://discord.com/developers/applications/123/bot", clientSecret: false,
  oauthPortalUrl: "https://discord.com/developers/applications/123/oauth2",
  installRedirectUri: "https://bots.example/auth/install/callback",
  createdAt: "2026-10-21T00:00:00Z", updatedAt: "2026-10-21T00:00:00Z",
});
const bot: Pick<Bot, "name" | "app"> = { name: "mochi", app: { id: app.id, name: app.name, status: "ready", avatarUrl: null } };
const render = (currentBot = bot, currentApp: typeof app | undefined = app) => renderToStaticMarkup(createElement(InviteLink, { bot: currentBot, app: currentApp }));

afterEach(() => vi.unstubAllGlobals());

describe("Invite link", () => {
  it("shows the public link and Copy button for a ready own app", () => {
    const html = render();
    expect(html).toContain("Invite link");
    expect(html).toContain("Anyone with this link can add Mochi to a server they manage.");
    expect(html).toContain(url.replaceAll("&", "&amp;"));
    expect(html).toContain('aria-label="Copy invite link"');
  });

  it("says to come back after adding it", () => {
    expect(render()).toContain("After you add it, come back to this tab.");
  });

  it("shows the Add to my apps link only when the app has one (its live release has a userInstall command)", () => {
    expect(render()).not.toContain("Add to my apps");
    const userUrl = "https://discord.com/oauth2/authorize?client_id=123&integration_type=1&scope=applications.commands";
    const html = render(bot, { ...app, userInstallUrl: userUrl });
    expect(html).toContain("Add to my apps");
    expect(html).toContain("Anyone with this link can add Mochi to their own Discord account");
    expect(html).toContain(userUrl.replaceAll("&", "&amp;"));
    expect(html).toContain('aria-label="Copy Add to my apps link"');
  });

  it("hides for the shared app, missing app, or an app that is not ready", () => {
    expect(render({ ...bot, app: null })).toBe("");
    expect(renderToStaticMarkup(createElement(InviteLink, { bot, app: undefined }))).toBe("");
    for (const status of ["needs_token", "disabled", "deleted"] as const) {
      expect(render(bot, { ...app, status })).toBe("");
      expect(render({ ...bot, app: { ...bot.app!, status } })).toBe("");
    }
    expect(render(bot, { ...app, id: "another-app" })).toBe("");
    expect(render(bot, { ...app, installUrl: "" })).toBe("");
  });

  it("copies the exact public invite URL", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    const button = CopyButton({ text: url, label: "invite link" });
    button.props.onClick();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
  });
});

// These isolated view tests use English; the provider and language handoff run in localization-mobile.spec.ts.
vi.mock("@/i18n", async (original) => {
  const actual = await original<typeof import("@/i18n")>();
  return {
    ...actual,
    useI18n: () => ({
      locale: "en", t: actual.formatMessage,
      number: (value: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat("en", options).format(value),
      date: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en", options).format(new Date(value)),
    }),
    T: ({ source }: { source: string }) => source,
  };
});
