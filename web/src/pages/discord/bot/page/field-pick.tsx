import { useEffect, useRef, useState } from "react";
import { channelChoices, pastedOf, roleTargets, type PickerTarget } from "../config-pickers";
import { usePageHost, type PickKind, type PickList } from "./host";
import { Pick } from "./pick";

/**
 * A page's picker fields (kit 3, docs/design/pages.md): `channel`, `role` and `member`, one or (`multiple`) several, and
 * `select multiple`. They draw as Discord's own selects (pick.tsx, `inForm`): one pick shows in the field, several are
 * chips in the box with check boxes in the list, whatever is picked; a role is its colour's dot and its name, a channel
 * its kind's mark under its category's heading, a person their picture, name and username. The lists are the ones
 * Settings' pickers use, and the member search; a person already chosen is named by the search too (it takes an id).
 * What a field holds is ids, or the choices' values as text.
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
/**
 * What the member search asks the server for: a pasted mention or id as the id (it answers that one person), else the
 * name without the "@" Discord people type before one (Discord's search matches names from their start).
 */
export function memberQuery(typed: string): string {
  return pastedOf(typed, "member") ?? typed.trim().replace(/^@+/, "").trim();
}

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
  // Threads only where the field's kinds name them: asked for then alone.
  const threads = kind === "channel" && !!spec.channelTypes?.includes("thread");
  const list = host.usePickList ? host.usePickList(kind, kind === "member" ? q : "", kind === "member" ? value : undefined, threads) : NO_LIST;
  const known: PickerTarget[] | undefined = kind === "channel" ? channelChoices(list.channels, spec.channelTypes, threads ? list.threads : undefined)
    : kind === "role" ? roleTargets(list.roles)
    : list.members?.map(member => ({ id: member.id, name: member.name, detail: member.username, avatar: member.avatar }));
  const named = list.named?.map(member => ({ id: member.id, name: member.name, detail: member.username, avatar: member.avatar }));
  const many = spec.multiple;
  const query = (typed: string) => {
    if (kind !== "member" || !list.search) return;
    if (timer.current) clearTimeout(timer.current);
    const asked = memberQuery(typed);
    if (!asked) { setQ(""); return; }
    timer.current = setTimeout(() => setQ(asked), SEARCH_WAIT_MS);
  };
  // A page that can't ask for lists (a public dashboard's) has no host hook: the picker only offers the paste, with
  // no "Couldn't load" before it.
  const listless = !host.usePickList;
  const words = kind === "channel" ? {
    loading: t("Loading channels…"), nothing: t("No channels the bot can see."), search: t("Search channels"), paste: t("Channel ID"), unknown: t("Unknown channel"),
    pasteLead: t("Or paste a channel ID or #mention."), pasteProblem: t("Paste a channel ID or #mention."),
  } : kind === "role" ? {
    loading: t("Loading roles…"), nothing: t("No roles to choose."), search: t("Search roles"), paste: t("Role ID"), unknown: t("Unknown role"),
    pasteLead: t("Or paste a role ID or @mention."), pasteProblem: t("Paste a role ID or @mention."),
  } : {
    loading: t("Loading members…"), nothing: t("No members to choose."), search: t("Search members"), paste: t("User ID"), unknown: t("Unknown member"),
    pasteLead: t("Or paste a user ID or @mention."), pasteProblem: t("Paste a user ID or @mention."), type: t("Type a name to find someone."),
  };
  const placeholder = kind === "channel" ? (many ? t("Pick channels") : t("Pick a channel"))
    : kind === "role" ? (many ? t("Pick roles") : t("Pick a role"))
    : many ? t("Pick members") : t("Pick a member");
  return <Pick id={id} look={kind} many={many} max={many ? spec.limit : undefined} showMax={spec.limited} label={spec.label} value={value} onChange={onChange}
    known={known} loading={list.loading} error={list.error} search={list.search} onQuery={query} named={named} naming={list.naming} onRetry={list.retry}
    none={!many && !spec.required ? t("None") : undefined} placeholder={placeholder} closed={many ? "chips" : "settings"}
    words={{ ...words, ...(listless ? { pasteLead: words.pasteProblem } : {}), outside: t("Join this server in Discord to see the list."), down: listless ? "" : t("Couldn't load the list.") }}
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
