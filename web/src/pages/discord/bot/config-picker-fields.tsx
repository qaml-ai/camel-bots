import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { api } from "@/api";
import { ApiError } from "@/api/types";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { COMMON_TIME_ZONES, canonicalTimeZone, isPickerField, parseDuration, formatDuration, type ConfigOption, type ConfigSchema, type ConfigValue } from "@shared/bot-config";
import { useI18n } from "@/i18n";
import { chosenLabel, pastedId, searchTargets, targetsFor, type ConfigEdit, type PickerTarget } from "./config-pickers";

const fieldClass = "w-full rounded-md border border-input bg-dc-field px-2.5 py-1.5 text-sm text-dc-strong";

/** What a picker can offer now: its choices, or why there are none (the list is still loading, or couldn't be read). */
export type PickerTargets = { targets: PickerTarget[] | undefined; loading: boolean; error: unknown };

/**
 * The selected server's channels and roles for the form's pickers (GET /api/servers/:guild/bots/:bot/channels and
 * /roles), or the test server's in Preview; asked only when a setting needs them, and never at the bot defaults.
 */
export function usePickerTargets(bot: string, preview: boolean, guild: string | null, schema: ConfigSchema) {
  const fields = Object.values(schema);
  const wantsChannels = guild !== null && fields.some(field => field.type === "channel" || field.type === "channels");
  const wantsRoles = guild !== null && fields.some(field => field.type === "role" || field.type === "roles");
  const options = { refetchOnWindowFocus: false, retry: false, staleTime: 30_000 } as const;
  const previewed = useQuery({ queryKey: keys.configTargets(bot, guild ?? "", "preview"), queryFn: () => api.previewConfigTargets(bot), enabled: preview && (wantsChannels || wantsRoles), ...options });
  const channels = useQuery({ queryKey: keys.configTargets(bot, guild ?? "", "channels"), queryFn: () => api.serverBotChannels(guild!, bot), enabled: !preview && wantsChannels, ...options });
  const roles = useQuery({ queryKey: keys.configTargets(bot, guild ?? "", "roles"), queryFn: () => api.serverBotRoles(guild!, bot), enabled: !preview && wantsRoles, ...options });
  return {
    forOption(option: ConfigOption): PickerTargets {
      if (!isPickerField(option)) return { targets: undefined, loading: false, error: null };
      const query = preview ? previewed : option.type === "channel" || option.type === "channels" ? channels : roles;
      const list = preview ? previewed.data : undefined;
      return {
        targets: targetsFor(option, list?.channels ?? channels.data, list?.roles ?? roles.data),
        loading: query.isPending && query.fetchStatus !== "idle", error: query.error,
      };
    },
  };
}

/** A channel or role setting: what is chosen (by name; "unavailable" when gone), a searchable list to choose from, or a pasted id. */
export function PickerField({ option, id, describedBy, value, guild, targets, disabled, onChange }: {
  option: ConfigOption; id: string; describedBy: string; value: ConfigValue; guild: string | null; targets: PickerTargets; disabled: boolean;
  onChange: (next: ConfigEdit) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [pasted, setPasted] = useState("");
  const [pasteProblem, setPasteProblem] = useState("");
  const many = option.type === "channels" || option.type === "roles";
  const channel = option.type === "channel" || option.type === "channels";
  const chosen = Array.isArray(value) ? value : typeof value === "string" && value ? [value] : [];
  const max = (option.type === "channels" || option.type === "roles") ? option.max : undefined;
  if (guild === null) {
    return <p id={id} className="text-xs text-muted-foreground">{channel ? t("Channels are chosen per server: choose a server above.") : t("Roles are chosen per server: choose a server above.")}</p>;
  }
  const choose = (picked: string) => {
    if (!many) return onChange(picked);
    if (chosen.includes(picked)) return onChange(chosen.filter(entry => entry !== picked));
    if (max === undefined || chosen.length < max) onChange([...chosen, picked]);
  };
  const add = () => {
    const found = pastedId(pasted);
    if (!found) return setPasteProblem(channel ? t("Paste a channel id (17 to 20 digits) or a channel mention.") : t("Paste a role id (17 to 20 digits) or a role mention."));
    setPasteProblem("");
    setPasted("");
    if (!chosen.includes(found)) choose(found);
  };
  const notInServer = targets.error instanceof ApiError && targets.error.code === "not_in_server";
  const shown = targets.targets ? searchTargets(targets.targets, query) : [];
  const emptyLabel = (option.type === "channel" || option.type === "role") && option.empty ? option.empty : t("None");
  return <div className="grid gap-2" role="group" aria-describedby={describedBy}>
    {chosen.length ? <ul className="flex flex-wrap gap-1.5" aria-label={t("Chosen for {setting}", { setting: option.label })}>
      {chosen.map(entry => {
        const label = chosenLabel(entry, targets.targets);
        const name = label.state === "unavailable" ? t("Unavailable ({id})", { id: entry }) : label.name;
        return <li key={entry} className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${label.state === "unavailable" ? "border-dashed text-muted-foreground" : ""}`}
          title={label.state === "unavailable" ? t("Deleted, or the bot can't see it any more. The bot keeps getting this id until you change it.") : undefined}>
          <span>{name}</span>
          <button type="button" className="rounded-full p-0.5 hover:bg-muted" disabled={disabled} aria-label={t("Remove {name}", { name })}
            onClick={() => onChange(many ? chosen.filter(other => other !== entry) : "")}><X className="size-3" aria-hidden /></button>
        </li>;
      })}
    </ul> : <p className="text-xs text-muted-foreground">{emptyLabel}</p>}
    {targets.targets ? <>
      <input id={id} type="search" className={fieldClass} disabled={disabled} value={query} onChange={event => setQuery(event.target.value)}
        placeholder={channel ? t("Search channels") : t("Search roles")} aria-describedby={describedBy} />
      <div role="listbox" aria-label={t("Choices for {setting}", { setting: option.label })} aria-multiselectable={many || undefined} className="grid max-h-48 overflow-y-auto rounded-md border">
        {!many ? <button type="button" role="option" aria-selected={!chosen.length} disabled={disabled} className="px-2.5 py-1 text-left text-sm hover:bg-muted aria-selected:font-semibold" onClick={() => onChange("")}>{emptyLabel}</button> : null}
        {shown.map(target => <button key={target.id} type="button" role="option" aria-selected={chosen.includes(target.id)} disabled={disabled || (many && max !== undefined && chosen.length >= max && !chosen.includes(target.id))}
          className="flex items-center justify-between gap-2 px-2.5 py-1 text-left text-sm hover:bg-muted aria-selected:font-semibold" onClick={() => choose(target.id)}>
          <span className="flex items-center gap-1.5">
            {target.color ? <span aria-hidden className="size-2.5 rounded-full" style={{ backgroundColor: `#${target.color.toString(16).padStart(6, "0")}` }} /> : null}
            {target.name}
          </span>
          {target.detail ? <span className="text-xs text-muted-foreground">{target.detail}</span> : null}
        </button>)}
        {!shown.length ? <p className="px-2.5 py-1 text-xs text-muted-foreground">{query ? t("Nothing matches.") : channel ? t("No channels the bot can see.") : t("No roles to choose.")}</p> : null}
      </div>
      {max !== undefined ? <p className="text-xs text-muted-foreground">{t("Up to {count}.", { count: max })}</p> : null}
    </> : targets.loading ? <p role="status" className="text-xs text-muted-foreground">{channel ? t("Loading channels…") : t("Loading roles…")}</p> : <>
      {/* No list (not in that server, or Discord couldn't say): an id can still be pasted, and the server checks it on save. */}
      <p className="text-xs text-muted-foreground">{notInServer
        ? t("Join this server in Discord to browse its channels and roles. You can paste an id instead; it's checked when you save.")
        : t("Couldn't load the list: {reason} You can paste an id instead; it's checked when you save.", { reason: targets.error ? errorText(targets.error) : "" })}</p>
      <div className="flex gap-2">
        <input id={id} className={fieldClass} disabled={disabled} value={pasted} onChange={event => { setPasted(event.target.value); setPasteProblem(""); }}
          placeholder={channel ? t("Channel id") : t("Role id")} aria-describedby={describedBy} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
        <Button type="button" variant="outline" disabled={disabled || !pasted.trim()} onClick={add}>{t("Add")}</Button>
      </div>
      {pasteProblem ? <p className="text-xs text-dc-red-text">{pasteProblem}</p> : null}
    </>}
  </div>;
}

/** A duration typed the way people say it ("10m", "2h", "1d"), with what it reads as. */
export function DurationField({ option, id, describedBy, edit, disabled, onChange }: {
  option: Extract<ConfigOption, { type: "duration" }>; id: string; describedBy: string; edit: string; disabled: boolean; onChange: (next: ConfigEdit) => void;
}) {
  const { t } = useI18n();
  const read = parseDuration(edit);
  const range = option.min !== undefined && option.max !== undefined ? t("From {min} to {max}.", { min: formatDuration(option.min), max: formatDuration(option.max) }) : "";
  return <div className="grid gap-1">
    <input id={id} aria-describedby={`${describedBy} ${id}-reads`} className={fieldClass} type="text" inputMode="text" disabled={disabled} value={edit}
      placeholder={t("Like 10m, 2h or 1d")} onChange={event => onChange(event.target.value)} />
    <p id={`${id}-reads`} className="text-xs text-muted-foreground">{read === null ? t("Type a time like 30s, 10m, 2h or 1d.") : t("Reads as {duration}.", { duration: formatDuration(read) })} {range}</p>
  </div>;
}

/** A time zone: one of the common ones (with the time there now), or any IANA name or city typed in. */
export function TimeZoneField({ id, describedBy, edit, disabled, onChange }: { id: string; describedBy: string; edit: string; disabled: boolean; onChange: (next: ConfigEdit) => void }) {
  const { t } = useI18n();
  const zone = canonicalTimeZone(edit);
  const now = (timeZone: string) => { try { return new Intl.DateTimeFormat(undefined, { timeZone, hour: "numeric", minute: "2-digit" }).format(Date.now()); } catch { return ""; } };
  return <div className="grid gap-1">
    <input id={id} aria-describedby={`${describedBy} ${id}-now`} className={fieldClass} list={`${id}-zones`} disabled={disabled} value={edit} autoComplete="off"
      placeholder={t("Like Europe/London or America/New_York")} onChange={event => onChange(event.target.value)} />
    <datalist id={`${id}-zones`}>{COMMON_TIME_ZONES.map(([value, places]) => <option key={value} value={value}>{places}</option>)}</datalist>
    <p id={`${id}-now`} className="text-xs text-muted-foreground">{zone ? t("{time} there now.", { time: now(zone) }) : t("Not a time zone yet: type a name like Europe/London.")}</p>
  </div>;
}
