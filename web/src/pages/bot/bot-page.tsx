import { useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { ApiError, type Me } from "@/api";
import { useBot } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AddToDiscord, type Returned } from "./add/add-to-discord";
import { BuilderView, type MobileView } from "./builder/builder-view";
import { pageUi } from "@/lib/ui-flag";
import { useWide } from "@/lib/use-wide";
import { CodeDialog } from "./code-dialog";
import { Dashboard } from "./dashboard/dashboard";
import { SettingsDialog } from "./settings-dialog";
import { type Panel, type Tab, TopBar } from "./top-bar";
import { VersionsDialog } from "./versions-dialog";

export function BotPage({ me, botId }: { me: Me; botId: string }) {
  const bot = useBot(botId);
  const search = useSearch({ from: "/bots/$botId" });
  const navigate = useNavigate({ from: "/bots/$botId" });
  // Back from Discord's install page: "Add to Discord" opens again, on that server or with what went wrong.
  const returned: Returned = search.installError ? { error: search.installError } : search.installed && search.guildId ? { guildId: search.guildId } : null;
  const [adding, setAdding] = useState(!!returned);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [pane, setPane] = useState<"chat" | "try">("chat");
  const wide = useWide();

  if (bot.isError) {
    const missing = bot.error instanceof ApiError && bot.error.status === 404;
    return (
      <div className="grid min-h-dvh place-items-center p-6 text-center">
        <div>
          <h1 className="text-lg font-semibold">{missing ? "This bot isn't here anymore" : "We couldn't load this bot"}</h1>
          <Button className="mt-4" variant="outline" onClick={() => (missing ? navigate({ to: "/" }) : bot.refetch())}>{missing ? "Your bots" : "Try again"}</Button>
        </div>
      </div>
    );
  }
  if (!bot.data) {
    return (
      <div className="flex h-dvh flex-col">
        <div className="flex h-14 items-center gap-3 border-b px-4">
          <Skeleton className="size-8 rounded-lg" />
          <Skeleton className="h-5 w-32" />
        </div>
        <div className="grid flex-1 gap-4 p-4 md:grid-cols-2">
          <Skeleton className="h-full rounded-2xl" />
          <Skeleton className="hidden h-full rounded-2xl md:block" />
        </div>
      </div>
    );
  }

  const live = bot.data.bindings.length > 0 && bot.data.releasedVersion !== null;
  const tab: Tab = live ? (search.tab ?? "build") : "build";
  // In the Discord-style UI the bot's page is its dashboard, and this one is only its builder, at ?tab=build.
  const discord = pageUi() === "discord";
  const setTab = (next: Tab) =>
    navigate({ search: (prev) => ({ ...prev, tab: next === "build" ? (discord ? "build" : undefined) : discord ? undefined : next }), replace: true });
  // On a phone, Dashboard is the third segment beside Chat and Try it.
  const view: MobileView = tab === "dashboard" ? "dashboard" : pane;
  const setView = (next: MobileView) => {
    if (next !== "dashboard") setPane(next);
    setTab(next === "dashboard" ? "dashboard" : "build");
  };
  const dashboard = <Dashboard bot={bot.data} onAdd={() => setAdding(true)} />;

  return (
    <div className="flex h-dvh flex-col">
      <TopBar bot={bot.data} tab={tab} onTab={setTab} onAdd={() => setAdding(true)} onPanel={setPanel} />
      {tab === "dashboard" && wide ? dashboard : <BuilderView bot={bot.data} me={me} view={view} onView={setView} dashboard={live ? dashboard : undefined} />}
      <AddToDiscord
        bot={bot.data}
        open={adding}
        returned={returned}
        onOpenChange={(open) => {
          setAdding(open);
          if (!open && (search.installed || search.installError)) void navigate({ search: (prev) => ({ ...prev, installed: undefined, guildId: undefined, installError: undefined }), replace: true });
        }}
        onDashboard={() => {
          setAdding(false);
          void navigate({ search: { tab: "dashboard" }, replace: true });
        }}
      />
      <CodeDialog bot={bot.data} open={panel === "code"} onOpenChange={(open) => setPanel(open ? "code" : null)} />
      <VersionsDialog bot={bot.data} open={panel === "versions"} onOpenChange={(open) => setPanel(open ? "versions" : null)} />
      <SettingsDialog bot={bot.data} open={panel === "settings"} onOpenChange={(open) => setPanel(open ? "settings" : null)} />
    </div>
  );
}
