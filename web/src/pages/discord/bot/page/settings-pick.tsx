import { useI18n } from "@/i18n";
import type { ConfigOption } from "@shared/bot-config";
import type { PickerTargets } from "../config-picker-fields";
import { Pick } from "./pick";

/**
 * A channel or role setting in the dashboard's Settings: a closed field showing what is chosen, which opens the
 * server's list (a channel with its kind's mark, "#" for a text one, its category and other kinds' word in grey; a
 * role as a pill in the role's colour). A long list gets a search field.
 *
 * The rules are the settings form's own (../config-picker-fields.tsx): one or several, at most `max`, "unavailable"
 * for a chosen one that is gone, and an id to paste when the list can't be had. Only the look differs. The picker
 * itself is the dashboard's one (pick.tsx), which a page's picker fields use too.
 */
export type PickOption = Extract<ConfigOption, { type: "channel" | "channels" | "role" | "roles" }>;

export function SettingsPick({ id, option, value, targets, invalid, describedBy, onChange }: {
  id: string; option: PickOption; value: string | readonly string[]; targets: PickerTargets; invalid?: boolean; describedBy?: string;
  onChange: (next: string | string[]) => void;
}) {
  const { t } = useI18n();
  const many = option.type === "channels" || option.type === "roles";
  const channel = option.type === "channel" || option.type === "channels";
  const chosen = typeof value === "string" ? (value ? [value] : []) : [...value];
  const max = option.type === "channels" || option.type === "roles" ? option.max : undefined;
  const emptyLabel = (option.type === "channel" || option.type === "role") && option.empty ? option.empty : t("None");
  return <Pick id={id} look={channel ? "channel" : "role"} many={many} max={max} label={option.label} value={chosen} known={targets.targets} loading={targets.loading} error={targets.error}
    none={emptyLabel} placeholder={emptyLabel} invalid={invalid} describedBy={describedBy} t={t}
    onChange={next => onChange(many ? next : next[0] ?? "")}
    words={{
      loading: channel ? t("Loading channels…") : t("Loading roles…"),
      nothing: channel ? t("No channels the bot can see.") : t("No roles to choose."),
      outside: t("Join this server in Discord to browse its channels and roles. You can paste an id instead; it's checked when you save."),
      down: t("The list didn't load. You can paste an id instead. It's checked when you save."),
      search: channel ? t("Search channels") : t("Search roles"),
      paste: channel ? t("Channel id") : t("Role id"),
      pasteProblem: channel ? t("Paste a channel id (17 to 20 digits) or a channel mention.") : t("Paste a role id (17 to 20 digits) or a role mention."),
    }} />;
}
