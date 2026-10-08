import { useMutation } from "@tanstack/react-query";
import { Check, ExternalLink, Loader2, Plus } from "lucide-react";
import { toast } from "sonner";
import { api, type Bot, type DiscordApp } from "@/api";
import { errorText, useAppGuilds } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { GuildIcon } from "../add/pickers";

/**
 * Where an app's bot is: the bot's servers (from its channels) and any other the app is in, each either in or with an
 * "Add" link that opens Discord's add-to-server page in a new tab. While `poll`, it asks again every few seconds, so a
 * server shows as added soon after Discord says so.
 */
export function AppServers({ bot, app, poll = false }: { bot: Bot; app: DiscordApp; poll?: boolean }) {
  const guilds = useAppGuilds(app.id, poll);
  const open = useMutation({
    mutationFn: (guildId?: string) => api.appInstallUrl(app, guildId),
    onSuccess: (url) => window.open(url, "_blank", "noopener"),
    onError: (error) => toast.error(errorText(error)),
  });
  const inServer = new Set((guilds.data ?? []).map((guild) => guild.id));
  const wanted = new Map(bot.bindings.map((binding) => [binding.guildId, binding.guildName]));
  for (const guild of guilds.data ?? []) if (!wanted.has(guild.id)) wanted.set(guild.id, guild.name);

  if (guilds.isPending) return <Skeleton className="h-14 w-full rounded-xl" />;
  return (
    <div className="space-y-2">
      {wanted.size ? (
        <ul aria-label={`Servers for ${app.name}`} className="divide-y rounded-xl border bg-card text-foreground">
          {[...wanted].map(([id, name]) => (
            <li key={id} className="flex items-center gap-3 px-3 py-2.5">
              <GuildIcon guild={{ name, iconUrl: null }} className="size-8 text-xs" />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
              {inServer.has(id) ? (
                <span className="flex items-center gap-1 text-xs font-medium text-success"><Check className="size-3.5" />Added</span>
              ) : (
                <Button size="sm" className="gap-1.5 bg-[#5865f2] text-white hover:bg-[#4752c4]" onClick={() => open.mutate(id)} disabled={open.isPending}>
                  Add to server<ExternalLink className="size-3.5" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>{app.name} isn't in any server yet.</p>
      )}
      {[...wanted.keys()].some((id) => !inServer.has(id)) && poll ? (
        <p aria-live="polite" className="flex items-center gap-1.5 text-xs"><Loader2 className="size-3 animate-spin" />Watching for {app.name} to join…</p>
      ) : null}
      <Button variant="ghost" size="sm" className="gap-1.5 px-2" onClick={() => open.mutate(undefined)} disabled={open.isPending}>
        <Plus />Add to another server
      </Button>
    </div>
  );
}
