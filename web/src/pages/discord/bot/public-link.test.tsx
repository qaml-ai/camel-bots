import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PublicLinkSection } from "./public-link";

const state = vi.hoisted(() => ({ available: false, on: true, canTurnOn: true, url: "https://bots.example/b/demo", servers: 3 }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: state }), useQueryClient: () => ({}), useMutation: () => ({}),
  useInfiniteQuery: () => ({ data: { pages: [{ servers: [] }] } }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => {} }));
vi.mock("@/api", () => ({ api: {}, ApiError: class extends Error {} }));
vi.mock("@/api/queries", () => ({ errorText: () => "error", keys: { publicLink: (id: string) => ["bots", id, "public-link"] } }));
vi.mock("@/i18n", () => ({ useI18n: () => ({ locale: "en", t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])) }) }));
vi.mock("../chat/chat-store", () => ({ buildInChat: () => {} }));
vi.mock("./people", () => ({ ModalX: () => null }));
vi.mock("./problems", () => ({ small: "" }));
vi.mock("./invite-link", () => ({ LinkField: () => <a href={state.url}>Public link</a> }));
vi.mock("@/pages/bot/add/pickers", () => ({ GuildIcon: () => null }));

const render = () => renderToStaticMarkup(<PublicLinkSection bot={{ id: "mochi", name: "mochi" }} owner fallback={<p>Set up your own app</p>} />);

describe("a link turned off", () => {
  it("still lists the servers that kept the bot, beside the switch", () => {
    Object.assign(state, { available: true, on: false, canTurnOn: true, servers: 2 });
    const html = render();
    expect(html).toContain('role="switch"');
    expect(html).toContain("In 2 other servers");
    expect(html).not.toContain("Replace link");
    Object.assign(state, { servers: 0 });
    expect(render()).not.toContain("other servers");
    Object.assign(state, { available: false, on: true, servers: 3 });
  });
});

describe("public links unavailable", () => {
  it("shows the fallback and other-server removal entry, without link controls", () => {
    state.servers = 3;
    const html = render();
    expect(html).toContain("Set up your own app");
    expect(html).toContain("In 3 other servers");
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain(state.url);
    expect(html).not.toContain("Replace link");
  });
  it("has no other-server button when there are none", () => {
    state.servers = 0;
    const html = render();
    expect(html).toContain("Set up your own app");
    expect(html).not.toContain("other servers");
  });
});
