import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Bot } from "@/api/types";
import { keys } from "@/api/queries";
import { ConfigRow, ConfigSettings } from "./config";
import { view } from "./page/settings-fixture";

vi.mock("@/api", async () => ({ ...await import("@/api/types"), api: {} }));
vi.mock("@/i18n", async original => {
  const actual = await original<typeof import("@/i18n")>();
  return { ...actual, useI18n: () => ({ locale: "en", t: actual.formatMessage, number: String }) };
});

const server = "123456789012345678";
const bot = { id: "b1", releasedVersion: 1, draftChanged: false } as Bot;
const defaults = view({}, { guild: null, guilds: [{ id: server, name: "Book Club" }] });

it.each([false, true])("starts on the linked server's values and uses defaults for a manual open (draft %s)", draft => {
  const client = new QueryClient();
  client.setQueryData(keys.config(bot.id, draft), defaults);
  client.setQueryData(keys.config(bot.id, draft, server), view({ greeting: "Welcome, readers" }, { guild: server }));
  const render = (initialServer?: string) => renderToStaticMarkup(<QueryClientProvider client={client}>
    <ConfigSettings bot={{ ...bot, releasedVersion: draft ? null : 1 }} startOnDraft={draft} initialServer={initialServer} onFocusLost={() => {}} />
  </QueryClientProvider>);
  const linked = render(server);
  expect(linked).toContain("Book Club");
  expect(linked).toContain("Welcome, readers");
  const manual = render();
  // Test values say so (a bot never published edits only its test settings).
  expect(manual).toContain(draft ? "Test defaults" : "Bot defaults");
  expect(manual).not.toContain("Welcome, readers");
});

it("keeps the row addressable while loading, when empty, and when it can open", () => {
  const client = new QueryClient();
  const render = () => renderToStaticMarkup(<QueryClientProvider client={client}><ConfigRow bot={bot} /></QueryClientProvider>);
  expect(render()).toContain('id="config"');
  client.setQueryData(keys.config(bot.id, false), { ...defaults, schema: {} });
  const empty = render();
  expect(empty).toContain('id="config"');
  expect(empty).not.toContain('aria-haspopup="dialog"');
  client.setQueryData(keys.config(bot.id, false), defaults);
  expect(render()).toContain('aria-haspopup="dialog"');
});
