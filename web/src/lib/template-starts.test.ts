import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, createRootRoute, createMemoryHistory, RouterContextProvider } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vitest";
import { TEMPLATE_STARTS, templateStartBlock, templateStartCard } from "@shared/template-starts";
import { knownName, newNameRefusal } from "@shared/known-names";
import type { Bot } from "@/api";
import { builderStateSchema, ApiError } from "@/api/types";
import { TemplateStartCardBody } from "@/pages/discord/chat/template-start-card";
import { StartFromTemplate } from "@/pages/discord/create/start-template";
import { StartFromLink } from "@/pages/discord/create/start-idea";
import { START_SCREENS, allAddOns, startScreen } from "./start-screens";
import { KICKOFF_KEY } from "./kickoff";
import { splitUserMessage } from "./preview-news";
import { PICTURES, PICTURE_COLORS, nameProblem } from "./create-flow";
import { ideaBot } from "./idea";
import { pickedMessage, startTemplate, templateAnswerMessage, templateAnswers, templateBot } from "./template-starts";

const bot = { id: "b1", name: "clatter", app: null, avatarEmoji: "🎲" } as Bot;
const start = { id: "s1", bot: bot.id, slug: "dnd", picks: [] };
const card = templateStartCard(start, bot.name);
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const render = (actions?: Parameters<typeof TemplateStartCardBody>[0]["actions"]) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
  createElement(RouterContextProvider, { router: router as never, children: createElement(TemplateStartCardBody, { card, actions }) })));

describe("template opening card", () => {
  it("accepts a builder state from a node still on the old version", () => {
    expect(builderStateSchema.parse({ endpoint: "/chat", agentId: null, openBot: null, teamMessages: [] }).templateStart).toBeNull();
  });
  it("renders the after line when the entry has one", () => {
    const welcome = templateStartCard({ ...start, slug: "welcome" }, "mochi");
    const html = renderToStaticMarkup(createElement(TemplateStartCardBody, { card: welcome })).replaceAll("&#x27;", "'");
    expect(html).toContain(TEMPLATE_STARTS.welcome.after);
    expect(html).toContain("text-[13px] text-muted-foreground");
  });
  it("every template slug is a start screen", () => {
    for (const slug of Object.keys(TEMPLATE_STARTS)) expect(START_SCREENS).toHaveProperty(slug);
  });
  it("renders the exact words and existing option/secondary button styles", () => {
    const html = render({ answers: templateAnswers(start.slug, []), busy: false, send: vi.fn() });
    expect(html).toContain(card.title);
    expect(html).toContain(card.body);
    expect(html).toContain(card.question);
    expect(html).toContain("Add it as it is");
    for (const answer of TEMPLATE_STARTS.dnd.answers) expect(html).toContain(answer.label);
    expect(html).toContain("flex flex-wrap items-center gap-2");
    expect(html).toContain("px-3");
    expect(render({ answers: templateAnswers(start.slug, []), busy: true, send: vi.fn() }).match(/disabled=""/g)).toHaveLength(5);
  });
  it("keeps the card from the block without either button row", () => {
    const block = templateStartBlock(start, bot.name, false);
    const sent = splitUserMessage({ status: "sent", text: `${block}\n\n@clatter hello` });
    expect(sent.templateStart).toEqual(card);
    expect(sent.text).toBe("@clatter hello");
    expect(render()).toContain(card.title);
    expect(render()).not.toContain("<button");
    expect(splitUserMessage({ status: "sending", text: block }).templateStart).toBeUndefined();
  });
  it("puts known picks first, in link order, and a tap uses the normal @name message", () => {
    const addOns = allAddOns(startScreen("dnd"));
    const picks = [addOns[1].id, "unknown", addOns[0].id, addOns[1].id];
    const text = `${addOns[1].sentence}\n${addOns[0].sentence}`;
    expect(pickedMessage("dnd", picks)).toBe(text);
    expect(templateAnswers("dnd", picks)[0]).toEqual({ id: "picked", label: "Add what I picked", message: text });
    expect(templateAnswers("dnd", ["unknown"])).toEqual(TEMPLATE_STARTS.dnd.answers);
    expect(templateAnswerMessage("clatter", text)).toBe(`@clatter ${text}`);
  });
  it("/new?start uses the same waiting/error/chat handoff as an idea", () => {
    const component = StartFromTemplate({ start: "s1" });
    expect(component.type).toBe(StartFromLink);
    expect(component.props).toEqual({ id: "s1", kind: "template" });
  });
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
