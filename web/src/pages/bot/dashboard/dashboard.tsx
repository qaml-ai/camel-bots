import type { Bot } from "@/api";
import { useAppsAvailable, useEvents } from "@/api/queries";
import { BotAvatar } from "@/components/bot-avatar";
import { StatusPill } from "@/components/status-pill";
import { useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ago } from "@/lib/time";
import { AlertTriangle } from "lucide-react";
import { IdentityPanel } from "../identity/identity-panel";
import { SettingsPanel } from "../settings-panel";
import { VersionsList } from "../versions-list";
import { ActivityFeed } from "./activity-feed";
import { BindingsPanel } from "./bindings-panel";
import { LogsPanel } from "./logs-panel";
import { useLive } from "./use-live";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border bg-card px-4 py-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}

export function Dashboard({ bot, onAdd }: { bot: Bot; onAdd: () => void }) {
  useLive(bot.id);
  const events = useEvents(bot.id).data?.items ?? [];
  const day = events.filter((event) => event.at > Date.now() - 86_400_000);
  const errors = day.filter((event) => !event.ok).length;
  const [section, setSection] = useState("activity");
  const ownApps = useAppsAvailable() || !!bot.app;
  const median = day.length ? [...day].sort((a, b) => a.wallMs - b.wallMs)[Math.floor(day.length / 2)].wallMs : null;

  return (
    <main className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
        <div className="flex flex-wrap items-center gap-4">
          <BotAvatar emoji={bot.avatarEmoji} imageUrl={bot.app?.avatarUrl} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 className="text-2xl font-semibold tracking-tight">{bot.name}</h2>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
              <StatusPill bot={bot} />
              {bot.releasedVersion ? <span>Version {bot.releasedVersion}</span> : null}
              {bot.lastActivityAt ? <span>· Last used {ago(bot.lastActivityAt)}</span> : null}
            </div>
          </div>
        </div>
        {bot.app && bot.app.status !== "ready" ? (
          <button type="button" onClick={() => setSection("identity")} className="mt-6 flex w-full items-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-left text-sm">
            <AlertTriangle className="size-4 shrink-0 text-destructive" />
            <span className="flex-1"><strong>{bot.name} is offline.</strong> Discord stopped accepting {bot.app.name}'s token.</span>
            <span className="font-medium text-brand">Fix it</span>
          </button>
        ) : null}
        <div className="mt-6 grid grid-cols-3 gap-3">
          <Stat label="Last 24 hours" value={`${day.length} ${day.length === 1 ? "use" : "uses"}`} />
          <Stat label="Errors" value={String(errors)} />
          <Stat label="Typical reply" value={median === null ? "—" : `${median} ms`} />
        </div>
        <Tabs value={section} onValueChange={setSection} className="mt-8">
          <TabsList className="w-full justify-start overflow-x-auto sm:w-auto">
            <TabsTrigger value="activity">Activity</TabsTrigger>
            <TabsTrigger value="logs">Logs</TabsTrigger>
            <TabsTrigger value="versions">Versions</TabsTrigger>
            <TabsTrigger value="channels">Channels</TabsTrigger>
            {ownApps ? <TabsTrigger value="identity">Discord app</TabsTrigger> : null}
            <TabsTrigger value="settings">Settings</TabsTrigger>
          </TabsList>
          <TabsContent value="activity" className="mt-4"><ActivityFeed bot={bot} /></TabsContent>
          <TabsContent value="logs" className="mt-4"><LogsPanel bot={bot} /></TabsContent>
          <TabsContent value="versions" className="mt-4"><VersionsList bot={bot} /></TabsContent>
          <TabsContent value="channels" className="mt-4"><BindingsPanel bot={bot} onAdd={onAdd} /></TabsContent>
          {ownApps ? <TabsContent value="identity" className="mt-4"><IdentityPanel bot={bot} /></TabsContent> : null}
          <TabsContent value="settings" className="mt-4"><div className="rounded-xl border bg-card px-5"><SettingsPanel bot={bot} /></div></TabsContent>
        </Tabs>
      </div>
    </main>
  );
}
