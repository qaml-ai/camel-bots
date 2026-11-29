// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { templateStartCard } from "@shared/template-starts";
import { api, ApiError } from "@/api";
import { keys } from "@/api/queries";
import { I18nProvider } from "@/i18n";
import es from "@/i18n/es.json";
import { useInstallOffer } from "@/pages/discord/bot/test-settings";
import { renderWithClient } from "@/test/render";
import { TemplateStartCardBody } from "./template-start-card";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("@/api", async () => ({ ...await import("@/api/types"), api: { bot: vi.fn(), installUrl: vi.fn() } }));
vi.mock("@/pages/discord/bot/test-settings", () => ({ useInstallOffer: vi.fn() }));

const url = "https://discord.test/install";
const bot = { id: "b1", name: "mochi", app: null, updatedAt: "today" };
const card = templateStartCard({ id: "s1", bot: bot.id, slug: "welcome" }, bot.name);
const install = vi.mocked(api.installUrl);
const openOffer = vi.fn<ReturnType<typeof useInstallOffer>["open"]>();
const browserOpen = vi.fn();
const assign = vi.fn();
const installKey = [...keys.bot(bot.id), "install-url", bot.updatedAt];
let client: QueryClient;
let installed: Promise<unknown>;

function renderCard({ ready = true, busy = false, mobile = false } = {}) {
  vi.stubGlobal("matchMedia", () => ({ matches: mobile }));
  vi.mocked(useInstallOffer).mockReturnValue({ readyWithoutDialog: ready, checking: false, dialog: null, open: openOffer });
  client.setQueryData(keys.bot(bot.id), bot);
  return renderWithClient(createElement(I18nProvider, {
    children: createElement(TemplateStartCardBody, { card, actions: { busy } }),
  }), client);
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, retryOnMount: false } } });
  install.mockReset().mockResolvedValue(url);
  openOffer.mockReset().mockImplementation(({ go }) => { installed = go([]).catch(() => {}); });
  browserOpen.mockReset().mockReturnValue({});
  assign.mockClear();
  navigate.mockClear();
  window.history.replaceState(null, "", "?lang=en");
});
afterEach(() => vi.unstubAllGlobals());

it("shows one primary install button and a quiet chat hint while busy", () => {
  const view = renderCard({ busy: true });
  const buttons = view.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  expect(buttons[0].textContent).toBe("Add to Discord");
  expect(buttons[0].dataset.variant).toBe("blurple");
  expect(buttons[0].disabled).toBe(true);
  expect(view.querySelector("p.text-muted-foreground:last-child")?.textContent).toBe("Want to change anything? Just type in the chat below.");
});

it.each([false, true])("renders the prefetched install link with mobile=%s", async mobile => {
  const view = renderCard({ mobile });
  const link = await vi.waitFor(() => {
    const anchor = view.querySelector("a");
    expect(anchor?.getAttribute("href")).toBe(url);
    return anchor!;
  });
  expect(link.textContent).toBe("Add to Discord");
  expect(link.dataset.variant).toBe("blurple");
  expect(link.getAttribute("target")).toBe(mobile ? null : "_blank");
  expect(link.getAttribute("rel")).toBe(mobile ? null : "noopener noreferrer");
  expect(view.querySelector("button")).toBeNull();
  expect(install).toHaveBeenCalledExactlyOnceWith(bot.id);
});

it.each([
  { mobile: false, blocked: false },
  { mobile: false, blocked: true },
  { mobile: true, blocked: false },
])("opens the install URL before prefetch finishes (mobile=$mobile, popup blocked=$blocked)", async ({ mobile, blocked }) => {
  const view = renderCard({ mobile });
  // The user clicks in the same turn as the mount, before the prefetch promise resolves.
  // jsdom's Location methods are read-only. Replace the navigation boundary for this click.
  vi.stubGlobal("window", Object.create(window, { location: { value: { assign } }, open: { value: browserOpen } }));
  browserOpen.mockReturnValue(blocked ? null : {});
  view.querySelector("button")!.click();
  expect(openOffer).toHaveBeenCalledOnce();
  await installed;
  expect(install).toHaveBeenCalledWith(bot.id, undefined, undefined);
  if (mobile) expect(browserOpen).not.toHaveBeenCalled();
  else expect(browserOpen).toHaveBeenCalledExactlyOnceWith(url, "_blank", "noopener");
  if (mobile || blocked) expect(assign).toHaveBeenCalledExactlyOnceWith(url);
  else expect(assign).not.toHaveBeenCalled();
});

it.each([{ selected: [] }, { selected: ["welcome"] }])("applies the offer's selected settings ($selected) with a cached link", async ({ selected }) => {
  client.setQueryData(installKey, url);
  const selectedUrl = selected.length ? url + "?settings=welcome" : url;
  install.mockResolvedValue(selectedUrl);
  const view = renderCard({ ready: false });
  openOffer.mockImplementation(({ go }) => { installed = go(selected); });
  vi.stubGlobal("open", browserOpen);
  view.querySelector("button")!.click();
  expect(openOffer).toHaveBeenCalledOnce();
  await installed;
  expect(browserOpen).toHaveBeenCalledExactlyOnceWith(selectedUrl, "_blank", "noopener");
  if (selected.length) expect(install).toHaveBeenCalledExactlyOnceWith(bot.id, undefined, selected);
  else expect(install).not.toHaveBeenCalled();
});

it.each(["prefetch", "click"])("routes to the channel picker when the %s needs Discord setup", async path => {
  const error = new ApiError(409, path === "prefetch" ? "needs_redirect" : "needs_client_secret", "Pick a channel");
  if (path === "prefetch") {
    install.mockRejectedValue(error);
    await client.prefetchQuery({ queryKey: installKey, queryFn: () => api.installUrl(bot.id) });
  } else {
    install.mockResolvedValueOnce(url).mockRejectedValueOnce(error);
  }
  const view = renderCard({ ready: false });
  view.querySelector("button")!.click();
  if (path === "click") await installed;
  expect(navigate).toHaveBeenCalledExactlyOnceWith({
    to: "/bots/$botId", params: { botId: bot.id }, search: { pick: "1" },
  });
  expect(openOffer).toHaveBeenCalledTimes(path === "prefetch" ? 0 : 1);
});

it("renders the title, body and after line from the active Spanish catalog", async () => {
  window.history.replaceState(null, "", "?lang=es");
  const view = renderCard();
  const catalog: Record<string, string> = es;
  await vi.waitFor(() => expect([...view.querySelectorAll("p")].slice(0, 3).map(p => p.textContent)).toEqual([
    catalog[card.title], catalog[card.body], catalog[card.after!],
  ]));
});
