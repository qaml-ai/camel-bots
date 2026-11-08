import { ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type Guild, type ConfigurableBot } from "@/api";
import { errorText, keys, useGuilds } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { ConfigForm } from "@/pages/discord/bot/config";
import { useI18n } from "@/i18n";
import { Label } from "./sections";

const rowClass = "flex w-full items-center gap-3 rounded-md px-2 py-2 text-left text-sm hover:bg-dc-hover disabled:opacity-60";

/**
 * Server settings: the servers the person manages, the bots in one of them, and one bot's settings for that server
 * (docs/design/bot-config.md, "Who can see and edit"). A server's owner, Administrator or Manage Server member changes
 * that server's settings of any bot there; a bot's owner, its own bots'. Nothing else of a bot shows here.
 */
export function ServersSection() {
  const [guild, setGuild] = useState<Pick<Guild, "id" | "name"> | null>(null);
  const [bot, setBot] = useState<ConfigurableBot | null>(null);
  if (guild && bot) return <BotServerSettings guild={guild} bot={bot} onBack={() => setBot(null)} />;
  if (guild) return <ServerBotList guild={guild} onBack={() => setGuild(null)} onOpen={setBot} />;
  return <ServerList onOpen={setGuild} />;
}

function ServerList({ onOpen }: { onOpen: (guild: Guild) => void }) {
  const { t } = useI18n();
  const guilds = useGuilds();
  return (
    <section aria-label={t("Server settings")} className="grid gap-2">
      <Label>{t("Servers you manage")}</Label>
      <p className="text-sm text-muted-foreground">{t("Change how bots behave in a server where you have Manage Server or Administrator.")}</p>
      {guilds.isPending ? <p role="status">{t("Loading servers…")}</p> : null}
      {guilds.error ? <div role="alert">{errorText(guilds.error)} <Button variant="ghost" onClick={() => void guilds.refetch()}>{t("Try again")}</Button></div> : null}
      {guilds.data && !guilds.data.length ? <p className="text-sm text-muted-foreground">{t("You don't manage any servers.")}</p> : null}
      <ul className="grid gap-1">
        {guilds.data?.map((guild) => (
          <li key={guild.id}>
            <button type="button" className={rowClass} onClick={() => onOpen(guild)}>
              <span className="min-w-0 flex-1 truncate">{guild.name}</span>
              <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ServerBotList({ guild, onBack, onOpen }: { guild: Pick<Guild, "id" | "name">; onBack: () => void; onOpen: (bot: ConfigurableBot) => void }) {
  const { t } = useI18n();
  const bots = useQuery({ queryKey: keys.serverBots(guild.id), queryFn: () => api.serverBots(guild.id), retry: false, refetchOnWindowFocus: false });
  return (
    <section aria-label={t("Bots in {server}", { server: guild.name })} className="grid gap-2">
      <Button variant="ghost" className="justify-self-start" onClick={onBack}><ChevronLeft className="size-4" aria-hidden />{t("Servers")}</Button>
      <Label>{t("Bots in {server}", { server: guild.name })}</Label>
      {bots.isPending ? <p role="status">{t("Loading bots…")}</p> : null}
      {bots.error ? <div role="alert">{errorText(bots.error)} <Button variant="ghost" onClick={() => void bots.refetch()}>{t("Try again")}</Button></div> : null}
      {bots.data && !bots.data.bots.length ? <p className="text-sm text-muted-foreground">{t("No bots you can configure are in this server.")}</p> : null}
      <ul className="grid gap-1">
        {bots.data?.bots.map((bot) => (
          <li key={bot.id}>
            <button type="button" className={rowClass} disabled={!bot.hasServerSettings} onClick={() => onOpen(bot)}>
              <span aria-hidden>{bot.avatarEmoji}</span>
              <span className="min-w-0 flex-1 truncate">{bot.name}</span>
              <span className="text-xs text-muted-foreground">{bot.hasServerSettings ? bot.rights === "owner" ? t("Your bot") : "" : t("No server settings")}</span>
              {bot.hasServerSettings ? <ChevronRight className="size-4 text-muted-foreground" aria-hidden /> : null}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function BotServerSettings({ guild, bot, onBack }: { guild: Pick<Guild, "id" | "name">; bot: ConfigurableBot; onBack: () => void }) {
  const { t } = useI18n();
  const cacheKey = keys.serverSettings(guild.id, bot.id);
  const settings = useQuery({ queryKey: cacheKey, queryFn: () => api.serverBotSettings(guild.id, bot.id), retry: false, refetchOnWindowFocus: false });
  const [dirty, setDirty] = useState(false);
  const report = useCallback((changed: boolean) => setDirty(changed), []);
  return (
    <section aria-label={t("{bot} in {server}", { bot: bot.name, server: guild.name })} className="grid gap-3">
      <Button variant="ghost" className="justify-self-start" onClick={() => { if (!dirty || window.confirm(t("Discard unsaved settings?"))) onBack(); }}>
        <ChevronLeft className="size-4" aria-hidden />{t("Bots in {server}", { server: guild.name })}
      </Button>
      <Label>{t("{bot} in {server}", { bot: bot.name, server: guild.name })}</Label>
      <p className="text-xs text-muted-foreground">{t("These settings affect only this server. Other servers and DMs keep using the bot's defaults.")}</p>
      {settings.isPending ? <p role="status">{t("Loading settings…")}</p> : null}
      {settings.error ? <div role="alert">{errorText(settings.error)} <Button variant="ghost" onClick={() => void settings.refetch()}>{t("Try again")}</Button></div> : null}
      {settings.data ? (
        <ConfigForm bot={bot.id} preview={false} data={settings.data} onStateChange={report} cacheKey={cacheKey}
          saveWith={(patch) => api.setServerBotSettings(guild.id, bot.id, patch)} />
      ) : null}
    </section>
  );
}
