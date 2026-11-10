import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ConfigurableBot } from "@/api";
import { errorText, keys } from "@/api/queries";
import type { BotPageView } from "@/api/pages";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { PageView } from "@/pages/discord/bot/page/render";
import { usePageSource, usePageView } from "@/pages/discord/bot/page/use-page";
import { SettingsRows } from "@/pages/discord/bot/page/settings-rows";

/** A server manager always sees the live page in this server. Routes prune it for their current rights. */
export function ServerPages({ guild, bot, onStateChange }: { guild: string; bot: ConfigurableBot; onStateChange: (dirty: boolean) => void }) {
  const { t } = useI18n();
  const scope = useMemo(() => ({ guild, preview: false }), [guild]);
  const [chosen, setChosen] = useState<string | null>(null);
  const pages = useQuery({ queryKey: keys.pages(bot.id, guild, false), queryFn: () => api.botPages(bot.id, scope), retry: false });
  const selected = pages.data?.find(page => page.id === chosen)?.id ?? pages.data?.[0]?.id ?? null;
  const view = usePageView(bot.id, selected, scope, !!selected);
  if (pages.isError || view.isError) return <div role="alert">{t("Couldn't load this. Try again.")} <Button onClick={() => { void pages.refetch(); void view.refetch(); }}>{t("Retry")}</Button></div>;
  if (pages.data?.length === 0) return <p>{t("No server settings")}</p>;
  return <div className="grid gap-3">
    {pages.data && pages.data.length > 1 ? <label>{t("Page")}<select aria-label={t("Page")} value={selected ?? ""} onChange={event => setChosen(event.target.value)}>
      {pages.data.map(page => <option key={page.id} value={page.id}>{page.title}</option>)}
    </select></label> : null}
    {view.data ? <ServerSurface key={`${guild}:${selected}:${view.data.version}`} guild={guild} bot={bot} view={view.data} onStateChange={onStateChange} reload={() => void view.refetch()} /> : <p role="status">{t("Loading…")}</p>}
  </div>;
}

function ServerSurface({ guild, bot, view, reload, onStateChange }: { guild: string; bot: ConfigurableBot; view: BotPageView; reload: () => void; onStateChange: (dirty: boolean) => void }) {
  const scope = useMemo(() => ({ guild, preview: false }), [guild]);
  const renderSettings = useCallback((fields?: readonly string[]) => <ServerSettingsForm guild={guild} bot={bot.id} fields={fields} onStateChange={onStateChange} />, [guild, bot.id, onStateChange]);
  const host = usePageSource(bot.id, view, scope, { isOwner: bot.rights === "owner", renderSettings, reload });
  return <PageView host={host} />;
}

/** A Settings node uses the manager APIs, including for a bot owner in this server surface. The rows are the dashboard's own. */
function ServerSettingsForm({ guild, bot, fields, onStateChange }: { guild: string; bot: string; fields?: readonly string[]; onStateChange: (dirty: boolean) => void }) {
  const { t } = useI18n();
  const cacheKey = keys.serverSettings(guild, bot);
  const settings = useQuery({ queryKey: cacheKey, queryFn: () => api.serverBotSettings(guild, bot), retry: false, refetchOnWindowFocus: false });
  return <>
    {settings.isPending ? <p role="status">{t("Loading settings…")}</p> : null}
    {settings.error ? <div role="alert">{errorText(settings.error)} <Button variant="ghost" onClick={() => void settings.refetch()}>{t("Try again")}</Button></div> : null}
    {settings.data ? <SettingsRows bot={bot} preview={false}
      data={fields ? { ...settings.data, schema: Object.fromEntries(Object.entries(settings.data.schema).filter(([key]) => fields.includes(key))) } : settings.data}
      onStateChange={onStateChange} cacheKey={cacheKey} saveWith={patch => api.setServerBotSettings(guild, bot, patch)} /> : null}
  </>;
}
