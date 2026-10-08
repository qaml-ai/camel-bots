import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Info, Loader2, TriangleAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { keys, storeApp, useApp, useAppGuilds, useUpdateBot } from "@/api/queries";
import { TokenField } from "@/components/discord/token-field";
import { Button } from "@/components/ui/button";
import { botProblem } from "@/lib/bot-problem";

/** A notice's small button, like the prototype's. */
export const small = "h-7 gap-1.5 px-2.5 text-[13px]";

function Notice({ icon = "warn", text, children }: { icon?: "warn" | "info"; text: string; children: ReactNode }) {
  const Icon = icon === "warn" ? TriangleAlert : Info;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-warning/35 bg-warning/10 px-4 py-3 text-sm text-foreground">
      <Icon aria-hidden className="size-[18px] shrink-0 text-warning" />
      <p className="min-w-[200px] flex-1">{text}</p>
      {children}
    </div>
  );
}

/**
 * What stops the bot answering, with the fix right in the notice (docs/discord-ui.md): above the tabs, so every tab
 * shows it, one at a time (`botProblem`).
 */
export function BotProblems({ bot, onSwitchApp }: { bot: Bot; onSwitchApp: () => void }) {
  // Servers asked about again every few seconds while Discord's add page is open in another tab.
  const [waiting, setWaiting] = useState<string[]>([]);
  const own = bot.app?.status === "ready" ? bot.app.id : null;
  const guilds = useAppGuilds(own, waiting.length > 0);
  const resume = useUpdateBot(bot.id);
  const problem = botProblem(bot, guilds.data?.map((guild) => guild.id));
  if (!problem) return null;

  if (problem.kind === "token") return <TokenNotice key={bot.app!.id} bot={bot} appId={bot.app!.id} app={problem.app} />;
  if (problem.kind === "app_off")
    return (
      <Notice text={`Its Discord app is turned off, so ${bot.name} isn't answering. Switch to another app to keep it going.`}>
        <Button variant="blurple" className={small} onClick={onSwitchApp}>
          Switch app
        </Button>
      </Notice>
    );
  if (problem.kind === "paused")
    return (
      <Notice icon="info" text={`${bot.name} is paused. It ignores messages and commands until you resume it.`}>
        <Button
          variant="blurple"
          className={small}
          disabled={resume.isPending}
          onClick={() => resume.mutate({ paused: false }, { onSuccess: (next) => toast(`${next.name} is answering again`) })}
        >
          Resume
        </Button>
      </Notice>
    );
  return (
    <Notice text={`${problem.app} isn't in ${problem.servers.map((server) => server.name).join(" or ")} yet, so it can't answer there.`}>
      <AddToServers appId={own!} servers={problem.servers} waiting={waiting} onOpened={(id) => setWaiting((ids) => [...ids, id])} />
    </Notice>
  );
}

/** Discord stopped accepting its app's token: a new one, pasted into the private token field right here. */
function TokenNotice({ bot, appId, app }: { bot: Bot; appId: string; app: string }) {
  const client = useQueryClient();
  const [pasting, setPasting] = useState(false);
  const save = async (token: string) => {
    // Checked first, so a token for another app says so before anything is saved.
    const found = await api.checkAppToken(token);
    if (found.id !== appId) throw new Error(`That token is for ${found.name}, not ${app}. Paste ${app}'s token.`);
    storeApp(client, await api.replaceAppToken(appId, token));
    void client.invalidateQueries({ queryKey: keys.bot(bot.id), exact: true });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    setPasting(false);
    toast.success(bot.status === "paused" ? `New token saved. ${bot.name} stays paused until you resume it.` : `New token saved. ${bot.name} is answering again.`);
  };
  return (
    <Notice text={`Discord stopped accepting ${app}'s token, so it isn't answering. It keeps its channels.`}>
      {pasting ? (
        <TokenField className="basis-full" appId={appId} submitLabel="Save" autoFocus onToken={save} onCancel={() => setPasting(false)} />
      ) : (
        <Button variant="blurple" className={small} onClick={() => setPasting(true)}>
          Paste a new token
        </Button>
      )}
    </Notice>
  );
}

/** "Add to server ↗": Discord's page for adding the app to that server, in a new tab; then a wait for it to join. */
function AddToServers({ appId, servers, waiting, onOpened }: { appId: string; servers: Array<{ id: string; name: string }>; waiting: string[]; onOpened: (id: string) => void }) {
  const app = useApp(appId);
  const links = useQuery({
    queryKey: [...keys.app(appId), "install", servers.map((server) => server.id).join(",")],
    queryFn: () => Promise.all(servers.map((server) => api.appInstallUrl(app.data!, server.id))),
    enabled: !!app.data,
  });
  return servers.map((server, index) =>
    waiting.includes(server.id) ? (
      <span key={server.id} role="status" className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
        <Loader2 aria-hidden className="size-3 animate-spin" />
        Waiting for Discord…
      </span>
    ) : links.data ? (
      <Button key={server.id} asChild variant="blurple" className={small}>
        <a href={links.data[index]} target="_blank" rel="noreferrer" onClick={() => onOpened(server.id)}>
          {servers.length > 1 ? `Add to ${server.name}` : "Add to server"}
          <ExternalLink aria-hidden className="size-3.5" />
        </a>
      </Button>
    ) : (
      <Button key={server.id} variant="blurple" className={small} disabled>
        {servers.length > 1 ? `Add to ${server.name}` : "Add to server"}
        <ExternalLink aria-hidden className="size-3.5" />
      </Button>
    ),
  );
}
