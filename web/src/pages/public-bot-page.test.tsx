import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PublicBotPage } from "./public-bot-page";

vi.mock("@/api", () => ({ api: {}, ApiError: class extends Error {} }));
vi.mock("@/api/queries", () => ({ errorText: () => "error" }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { code: "demo", addUrl: "/b/demo/add?t=sealed-page", bot: {
    name: "mochi", avatarEmoji: null, avatarColor: null, picture: null, about: null, commands: [], asks: ["recordVoice"],
  } } }),
  useMutation: () => ({}),
}));
vi.mock("@/i18n", () => ({ useI18n: () => ({ locale: "en", t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])) }) }));
vi.mock("@/pages/discord/bot/people", () => ({ ModalX: () => null }));

it("reviews the abilities and uses the page-issued Add URL", () => {
  const html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toContain("Record voice");
  expect(html).toContain('href="/b/demo/add?t=sealed-page"');
  expect(html).not.toContain('href="/b/demo/add"');
});
