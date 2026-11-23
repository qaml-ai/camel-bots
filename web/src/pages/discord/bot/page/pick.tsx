import { Fragment, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, Folder, Hash, Image, Megaphone, MessageSquare, MessagesSquare, Radio, Volume2, X, type LucideIcon } from "lucide-react";
import { Popover } from "radix-ui";
import { ApiError } from "@/api/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { pastedOf, searchTargets, type PickerTarget } from "../config-pickers";
import { Avatar } from "./cells";
import { fieldFirst } from "./room";

/**
 * The dashboard's one picker (Settings' channel and role rows, and kit 3's picker fields): a closed field showing what
 * is chosen, which opens a list in the look of the frame's menus. A long list gets a search field, and a list the
 * server searches (a server's members) always has one. One or several, at most `max`; a chosen one that is gone says
 * so; when there is no list to show (the viewer isn't in the server, Discord didn't answer), an id or a mention can be
 * pasted, and the server checks it.
 *
 * Two closed looks. `settings`: the first chosen one, then "+2" for the rest (Settings' rows, and a page's single
 * channel and role fields). `chips`: every chosen one as a chip in the box with a cross, Discord's multi-pick select
 * (every page field with `multiple`). Its lines then end on a check box rather than a tick.
 *
 * A page's field (`inForm`) draws as Discord's own selects do: a role as a colour dot and its name (Settings keeps its
 * pills), a channel with its kind's mark (#, a megaphone, a speaker…) under its category's heading, the list searchable,
 * a chosen one nobody can name as "Unknown channel", and its list opening downward on a lifted surface.
 */
export type PickLook = "channel" | "role" | "member" | "choice";

/** From this many choices the list can be searched (Settings, and a page's select of several). */
const SEARCH_FROM = 9;

type Line = { key: string; id: string; target?: PickerTarget; none?: true };

/** Discord's colour for a role as CSS; a role with none keeps the pill's own grey. */
const roleColour = (color: number | undefined): CSSProperties | undefined => (color ? { "--role": `#${color.toString(16).padStart(6, "0")}` } as CSSProperties : undefined);

/** A channel's mark by its kind, as Discord's channel list draws it. A thread (a page's field that takes them) is set in under its channel. */
const KIND_MARK: Readonly<Record<string, LucideIcon>> = { text: Hash, announcement: Megaphone, voice: Volume2, stage: Radio, forum: MessagesSquare, media: Image, category: Folder, thread: MessageSquare };

/**
 * A line's grey words at its end in Settings' look (not a page's field, which heads channels by their category): a
 * channel's category, then its kind when it isn't a text channel ("Voice channels · voice"); anyone else's `detail`.
 */
export function lineDetail(target: PickerTarget | undefined, look: PickLook): string | null {
  if (!target) return null;
  if (look !== "channel") return target.detail;
  return [target.detail, target.kind && target.kind !== "text" ? target.kind : null].filter(Boolean).join(" · ") || null;
}

/** The people whose name or username has what was typed (case aside, an "@" before it or not), or whose id it is. */
export function searchPeople(people: PickerTarget[], query: string): PickerTarget[] {
  const typed = query.trim().toLowerCase().replace(/^@/, "");
  if (!typed) return people;
  return people.filter(person => person.name.toLowerCase().includes(typed) || (person.detail ?? "").toLowerCase().includes(typed) || person.id === typed);
}

/** A person's name, then their username in grey, as Discord's member lists write them. */
function PersonName({ target, size, user = true }: { target: PickerTarget; size: 20 | 24; user?: boolean }) {
  return <>
    <Avatar name={target.name} src={target.avatar} size={size} className="dash-pick-face" />
    <bdi className="dash-pick-name">{target.name}</bdi>
    {target.detail && user ? <bdi className="dash-pick-user">{target.detail}</bdi> : null}
  </>;
}

/**
 * Where a page field's list opens (kit 3): under its field, as tall as the room down to the screen's foot (`most` at
 * most), and over it only when under 200px are left below and more is above. In a window it never covers the
 * window's title.
 */
export function roomUnder(element: Element | null, most = 360): { side: "bottom" | "top"; height: number } {
  if (!element || typeof window === "undefined") return { side: "bottom", height: most };
  const box = element.getBoundingClientRect();
  const title = element.closest(".dash-modal")?.querySelector(".dash-modal-title")?.getBoundingClientRect();
  const below = window.innerHeight - 8 - box.bottom - 6;
  const above = box.top - 6 - Math.max(8, title ? title.bottom + 8 : 8);
  const side = below >= 200 || below >= above ? "bottom" : "top";
  return { side, height: Math.max(120, Math.min(most, side === "bottom" ? below : above)) };
}

export interface PickWords {
  /** The list on its way. */
  loading: string;
  /** The server listed nothing. */
  nothing: string;
  /** The viewer isn't in the server (403 not_in_server), or the list didn't come: an id can be pasted instead. */
  outside: string;
  /** Empty: there is no list to load here at all, only the paste. */
  down: string;
  /** A search the server runs, before anything is typed. */
  type?: string;
  search: string;
  paste: string;
  pasteProblem: string;
  /** A page's field: the line that offers the paste ("Or paste a channel ID or #mention."). */
  pasteLead?: string;
  /** A page's field: a chosen one nobody can name ("Unknown channel"). */
  unknown?: string;
}

export interface PickProps {
  id: string;
  look: PickLook;
  many: boolean;
  max?: number;
  /** What the field is called: the menu's name, and "Chosen for" and "Choices for". */
  label: string;
  value: readonly string[];
  onChange: (next: string[]) => void;
  /** The whole list, or (`search`) what the server found for what is typed. undefined: none (yet). */
  known: PickerTarget[] | undefined;
  loading: boolean;
  error: unknown;
  /** The server searches: what is typed is asked for (`onQuery`), and `known` is its answer. */
  search?: boolean;
  onQuery?: (q: string) => void;
  /** A search the server runs: who the chosen ones are, asked for by their ids (a default, or one picked before). */
  named?: PickerTarget[];
  /** Those are still on their way. */
  naming?: boolean;
  /** The list didn't come: ask for it again (a page's field). */
  onRetry?: () => void;
  /** A line at the top for "nothing chosen" (one pick only), with these words. */
  none?: string;
  /** What the closed field says with nothing chosen. */
  placeholder: string;
  closed?: "settings" | "chips";
  words: PickWords;
  invalid?: boolean;
  describedBy?: string;
  /** A call is running: the field keeps its look and takes no change. */
  busy?: boolean;
  /** A pasted mention must be of this kind (a page's field). Settings takes a channel's or a role's in either. */
  pasteKind?: "channel" | "role" | "member";
  /** "Up to 3." under the list. A page's field with no `max` of its own stops at 25 and says nothing. */
  showMax?: boolean;
  /** A page's field (kit 3), not a Settings row: Discord's selects' look (above). */
  inForm?: boolean;
  /** Our words: the app's (Settings) or the page's host (a page's field). */
  t: (source: string, values?: Record<string, string | number>) => string;
}

export function Pick({ id, look, many, max, label, value, onChange, known, loading, error, search: remote = false, onQuery, named, naming = false, onRetry, none, placeholder,
  closed = "settings", words, invalid, describedBy, busy = false, pasteKind, showMax = true, inForm = false, t }: PickProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [pasted, setPasted] = useState("");
  const [pasteProblem, setPasteProblem] = useState("");
  const [place, setPlace] = useState<{ side: "bottom" | "top"; height: number } | null>(null);
  const listId = useId();
  const chosenId = useId();
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const paste = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLElement | null>(null);
  // Everyone a search has shown, so a chosen person keeps their name when the next search doesn't find them.
  const seen = useRef(new Map<string, PickerTarget>());
  for (const target of [...(known ?? []), ...(named ?? [])]) seen.current.set(target.id, target);

  const chips = closed === "chips";
  const chosen = [...value];
  const searchable = remote || (!!known && (inForm && look !== "choice" ? known.length > 0 : known.length >= SEARCH_FROM));
  const full = many && max !== undefined && chosen.length >= max;
  const find = (entry: string) => known?.find(candidate => candidate.id === entry) ?? (remote ? seen.current.get(entry) : undefined);
  const typed = query.trim();

  // What the list holds: "None" for a single choice, then what is chosen but gone (so it can be taken off), then the
  // server's own. While something is typed, only what matches. A list the server searches shows who is chosen until
  // something is typed, and then what it found.
  const lines: Line[] = [];
  if (!typed) {
    if (!many && none !== undefined) lines.push({ key: "none", id: "", none: true });
    for (const entry of chosen) if (remote ? true : !known?.some(target => target.id === entry)) lines.push({ key: entry, id: entry, target: remote ? seen.current.get(entry) : undefined });
  }
  if (known && (!remote || typed)) for (const target of remote ? known : look === "member" ? searchPeople(known, query) : searchTargets(known, query)) if (!lines.some(line => line.id === target.id)) lines.push({ key: target.id, id: target.id, target });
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
    if (next && busy) return;
    if (next && inForm) setPlace(roomUnder(box.current));
    setOpen(next);
    setQuery("");
    onQuery?.("");
    setPasteProblem("");
    if (next) setActive(Math.max(0, lines.findIndex(line => picked(line))));
  };
  const pick = (line: Line | undefined) => {
    if (!line || blocked(line) || busy) return;
    if (line.target) seen.current.set(line.id, line.target);
    if (!many) { onChange(line.id ? [line.id] : []); show(false); return; }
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
    // Chips: Backspace in an empty search takes the last one off, as Discord's does.
    else if (event.key === "Backspace" && chips && typing && !query && chosen.length && !busy) { event.preventDefault(); onChange(chosen.slice(0, -1)); }
    // Tab leaves the list the way Escape does: back on the field, from where the next Tab goes on down the page.
    else if (event.key === "Tab" && (known || remote)) { event.preventDefault(); show(false); }
  };
  const add = () => {
    const found = pastedOf(pasted, pasteKind);
    if (!found) return setPasteProblem(words.pasteProblem);
    if (many && full && !chosen.includes(found)) return setPasteProblem(t("Up to {count}.", { count: max! }));
    setPasteProblem("");
    setPasted("");
    if (!many) { onChange([found]); show(false); }
    else if (!chosen.includes(found)) onChange([...chosen, found]);
  };

  /** A role's dot in its colour; a role with none, or one nobody can name, a grey one. */
  const dot = (color?: number) => <span className="dash-pick-dot" style={roleColour(color)} aria-hidden="true" />;
  /** A chosen one as the closed field and the list name it. */
  const name = (entry: string, target?: PickerTarget, where: "field" | "line" | "chip" = "field") => {
    const found = target ?? find(entry);
    if (!found) {
      if (!inForm) return <span className="dash-pick-gone">{known && !remote ? t("Unavailable ({id})", { id: entry }) : entry}</span>;
      // A page's field never shows a bare id: who it is is on its way, or nobody can say.
      if (naming || (loading && !known && !remote)) return <span className="dash-pick-none">{words.loading}</span>;
      const unknown = <span className="dash-pick-gone">{words.unknown ?? entry}</span>;
      if (look === "channel") return <><Hash className="dash-pick-hash" aria-hidden="true" />{unknown}</>;
      if (look === "role") return <>{dot()}{unknown}</>;
      if (look === "member") return <><Avatar name="?" src={null} size={where === "line" ? 24 : 20} className="dash-pick-face is-unknown" />{unknown}</>;
      return unknown;
    }
    if (look === "member") return <PersonName target={found} size={where === "line" ? 24 : 20} user={where !== "chip"} />;
    if (look === "choice") return <span className="dash-pick-name">{found.name}</span>;
    if (look === "role") {
      const roleName = <span className={inForm ? "dash-pick-name" : "dash-role-name"}>{found.name.replace(/^@/, "")}</span>;
      return inForm ? <>{dot(found.color)}{roleName}</> : <span className="dash-role" style={roleColour(found.color)}>{roleName}</span>;
    }
    // A channel: its kind's mark, then its name. In Settings a category has none, as in Discord's own lists.
    if (!inForm && found.kind === "category") return <span className="dash-pick-name">{found.name}</span>;
    const Mark = KIND_MARK[found.kind ?? "text"] ?? Hash;
    return <><Mark className="dash-pick-hash" aria-hidden="true" /><span className="dash-pick-name">{found.name.replace(/^#/, "")}</span></>;
  };
  const plainName = (entry: string) => {
    const found = find(entry);
    return found ? found.name.replace(/^[@#]/, "") : inForm ? words.unknown ?? entry : entry;
  };
  const first = chosen[0];
  // While the list is on its way a chosen id would flash as digits: say what is happening instead.
  const waiting = loading && !known && !remote;
  const notInServer = error instanceof ApiError && error.code === "not_in_server";
  // A pressed field shows no ring when its list closes and focus comes back to it (as the app's Select does).
  const pointer = {
    onPointerDown: (event: { currentTarget: HTMLElement }) => { event.currentTarget.dataset.pointer = ""; },
    onKeyDown: (event: { currentTarget: HTMLElement }) => { delete event.currentTarget.dataset.pointer; },
    onBlur: (event: { currentTarget: HTMLElement }) => { if (event.currentTarget.getAttribute("aria-expanded") !== "true") delete event.currentTarget.dataset.pointer; },
  };

  const field = chips
    ? <Popover.Anchor asChild>
      <div ref={element => { box.current = element; }} className={cn("dash-input dash-chips", open && "is-open", busy && "is-busy", invalid && "is-invalid")}>
        {chosen.length ? <ul className="dash-chips-list" aria-label={t("Chosen for {setting}", { setting: label })}>
          {chosen.map(entry => <li key={entry} className={cn("dash-chip", look === "member" && "is-person")}>
            {name(entry, undefined, "chip")}
            {/* For a pointer: the keyboard takes one off in the list, or with Backspace in its search. */}
            <button type="button" tabIndex={-1} className="dash-chip-x" aria-label={t("Remove {name}", { name: plainName(entry) })}
              onClick={event => { event.stopPropagation(); if (!busy) onChange(chosen.filter(other => other !== entry)); }}><X aria-hidden="true" /></button>
          </li>)}
        </ul> : <span className="dash-pick-none dash-chips-hint">{placeholder}</span>}
        <span id={chosenId} className="sr-only">{chosen.map(plainName).join(", ")}</span>
        <Popover.Trigger asChild>
          <button id={id} type="button" role="combobox" className="dash-chips-open" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
            aria-invalid={invalid || undefined} aria-disabled={busy || undefined} aria-describedby={[chosen.length ? chosenId : "", describedBy ?? ""].filter(Boolean).join(" ") || undefined} {...pointer}>
            <ChevronDown className="dash-pick-arrow" aria-hidden="true" />
          </button>
        </Popover.Trigger>
      </div>
    </Popover.Anchor>
    : <Popover.Trigger asChild>
      <button ref={element => { box.current = element; }} id={id} type="button" role="combobox" className="dash-input dash-pick dash-focus" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-invalid={invalid || undefined} aria-disabled={busy || undefined} aria-describedby={describedBy} {...pointer}>
        <span className="dash-pick-value">
          {first === undefined ? <span className="dash-pick-none">{placeholder}</span>
            : waiting ? <span className="dash-pick-none">{words.loading}</span>
            : <>{name(first)}{chosen.length > 1 ? <span className="dash-pick-more">+{chosen.length - 1}</span> : null}</>}
        </span>
        <ChevronDown className="dash-pick-arrow" aria-hidden="true" />
      </button>
    </Popover.Trigger>;

  // No list to pick from (not in that server, or Discord couldn't say): an id can be pasted. A search the server runs
  // keeps its box: the next words may well work.
  const failed = remote ? Boolean(error) : !known && !waiting;
  let note: ReactNode = null;
  if (remote && loading && !lines.length) note = <p className="dash-pick-note" role="status">{words.loading}</p>;
  else if (known && !lines.length) note = <p className="dash-pick-note">{typed ? t("Nothing matches.") : remote ? words.type : words.nothing}</p>;
  else if (remote && !typed && words.type) note = <p className="dash-pick-note">{words.type}</p>;
  // A channel's category is a heading over its channels (a page's field, with nothing typed); a screen reader hears it
  // with each channel.
  const groups = inForm && look === "channel" && !typed;

  return <Popover.Root open={open} onOpenChange={show}>
    {field}
    <Popover.Portal>
      <Popover.Content className={cn("dash-pick-menu", chips && "is-chips", inForm && "is-field")} align="start" sideOffset={inForm ? 6 : 4} collisionPadding={8} aria-label={label}
        {...(inForm && place ? { side: place.side, avoidCollisions: false, style: { maxHeight: place.height } } : {})}
        // The focus in its search, its list, or the box to paste into. With a finger, never in a box typed into: its
        // keyboard would come up over the list (`fieldFirst`); the list itself, when it takes the focus, still does.
        onOpenAutoFocus={event => {
          event.preventDefault();
          const to = searchable ? search.current : known ? list.current : paste.current ?? list.current;
          if (to && (fieldFirst() || !(to instanceof HTMLInputElement))) to.focus();
        }}>
        {searchable ? <input ref={search} type="text" role="combobox" className="dash-input dash-pick-search" autoComplete="off" spellCheck={false}
          aria-label={words.search} placeholder={words.search}
          aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-activedescendant={activeId}
          value={query} onChange={event => { setQuery(event.target.value); setActive(0); onQuery?.(event.target.value); }} onKeyDown={keys} /> : null}
        {/* With no list and nothing chosen there are no lines, and an empty box would only be a stop for the Tab key. */}
        {known || lines.length ? <div ref={list} id={listId} role="listbox" className="dash-pick-list" tabIndex={searchable ? undefined : 0} aria-label={t("Choices for {setting}", { setting: label })}
          aria-multiselectable={many || undefined} aria-activedescendant={searchable ? undefined : activeId} onKeyDown={searchable ? undefined : keys}>
          {lines.map((line, index) => {
            const group = groups && line.target?.group ? line.target.group : null;
            const head = group && group !== (lines[index - 1]?.target?.group ?? null) ? <div className="dash-pick-head" aria-hidden="true">{group}</div> : null;
            return <Fragment key={line.key}>
              {head}
              <div id={`${listId}-${index}`} role="option" className={cn("dash-pick-line", look === "member" && "is-person", inForm && line.target?.kind === "thread" && "is-thread")} aria-selected={picked(line)} aria-disabled={blocked(line) || undefined}
                data-active={index === at || undefined} onPointerMove={() => { if (!blocked(line)) setActive(index); }} onClick={() => pick(line)}>
                <span className="dash-pick-value">{line.none ? <span className="dash-pick-name">{none}</span> : name(line.id, line.target, "line")}</span>
                {group ? <span className="sr-only">, {group}</span> : null}
                {look !== "member" && !inForm && lineDetail(line.target, look) ? <span className="dash-pick-detail">{lineDetail(line.target, look)}</span> : null}
                {chips ? <span className={cn("dash-pick-box", picked(line) && "is-on")} aria-hidden="true">{picked(line) ? <Check /> : null}</span>
                  : picked(line) ? <Check className="dash-pick-tick" aria-hidden="true" /> : null}
              </div>
            </Fragment>;
          })}
        </div> : null}
        {!failed
          ? waiting ? <p className="dash-pick-note" role="status">{words.loading}</p> : note
          : <div className="dash-pick-paste">
            {/* No list (not in that server, or Discord couldn't say): an id can still be pasted, and the server checks it. */}
            {/* A page that can't ask for lists at all (a public dashboard's) has `down` empty: it only offers the paste. */}
            {notInServer || words.down ? <p className="dash-pick-note">{notInServer ? words.outside : words.down}
              {!notInServer && onRetry ? <> <button type="button" className="dash-pick-retry dash-focus" onClick={onRetry}>{t("Try again")}</button></> : null}</p> : null}
            {words.pasteLead ? <p className="dash-pick-note is-lead">{words.pasteLead}</p> : null}
            <div className="dash-pick-paste-row">
              <input ref={paste} type="text" className="dash-input" autoComplete="off" aria-label={words.paste} placeholder={words.paste}
                aria-invalid={pasteProblem ? true : undefined} value={pasted} onChange={event => { setPasted(event.target.value); setPasteProblem(""); }}
                onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
              <Button type="button" size="sm" variant="grey" className="dash-btn border border-secondary bg-dc-tile text-dc-strong hover:bg-secondary" disabled={!pasted.trim()} onClick={add}>{t("Add")}</Button>
            </div>
            {pasteProblem ? <p className="dash-pick-problem" role="alert">{pasteProblem}</p> : null}
          </div>}
        {max !== undefined && many && showMax ? <p className="dash-pick-note">{t("Up to {count}.", { count: max })}</p> : null}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
