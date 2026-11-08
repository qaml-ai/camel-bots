import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type Bot } from "@/api";
import { keys } from "@/api/queries";
import type { PageScope } from "@/api/pages";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";
import { ConfigForm } from "../config";
import { PageView } from "./render";
import { usePageSource, usePageView } from "./use-page";
import type { BotConfigView } from "@shared/bot-config";

const fieldClass = "rounded-md border border-input bg-dc-field px-2.5 py-1.5 text-sm text-dc-strong";

/** The servers a bot answers in, once each. */
export function serversOf(bot: Pick<Bot, "bindings">): Array<{ id: string; name: string }> {
  const seen = new Map<string, string>();
  for (const binding of bot.bindings) if (!seen.has(binding.guildId)) seen.set(binding.guildId, binding.guildName);
  return [...seen].map(([id, name]) => ({ id, name }));
}

/**
 * The owner's Page tab (docs/design/pages.md §4): the bot's page as a server's manager sees it, for a server of the
 * owner's pick, live or as the draft on the test server.
 */
export function PageTab({ bot, onOpenActivity }: { bot: Bot; onOpenActivity?: () => void }) {
  const { t } = useI18n();
  const servers = useMemo(() => serversOf(bot), [bot]);
  // A bot that was never released has no live page: it opens on the preview.
  const [preview, setPreview] = useState(bot.releasedVersion === null);
  const [pick, setPick] = useState<string | null>(null);
  const [page, setPage] = useState<string | null>(null);
  const testServer = useQuery({ queryKey: keys.previewServer(bot.id), queryFn: () => api.previewServer(bot.id), enabled: preview, refetchOnWindowFocus: false });
  const live = servers.find(server => server.id === pick) ?? servers[0] ?? null;
  const guild = preview ? (testServer.data ? testServer.data.copying?.guild ?? "preview" : null) : live?.id ?? null;
  const scope: PageScope | null = guild === null ? null : { guild, preview };
  const pages = useQuery({
    queryKey: keys.pages(bot.id, guild, preview), queryFn: () => api.botPages(bot.id, scope!), enabled: scope !== null, refetchOnWindowFocus: false, retry: false,
  });
  const shown = pages.data?.find(candidate => candidate.id === page)?.id ?? pages.data?.[0]?.id ?? null;
  const view = usePageView(bot.id, shown, scope ?? { guild: null, preview }, scope !== null && !!pages.data);
  const toggle = (next: boolean) => { setPreview(next); setPage(null); };
  return <section aria-label={t("Page")} className="grid gap-4">
    <div className="flex flex-wrap items-end gap-3">
      <div role="group" aria-label={t("Show")} className="inline-flex rounded-md border p-0.5">
        {([[false, t("Live")], [true, t("Preview")]] as const).map(([value, label]) => (
          <Button key={label} type="button" size="sm" variant={preview === value ? "grey" : "ghost"} aria-pressed={preview === value}
            disabled={!value && bot.releasedVersion === null} onClick={() => toggle(value)}>{label}</Button>
        ))}
      </div>
      <label className="grid gap-1 text-xs text-muted-foreground">{t("Server")}
        {preview
          ? <select aria-label={t("Server")} className={fieldClass} disabled><option>{testServer.data?.copying?.name ?? t("Test server")}</option></select>
          : <select aria-label={t("Server")} className={fieldClass} value={live?.id ?? ""} disabled={!servers.length} onChange={event => { setPick(event.target.value); setPage(null); }}>
            {servers.map(server => <option key={server.id} value={server.id}>{server.name}</option>)}
          </select>}
      </label>
      {pages.data && pages.data.length > 1 ? <label className="grid gap-1 text-xs text-muted-foreground">{t("Page")}
        <select aria-label={t("Page")} className={fieldClass} value={shown ?? ""} onChange={event => setPage(event.target.value)}>
          {pages.data.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title}</option>)}
        </select>
      </label> : null}
    </div>
    {scope === null
      ? <p className="text-sm text-muted-foreground">{preview ? <span aria-busy="true">{t("Loading…")}</span> : t("Add this bot to a server to see its page there.")}</p>
      : pages.isError || view.isError ? <LoadError onRetry={() => { void pages.refetch(); void view.refetch(); }} />
      : !view.data ? <div aria-busy="true" className="grid gap-3"><span className="sr-only">{t("Loading…")}</span><Skeleton className="h-8 w-48" /><Skeleton className="h-24 w-full" /><Skeleton className="h-40 w-full" /></div>
      : <Surface key={`${guild}:${preview}:${shown}:${view.data.version}`} bot={bot} scope={scope} view={view.data} onOpenActivity={onOpenActivity} reload={() => void view.refetch()} />}
  </section>;
}

function LoadError({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return <div role="alert" className="grid justify-items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
    <p>{t("Couldn't load this. Try again")}</p>
    <Button type="button" size="sm" variant="grey" onClick={onRetry}>{t("Retry")}</Button>
  </div>;
}

function Surface({ bot, scope, view, onOpenActivity, reload }: {
  bot: Bot; scope: PageScope; view: NonNullable<ReturnType<typeof usePageView>["data"]>; onOpenActivity?: () => void; reload: () => void;
}) {
  const { t } = useI18n();
  const [missing, setMissing] = useState<readonly string[]>([]);
  const reportMissing = useCallback((path: string) => setMissing(old => (old.includes(path) ? old : [...old, path])), []);
  const renderSettings = useCallback((fields?: readonly string[]) => <PageSettings bot={bot} scope={scope} fields={fields} />, [bot, scope]);
  const host = usePageSource(bot.id, view, scope, { isOwner: true, renderSettings, reload, openActivity: onOpenActivity, reportMissing });
  const notes = [...(view.warnings ?? []), ...missing.map(path => t("Shows — because {path} isn't in the data", { path }))];
  return <div className="grid gap-4">
    <PageView host={host} />
    {scope.preview && notes.length ? <aside aria-label={t("Notes for the builder")} className={cn("grid gap-1 rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs text-muted-foreground")}>
      <p className="font-medium text-foreground">{t("Notes for the builder")}</p>
      <ul className="list-disc pl-4">{notes.map(note => <li key={note} className="break-words">{note}</li>)}</ul>
    </aside> : null}
  </div>;
}

/** `<Settings/>`: the shipped settings form for the page's server and build, narrowed to `fields` when it has them. */
function PageSettings({ bot, scope, fields }: { bot: Bot; scope: PageScope; fields?: readonly string[] }) {
  const { t } = useI18n();
  const query = useQuery({ queryKey: keys.config(bot.id, scope.preview, scope.guild), queryFn: () => api.botConfig(bot.id, scope.preview, scope.guild), refetchOnWindowFocus: false });
  const noop = useCallback(() => {}, []);
  if (query.isError) return <LoadError onRetry={() => void query.refetch()} />;
  if (!query.data) return <div aria-busy="true"><span className="sr-only">{t("Loading…")}</span><Skeleton className="h-24 w-full" /></div>;
  const data: BotConfigView = fields ? { ...query.data, schema: Object.fromEntries(Object.entries(query.data.schema).filter(([key]) => fields.includes(key))) } : query.data;
  return <div className="rounded-lg border bg-card p-4"><ConfigForm key={`${scope.preview}:${scope.guild}`} bot={bot.id} preview={scope.preview} data={data} onStateChange={noop} /></div>;
}
