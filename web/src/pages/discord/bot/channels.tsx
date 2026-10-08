import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { api, type Binding, type Bot } from "@/api";
import { errorText, keys, storeBot, useCheck, useVersions } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { howToUse } from "@/lib/bot-settings";
import { GuildIcon } from "../../bot/add/pickers";
import { small } from "./problems";

/** Its first command as people use it now: the live version's, else the draft's. */
export function useFirstCommand(bot: Bot): string | null {
  const versions = useVersions(bot.id);
  const check = useCheck(bot.id);
  const live = versions.data?.find((version) => version.released);
  return live?.manifest.commands[0] ?? check.data?.manifest?.commands?.[0]?.name ?? null;
}

/** Where it is: its channels (open one in Discord, or take it out of one), Add a channel, and how people use it there. */
export function ChannelsPanel({ bot, onAdd }: { bot: Bot; onAdd: () => void }) {
  const client = useQueryClient();
  const command = useFirstCommand(bot);
  const remove = useMutation({
    mutationFn: (binding: Binding) => api.unbind(bot.id, binding.guildId, binding.channelId),
    onMutate: (binding) => {
      storeBot(client, { ...bot, bindings: bot.bindings.filter((item) => item.channelId !== binding.channelId) });
      return { previous: bot };
    },
    onSuccess: (_result, binding) => {
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      toast(`${bot.name} left #${binding.channelName}`);
    },
    onError: (error, _binding, context) => {
      if (context) storeBot(client, context.previous);
      toast.error(errorText(error));
    },
  });
  return (
    <div className="grid gap-3">
      <ul aria-label="Its channels" className="rounded-xl border bg-card">
        {bot.bindings.map((binding) => (
          <li key={binding.channelId} className="flex items-center gap-3 border-t px-3.5 py-2.5 text-sm first:border-t-0">
            <GuildIcon guild={{ name: binding.guildName, iconUrl: null }} className="size-8 rounded-[30%] text-xs" />
            <div className="grid min-w-0 flex-1">
              <b className="truncate font-semibold text-dc-strong">#{binding.channelName}</b>
              <span className="truncate text-[13px] text-muted-foreground">{binding.guildName}</span>
            </div>
            <Button asChild variant="grey" className={small}>
              <a href={`https://discord.com/channels/${binding.guildId}/${binding.channelId}`} target="_blank" rel="noreferrer">
                <span className="max-sm:sr-only">Open in Discord</span>
                <ExternalLink aria-hidden className="size-3.5" />
                <span className="sr-only"> #{binding.channelName} (opens in a new tab)</span>
              </a>
            </Button>
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={`Remove from #${binding.channelName}`} title={`Remove from #${binding.channelName}`} onClick={() => remove.mutate(binding)}>
              <X />
            </Button>
          </li>
        ))}
        {!bot.bindings.length ? <li className="p-6 text-center text-sm text-muted-foreground">{bot.name} isn't in any channel right now.</li> : null}
      </ul>
      <div>
        <Button variant="grey" size="sm" className="px-3.5" onClick={onAdd}>
          <Plus />
          Add a channel
        </Button>
      </div>
      {bot.bindings.length ? (
        <section aria-labelledby="how-to-use" className="rounded-xl border bg-card px-4 py-3.5">
          <h3 id="how-to-use" className="mb-1 text-[15px] font-semibold text-dc-strong">
            How people use it
          </h3>
          <p className="text-[13px] text-muted-foreground">
            {bot.app ? `People reach ${bot.app.name} like this, in its servers:` : `In its channels, ${bot.name} sees every message. Anywhere else in those servers:`}
          </p>
          <ul className="mt-2.5 grid gap-1.5">
            {howToUse(bot, command).map((line) => (
              <li key={line.text} className="flex flex-wrap items-center gap-2.5">
                <code className="rounded border border-input bg-muted px-1.5 py-px font-mono text-[13px] whitespace-nowrap text-dc-strong">{line.text}</code>
                <span className="text-[13px] text-muted-foreground">{line.note}</span>
              </li>
            ))}
            <li className="text-[13px] text-muted-foreground">or reply to one of its messages</li>
          </ul>
        </section>
      ) : null}
    </div>
  );
}
