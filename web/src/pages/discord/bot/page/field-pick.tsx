import { useEffect, useRef, useState } from "react";
import { channelTargets, roleTargets, type PickerTarget } from "../config-pickers";
import { usePageHost, type PickKind, type PickList } from "./host";
import { Pick } from "./pick";

/**
 * A page's picker fields (kit 3, docs/design/pages.md): `channel`, `role` and `member`, one or (`multiple`) several, and
 * `select multiple`. Channels and roles look and work as Settings' pickers do (the same list, search and paste); people
 * are Discord's member search (a picture, the name and the username in grey); several people or choices are chips in
 * the box, as Discord's multi-pick select draws them. What a field holds is ids, or the choices' values as text.
 */

/** What a picker field needs of its Field (actions.tsx's FieldSpec). */
export interface PickSpec {
  label: string;
  type: "channel" | "role" | "member" | "select";
  multiple: boolean;
  required: boolean;
  /** With `multiple`: how many may be picked (the Field's own `max`, else 25). */
  limit: number;
  /** The Field said how many: the list says it too. */
  limited: boolean;
  channelTypes?: readonly string[];
  choices: ReadonlyArray<{ label: string; value: unknown }>;
}

const NO_LIST: PickList = { loading: false, error: null };
/** A member search waits this long after the last key, so a name typed fast is one search. */
const SEARCH_WAIT_MS = 250;

export function PickerField({ spec, id, value, busy, invalid, describedBy, onChange }: {
  spec: PickSpec; id: string; value: readonly string[]; busy: boolean; invalid?: boolean; describedBy?: string; onChange: (next: string[]) => void;
}) {
  const host = usePageHost();
  const { t } = host;
  const kind = spec.type as PickKind;
  const [q, setQ] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  // The host's hook is there for the whole life of the page, or never: the hooks it calls are the same each time.
  const list = host.usePickList ? host.usePickList(kind, kind === "member" ? q : "") : NO_LIST;
  const known: PickerTarget[] | undefined = kind === "channel" ? channelTargets(list.channels, spec.channelTypes)
    : kind === "role" ? roleTargets(list.roles)
    : list.members?.map(member => ({ id: member.id, name: member.name, detail: member.username, avatar: member.avatar }));
  const many = spec.multiple;
  const query = (typed: string) => {
    if (kind !== "member" || !list.search) return;
    if (timer.current) clearTimeout(timer.current);
    if (!typed.trim()) { setQ(""); return; }
    timer.current = setTimeout(() => setQ(typed), SEARCH_WAIT_MS);
  };
  const words = kind === "channel" ? {
    loading: t("Loading channels…"), nothing: t("No channels the bot can see."), search: t("Search channels"), paste: t("Channel id"),
    pasteProblem: t("Paste a channel id (17 to 20 digits) or a channel mention."),
  } : kind === "role" ? {
    loading: t("Loading roles…"), nothing: t("No roles to choose."), search: t("Search roles"), paste: t("Role id"),
    pasteProblem: t("Paste a role id (17 to 20 digits) or a role mention."),
  } : {
    loading: t("Loading members…"), nothing: t("No members to choose."), search: t("Search members"), paste: t("Member id"),
    pasteProblem: t("Paste a member id (17 to 20 digits) or a mention."), type: t("Type a name to find someone."),
  };
  const placeholder = kind === "channel" ? (many ? t("Pick channels") : t("Pick a channel"))
    : kind === "role" ? (many ? t("Pick roles") : t("Pick a role"))
    : many ? t("Pick members") : t("Pick a member");
  return <Pick id={id} look={kind} many={many} max={many ? spec.limit : undefined} showMax={spec.limited} label={spec.label} value={value} onChange={onChange}
    known={known} loading={list.loading} error={list.error} search={list.search} onQuery={query}
    none={!many && !spec.required ? t("None") : undefined} placeholder={placeholder} closed={kind === "member" && many ? "chips" : "settings"}
    words={{ ...words, outside: t("Join this server in Discord to see its list. You can paste an id or a mention instead."), down: t("The list didn't load. You can paste an id or a mention instead.") }}
    invalid={invalid} describedBy={describedBy} busy={busy} pasteKind={kind} inForm t={t} />;
}

/** `select multiple`: the choices as chips in the box, a check box on each line of the list. */
export function ChoicesField({ spec, id, value, busy, invalid, describedBy, onChange }: {
  spec: PickSpec; id: string; value: readonly string[]; busy: boolean; invalid?: boolean; describedBy?: string; onChange: (next: string[]) => void;
}) {
  const { t } = usePageHost();
  const known = spec.choices.map(choice => ({ id: String(choice.value), name: choice.label, detail: null }));
  // In the choices' own order, whatever order they were picked in.
  const sorted = (next: string[]) => known.map(choice => choice.id).filter(choice => next.includes(choice));
  return <Pick id={id} look="choice" many max={spec.limit} showMax={spec.limited} label={spec.label} value={value} onChange={next => onChange(sorted(next))}
    known={known} loading={false} error={null} placeholder={t("Pick one or more")} closed="chips"
    words={{ loading: "", nothing: t("Nothing to pick."), outside: "", down: "", search: t("Search"), paste: "", pasteProblem: "" }}
    invalid={invalid} describedBy={describedBy} busy={busy} inForm t={t} />;
}
