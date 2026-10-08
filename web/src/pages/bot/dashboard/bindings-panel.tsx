import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Hash, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { api, type Binding, type Bot } from "@/api";
import { errorText, keys, storeBot } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { GuildIcon } from "../add/pickers";

export function BindingsPanel({ bot, onAdd }: { bot: Bot; onAdd: () => void }) {
  const client = useQueryClient();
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
    <div className="space-y-3">
      <ul className="divide-y rounded-xl border bg-card">
        {bot.bindings.map((binding) => (
          <li key={binding.channelId} className="flex items-center gap-3 px-4 py-3">
            <GuildIcon guild={{ name: binding.guildName }} className="size-8 text-xs" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1 font-medium"><Hash className="size-4 text-muted-foreground" />{binding.channelName}</div>
              <div className="truncate text-sm text-muted-foreground">{binding.guildName}</div>
            </div>
            <Button asChild variant="ghost" size="icon-sm" aria-label={`Open #${binding.channelName} in Discord`}>
              <a href={`https://discord.com/channels/${binding.guildId}/${binding.channelId}`} target="_blank" rel="noreferrer"><ExternalLink /></a>
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label={`Remove from #${binding.channelName}`} onClick={() => remove.mutate(binding)}>
              <X />
            </Button>
          </li>
        ))}
        {!bot.bindings.length ? <li className="p-6 text-center text-sm text-muted-foreground">{bot.name} isn't in any channel right now.</li> : null}
      </ul>
      <Button variant="outline" className="gap-2" onClick={onAdd}><Plus />Add a channel</Button>
    </div>
  );
}
