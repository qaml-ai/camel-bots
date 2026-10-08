import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, ExternalLink, Eye, EyeOff, KeyRound, Loader2, LockKeyhole, ShieldCheck } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { api, ApiError, type AppCheck, type Bot, type DiscordApp } from "@/api";
import { errorText, keys, storeApp, storeBot } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { AppServers } from "./app-servers";

const PORTAL = "https://discord.com/developers/applications";
/** Mock mode only: a token the pretend Discord accepts. */
const SAMPLE_TOKEN = import.meta.env.VITE_API === "mock" ? "MTMwMDAwMDAwMDAwMDAwMDA0Mg.GmOcK1.mockSecretPartOfTheTokenDoNotU" : null;

/** A numbered step: done ones get a check, the current one is emphasized, later ones are dimmed. */
function Step({ n, title, state, last, children }: { n: number; title: string; state: "done" | "current" | "later"; last?: boolean; children?: React.ReactNode }) {
  return (
    <li className={cn("relative flex gap-3", !last && "pb-6")}>
      {!last ? <span aria-hidden className={cn("absolute top-8 bottom-1 left-[13px] w-px", state === "done" ? "bg-success/50" : "bg-border")} /> : null}
      <span
        aria-hidden
        className={cn(
          "relative grid size-7 shrink-0 place-items-center rounded-full border text-xs font-semibold tabular-nums transition-colors",
          state === "done" && "border-success bg-success text-white",
          state === "current" && "border-brand bg-brand text-brand-foreground",
          state === "later" && "bg-muted text-muted-foreground",
        )}
      >
        {state === "done" ? <Check className="size-4" /> : n}
      </span>
      <div className={cn("min-w-0 flex-1 pt-0.5", state === "later" && "opacity-60")}>
        <h3 className="text-sm font-semibold">
          {title}
          <span className="sr-only">{state === "done" ? " (done)" : state === "current" ? " (current step)" : ""}</span>
        </h3>
        {children ? <div className="mt-2 space-y-3 text-sm text-muted-foreground">{children}</div> : null}
      </div>
    </li>
  );
}

function Note({ tone, children }: { tone: "warn" | "info"; children: React.ReactNode }) {
  return (
    <div className={cn("flex gap-2 rounded-xl border px-3 py-2.5 text-sm text-foreground", tone === "warn" ? "border-warning/30 bg-warning/10" : "border-brand/20 bg-brand-soft/60")}>
      {tone === "warn" ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" /> : <ShieldCheck className="mt-0.5 size-4 shrink-0 text-brand" />}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** The application a token belongs to, as Discord said. */
function Found({ app }: { app: AppCheck }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border bg-card p-3 text-foreground motion-safe:animate-in motion-safe:fade-in">
      {app.avatarUrl ? <img src={app.avatarUrl} alt="" className="size-10 rounded-full" /> : (
        <span aria-hidden className="grid size-10 place-items-center rounded-full bg-[#5865f2] font-semibold text-white">{app.name.slice(0, 1).toUpperCase()}</span>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate font-semibold">{app.name}</span>
          <span className="rounded bg-[#5865f2] px-1 py-px text-[10px] font-semibold text-white">APP</span>
        </div>
        <div className="truncate text-xs text-muted-foreground">
          {app.appName !== app.name ? `${app.appName} · ` : ""}{app.guildCount ? `in ${app.guildCount} server${app.guildCount === 1 ? "" : "s"}` : "not in any server yet"}
        </div>
      </div>
      <Check className="size-5 text-success" aria-label="Token works" />
    </div>
  );
}

/**
 * "Use your own Discord app": make an application in Discord's developer portal, paste its bot token (checked with
 * Discord as you paste), connect it and move the bot onto it, then add it to the bot's servers.
 */
export function ConnectAppDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  const client = useQueryClient();
  const tokenId = useId();
  const [token, setToken] = useState("");
  const [shown, setShown] = useState(false);
  const [debounced, setDebounced] = useState("");
  const [connected, setConnected] = useState<DiscordApp | null>(null);

  useEffect(() => {
    if (!open) {
      setToken("");
      setDebounced("");
      setShown(false);
      setConnected(null);
    }
  }, [open]);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(token.trim()), 350);
    return () => window.clearTimeout(timer);
  }, [token]);

  // Checked with Discord as it is pasted; nothing is saved until Connect.
  const check = useQuery({
    queryKey: ["app-check", debounced],
    queryFn: () => api.checkAppToken(debounced),
    enabled: open && debounced.length > 20,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const found = check.data && debounced === token.trim() ? check.data : null;

  const connect = useMutation({
    mutationFn: async () => {
      const app = await api.connectApp(token);
      storeApp(client, app);
      return { app: { ...app, botId: bot.id }, bot: await api.setBotApp(bot.id, app.id) };
    },
    onSuccess: ({ app, bot: next }) => {
      storeBot(client, next);
      storeApp(client, app);
      void client.invalidateQueries({ queryKey: keys.apps });
      setToken("");
      setConnected(app);
      toast.success(`${bot.name} now runs as ${app.name}`);
    },
    onError: (error) => toast.error(errorText(error)),
  });

  const step = connected ? 4 : found ? 3 : token ? 2 : 1;
  const invalid = check.error instanceof ApiError ? check.error.message : check.error ? errorText(check.error) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Use your own Discord app</DialogTitle>
          <DialogDescription>
            {bot.name} gets its own name, avatar and profile in Discord, and its commands become top-level: <code className="text-foreground">/roll</code> instead of <code className="text-foreground">/{bot.name} roll</code>.
          </DialogDescription>
        </DialogHeader>
        <ol className="mt-2">
          <Step n={1} title="Create an application" state={step > 1 ? "done" : "current"}>
            <p>
              In Discord's developer portal, choose <strong className="text-foreground">New Application</strong> and give it a name. You can change its name and
              avatar from here later.
            </p>
            {!connected ? (
              <Button asChild variant="outline" size="sm" className="gap-2">
                <a href={PORTAL} target="_blank" rel="noreferrer">Open the developer portal<ExternalLink /></a>
              </Button>
            ) : null}
          </Step>
          <Step n={2} title="Paste its bot token" state={step > 2 ? "done" : "current"}>
            {!connected ? (
              <>
                <p>
                  On the application's <strong className="text-foreground">Bot</strong> page, choose <strong className="text-foreground">Reset Token</strong> and copy it.
                </p>
                <div className="space-y-1.5">
                  <Label htmlFor={tokenId} className="text-foreground">Bot token</Label>
                  <div className="relative">
                    <KeyRound className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      id={tokenId}
                      type={shown ? "text" : "password"}
                      autoComplete="off"
                      spellCheck={false}
                      value={token}
                      onChange={(event) => setToken(event.target.value)}
                      placeholder="Paste the token"
                      aria-invalid={!!invalid && debounced === token.trim()}
                      aria-describedby={`${tokenId}-status`}
                      className="h-11 pr-10 pl-9 font-mono text-sm"
                    />
                    <Button type="button" variant="ghost" size="icon-sm" className="absolute top-1/2 right-1.5 -translate-y-1/2" aria-label={shown ? "Hide token" : "Show token"} onClick={() => setShown(!shown)}>
                      {shown ? <EyeOff /> : <Eye />}
                    </Button>
                  </div>
                  <div id={`${tokenId}-status`} aria-live="polite" className="min-h-5 text-xs">
                    {check.isFetching ? <span className="flex items-center gap-1.5"><Loader2 className="size-3 animate-spin" />Checking with Discord…</span>
                      : invalid && debounced === token.trim() ? <span className="text-destructive">{invalid}</span>
                      : !found ? <span className="flex items-center gap-1.5"><LockKeyhole className="size-3" />Encrypted as soon as it's saved, and never shown again.</span>
                      : null}
                  </div>
                </div>
                {SAMPLE_TOKEN && !token ? (
                  <p className="text-xs">Mock mode: <button type="button" className="font-medium text-brand hover:underline" onClick={() => setToken(SAMPLE_TOKEN)}>use a sample token</button></p>
                ) : null}
                {found ? <Found app={found} /> : null}
              </>
            ) : null}
          </Step>
          <Step n={3} title="Connect it" state={step > 3 ? "done" : step === 3 ? "current" : "later"}>
            {found && !connected ? (
              <>
                {found.endpointElsewhere ? (
                  <Note tone="warn">
                    Its Interactions Endpoint URL points to <code className="break-all">{found.endpointElsewhere}</code>. Connecting points it at camel bots instead.
                  </Note>
                ) : null}
                {found.requiresCodeGrant ? (
                  <Note tone="warn">
                    <strong>Requires OAuth2 Code Grant</strong> is on, so the add-to-server link won't work. Switch it off on the Bot page first.
                  </Note>
                ) : null}
                {!found.messageContent ? (
                  <Note tone="info">
                    Its <strong>Message Content</strong> intent is off: {bot.name} will only read messages that mention it, reply to it, or are DMs. You can switch it
                    on after connecting.
                  </Note>
                ) : null}
                <Button size="lg" onClick={() => connect.mutate()} disabled={connect.isPending} className="w-full gap-2 bg-brand text-brand-foreground hover:bg-brand/90">
                  {connect.isPending ? <Loader2 className="animate-spin" /> : null}
                  {found.connected ? `Move ${bot.name} to ${found.name}` : `Connect ${found.name} and move ${bot.name}`}
                </Button>
              </>
            ) : null}
          </Step>
          <Step n={4} title="Add it to your servers" state={connected ? "current" : "later"} last>
            {connected ? <AppServers bot={bot} app={connected} poll /> : null}
          </Step>
        </ol>
        {connected ? <Button size="lg" variant="outline" className="mt-2 w-full" onClick={() => onOpenChange(false)}>Done</Button> : null}
      </DialogContent>
    </Dialog>
  );
}
