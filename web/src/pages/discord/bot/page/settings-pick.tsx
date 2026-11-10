import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Check, ChevronDown, Hash } from "lucide-react";
import { Popover } from "radix-ui";
import { ApiError } from "@/api/types";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import type { ConfigOption } from "@shared/bot-config";
import { pastedId, searchTargets, type PickerTarget } from "../config-pickers";
import type { PickerTargets } from "../config-picker-fields";
import { GREY } from "./actions";

/**
 * A channel or role setting in the dashboard's Settings: a closed field showing what is chosen, which opens the
 * server's list (channels with "#", roles as a pill in the role's colour). A long list gets a search field.
 *
 * The rules are the settings form's own (../config-picker-fields.tsx): one or several, at most `max`, "unavailable"
 * for a chosen one that is gone, and an id to paste when the list can't be had. Only the look differs.
 */
export type PickOption = Extract<ConfigOption, { type: "channel" | "channels" | "role" | "roles" }>;

/** From this many choices the list can be searched. */
const SEARCH_FROM = 9;

type Line = { key: string; id: string; target?: PickerTarget; none?: true };

/** Discord's colour for a role as CSS; a role with none keeps the pill's own grey. */
const roleColour = (color: number | undefined): CSSProperties | undefined => (color ? { "--role": `#${color.toString(16).padStart(6, "0")}` } as CSSProperties : undefined);

export function SettingsPick({ id, option, value, targets, disabled, invalid, describedBy, onChange }: {
  id: string; option: PickOption; value: string | readonly string[]; targets: PickerTargets; disabled?: boolean; invalid?: boolean; describedBy?: string;
  onChange: (next: string | string[]) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [pasted, setPasted] = useState("");
  const [pasteProblem, setPasteProblem] = useState("");
  const listId = useId();
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const paste = useRef<HTMLInputElement>(null);

  const many = option.type === "channels" || option.type === "roles";
  const channel = option.type === "channel" || option.type === "channels";
  const chosen = typeof value === "string" ? (value ? [value] : []) : [...value];
  const max = option.type === "channels" || option.type === "roles" ? option.max : undefined;
  const emptyLabel = (option.type === "channel" || option.type === "role") && option.empty ? option.empty : t("None");
  const known = targets.targets;
  const searchable = !!known && known.length >= SEARCH_FROM;
  const full = many && max !== undefined && chosen.length >= max;

  // What the list holds: "None" for a single choice, then what is chosen but gone (so it can be taken off), then the
  // server's own. While something is typed, only what matches.
  const lines: Line[] = [];
  if (!query.trim()) {
    if (!many) lines.push({ key: "none", id: "", none: true });
    for (const entry of chosen) if (!known?.some(target => target.id === entry)) lines.push({ key: entry, id: entry });
  }
  if (known) for (const target of searchTargets(known, query)) lines.push({ key: target.id, id: target.id, target });
  const picked = (line: Line) => (line.none ? !chosen.length : chosen.includes(line.id));
  const blocked = (line: Line) => full && !line.none && !chosen.includes(line.id);
  // The list gets shorter as someone types or takes a gone one off: the lit line never falls off its end.
  const at = Math.min(active, Math.max(0, lines.length - 1));
  const activeId = lines[at] ? `${listId}-${at}` : undefined;

  useEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [open, activeId]);

  // Nothing is typed while the list is closed, so `lines` here is the whole list the next opening shows.
  const show = (next: boolean) => {
    setOpen(next);
    setQuery("");
    setPasteProblem("");
    if (next) setActive(Math.max(0, lines.findIndex(line => picked(line))));
  };
  const pick = (line: Line | undefined) => {
    if (!line || blocked(line)) return;
    if (!many) { onChange(line.id); show(false); return; }
    onChange(chosen.includes(line.id) ? chosen.filter(entry => entry !== line.id) : [...chosen, line.id]);
  };
  const move = (step: 1 | -1, from: number) => {
    for (let at = from + step; at >= 0 && at < lines.length; at += step) if (!blocked(lines[at]!)) return setActive(at);
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    const typing = event.currentTarget instanceof HTMLInputElement;
    if (event.key === "ArrowDown") { event.preventDefault(); move(1, at); }
    else if (event.key === "ArrowUp") { event.preventDefault(); move(-1, at); }
    else if (event.key === "Home" && !typing) { event.preventDefault(); move(1, -1); }
    else if (event.key === "End" && !typing) { event.preventDefault(); move(-1, lines.length); }
    else if (event.key === "Enter" || (event.key === " " && !typing)) { event.preventDefault(); pick(lines[at]); }
    // Tab leaves the list the way Escape does: back on the field, from where the next Tab goes on down the page.
    else if (event.key === "Tab" && known) { event.preventDefault(); show(false); }
  };
  const add = () => {
    const found = pastedId(pasted);
    if (!found) return setPasteProblem(channel ? t("Paste a channel id (17 to 20 digits) or a channel mention.") : t("Paste a role id (17 to 20 digits) or a role mention."));
    if (many && full && !chosen.includes(found)) return setPasteProblem(t("Up to {count}.", { count: max! }));
    setPasteProblem("");
    setPasted("");
    if (!many) { onChange(found); show(false); }
    else if (!chosen.includes(found)) onChange([...chosen, found]);
  };

  /** A chosen one as the closed field and the list name it. */
  const name = (entry: string, target?: PickerTarget) => {
    const found = target ?? known?.find(candidate => candidate.id === entry);
    if (!found) return <span className="dash-pick-gone">{known ? t("Unavailable ({id})", { id: entry }) : entry}</span>;
    if (!channel) return <span className="dash-role" style={roleColour(found.color)}><span className="dash-role-name">{found.name.replace(/^@/, "")}</span></span>;
    // A category has no "#" in Discord either.
    return found.name.startsWith("#")
      ? <><Hash className="dash-pick-hash" aria-hidden="true" /><span className="dash-pick-name">{found.name.slice(1)}</span></>
      : <span className="dash-pick-name">{found.name}</span>;
  };
  const first = chosen[0];
  // While the list is on its way a chosen id would flash as digits: say what is happening instead.
  const waiting = targets.loading && !known;
  const notInServer = targets.error instanceof ApiError && targets.error.code === "not_in_server";

  return <Popover.Root open={open} onOpenChange={show}>
    <Popover.Trigger asChild>
      <button id={id} type="button" role="combobox" className="dash-input dash-pick dash-focus" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-invalid={invalid || undefined} aria-describedby={describedBy} disabled={disabled}
        // As the app's Select does: a field pressed with a mouse or finger shows no ring when the list closes and focus comes back to it.
        onPointerDown={event => { event.currentTarget.dataset.pointer = ""; }}
        onKeyDown={event => { delete event.currentTarget.dataset.pointer; }}
        onBlur={event => { if (event.currentTarget.getAttribute("aria-expanded") !== "true") delete event.currentTarget.dataset.pointer; }}>
        <span className="dash-pick-value">
          {first === undefined ? <span className="dash-pick-none">{emptyLabel}</span>
            : waiting ? <span className="dash-pick-none">{channel ? t("Loading channels…") : t("Loading roles…")}</span>
            : <>{name(first)}{chosen.length > 1 ? <span className="dash-pick-more">+{chosen.length - 1}</span> : null}</>}
        </span>
        <ChevronDown className="dash-pick-arrow" aria-hidden="true" />
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="dash-pick-menu" align="start" sideOffset={4} collisionPadding={8} aria-label={option.label}
        onOpenAutoFocus={event => { event.preventDefault(); (searchable ? search.current : known ? list.current : paste.current ?? list.current)?.focus(); }}>
        {searchable ? <input ref={search} type="text" role="combobox" className="dash-input dash-pick-search" autoComplete="off" spellCheck={false}
          aria-label={channel ? t("Search channels") : t("Search roles")} placeholder={channel ? t("Search channels") : t("Search roles")}
          aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-activedescendant={activeId}
          value={query} onChange={event => { setQuery(event.target.value); setActive(0); }} onKeyDown={keys} /> : null}
        {/* With no list and nothing chosen there are no lines, and an empty box would only be a stop for the Tab key. */}
        {known || lines.length ? <div ref={list} id={listId} role="listbox" className="dash-pick-list" tabIndex={searchable ? undefined : 0} aria-label={t("Choices for {setting}", { setting: option.label })}
          aria-multiselectable={many || undefined} aria-activedescendant={searchable ? undefined : activeId} onKeyDown={searchable ? undefined : keys}>
          {lines.map((line, index) => <div key={line.key} id={`${listId}-${index}`} role="option" className="dash-pick-line" aria-selected={picked(line)} aria-disabled={blocked(line) || undefined}
            data-active={index === at || undefined} onPointerMove={() => { if (!blocked(line)) setActive(index); }} onClick={() => pick(line)}>
            <span className="dash-pick-value">{line.none ? <span className="dash-pick-name">{emptyLabel}</span> : name(line.id, line.target)}</span>
            {line.target?.detail ? <span className="dash-pick-detail">{line.target.detail}</span> : null}
            {picked(line) ? <Check className="dash-pick-tick" aria-hidden="true" /> : null}
          </div>)}
        </div> : null}
        {known
          ? !lines.length ? <p className="dash-pick-note">{query.trim() ? t("Nothing matches.") : channel ? t("No channels the bot can see.") : t("No roles to choose.")}</p> : null
          : waiting ? <p className="dash-pick-note" role="status">{channel ? t("Loading channels…") : t("Loading roles…")}</p>
          : <div className="dash-pick-paste">
            {/* No list (not in that server, or Discord couldn't say): an id can still be pasted, and it is checked on save. */}
            <p className="dash-pick-note">{notInServer
              ? t("Join this server in Discord to browse its channels and roles. You can paste an id instead; it's checked when you save.")
              : t("The list didn't load. You can paste an id instead. It's checked when you save.")}</p>
            <div className="dash-pick-paste-row">
              <input ref={paste} type="text" className="dash-input" autoComplete="off" aria-label={channel ? t("Channel id") : t("Role id")} placeholder={channel ? t("Channel id") : t("Role id")}
                aria-invalid={pasteProblem ? true : undefined} value={pasted} onChange={event => { setPasted(event.target.value); setPasteProblem(""); }}
                onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
              <Button type="button" size="sm" variant="grey" className={`dash-btn ${GREY}`} disabled={!pasted.trim()} onClick={add}>{t("Add")}</Button>
            </div>
            {pasteProblem ? <p className="dash-pick-problem" role="alert">{pasteProblem}</p> : null}
          </div>}
        {max !== undefined ? <p className="dash-pick-note">{t("Up to {count}.", { count: max })}</p> : null}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
