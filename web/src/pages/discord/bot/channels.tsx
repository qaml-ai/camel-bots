import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExternalLink, Loader2, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { chatsInDms } from "@shared/no-server";
import { api, type Binding, type Bot } from "@/api";
import { errorText, keys, storeBot, useApp, useCheck, useGuildIcons, useVersions } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { ALL_CHANNELS, bindingKey, otherServers, ownBindings, placeText } from "@/lib/binding";
import { howToUse } from "@/lib/bot-settings";
import { whole } from "@/lib/usage";
import { GuildIcon } from "../../bot/add/pickers";
import { small } from "./problems";

import {T, useI18n} from "@/i18n";

/** After a row goes, the rows below move up: clicks on × wait this long, so one meant for it can't take the next. */
const SETTLE_MS = 500;
const ADD = "add";

/** Its first command as people use it now: the live version's, else the draft's. */
export function useFirstCommand(bot: Bot): string | null {
  const versions = useVersions(bot.id);
  const check = useCheck(bot.id);
  const live = versions.data?.find((version) => version.released);
  return live?.manifest.commands[0] ?? check.data?.manifest?.commands?.[0]?.name ?? null;
}

/**
 * Where it is: its channels (open one in Discord, or take it out of one), Add to a channel, and how people use it there.
 * The servers other people added it to with its public link are not rows (its owner can't open or leave a channel
 * there from here): one line under the rows counts them, with a link to Share, which lists them.
 */
export function ChannelsPanel({ bot, onAdd }: { bot: Bot; onAdd: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const own = ownBindings(bot.bindings);
  const others = otherServers(bot.bindings);
  // Each server's picture: a placeholder while the list of servers comes, then the picture, else (not in it, or the list
  // didn't come) its initials. isLoading, not isPending: off (no channels), the query is pending but never comes.
  const guilds = useGuildIcons(own.length > 0);
  // A channel being taken out keeps its row, marked, until the server says (so a second click can't land on the next).
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const pending = useRef(new Set<string>());
  const settled = useRef(0);
  const list = useRef<HTMLUListElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  // Where the focus goes once a row has gone (when it was in that row, or fell to the page): the next row's ×, else
  // the one before, else Add to a channel.
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    const next = focusNext.current;
    if (!next) return;
    focusNext.current = null;
    (next === ADD ? add.current : list.current?.querySelector<HTMLElement>(`[data-remove="${next}"]`))?.focus();
  });
  const remove = async (binding: Binding) => {
    const key = bindingKey(binding);
    if (pending.current.has(key) || Date.now() < settled.current) return;
    pending.current.add(key);
    setRemoving(new Set(pending.current));
    await client.cancelQueries({ queryKey: keys.bot(bot.id), exact: true });
    try {
      // Every channel: it leaves the server (it can't leave one channel alone).
      await api.unbind(bot.id, binding.guildId, binding.channelId ?? ALL_CHANNELS);
      const now = client.getQueryData<Bot>(keys.bot(bot.id)) ?? bot;
      const row = list.current?.querySelector(`[data-channel="${key}"]`);
      const active = document.activeElement;
      if (!active || active === document.body || row?.contains(active)) {
        const rows = ownBindings(now.bindings);
        const at = rows.findIndex((item) => bindingKey(item) === key);
        const next = rows[at + 1] ?? rows[at - 1];
        focusNext.current = next ? bindingKey(next) : ADD;
      }
      settled.current = Date.now() + SETTLE_MS;
      storeBot(client, { ...now, bindings: now.bindings.filter((item) => bindingKey(item) !== key) });
      void client.invalidateQueries({ queryKey: keys.bot(bot.id), exact: true });
      toast(translateText("{value1} left {value2}", { value1: String(bot.name), value2: String(placeText(binding)) }));
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      pending.current.delete(key);
      setRemoving(new Set(pending.current));
    }
  };
  return (
    <div className="grid gap-3">
      <ul ref={list} aria-label={t("Its channels")} className="rounded-xl border bg-card">
        {own.map((binding) => {
          const key = bindingKey(binding);
          const leaving = removing.has(key);
          const place = placeText(binding);
          return (
            <li key={key} data-channel={key} aria-busy={leaving} className="flex items-center gap-3 border-t px-3.5 py-2.5 text-sm first:border-t-0">
              <GuildIcon guild={{ name: binding.guildName, iconUrl: guilds.data?.get(binding.guildId) ?? null }} loading={guilds.isLoading} className="size-8 rounded-[30%] text-xs" />
              <div className="grid min-w-0 flex-1">
                <b className="truncate font-semibold text-dc-strong">{binding.allChannels ? translateMessage("All channels") : `#${binding.channelName}`}</b>
                <span className="truncate text-[13px] text-muted-foreground">
                  {leaving ? translateMessage("Removing…") : binding.auto ? translateMessage("{value1}: its commands work everywhere; it reads no channel", { value1: binding.guildName }) : binding.joined ? translateMessage("{value1}: every channel it can view, new ones too (added with its app)", { value1: binding.guildName }) : binding.allChannels ? translateMessage("{value1}: every channel it can view, new ones too", { value1: binding.guildName }) : binding.guildName}
                </span>
              </div>
              <Button asChild variant="grey" className={small}>
                <a href={`https://discord.com/channels/${binding.guildId}${binding.channelId ? `/${binding.channelId}` : ""}`} target="_blank" rel="noreferrer">
                  <span className="max-sm:sr-only"><T source={"Open in Discord"} /></span>
                  <ExternalLink aria-hidden className="size-3.5" />
                  <span className="sr-only"> {binding.allChannels ? binding.guildName : place}  <T source={"(opens in a new tab)"} /></span>
                </a>
              </Button>
              {/* Off while it works, but still focusable: the focus stays on it till the row goes. */}
              <Tip text={binding.allChannels ? translateMessage("Remove from {value1} (it hears every channel there)", { value1: binding.guildName }) : translateMessage("Remove from {value1}", { value1: place })}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground aria-disabled:opacity-60"
                  data-remove={key}
                  aria-label={binding.allChannels ? translateMessage("Remove from {value1}", { value1: binding.guildName }) : translateMessage("Remove from {value1}", { value1: place })}
                  aria-disabled={leaving || undefined}
                  onClick={() => void remove(binding)}
                >
                  {leaving ? <Loader2 className="animate-spin" /> : <X />}
                </Button>
              </Tip>
            </li>
          );
        })}
        {!own.length ? (
          <li className="p-6 text-center text-sm text-muted-foreground">
            {others
              ? t("{name} isn't in any of your servers right now.", { name: bot.name })
              : chatsInDms(bot)
                ? translateMessage("{value1} isn't in any channel right now. In a server, it only answers in the channels it's added to. You can still talk to it in your Discord DMs with camelBot.", { value1: bot.name })
                : translateMessage("{value1} isn't in any channel right now. It only answers in the channels it's added to.", { value1: bot.name })}
          </li>
        ) : null}
        {others ? (
          <li className="flex items-center gap-3 border-t px-3.5 py-2.5 max-sm:flex-col max-sm:items-start max-sm:gap-2">
            <span className="min-w-0 flex-1 text-[13px] text-muted-foreground">
              {others === 1
                ? t("Someone added {name} to 1 other server with your link.", { name: bot.name })
                : t("People added {name} to {count} other servers with your link.", { name: bot.name, count: whole(others, locale) })}
            </span>
            {/* A banned bot has no Share tab. */}
            {bot.banned ? null : (
              <Button asChild variant="grey" className={small}>
                <Link to="/bots/$botId" params={{ botId: bot.id }} search={{ tab: "share" }}>
                  {t("Open Share")}
                </Link>
              </Button>
            )}
          </li>
        ) : null}
      </ul>
      {/* Banned: it can't be added anywhere until the camelBots team lifts the ban. */}
      {bot.banned ? null : (
        <div>
          <Button ref={add} variant="grey" size="sm" className="px-3.5" onClick={onAdd}>
            <Plus />
             <T source={"Add to a channel"} /></Button>
        </div>
      )}
      {bot.bindings.length ? <HowToUse bot={bot} /> : null}
    </div>
  );
}

/**
 * How people reach it in its servers, only the ways that work for it now: messages only when it reads them (check's
 * handlers), and its name first on its own app only with Message Content on.
 */
function HowToUse({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const command = useFirstCommand(bot);
  const check = useCheck(bot.id);
  const app = useApp(bot.app?.id ?? null);
  const how = howToUse(bot, command, { reads: check.data?.handlers?.includes("message") ?? false, content: app.data?.messageContent ?? false });
  if (!how.lines.length) return null;
  return (
    <section aria-labelledby="how-to-use" className="rounded-xl border bg-card px-4 py-3.5">
      <h3 id="how-to-use" className="mb-1 text-[15px] font-semibold text-dc-strong">
         <T source={"How people use it"} /></h3>
      <p className="text-[13px] text-muted-foreground">
        {!how.replies ? translateMessage("People use {value1}'s commands:", { value1: bot.app ? bot.app.name : bot.name }) : bot.app ? translateMessage("People reach {value1} like this, in its servers:", { value1: bot.app.name }) : translateMessage("In its channels, {value1} sees every message. Anywhere else in those servers:", { value1: bot.name })}
      </p>
      <ul className="mt-2.5 grid gap-1.5">
        {how.lines.map((line) => (
          <li key={line.text} className="flex flex-wrap items-center gap-2.5">
            <code className="rounded border border-input bg-muted px-1.5 py-px font-mono text-[13px] whitespace-nowrap text-dc-strong">{line.text}</code>
            <span className="text-[13px] text-muted-foreground">{line.note}</span>
          </li>
        ))}
        {how.replies ? <li className="text-[13px] text-muted-foreground"><T source={"or reply to one of its messages"} /></li> : null}
      </ul>
      {how.nameNeedsContent ? (
        <p className="mt-2.5 text-[13px] text-muted-foreground">
           <T source={"Turn on Message Content in Settings and people can also start with its name:"} /> <code className="font-mono text-foreground">{how.nameNeedsContent}</code>.
        </p>
      ) : null}
    </section>
  );
}
