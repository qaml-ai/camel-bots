import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type Bot } from "@/api";
import type { BotUiDescriptor } from "@/api/types";
import { errorText } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { connectBotUi } from "@/lib/bot-ui-bridge";

export function CustomPageRow({ bot }: { bot: Bot }) {
  const [open, setOpen] = useState(false);
  return <section className="grid gap-3 border-t px-4 py-3.5" aria-label="Custom page">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h3 className="text-sm font-semibold text-dc-strong">Custom page preview</h3><p className="text-xs text-muted-foreground">Try the draft page with this bot’s test data.</p></div>
      <Button variant="grey" size="sm" onClick={() => setOpen(value => !value)}>{open ? "Close custom page" : "Open custom page"}</Button>
    </div>
    {open ? <CustomPage bot={bot} close={() => setOpen(false)} /> : null}
  </section>;
}

function CustomPage({ bot, close }: { bot: Bot; close: () => void }) {
  const [descriptor, setDescriptor] = useState<BotUiDescriptor>();
  const [problem, setProblem] = useState("");
  const [loading, setLoading] = useState(false);
  const [guild, setGuild] = useState<string | null>();
  const current = useRef(0);
  const load = async (guild?: string | null) => {
    const request = ++current.current;
    setLoading(true); setProblem(""); setDescriptor(undefined);
    setGuild(guild);
    try { const next = await api.botUiPreview(bot.id, guild); if (request === current.current) { setDescriptor(next); setGuild(next.context.guild?.id ?? null); } }
    catch (error) { if (request === current.current) setProblem(errorText(error)); }
    finally { if (request === current.current) setLoading(false); }
  };
  useEffect(() => { void load(); return () => { current.current++; }; }, [bot.id]);
  return <div className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span>{descriptor ? `${descriptor.context.user.name} · ${bot.name} · Preview data` : `${bot.name} · Preview data`}</span>
      {descriptor ? <label>Server <select className="rounded border bg-dc-field p-1" aria-label="Custom page server" value={descriptor.context.guild?.id ?? ""} disabled={loading} onChange={event => void load(event.target.value || null)}>
        <option value="">Bot defaults</option>{descriptor.guilds.map(guild => <option key={guild.id} value={guild.id}>{guild.name}</option>)}
      </select></label> : null}
      <Button size="sm" variant="grey" disabled={loading} onClick={() => void load(guild)}>Reload page</Button>
      <Button size="sm" variant="link" onClick={close}>Standard settings</Button>
    </div>
    {loading ? <p role="status">Opening custom page…</p> : null}
    {problem ? <p role="alert" className="text-sm text-dc-red-text">{problem}</p> : null}
    {descriptor ? <CustomFrame key={descriptor.id} descriptor={descriptor} failed={setProblem} /> : null}
  </div>;
}

function CustomFrame({ descriptor, failed }: { descriptor: BotUiDescriptor; failed: (message: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => {
    if (!frame.current) return;
    return connectBotUi(frame.current, descriptor, async (method, args, signal) =>
      (await api.botUiCall(descriptor.context.bot.id, descriptor.id, { id: crypto.randomUUID(), method, args }, signal)).result, failed);
  }, [descriptor, failed]);
  return <iframe ref={frame} src={descriptor.url} title={`${descriptor.context.bot.name} custom page preview`} sandbox="allow-scripts" referrerPolicy="no-referrer"
    allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'"
    className="h-[480px] w-full rounded-md border bg-white" />;
}
