import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discordAppSchema, type Bot } from "@/api/types";
import { LinkField, UseRow } from "./invite-link";

// Exercise the Copy button's click handler without a DOM; state updates and effects are inert here.
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: () => {},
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
const camel: Pick<Bot, "name" | "app"> = { name: "mochi", app: null };
type Props = Parameters<typeof UseRow>[0];
const render = (props: Partial<Props> = {}) => renderToStaticMarkup(createElement(UseRow, { bot, app, onOpen: () => {}, ...props }));

afterEach(() => vi.unstubAllGlobals());

describe("Let people use it, own app", () => {
  it("shows the public link on one line with Copy link, and says it's safe to post", () => {
    const html = render();
    // The app's name: the one people see when they add it.
    expect(html).toContain("Let people use Mochi");
    expect(html).toContain("Anyone with this link can add Mochi to a server they manage. It&#x27;s safe to post anywhere.");
    expect(html).toContain(url.replaceAll("&", "&amp;"));
    expect(html).toContain("truncate");
    expect(html).toContain(">Copy link<");
    // Never the words of the editor side.
    expect(html).not.toMatch(/invite link|editor|share/i);
  });

  it("says to come back after adding it only when following the link opens the picker", () => {
    expect(render()).toContain("After you add it, come back to this tab.");
    expect(render({ onOpen: undefined })).not.toContain("come back to this tab");
  });

  it("says its pages stay hidden in servers they don't own, only for one database", () => {
    const line = "In servers you don&#x27;t own, its pages stay hidden. It keeps one set of data for all its servers.";
    expect(render()).not.toContain("its pages stay hidden");
    expect(render({ oneDatabase: true })).toContain(line);
    expect(render({ oneDatabase: true, app: undefined })).toBe("");
    expect(render({ bot: camel, app: undefined, oneDatabase: true })).not.toContain("its pages stay hidden");
  });

  it("puts Add to my apps behind More ways to use it, only when the app has that link", () => {
    expect(render()).not.toContain("More ways to use it");
    const userUrl = "https://discord.com/oauth2/authorize?client_id=123&integration_type=1&scope=applications.commands";
    const html = render({ app: { ...app, userInstallUrl: userUrl } });
    expect(html).toContain("More ways to use it");
    expect(html).toMatch(/aria-expanded="false"/);
  });

  it("waits for its app, and hides a link it hasn't got", () => {
    expect(render({ app: undefined })).toBe("");
    expect(render({ app: { ...app, id: "another-app" } })).toBe("");
    expect(render({ app: { ...app, installUrl: "" } })).toBe("");
  });

  it("says the link comes back while its app isn't working, without the link", () => {
    for (const status of ["needs_token", "disabled", "deleted"] as const) {
      for (const html of [render({ app: { ...app, status } }), render({ bot: { ...bot, app: { ...bot.app!, status } } }), render({ bot: { ...bot, app: { ...bot.app!, status } }, app: undefined })]) {
        expect(html).toContain("Let people use Mochi");
        expect(html).toContain("Its link shows here again once Mochi is working.");
        expect(html).not.toContain("Copy link");
        expect(html).not.toContain(url.replaceAll("&", "&amp;"));
      }
    }
  });
});

describe("Let people use it, Camel's app", () => {
  it("says to add it to your servers, with Add to a server", () => {
    const html = render({ bot: camel, app: undefined, onAdd: () => {} });
    expect(html).toContain("Let people use mochi");
    expect(html).toContain("Add mochi to your servers. Everyone there can use it.");
    expect(html).toContain(">Add to a server<");
    expect(html).not.toContain("Ready to add once");
  });

  it("waits for a command before Add to a server works, as the header's button does", () => {
    const html = render({ bot: camel, app: undefined, onAdd: () => {}, addReady: false });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Add to a server/);
    expect(html).toContain("Ready to add once camel-builder gives it a command");
  });

  it("offers its own app for a link anyone can post, only where own apps are offered", () => {
    expect(render({ bot: camel, app: undefined, onSwitchApp: () => {} })).toContain("Want a link anyone can post?");
    expect(render({ bot: camel, app: undefined })).not.toContain("Want a link anyone can post?");
  });
});

/** The element whose props pass `match`, anywhere under `node`. */
function find(node: ReactNode, match: (props: Record<string, unknown>) => boolean): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (match(node.props)) return node;
  return find(node.props.children as ReactNode, match);
}

describe("LinkField", () => {
  it("copies the exact link and says so", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const copied = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("window", { setTimeout: vi.fn(), clearTimeout: vi.fn() });
    const field = LinkField({ url, label: "Mochi's link", copyText: "Copy link", follow: true, onCopied: copied });
    const button = find(field, (props) => typeof props.onClick === "function" && props.type === "button");
    (button!.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
    expect(copied).toHaveBeenCalledOnce();
  });

  it("shows a link to select without its https://, and a copy by hand still takes the whole link", () => {
    const field = LinkField({ url, label: "Mochi's link", copyText: "Copy" });
    const input = find(field, (props) => props.readOnly === true);
    expect(input!.props.value).toBe("discord.com/oauth2/authorize?client_id=123&scope=bot");
    const setData = vi.fn();
    const preventDefault = vi.fn();
    (input!.props.onCopy as (event: unknown) => void)({ preventDefault, clipboardData: { setData } });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(setData).toHaveBeenCalledExactlyOnceWith("text/plain", url);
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
