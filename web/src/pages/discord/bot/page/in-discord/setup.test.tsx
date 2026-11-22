import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { AppGuild, Bot } from "@/api/types";
import { keys } from "@/api/queries";
import { stepStatuses, type OwnApp, type Step } from "./logic";
import { SetupWindow } from "./setup";

vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
vi.mock("@/i18n", async importOriginal => {
  const i18n = await importOriginal<typeof import("@/i18n")>();
  return { ...i18n, useI18n: () => ({ t: i18n.formatMessage, number: String }) };
});
// Render the sheet inline on the server. Radix normally portals it after mount.
vi.mock("@/components/ui/dialog", () => {
  const children = ({ children }: { children: ReactNode }) => <>{children}</>;
  return { Dialog: children, DialogContent: children, DialogClose: children, DialogTitle: children, DialogDescription: children };
});

function render(step: Step, activity: NonNullable<OwnApp["activity"]>, options: { replace?: boolean; guilds?: AppGuild[] } = {}) {
  const app: OwnApp = { id: "1300000000000000099", name: "Juniper", avatarUrl: null, status: "ready", activity };
  const bot = { id: "bot_juniper", name: "juniper", avatarEmoji: "🌿", bindings: [], app } as unknown as Bot;
  const client = new QueryClient();
  client.setQueryData(keys.bot(bot.id), bot);
  client.setQueryData(keys.appGuilds(app.id), options.guilds ?? []);
  return renderToStaticMarkup(<QueryClientProvider client={client}>
    <SetupWindow bot={bot} app={app} rows={[{ id: "index", title: "Tickets", access: "guildAdmin" }]} initial={{ step, replace: options.replace }}
      lastChecks={{ 2: 0, 3: 0 }} statuses={stepStatuses(activity, true)} onClose={() => {}} onMark={() => {}} />
  </QueryClientProvider>).replaceAll("&#x27;", "'");
}

const activity = { on: true, clientSecret: true, redirect: "other", seen: true } as const;
it("an owner reviewing a completed step sees its actual redirect and stored secret", () => {
  const html = render(3, activity);
  expect(html).toContain("So people can open juniper's dashboard without leaving Discord.");
  expect(html).toContain("Juniper has a different redirect.");
  expect(html).toContain("camelBots already has Juniper's Client Secret.");
  expect(html).toContain("Replace it");
  expect(html).toContain("General Information");
  expect(html).not.toContain("Art Assets");
  expect(html).not.toContain('type="password"');
  expect(html).not.toContain("It works");
  const replace = render(3, { ...activity, redirect: "ours" }, { replace: true });
  expect(replace).toContain("Discord has the redirect.");
  expect(replace).toContain('type="password"');
});
it("only claims all servers are large when their counts establish that", () => {
  const guild = { id: "123", name: "Test server" };
  for (const guilds of [[], [guild], [guild, { ...guild, id: "456", memberCount: 340 }]]) {
    const html = render(4, activity, { guilds });
    expect(html).not.toContain("All of Juniper's servers");
    expect(html).toContain('href="https://discord.com/app"');
  }
  expect(render(4, activity, { guilds: [{ ...guild, memberCount: 25 }] })).toContain("All of Juniper's servers");
  expect(render(4, activity, { guilds: [{ ...guild, memberCount: 24 }] })).toContain('href="https://discord.com/channels/123"');
});
