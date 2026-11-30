// @vitest-environment jsdom
import { createElement, type ReactElement } from "react";
import { createRouter, createRootRoute, createMemoryHistory, RouterContextProvider } from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PICKED_ANSWER, TEMPLATE_STARTS, templateStartBlock, templateStartCard } from "@shared/template-starts";
import { knownName, newNameRefusal } from "@shared/known-names";
import { api, type Bot } from "@/api";
import { TooltipProvider } from "@/components/ui/tooltip";
import { formatMessage, I18nProvider, localeNames, locales, type Locale } from "@/i18n";
import pt from "@/i18n/pt-BR.json";
import { startInChat } from "@/pages/discord/chat/chat-store";
import { renderWithClient } from "@/test/render";
import { botSchema, builderStateSchema, ApiError } from "@/api/types";
import { TemplateStartCardBody } from "@/pages/discord/chat/template-start-card";
import { StartFromTemplate } from "@/pages/discord/create/start-template";
import { START_SCREENS, allAddOns, startScreen } from "./start-screens";
import { KICKOFF_KEY } from "./kickoff";
import { splitUserMessage } from "./preview-news";
import { PICTURES, PICTURE_COLORS, nameProblem } from "./create-flow";
import { ideaBot } from "./idea";
import { pickedMessage, startTemplate, templateAnswerMessage, templateAnswers, templateBot, templateKickoffMessage } from "./template-starts";

const bot = botSchema.parse({
  id: "b1", name: "clatter", description: "", avatarEmoji: "🎲", status: "draft",
  bindings: [], releasedVersion: null, updatedAt: "2026-11-29T00:00:00Z", draftChanged: true, lastActivityAt: null,
});
const start = { id: "s1", bot: bot.id, slug: "dnd", picks: [] };
const card = templateStartCard(start, bot.name);
vi.mock("@/api", async () => ({ ...await import("@/api/types"), api: {
  templateStart: vi.fn(), startTemplate: vi.fn(), bots: vi.fn(), bot: vi.fn(),
} }));
vi.mock("@/pages/discord/chat/chat-store", () => ({ startInChat: vi.fn() }));

const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
function render(element: ReactElement, locale: Locale = "en") {
  window.history.replaceState(null, "", `?lang=${locale}`);
  return renderWithClient(createElement(I18nProvider, { children: createElement(RouterContextProvider, {
    router: router as never, children: createElement(TooltipProvider, null, element),
  }) }));
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.bot).mockResolvedValue(bot);
  vi.mocked(api.bots).mockResolvedValue([]);
});

describe("template opening card", () => {
  it("accepts a builder state from a node still on the old version", () => {
    expect(builderStateSchema.parse({ endpoint: "/chat", agentId: null, openBot: null, teamMessages: [] }).templateStart).toBeNull();
  });
  it("renders the after line when the entry has one", () => {
    const welcome = templateStartCard({ ...start, slug: "welcome" }, "mochi");
    const view = render(createElement(TemplateStartCardBody, { card: welcome }));
    expect(view.querySelector("p.text-muted-foreground")?.textContent).toBe(TEMPLATE_STARTS.welcome.after);
  });
  it("every template slug is a start screen", () => {
    for (const slug of Object.keys(TEMPLATE_STARTS)) expect(START_SCREENS).toHaveProperty(slug);
  });
  it("offers one primary Add to Discord action and a localized chat hint", async () => {
    const view = render(createElement(TemplateStartCardBody, { card, actions: { busy: false } }), "pt-BR");
    await vi.waitFor(() => expect(view.querySelector("button")?.textContent).toBe(pt["Add to Discord"]));
    expect(view.querySelectorAll("button")).toHaveLength(1);
    expect(view.querySelector("button")?.dataset.variant).toBe("blurple");
    expect(view.textContent).toContain(pt["Want to change anything? Just type in the chat below."]);
    for (const { label } of TEMPLATE_STARTS.dnd.answers) expect(view.textContent).not.toContain((pt as Record<string, string>)[label]);
  });
  it("renders a historical card from the lead block without actions", () => {
    const block = templateStartBlock(start, bot.name, false);
    const sent = splitUserMessage({ status: "sent", text: `${block}\n\n@clatter hello` });
    expect(sent.templateStart).toEqual(card);
    expect(sent.text).toBe("@clatter hello");
    const view = render(createElement(TemplateStartCardBody, { card: sent.templateStart! }));
    expect(view.textContent).toContain(card.title);
    expect(view.textContent).toContain(card.body);
    expect(view.querySelector("button, a")).toBeNull();
    expect(splitUserMessage({ status: "sending", text: block }).templateStart).toBeUndefined();
  });
  it("resolves known picks once in link order and formats the chat message", () => {
    const addOns = allAddOns(startScreen("dnd"));
    const picks = [addOns[1].id, "unknown", addOns[0].id, addOns[1].id];
    const text = `${addOns[1].sentence}\n${addOns[0].sentence}`;
    expect(pickedMessage("dnd", picks)).toBe(text);
    expect(templateAnswers("dnd", picks)[0]).toEqual({ id: "picked", label: "Add what I picked", message: text });
    expect(templateAnswers("dnd", ["unknown"])).toEqual(TEMPLATE_STARTS.dnd.answers);
    expect(templateAnswerMessage("clatter", text)).toBe(`@clatter ${text}`);
  });
});

describe("template Quick-Start", () => {
  const details = { slug: "dnd", picks: [], arm: "template" as const, botId: null };
  const quickStart = () => render(createElement(StartFromTemplate, { start: start.id }));

  it("loads the editable one-screen form with progressive disclosure before creating a bot", async () => {
    vi.mocked(api.templateStart).mockResolvedValue(details);
    const view = quickStart();
    expect(view.textContent).toContain("Loading your bot…");
    await vi.waitFor(() => expect(view.querySelector("[data-quick-start=dnd]")).not.toBeNull());
    expect(view.textContent).toContain(card.title);
    expect(view.textContent).toContain(card.body);
    expect(view.querySelector("input:not([type]), input[type=text]")).toHaveProperty("value", "dice");
    expect(view.querySelectorAll("input[name=quick-start-app]")).toHaveLength(2);
    expect(view.querySelector("textarea")?.value).toBe("");
    expect(view.textContent).toContain("Create & Add to Discord");
    // Progressive disclosure: picture picker & Look checkbox stay collapsed until the user taps Change picture or the avatar.
    expect(view.querySelector("input[type=file]")).toBeNull();
    const edit = [...view.querySelectorAll("button")].find((button) => button.textContent === "Change picture");
    expect(edit).toBeDefined();
    edit!.click();
    await vi.waitFor(() => expect(view.querySelector("input[type=file]")).not.toBeNull());
    expect(view.textContent).toContain("Use this name and picture in Discord");
    expect(api.startTemplate).not.toHaveBeenCalled();
  });

  it("offers a fresh start when the link has expired", async () => {
    vi.mocked(api.templateStart).mockRejectedValue(new Error("This start expired. Open its link again."));
    const view = quickStart();
    await vi.waitFor(() => expect(view.querySelector("[role=alert]")?.textContent).toBe("This start expired. Open its link again."));
    expect(view.querySelector("a")?.getAttribute("href")).toBe("/new");
    expect(api.startTemplate).not.toHaveBeenCalled();
  });

  it("opens the existing bot in chat without creating another", async () => {
    vi.mocked(api.templateStart).mockResolvedValue({ ...details, botId: bot.id });
    let finish!: (bot: Bot) => void;
    vi.mocked(api.bot).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const navigate = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
    try {
      const view = quickStart();
      await vi.waitFor(() => expect(view.textContent).toContain("Opening your bot…"));
      expect(view.querySelector("textarea")).toBeNull();
      finish(bot);
      await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/", replace: true }));
      expect(startInChat).toHaveBeenCalledExactlyOnceWith({ id: bot.id, name: bot.name });
      expect(api.startTemplate).not.toHaveBeenCalled();
    } finally {
      navigate.mockRestore();
    }
  });
});

const templateWords = new Set<string>([PICKED_ANSWER.label, ...Object.values(TEMPLATE_STARTS).flatMap(entry => [
  entry.title, entry.body, ...(entry.after ? [entry.after] : []), entry.question, entry.seed,
  ...entry.answers.flatMap(answer => [answer.label, answer.message]),
])]);
const placeholders = (text: string) => [...text.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map(match => match[1]).sort();

it.each(locales)("%s translates every template string with its placeholders", async locale => {
  const { default: catalog } = await import(`../i18n/${locale}.json`) as { default: Record<string, string> };
  for (const source of templateWords) {
    expect(catalog[source]?.trim(), source).toBeTruthy();
    expect(placeholders(catalog[source]), source).toEqual(placeholders(source));
  }
});

describe("a template's name and picture", () => {
  it("every entry has an allowed name and picture", () => {
    for (const [slug, entry] of Object.entries(TEMPLATE_STARTS)) {
      expect(entry.name, slug).toBeTruthy();
      expect(entry.emoji, slug).toBeTruthy();
      expect(PICTURES, slug).toContain(entry.emoji);
      expect(nameProblem(entry.name!, []), slug).toBeNull();
      expect(knownName(entry.name!), slug).toBeNull();
      expect(newNameRefusal(entry.name!), slug).toBeNull();
    }
  });
  it("uses the page's name and picture when free", () => {
    expect(templateBot(TEMPLATE_STARTS.dnd, [])).toEqual({ name: "dice", description: TEMPLATE_STARTS.dnd.seed, avatarEmoji: "🎲", avatarColor: PICTURE_COLORS["🎲"] });
  });
  it("numbers a taken name", () => {
    const bots = ["dice", "dice-2", "mochi"].map(name => ({ name, avatarEmoji: "🐸", app: null }) as unknown as Bot);
    expect(templateBot(TEMPLATE_STARTS.dnd, bots).name).toBe("dice-3");
    expect(templateBot(TEMPLATE_STARTS.voice, bots).name).toBe("mochi-2");
  });
  it.each([undefined, "#5865f2"])("uses the seed's picture when the page's is taken on %s", (avatarColor) => {
    const bots = [{ ...bot, avatarColor } as unknown as Bot];
    const idea = ideaBot(TEMPLATE_STARTS.dnd.seed, bots);
    const made = templateBot(TEMPLATE_STARTS.dnd, bots);
    expect(made).toMatchObject({ avatarEmoji: idea.avatarEmoji, avatarColor: idea.avatarColor });
    expect(made).not.toMatchObject({ avatarEmoji: "🎲", avatarColor: PICTURE_COLORS["🎲"] });
  });
  it("keeps the page's picture when another bot shows its emoji on another colour", () => {
    expect(templateBot(TEMPLATE_STARTS.dnd, [{ ...bot, avatarColor: "#c0392b" }])).toMatchObject({ avatarEmoji: "🎲", avatarColor: PICTURE_COLORS["🎲"] });
  });
  it("keeps the page's picture when another bot shows an uploaded picture", () => {
    expect(templateBot(TEMPLATE_STARTS.dnd, [{ ...bot, picture: "https://example.com/bot.png" }])).toMatchObject({ avatarEmoji: "🎲", avatarColor: PICTURE_COLORS["🎲"] });
  });
});

describe("template kickoff message", () => {
  const message = (slug: string, locale: "en" | "pt-BR", customization = "") => templateKickoffMessage(slug, {
    locale, languageName: localeNames[locale], customization,
    t: (source, values) => formatMessage(source, values, locale === "pt-BR" ? pt : {}),
  });

  it("skips the builder for blank English starts and the multilingual voice bot", () => {
    expect(message("dnd", "en", "   ")).toBeNull();
    expect(message("voice", "pt-BR")).toBeNull();
  });
  it("sends exactly what the person typed, including on a non-English start", () => {
    expect(message("dnd", "pt-BR", "Use dois dados.")).toBe("Use dois dados.");
    expect(message("voice", "en", "Speak like a pirate.")).toBe("Speak like a pirate.");
  });
  it("asks for translation in the selected language for a blank non-English dice start", () => {
    expect(message("dnd", "pt-BR")).toBe("Traduza os comandos, as mensagens e os botões deste bot no Discord para Português (Brasil).");
  });
});

describe("starting a template", () => {
  const seed = TEMPLATE_STARTS.dnd.seed;
  const read = async () => ({ slug: "dnd", picks: [], arm: "template" as const, botId: null });
  it.each([[true, true, false], [true, false, true], [false, false, false]])("created %s, templated %s: kickoff %s", async (created, templated, kickoff) => {
    const storage = { setItem: vi.fn() };
    const api = { templateStart: read, startTemplate: vi.fn(async (_id: string, _input: unknown) => ({ bot, created, templated })) };
    expect(await startTemplate(api, "s1", [], storage)).toEqual({ bot, created, templated });
    expect(api.startTemplate.mock.calls[0]).toEqual(["s1", expect.objectContaining({ name: "dice", description: seed, avatarEmoji: "🎲" })]);
    if (kickoff) expect(storage.setItem).toHaveBeenCalledWith(KICKOFF_KEY(bot.id), seed);
    else expect(storage.setItem).not.toHaveBeenCalled();
  });
  it.each([
    { kickoff: null, created: true },
    { kickoff: "Use dois dados.", created: true },
    { kickoff: "Use dois dados.", created: false },
  ])("queues the requested kickoff only for a new copy ($kickoff, created=$created)", async ({ kickoff, created }) => {
    const storage = { setItem: vi.fn() };
    const api = { templateStart: read, startTemplate: async () => ({ bot, created, templated: true }) };
    await startTemplate(api, "s1", [], storage, undefined, { kickoff });
    if (kickoff && created) expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(KICKOFF_KEY(bot.id), kickoff);
    else expect(storage.setItem).not.toHaveBeenCalled();
  });
  it("uses the localized seed and customization together when copying fails", async () => {
    const storage = { setItem: vi.fn() };
    const api = { templateStart: read, startTemplate: async () => ({ bot, created: true, templated: false }) };
    const fallbackSeed = formatMessage(seed, {}, pt);
    const customization = "Use dois dados.";
    await startTemplate(api, "s1", [], storage, undefined, {
      kickoff: customization, fallbackSeed, input: { name: "dice", description: fallbackSeed, customization },
    });
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(KICKOFF_KEY(bot.id), `${fallbackSeed}\n${customization}`);
  });
  it("waits on a concurrent start and keeps unknown picks out of the request", async () => {
    let tries = 0;
    const wait = vi.fn(async () => {});
    const api = { templateStart: async () => ({ ...await read(), picks: ["unknown"] }), startTemplate: vi.fn(async (_id: string, _input: unknown) => {
      if (++tries === 1) throw new ApiError(409, "start_starting", "wait");
      return { bot, created: false, templated: true };
    }) };
    expect((await startTemplate(api, "s1", [], null, wait)).bot).toBe(bot);
    expect(wait).toHaveBeenCalledOnce();
    expect(api.startTemplate.mock.calls[0]).toEqual(["s1", expect.not.objectContaining({ pickedMessage: expect.anything() })]);
  });
});
