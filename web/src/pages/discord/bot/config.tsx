import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Bot } from "@/api";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { configValueProblem, configVisible, type BotConfigView, type ConfigPatch } from "@shared/bot-config";

const fieldClass = "w-full rounded-md border border-input bg-dc-field px-2.5 py-1.5 text-sm text-dc-strong";
export function ConfigRow({ bot }: { bot: Bot }) {
  const [preview, setPreview] = useState(false);
  const query = useQuery({ queryKey: keys.config(bot.id, preview), queryFn: () => api.botConfig(bot.id, preview), refetchOnWindowFocus: false });
  return <section className="grid gap-3 border-t px-4 py-3.5" aria-label="Configuration">
    <div className="flex items-center justify-between gap-3">
      <h3 className="text-sm font-semibold text-dc-strong">Configuration</h3>
      <label className="text-sm">Values for <select aria-label="Configuration mode" className={fieldClass} value={preview ? "preview" : "live"} onChange={event => setPreview(event.target.value === "preview")}>
        <option value="live">Live bot</option><option value="preview">Preview</option>
      </select></label>
    </div>
    <p className="text-xs text-muted-foreground">{preview ? "These values affect test runs. Save the draft before trying its new controls in the test channel." : "Changes apply to new events in every server and DM. No release needed."}</p>
    {query.isPending ? <p role="status">Loading settings…</p> : null}
    {query.error ? <div role="alert">{errorText(query.error)} <Button variant="ghost" onClick={() => void query.refetch()}>Try again</Button></div> : null}
    {query.data ? <ConfigForm key={`${preview}:${query.data.schemaVersion}:${query.data.revision}`} bot={bot.id} preview={preview} data={query.data} /> : null}
  </section>;
}

function ConfigForm({ bot, preview, data }: { bot: string; preview: boolean; data: BotConfigView }) {
  const client = useQueryClient();
  const [edits, setEdits] = useState<Record<string, string | boolean | null>>({});
  const [problem, setProblem] = useState("");
  const save = useMutation({
    mutationFn: (patch: ConfigPatch) => api.setBotConfig(bot, patch, preview),
    onSuccess: fresh => {
      setEdits({});
      setProblem("");
      client.setQueryData(keys.config(bot, preview), fresh);
    },
  });
  const values = { ...data.values };
  for (const [key, raw] of Object.entries(edits)) {
    const field = data.schema[key]!;
    values[key] = raw === null ? field.default : field.type === "number" ? Number(raw) : raw;
  }
  const update = (key: string, value: string | boolean | null) => { setEdits(old => ({ ...old, [key]: value })); setProblem(""); save.reset(); };
  const submit = () => {
    const patch: ConfigPatch = { revision: data.revision, schemaVersion: data.schemaVersion, values: {} };
    for (const [key, raw] of Object.entries(edits)) {
      const field = data.schema[key]!;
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
  if (!Object.keys(data.schema).length) return <p className="text-sm text-muted-foreground">This {preview ? "draft" : "released bot"} has no configurable settings.</p>;
  return <form className="grid gap-4" onSubmit={event => { event.preventDefault(); submit(); }}>
    {[...groups].map(([group, names]) => <fieldset className="grid gap-3" key={group} disabled={save.isPending}>
      {group ? <legend className="mb-2 text-sm font-semibold">{group}</legend> : null}
      {names.map(key => {
        const option = data.schema[key]!;
        const value = values[key]!;
        const id = `config-${preview ? "preview" : "live"}-${key}`;
        return <div className="grid gap-1" key={key}>
          <label className="text-sm font-medium" htmlFor={id}>{option.label}</label>
          {option.description ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{option.description}</p> : null}
          {option.type === "boolean" ? <input id={id} aria-describedby={option.description ? `${id}-help` : undefined} type="checkbox" checked={value === true} onChange={event => update(key, event.target.checked)} />
            : option.type === "select" ? <select id={id} aria-describedby={option.description ? `${id}-help` : undefined} className={fieldClass} value={String(value)} onChange={event => update(key, event.target.value)}>
              {option.choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
            </select>
            : option.type === "text" && option.multiline ? <textarea id={id} aria-describedby={option.description ? `${id}-help` : undefined} className={fieldClass} rows={3} value={String(value)} onChange={event => update(key, event.target.value)} />
            : <input id={id} aria-describedby={option.description ? `${id}-help` : undefined} className={fieldClass} type={option.type === "number" ? "number" : "text"} step="any"
                min={option.type === "number" ? option.min : undefined} max={option.type === "number" ? option.max : undefined}
                value={typeof edits[key] === "string" ? edits[key] as string : String(value)} onChange={event => update(key, event.target.value)} />}
          {data.resetKeys.includes(key) ? <p className="text-xs text-muted-foreground">The saved value no longer fits this option. Its default is in use.</p> : null}
          <Button type="button" variant="ghost" className="justify-self-start" onClick={() => update(key, null)}>Reset {option.label} to default</Button>
        </div>;
      })}
    </fieldset>)}
    {problem || save.error ? <p role="alert" className="text-sm text-dc-red-text">{problem || errorText(save.error)}</p> : null}
    {save.error ? <Button type="button" variant="ghost" onClick={() => void client.invalidateQueries({ queryKey: keys.config(bot, preview) })}>Reload settings</Button> : null}
    <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => save.mutate({ revision: data.revision, schemaVersion: data.schemaVersion, values: {}, resetAll: true })}>Reset all settings to defaults</Button>
    <Button type="submit" disabled={!Object.keys(edits).length || save.isPending}>{save.isPending ? "Saving…" : preview ? "Save preview settings" : "Save settings"}</Button>
  </form>;
}
