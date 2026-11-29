import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CARDS, type CardProps } from "./cards";
import { keys } from "@/api/queries";
import { botSchema, type BuilderChat } from "@/api";

vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));

vi.mock("@/i18n", async original => {
  const actual = await original<typeof import("@/i18n")>();
  return { ...actual, useI18n: () => ({ t: actual.translate, locale: "en" }) };
});
vi.mock("@tanstack/react-router", async original => ({ ...await original<typeof import("@tanstack/react-router")>(), useNavigate: () => () => {} }));

const effects = vi.hoisted(() => [] as Array<() => void>);
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: () => void) => { effects.push(effect); },
}));
vi.mock("./chat-store", async original => ({
  ...await original<typeof import("./chat-store")>(), focusComposer: () => {},
}));

const mochi = botSchema.parse({
  id: "b1", name: "mochi", avatarEmoji: "🎲", bindings: [], description: "", status: "live",
  releasedVersion: 1, draftChanged: false, updatedAt: "2026-11-23T00:00:00Z", lastActivityAt: null,
});

const cases = [
  ["invite_editor", "invite an editor", "Create link"],
  ["turn_off_public_link", "turn off its public link", "Turn off"],
  ["delete_bot", "delete it", "Delete mochi"],
  ["set_made_with", "change its Made with camelAI line", "Take it off"],
  ["remove_app", "remove its Discord app", "Remove it"],
] as const;

it.each(cases)("%s is declined once for an editor and stays pending for its owner", (tool, action, confirm) => {
  for (const prefix of ["", "bot__"]) {
    for (const role of ["owner", "collaborator"] as const) {
      const name = prefix + tool;
      const app = { id: "710000000000000021", name: "Mochi", status: "ready" as const, avatarUrl: null };
      const args = tool === "remove_app" ? { app: app.id } : { bot: mochi.id };
      const input = { id: "input", agent: "agent", requestId: "request", toolCallId: "call", kind: "approval" as const,
        state: "pending" as const, message: "Allow?", detail: { tool: name, arguments: args },
        createdAt: 0, expiresAt: 60_000, responders: {}, answering: false };
      const part: CardProps["part"] = { id: "call", name, args: input.detail.arguments, type: "tool", state: "input_required", input };
      const bot = { ...mochi, app: tool === "remove_app" ? app : null, sharing: { role, owner: "ana", ownerName: "Ana" } };
      const answer = vi.fn();
      const chat = { answer, getSnapshot: () => ({ inputs: [input] }) } as unknown as BuilderChat;
      const Approval = CARDS.approval;
      effects.length = 0;
      const client = new QueryClient();
      client.setQueryData(keys.secrets(bot.id), { secrets: [{ name: "WEATHER_KEY", hosts: null }] });
      const html = renderToStaticMarkup(<QueryClientProvider client={client}>
        <Approval part={part} bots={[bot]} chat={chat} onMention={() => {}} />
      </QueryClientProvider>);
      if (role === "owner") {
        expect(html).toContain(`>${confirm}</button>`);
        if (tool === "invite_editor") {
          expect(html).toContain("WEATHER_KEY stops working once an editor joins.");
          expect(html).toContain('href="/bots/b1?tab=settings&amp;open=secrets"');
        }
        if (tool === "turn_off_public_link") expect(html).not.toContain("<svg");
      } else expect(html).toBe("");
      // The first render already withheld the buttons. Re-running effects must still send one decline.
      for (const effect of effects) { effect(); effect(); }
      if (role === "owner") expect(answer).not.toHaveBeenCalled();
      else {
        expect(answer).toHaveBeenCalledTimes(1);
        expect(answer).toHaveBeenCalledWith(input, { action: "decline", content: { reason: `Only the bot's owner can ${action}. Ask its owner.` } });
      }
    }
  }
});

// Editors may remove the secrets they set (camel-builder checks who set it before asking, the server again when it runs),
// so the card stays pending for an editor as it does for the owner.
it("remove_bot_secret stays pending for its owner and for an editor", () => {
  for (const role of ["owner", "collaborator"] as const) {
    const input = { id: "input", agent: "agent", requestId: "request", toolCallId: "call", kind: "approval" as const,
      state: "pending" as const, message: "Allow?", detail: { tool: "remove_bot_secret", arguments: { bot: mochi.id, name: "WEATHER_KEY" } },
      createdAt: 0, expiresAt: 60_000, responders: {}, answering: false };
    const part: CardProps["part"] = { id: "call", name: "remove_bot_secret", args: input.detail.arguments, type: "tool", state: "input_required", input };
    const bot = { ...mochi, app: null, sharing: { role, owner: "ana", ownerName: "Ana" } };
    const answer = vi.fn();
    const chat = { answer, getSnapshot: () => ({ inputs: [input] }) } as unknown as BuilderChat;
    const Approval = CARDS.approval;
    effects.length = 0;
    const client = new QueryClient();
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
      <Approval part={part} bots={[bot]} chat={chat} onMention={() => {}} />
    </QueryClientProvider>);
    expect(html).toContain(">Remove it</button>");
    expect(html).toContain("<svg");
    for (const effect of effects) { effect(); effect(); }
    expect(answer).not.toHaveBeenCalled();
  }
});

it.each(["applied", "failed", "blocked", "skipped"])("shows the result of a completed template call (%s)", status => {
  const data = { bot: { id: "b1", name: "mochi" }, status, whatHappened: "The bot kept its old code." };
  const part: CardProps["part"] = { id: "call", name: "bot__update_templates", args: { bot: "b1" },
    type: "tool", state: "done", result: { data, text: JSON.stringify(data), content: [] } };
  const Approval = CARDS.approval;
  const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
    <Approval part={part} bots={[]} chat={{} as BuilderChat} onMention={() => {}} />
  </QueryClientProvider>);
  if (status === "applied") expect(html).toContain("You updated mochi");
  else {
    expect(html).toContain("Didn&#x27;t update. The bot kept its old code.");
    expect(html).not.toContain("You updated mochi");
  }
});

it.each([true, false])("shows the completed invite's copy field or its Editors fallback (link present: %s)", hasLink => {
  const bot = mochi;
  const data = { bot: { id: bot.id, name: bot.name }, username: "leo", card: "approved-card", link: "shown on the card" };
  const part: CardProps["part"] = { id: "call", name: "bot__invite_editor", args: { bot: bot.id },
    type: "tool", state: "done", result: { data, text: JSON.stringify(data), content: [] } };
  const Approval = CARDS.approval;
  const client = new QueryClient();
  if (hasLink) client.setQueryData(["editorInviteCard", bot.id, "approved-card"], { username: "leo", url: "https://example.test/join/test-invite" });
  const html = renderToStaticMarkup(<QueryClientProvider client={client}>
    <Approval part={part} bots={[bot]} chat={{} as BuilderChat} onMention={() => {}} />
  </QueryClientProvider>);
  if (hasLink) {
    expect(html).toContain('value="example.test/join/test-invite"');
    expect(html).toContain("lucide-lock");
    expect(html).toContain(">Copy</button>");
    expect(html).not.toMatch(/autofocus/i);
    expect(html).toContain(">Send it to @leo.</p>");
  } else {
    expect(html).toContain('href="/bots/b1?tab=editors"');
    expect(html).toContain("mochi&#x27;s Editors");
    expect(html).not.toContain(">Copy</button>");
  }
});
