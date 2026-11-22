import { useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { Folder, Hash, Image, Megaphone, MessagesSquare, Radio, Volume2, X, type LucideIcon } from "lucide-react";
import { api } from "@/api";
import { ApiError } from "@/api/types";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxOption } from "@/components/discord/controls";
import { TIME_ZONE_OPTIONS, canonicalTimeZone, isPickerField, parseDuration, formatDuration, type ConfigOption, type ConfigSchema, type ConfigValue } from "@shared/bot-config";
import { useI18n } from "@/i18n";
import { chosenLabel, pastedId, targetsFor, type ConfigEdit, type PickerTarget } from "./config-pickers";

// The settings form's text field (config.tsx): the app's field (index.css, `.dc-field`), 40px like its drop-downs.
const fieldClass = "dc-field";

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

/** A channel's mark by its kind, as Discord's channel lists draw it before the name (the dashboard's pickers' marks). */
const KIND_MARK: Readonly<Record<string, LucideIcon>> = { text: Hash, announcement: Megaphone, voice: Volume2, stage: Radio, forum: MessagesSquare, media: Image, category: Folder };
const kindMark = (kind: string | undefined) => {
  const Mark = KIND_MARK[kind ?? "text"] ?? Hash;
  return <Mark aria-hidden="true" className="size-4 flex-none text-dc-subtle" />;
};

/** A role's colour as Discord shows it: a dot before its name. A role with none has a grey one. */
const roleDot = (color: number | null | undefined) =>
  <span aria-hidden="true" className="dc-dot" style={color ? { "--dot": `#${color.toString(16).padStart(6, "0")}` } as CSSProperties : undefined} />;

/**
 * A channel or role setting in a server: Discord's own picker, a closed drop-down that is typed into to find one
 * (several: chips in the field). A chosen one that is gone stays in the list as "Unavailable", so it can be taken off.
 * With no list (not in that server, or Discord couldn't say), what is chosen and a box to paste an id, which the save
 * checks. At the bot defaults there is nothing to choose from: a channel or a role is one server's.
 */
export function PickerField({ option, id, describedBy, invalid, value, guild, targets, disabled, onChange }: {
  option: ConfigOption; id: string; describedBy?: string; invalid?: boolean; value: ConfigValue; guild: string | null; targets: PickerTargets; disabled: boolean;
  onChange: (next: ConfigEdit) => void;
}) {
  const { t } = useI18n();
  const [pasted, setPasted] = useState("");
  const [pasteProblem, setPasteProblem] = useState("");
  const many = option.type === "channels" || option.type === "roles";
  const channel = option.type === "channel" || option.type === "channels";
  const chosen = Array.isArray(value) ? value : typeof value === "string" && value ? [value] : [];
  const max = (option.type === "channels" || option.type === "roles") ? option.max : undefined;
  if (guild === null) {
    return <p id={id} className="text-sm text-muted-foreground">{channel ? t("Channels are chosen per server: choose a server above.") : t("Roles are chosen per server: choose a server above.")}</p>;
  }
  const nameOf = (entry: string) => {
    const label = chosenLabel(entry, targets.targets);
    return label.state === "unavailable" ? t("Unavailable ({id})", { id: entry }) : label.name;
  };
  const emptyLabel = (option.type === "channel" || option.type === "role") && option.empty ? option.empty : t("None");
  if (targets.targets) {
    const listed = targets.targets;
    // A channel: its kind's mark, its name, its category at the end. A role: its colour's dot and its name.
    const toOption = (target: PickerTarget): ComboboxOption => ({ value: target.id, label: target.name, detail: target.detail ?? undefined, icon: channel ? kindMark(target.kind) : roleDot(target.color) });
    // Chosen ones the list no longer has, first, so they can be taken off.
    const gone: ComboboxOption[] = chosen.filter(entry => !listed.some(target => target.id === entry))
      .map(entry => ({ value: entry, label: nameOf(entry), icon: channel ? undefined : roleDot(undefined) }));
    const options = [...gone, ...listed.map(toOption)];
    // The limit's line under the field describes it too.
    const limit = max !== undefined ? `${id}-max` : undefined;
    const common = { id, describedBy: [describedBy, limit].filter(Boolean).join(" ") || undefined, invalid, disabled, options, listLabel: t("Choices for {setting}", { setting: option.label }),
      emptyText: listed.length ? t("Nothing matches.") : channel ? t("No channels the bot can see.") : t("No roles to choose.") };
    return <div className="grid gap-1">
      {many
        ? <Combobox {...common} multiple value={chosen} max={max} onChange={onChange} chosenLabel={t("Chosen for {setting}", { setting: option.label })}
          placeholder={channel ? t("Pick channels") : t("Pick roles")} />
        // One: "nothing chosen" is a choice of its own ("None", or the setting's own words for it).
        : <Combobox {...common} options={[{ value: "", label: emptyLabel }, ...options]} value={chosen[0] ?? ""} onChange={onChange}
          placeholder={channel ? t("Pick a channel") : t("Pick a role")} />}
      {max !== undefined ? <p id={limit} className="text-sm text-muted-foreground">{t("Up to {count}.", { count: max })}</p> : null}
    </div>;
  }
  if (targets.loading) return <p role="status" className="text-sm text-muted-foreground">{channel ? t("Loading channels…") : t("Loading roles…")}</p>;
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
  // No list (not in that server, or Discord couldn't say): what is chosen, by id, and a box to paste one, checked on save.
  return <div className="grid gap-2" role="group" aria-describedby={describedBy}>
    {chosen.length ? <ul className="flex flex-wrap gap-1.5" aria-label={t("Chosen for {setting}", { setting: option.label })}>
      {chosen.map(entry => {
        const name = nameOf(entry);
        return <li key={entry} className="dc-chip">
          <span className="dc-chip-name">{name}</span>
          <button type="button" className="dc-chip-x" disabled={disabled} aria-label={t("Remove {name}", { name })}
            onClick={() => onChange(many ? chosen.filter(other => other !== entry) : "")}><X aria-hidden strokeWidth={2.5} /></button>
        </li>;
      })}
    </ul> : <p className="text-sm text-muted-foreground">{emptyLabel}</p>}
    <p className="text-sm text-muted-foreground">{notInServer
      ? t("Join this server in Discord to browse its channels and roles. You can paste an id instead; it's checked when you save.")
      : t("Couldn't load the list: {reason} You can paste an id instead; it's checked when you save.", { reason: targets.error ? errorText(targets.error) : "" })}</p>
    <div className="flex gap-2">
      <input id={id} className={fieldClass} disabled={disabled} value={pasted} aria-invalid={invalid || undefined} onChange={event => { setPasted(event.target.value); setPasteProblem(""); }}
        placeholder={channel ? t("Channel id") : t("Role id")} aria-describedby={describedBy} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
      <Button type="button" variant="grey" className="h-10 px-4" disabled={disabled || !pasted.trim()} onClick={add}>{t("Add")}</Button>
    </div>
    {pasteProblem ? <p className="text-sm text-dc-red-text">{pasteProblem}</p> : null}
  </div>;
}

/** A duration typed the way people say it ("10m", "2h", "1d"), and what it reads as when that isn't what was typed. */
export function DurationField({ option, id, describedBy, invalid, edit, disabled, onChange, onBlur }: {
  option: Extract<ConfigOption, { type: "duration" }>; id: string; describedBy?: string; invalid?: boolean; edit: string; disabled: boolean; onChange: (next: ConfigEdit) => void; onBlur?: () => void;
}) {
  const { t } = useI18n();
  const read = parseDuration(edit);
  const range = option.min !== undefined && option.max !== undefined ? t("From {min} to {max}.", { min: formatDuration(option.min), max: formatDuration(option.max) }) : "";
  const reads = read === null ? t("Type a time like 30s, 10m, 2h or 1d.") : formatDuration(read) !== edit.trim() ? t("Reads as {duration}.", { duration: formatDuration(read) }) : "";
  return <div className="grid gap-1">
    <input id={id} aria-describedby={[describedBy, `${id}-reads`].filter(Boolean).join(" ")} aria-invalid={invalid || undefined} className={fieldClass} type="text" inputMode="text" disabled={disabled} value={edit}
      placeholder={t("Like 10m, 2h or 1d")} onChange={event => onChange(event.target.value)} onBlur={onBlur} />
    <p id={`${id}-reads`} className="text-sm text-muted-foreground empty:hidden">{[reads, range].filter(Boolean).join(" ")}</p>
  </div>;
}

const timeIn = (timeZone: string) => { try { return new Intl.DateTimeFormat(undefined, { timeZone, hour: "numeric", minute: "2-digit" }).format(Date.now()); } catch { return ""; } };

/** A time zone: one of the common ones (with the time there now), or any IANA name or city typed in. */
export function TimeZoneField({ id, describedBy, invalid, edit, disabled, onChange, onBlur }: { id: string; describedBy?: string; invalid?: boolean; edit: string; disabled: boolean; onChange: (next: ConfigEdit) => void; onBlur?: () => void }) {
  const { t } = useI18n();
  const zone = canonicalTimeZone(edit);
  return <div className="grid gap-1">
    <Combobox free id={id} describedBy={[describedBy, `${id}-now`].filter(Boolean).join(" ")} invalid={invalid} options={TIME_ZONE_OPTIONS} disabled={disabled} value={edit}
      // A zone typed by hand that the short list doesn't have: the list says it works.
      emptyText={zone ? t("{zone} works. {time} there now.", { zone, time: timeIn(zone) }) : t("Not a time zone yet. Type a name like Europe/London.")}
      placeholder={t("Like Europe/London or America/New_York")} onChange={onChange} onBlur={onBlur} />
    <p id={`${id}-now`} className="text-sm text-muted-foreground">{zone ? t("{time} there now.", { time: timeIn(zone) }) : t("Not a time zone yet. Type a name like Europe/London.")}</p>
  </div>;
}
