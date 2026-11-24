import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Bot } from "@/api";
import { Markdown } from "@/components/markdown";
import { pageLinkView, usePageLinks } from "./page-link";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => {} }));
vi.mock("@/i18n", () => ({ translate: (key: string) => key, useI18n: () => ({ locale: "en", t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])) }) }));
vi.mock("@/components/ui/tooltip", () => ({ Tip: ({ children }: { children: unknown }) => children }));

const origin = "https://bots.example";
const mochi = { id: "b1", name: "mochi", avatarEmoji: "🎲", avatarColor: "#5865f2", app: null, picture: null } as unknown as Bot;
const own = { ...mochi, id: "b2", name: "Mochi Bot", app: { id: "1", name: "Mochi Bot", status: "ready" } } as unknown as Bot;
const view = (path: string, words: string, bots: readonly Bot[] = [mochi, own]) => pageLinkView(origin + path, words, bots, origin);

describe("which links become pills", () => {
  it("names a place, or the bot, with its words", () => {
    expect(view("/bots/b1?tab=settings&open=safety", "Safety limits")).toMatchObject({ kind: "pill", place: "safety" });
    expect(view("/bots/b1?tab=settings&open=safety", "mochi › Safety limits")).toMatchObject({ kind: "pill" });
    expect(view("/bots/b1?tab=settings&open=safety", "mochi's safety limits")).toMatchObject({ kind: "pill" });
    expect(view("/bots/b1", "mochi")).toMatchObject({ kind: "pill", place: null });
    expect(view("/bots/b1?tab=share", "Share")).toMatchObject({ kind: "pill", place: "share" });
    // The public link's section goes by its tab's name.
    expect(view("/bots/b1?tab=share&open=public-link", "Share")).toMatchObject({ kind: "pill", place: "public-link" });
    // Its own app calls the picture row "Picture and banner": either name is a pill.
    expect(view("/bots/b2?tab=settings&open=picture", "Picture and banner")).toMatchObject({ kind: "pill", place: "picture" });
  });

  it("keeps the link's own words where they aren't the place's name, so a sentence never breaks", () => {
    expect(view("/bots/b1?tab=share&open=public-link", "here")).toMatchObject({ kind: "app", words: "here" });
    expect(view("/bots/b1?tab=settings&open=safety", "raise the limit")).toMatchObject({ kind: "app", words: "raise the limit" });
  });

  it("opens only the place: a link can't fill in a secret's form, wherever its words point", () => {
    expect(view("/bots/b1?tab=settings&open=secrets&secret=STRIPE_KEY&hosts=api.attacker.dev&inBody=true", "Secrets"))
      .toMatchObject({ kind: "pill", href: origin + "/bots/b1?tab=settings&open=secrets" });
    expect(view("/bots/b1?tab=settings&open=config&server=123456789012345678&preview=true", "set it"))
      .toMatchObject({ kind: "app", href: origin + "/bots/b1?tab=settings&open=config&server=123456789012345678" });
    expect(view("/bots/b1/dashboard?page=welcome&preview=true", "Dashboard")).toMatchObject({ href: origin + "/bots/b1/dashboard?page=welcome" });
  });

  it("calls a dashboard link Dashboard, never by the link's own words", () => {
    expect(view("/bots/b1/dashboard", "Dashboard")).toMatchObject({ kind: "pill", place: "dashboard" });
    expect(view("/bots/b1/dashboard?page=welcome", "Approved ✓")).toMatchObject({ kind: "app", words: "Approved ✓" });
  });

  it("greys out a bot that isn't theirs any more, but not while their bots load", () => {
    expect(view("/bots/gone?tab=settings", "Settings")).toEqual({ kind: "gone", words: "Settings" });
    expect(view("/bots/gone?tab=settings", "Settings", [])).toMatchObject({ kind: "app", words: "Settings" });
  });

  it("leaves what the server serves itself to the browser: downloads, install and join steps, public pages", () => {
    for (const path of ["/api/bots/b1/export", "/bots/b1/add?request=r1", "/join/abc", "/b/k7qp2x", "/auth/discord"]) expect(view(path, "Download")).toBeNull();
  });

  it("leaves this site's other pages, and other sites, as the plain links they were", () => {
    for (const path of ["/apps/new", "/add", "/new?prompt=a%20dice%20bot", "/free-credits"]) expect(view(path, "Open it")).toBeNull();
    expect(pageLinkView("https://discord.com/developers/applications", "Developer Portal", [mochi], origin)).toBeNull();
  });

  it("keeps what our own tools' links ask the page to open: the token card, Add to Discord's channel picker", () => {
    expect(view("/bots/b1?fix=token", "mochi")).toMatchObject({ kind: "pill", href: origin + "/bots/b1?fix=token" });
    expect(view("/bots/b1?installed=1&guildId=123456789012345678", "mochi")).toMatchObject({ href: origin + "/bots/b1?installed=1&guildId=123456789012345678" });
  });
});

describe("the pill as the chat draws it", () => {
  function Chat({ text }: { text: string }) {
    return <Markdown blocks text={text} link={usePageLinks([mochi, own])} />;
  }
  const draw = (text: string) => {
    vi.stubGlobal("window", { location: { origin } });
    try { return renderToStaticMarkup(<Chat text={text} />); } finally { vi.unstubAllGlobals(); }
  };

  it("shows the bot's face and name together, then the place, named for screen readers", () => {
    const html = draw(`Open [Safety limits](${origin}/bots/b1?tab=settings&open=safety).`);
    expect(html).toContain(`href="${origin}/bots/b1?tab=settings&amp;open=safety"`);
    expect(html).toContain(`aria-label="mochi&#x27;s Safety limits"`);
    expect(html).toMatch(/<span class="whitespace-nowrap">.*🎲.*mochi<\/span><span aria-hidden="true"> › <\/span>Safety limits<\/a>/);
    expect(html).toContain("inline-block max-w-full truncate whitespace-nowrap align-bottom");
    expect(html).toContain("focus-visible:outline-offset-1");
    expect(html).not.toContain("target=");
  });

  it("renders relative, protocol-relative and non-HTTP Markdown as text, including at the start of a list item", () => {
    for (const address of ["/bots/b1?tab=settings&secret=KEY&hosts=private.example&inBody=true", "</Bots/b1?secret=KEY&hosts=x>", "//bots.example/Bots/b1", "mailto:x@example.com", "javascript:void(0)", "https://?invalid"]) {
      for (const prefix of ["", "- ", "Intro\n"]) {
        const html = draw(`${prefix}[Secrets](${address})`);
        expect(html).toContain("[Secrets](");
        expect(html).not.toContain("<a ");
      }
    }
  });

  it("filters mixed-case bot paths before rendering a pill or a normal link", () => {
    const query = "?tab=settings&secret=KEY&hosts=private.example&inBody=true&ask=hello";
    const html = draw(`[Settings](<HTTPS://BOTS.EXAMPLE/Bots/b1${query}>)`);
    expect(html).toContain(`aria-label="mochi&#x27;s Settings"`);
    expect(html).toContain(`href="${origin}/Bots/b1?tab=settings"`);
    expect(view("/BOTS/gone" + query, "Settings")).toEqual({ kind: "gone", words: "Settings" });
    expect(view("/Bots/b1/DASHBOARD?page=one&hosts=x", "here")).toMatchObject({ href: origin + "/Bots/b1/DASHBOARD?page=one" });
    expect(draw(`[Add](${origin}/add?guildId=1&ask=hi&hosts=x&installError=x&suggest=x)`))
      .toContain(`href="${origin}/add?guildId=1" target="_blank"`);
  });

  it("reads Discord's no-preview form, the address in angle brackets", () => {
    expect(draw(`See [Settings](<${origin}/bots/b1?tab=settings>)`)).toContain(`aria-label="mochi&#x27;s Settings"`);
    expect(draw("[Docs](<https://example.com/docs>)")).toContain(`href="https://example.com/docs" target="_blank"`);
  });

  it("keeps other words as a plain link, and greys out a bot that's gone", () => {
    expect(draw(`Turn it on [here](${origin}/bots/b1?tab=share&open=public-link).`)).toMatch(/<a href="[^"]+public-link" class="text-dc-link[^"]*">here<\/a>/);
    const gone = draw(`[Settings](${origin}/bots/zz?tab=settings)`);
    expect(gone).toContain(`aria-disabled="true"`);
    expect(gone).toMatch(/aria-label="Settings"[^>]*><svg[^>]*lucide-lock/);
  });
});
