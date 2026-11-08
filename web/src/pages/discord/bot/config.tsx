import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Bot } from "@/api";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { configValueProblem, configVisible, type BotConfigView, type ConfigPatch } from "@shared/bot-config";
import { useI18n } from "@/i18n";

const fieldClass = "w-full rounded-md border border-input bg-dc-field px-2.5 py-1.5 text-sm text-dc-strong";
type ConfigContext = { preview: boolean; guild: string | null };

export function ConfigRow({ bot }: { bot: Bot }) {
  const [preview, setPreview] = useState(false);
  const [guilds, setGuilds] = useState<{ live: string | null; preview: string | null }>({ live: null, preview: null });
  const [formState, setFormState] = useState({ dirty: false, saving: false });
  const [pendingContext, setPendingContext] = useState<ConfigContext | null>(null);
  // Servers a defaults save made too large to merge: named under the form, since the save itself stood.
  const [overflowing, setOverflowing] = useState<string[]>([]);
  const { t } = useI18n();
  const guild = preview ? guilds.preview : guilds.live;
  const defaults = useQuery({ queryKey: keys.config(bot.id, preview), queryFn: () => api.botConfig(bot.id, preview), refetchOnWindowFocus: false });
  const server = useQuery({ queryKey: keys.config(bot.id, preview, guild), queryFn: () => api.botConfig(bot.id, preview, guild), enabled: guild !== null, refetchOnWindowFocus: false });
  const query = guild === null ? defaults : server;
  const reportFormState = useCallback((dirty: boolean, saving: boolean) => setFormState({ dirty, saving }), []);
  const reportSave = useCallback((saved: BotConfigView) => setOverflowing(saved.guild === null ? saved.overflowingGuilds : []), []);
  const switchContext = (next: ConfigContext) => {
    setPreview(next.preview);
    setGuilds(old => ({ ...old, [next.preview ? "preview" : "live"]: next.guild }));
    setFormState({ dirty: false, saving: false });
    setOverflowing([]);
    setPendingContext(null);
  };
  const requestContext = (next: ConfigContext) => {
    if (formState.dirty) setPendingContext(next);
    else switchContext(next);
  };
  return <section className="grid gap-3 border-t px-4 py-3.5" aria-label="Configuration">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <h3 className="text-sm font-semibold text-dc-strong">Configuration</h3>
      <label className="text-sm">Values for <select aria-label="Configuration mode" className={fieldClass} value={preview ? "preview" : "live"} disabled={formState.saving} onChange={event => {
        const nextPreview = event.target.value === "preview";
        requestContext({ preview: nextPreview, guild: nextPreview ? guilds.preview : guilds.live });
      }}>
        <option value="live">Live bot</option><option value="preview">Preview</option>
      </select></label>
      <label className="text-sm">Server <select aria-label="Configuration server" className={fieldClass} value={guild ?? ""} disabled={formState.saving || !defaults.data} onChange={event => requestContext({ preview, guild: event.target.value || null })}>
        <option value="">Bot defaults</option>
        {defaults.data?.guilds.map(server => <option key={server.id} value={server.id}>{server.name}</option>)}
        {guild && defaults.data && !defaults.data.guilds.some(server => server.id === guild) ? <option value={guild}>Unavailable server</option> : null}
      </select></label>
    </div>
    <p className="text-xs text-muted-foreground">{guild
      ? preview ? "These overrides affect only this server in test runs. DMs use the preview bot defaults." : "These overrides affect only this server. Other servers and DMs keep using bot defaults."
      : preview ? "These defaults affect test runs unless the test server has an override. DMs use these defaults. Save the draft before trying new controls in the test channel." : "These defaults apply to new events in DMs and servers without an override. No release needed."}</p>
    {query.isPending ? <p role="status">Loading settings…</p> : null}
    {query.error ? <div role="alert">{errorText(query.error)} <Button variant="ghost" onClick={() => void query.refetch()}>Try again</Button></div> : null}
    {defaults.error && guild !== null ? <div role="alert">Could not load the server list. <Button variant="ghost" onClick={() => void defaults.refetch()}>Retry server list</Button></div> : null}
    {query.data ? <ConfigForm key={`${preview}:${guild}`} bot={bot.id} preview={preview} data={query.data} onStateChange={reportFormState} onSaved={reportSave} /> : null}
    {overflowing.length ? <p role="status" className="text-xs text-muted-foreground">{t("Too large for {servers}: they use the bot defaults until you shorten these values.",
      { servers: overflowing.map(id => defaults.data?.guilds.find(server => server.id === id)?.name ?? id).join(", ") })}</p> : null}
    <AlertDialog open={pendingContext !== null} onOpenChange={open => { if (!open) setPendingContext(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Discard unsaved settings?</AlertDialogTitle>
          <AlertDialogDescription>Your changes have not been saved. Discard them to switch settings.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep editing</AlertDialogCancel>
          <AlertDialogAction onClick={() => { if (pendingContext) switchContext(pendingContext); }}>Discard changes</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>;
}

/**
 * The settings form: bot defaults, or one server's overrides (`data.guild`). `saveWith` and `cacheKey`: where a server
 * manager's view saves and caches it (GET/PATCH /api/servers/:guild/bots/:bot/settings), instead of the owner's routes.
 */
export function ConfigForm({ bot, preview, data: latest, onStateChange, onSaved, saveWith, cacheKey }: {
  bot: string; preview: boolean; data: BotConfigView; onStateChange: (dirty: boolean, saving: boolean) => void;
  onSaved?: (saved: BotConfigView) => void;
  saveWith?: (patch: ConfigPatch) => Promise<BotConfigView>; cacheKey?: readonly unknown[];
}) {
  const client = useQueryClient();
  const [edits, setEdits] = useState<Record<string, string | boolean | null>>({});
  // Keep the revision and inherited values the owner actually edited if a refetch arrives.
  const [editBase, setEditBase] = useState<BotConfigView | null>(null);
  const data = editBase ?? latest;
  const [problem, setProblem] = useState("");
  const guild = data.guild;
  const save = useMutation({
    mutationFn: (patch: ConfigPatch) => saveWith ? saveWith(patch) : api.setBotConfig(bot, patch, preview, guild),
    onSuccess: fresh => {
      setEdits({});
      setEditBase(null);
      setProblem("");
      onSaved?.(fresh);
      client.setQueryData(cacheKey ?? keys.config(bot, preview, guild), fresh);
      // A changed bot default also changes every server that inherits it.
      if (guild === null) void client.invalidateQueries({ queryKey: ["bots", bot, "config", preview], predicate: query => query.queryKey[4] !== null });
    },
  });
  const dirty = Object.keys(edits).length > 0;
  useEffect(() => onStateChange(dirty, save.isPending), [dirty, save.isPending, onStateChange]);
  const values = { ...data.values };
  for (const [key, raw] of Object.entries(edits)) {
    const field = data.schema[key];
    if (field) values[key] = raw === null ? data.inheritedValues[key]! : field.type === "number" ? Number(raw) : raw;
  }
  const update = (key: string, value: string | boolean | null) => { setEditBase(old => old ?? data); setEdits(old => ({ ...old, [key]: value })); setProblem(""); save.reset(); };
  const patchBase = () => ({ revision: data.revision, schemaVersion: data.schemaVersion, ...(guild === null ? {} : { baseRevision: data.baseRevision }) });
  const submit = () => {
    const patch: ConfigPatch = { ...patchBase(), values: {} };
    for (const [key, raw] of Object.entries(edits)) {
      const field = data.schema[key];
      if (!field) continue;
      const value = values[key]!;
      const error = field.type === "number" && raw === "" ? "Enter a number" : configValueProblem(field, value);
      if (error) { setProblem(`${field.label}: ${error}`); return; }
      patch.values[key] = raw === null ? null : value;
    }
    save.mutate(patch);
  };
  const groups = new Map<string, string[]>();
  for (const [key, option] of Object.entries(data.schema)) {
    if (!configVisible(option, values)) continue;
    const group = option.group ?? "";
    groups.set(group, [...(groups.get(group) ?? []), key]);
  }
  if (!Object.keys(data.schema).length) return <p className="text-sm text-muted-foreground">This {preview ? "draft" : "released bot"} has no configurable settings{guild ? " for this server" : ""}.</p>;
  return <form className="grid gap-4" onSubmit={event => { event.preventDefault(); submit(); }}>
    {[...groups].map(([group, names]) => <fieldset className="grid gap-3" key={group} disabled={save.isPending}>
      {group ? <legend className="mb-2 text-sm font-semibold">{group}</legend> : null}
      {names.map(key => {
        const option = data.schema[key]!;
        const value = values[key]!;
        const overridden = Object.hasOwn(edits, key) ? edits[key] !== null : Object.hasOwn(data.overrides, key);
        const builtIn = !Object.hasOwn(edits, key) && data.sources[key] === "default";
        const id = `config-${preview ? "preview" : "live"}-${guild ?? "defaults"}-${key}`;
        const description = `${id}-source${option.description ? ` ${id}-help` : ""}`;
        const disabled = guild !== null && !overridden;
        return <div className="grid gap-1" key={key}>
          <label className="text-sm font-medium" htmlFor={id}>{option.label}</label>
          {option.description ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{option.description}</p> : null}
          <p id={`${id}-source`} className="text-xs text-muted-foreground">{guild ? overridden ? "Override for this server" : builtIn ? "Inherited built-in default" : "Inherited from bot defaults" : overridden ? "Bot default override" : "Built-in default"}</p>
          {guild ? <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={overridden} onChange={event => update(key, event.target.checked ? typeof value === "number" ? String(value) : value : null)} />Override {option.label} for this server</label> : null}
          {option.type === "boolean" ? <input id={id} aria-describedby={description} type="checkbox" checked={value === true} disabled={disabled} onChange={event => update(key, event.target.checked)} />
            : option.type === "select" ? <select id={id} aria-describedby={description} className={fieldClass} value={String(value)} disabled={disabled} onChange={event => update(key, event.target.value)}>
              {option.choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
            </select>
            : option.type === "text" && option.multiline ? <textarea id={id} aria-describedby={description} className={fieldClass} rows={3} value={String(value)} disabled={disabled} onChange={event => update(key, event.target.value)} />
            : <input id={id} aria-describedby={description} className={fieldClass} type={option.type === "number" ? "number" : "text"} step="any" disabled={disabled}
                min={option.type === "number" ? option.min : undefined} max={option.type === "number" ? option.max : undefined}
                value={typeof edits[key] === "string" ? edits[key] as string : String(value)} onChange={event => update(key, event.target.value)} />}
          {data.resetKeys.includes(key) ? <p className="text-xs text-muted-foreground">The saved value no longer fits this option. Its {guild ? "inherited value" : "default"} is in use.</p> : null}
          <Button type="button" variant="ghost" className="justify-self-start" onClick={() => update(key, null)}>{guild ? `Use bot default for ${option.label}` : `Reset ${option.label} to default`}</Button>
        </div>;
      })}
    </fieldset>)}
    {problem || save.error ? <p role="alert" className="text-sm text-dc-red-text">{problem || errorText(save.error)}</p> : null}
    {save.error ? <Button type="button" variant="ghost" onClick={() => {
      setEdits({}); setEditBase(null); setProblem(""); save.reset();
      void client.invalidateQueries({ queryKey: cacheKey ?? keys.config(bot, preview, guild) });
    }}>Reload settings</Button> : null}
    <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => save.mutate({ ...patchBase(), values: {}, resetAll: true })}>{guild ? "Use bot defaults for all settings" : "Reset all settings to defaults"}</Button>
    <Button type="submit" disabled={!dirty || save.isPending}>{save.isPending ? "Saving…" : preview ? "Save preview settings" : "Save settings"}</Button>
  </form>;
}
