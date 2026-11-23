import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Apple, Car, ChevronDown, Flag, Gamepad2, Heart, Leaf, Lightbulb, Smile, SmilePlus, Sticker, type LucideIcon } from "lucide-react";
import { Popover } from "radix-ui";
import { pageCustomEmoji } from "@shared/pages/field-values";
import { cn } from "@/lib/utils";
import { usePageHost, type ServerEmojiList } from "./host";
import { useAvatar } from "./avatar-queue";
import { imageUrl } from "./format";
import { fieldFirst } from "./room";
import { Tip } from "./tip";

/**
 * An emoji (kit 4, `<Field type="emoji">`), Discord's emoji picker in a popover from a field: a search box, the
 * server's own emojis first, then the unicode ones by Discord's categories, a row of category marks to jump with, and
 * at the foot the emoji the pointer or the keyboard is on with its `:name:`. The unicode list is a chunk of its own
 * (emoji-data.ts, about 70 KB, 24 KB zipped), loaded the first time a picker opens, never with the page. Server emojis
 * come from the server (managers only; the preview's test server), each picture through the image proxy, loaded only
 * when it comes into view; a member's form lists the unicode ones only. The method gets the emoji as text: the
 * character, or `<:name:id>` (`<a:name:id>` when it moves), what `send` takes and Message draws.
 *
 * For the keyboard the search box holds the focus and the arrows move over the grid (as Discord's do), Enter picks;
 * on a phone the box doesn't take the focus as the picker opens, so its keyboard doesn't cover the grid.
 */

export interface UnicodeEmoji { char: string; code: string; name: string }
export interface UnicodeGroup { id: string; emojis: UnicodeEmoji[] }

let unicode: Promise<UnicodeGroup[]> | null = null;
let unicodeNow: UnicodeGroup[] | null = null;
/** The unicode emojis, loaded once for the whole page (and kept), in Discord's categories. */
export function loadUnicode(): Promise<UnicodeGroup[]> {
  unicode ??= import("./emoji-data").then(module => {
    unicodeNow = module.EMOJI_GROUPS.map(group => ({ id: group.id, emojis: group.emojis.map(line => {
      const [char = "", code = "", name = ""] = line.split("\t");
      return { char, code, name };
    }) }));
    return unicodeNow;
  }, error => { unicode = null; throw error; });
  return unicode;
}

/**
 * A server emoji's picture in the picker and its field (security a2, finding 4): through the image proxy by the app's
 * one picture queue (avatar-queue.ts), as people's pictures are: three at a time, only those on screen (in the
 * picker's grid, only the lines scrolled into view), a "slow down" asked again a second later, each address once for
 * the tab. So opening a server with many emojis never spends the viewer's whole burst of pictures. While it waits, an
 * empty place of its size; one that can't load is its `:name:`.
 */
export function QueuedEmoji({ emoji, className, named = false }: { emoji: { id: string; name: string; animated: boolean }; className?: string; named?: boolean }) {
  const { imageHost } = usePageHost();
  const at = useRef<HTMLSpanElement>(null);
  const src = imageUrl(`https://cdn.discordapp.com/emojis/${emoji.id}.${emoji.animated ? "gif" : "webp"}?size=96`, imageHost);
  const state = useAvatar(src, at);
  // Hidden from screen readers: every place it draws says its `:name:` in words (the grid's option, the field's value,
  // the picker's foot). `named` writes the name in its place when the picture can't load (the grid, where nothing else does).
  return <span ref={at} className={cn("dash-emoji-img", className)} data-state={state.status} aria-hidden="true">
    {state.status === "shown" ? <img src={state.url} alt="" draggable={false} />
      : state.status === "letter" && named ? <span className="dash-emoji-name-only">:{emoji.name}:</span> : null}
  </span>;
}

/** A server emoji as a field sends it: `<:name:id>`, or `<a:name:id>` when it moves. */
export const customText = (emoji: { id: string; name: string; animated: boolean }) => `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>`;
/** A server emoji in a field's value, read back by the server's own pattern (`pageCustomEmoji`), so both agree. */
export function readCustom(value: string): { name: string; id: string; animated: boolean } | null {
  const trimmed = value.trim();
  const found = pageCustomEmoji(trimmed);
  return found ? { ...found, animated: trimmed.startsWith("<a:") } : null;
}

/** What typed words find: a unicode emoji by its `:name:` or its words, a server emoji by its name. */
export function emojiMatches(query: string, item: { code: string; name: string }): boolean {
  const q = query.trim().toLowerCase().replace(/^:+|:+$/g, "").replace(/\s+/g, " ");
  if (!q) return true;
  return item.code.toLowerCase().includes(q.replace(/ /g, "_")) || item.name.toLowerCase().includes(q);
}

/** One emoji of the grid: a server's or a unicode one, with what it sends and its name. */
interface Item { key: string; text: string; code: string; name: string; custom?: { id: string; name: string; animated: boolean } }
interface Section { id: string; label: string; icon: LucideIcon; items: Item[]; server?: { name: string; iconUrl?: string | null } }
const COLUMNS = 8;
const GROUP_ICONS: Record<string, LucideIcon> = { server: Sticker, people: Smile, nature: Leaf, food: Apple, activities: Gamepad2, travel: Car, objects: Lightbulb, symbols: Heart, flags: Flag };

export function EmojiField({ id, labelId, value, busy, invalid, describedBy, required, onChange }: {
  id: string; labelId: string; value: string; busy: boolean; invalid?: boolean; describedBy?: string; required: boolean; onChange: (next: string) => void;
}) {
  const host = usePageHost();
  const { t } = host;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLButtonElement>(null);
  const valueId = `${id}-value`;
  // The unicode list, loaded when the browser is idle once a form with an emoji field draws: the field says the
  // emoji's `:name:` from the start, and the picker opens at once.
  const [, setLoaded] = useState(unicodeNow !== null);
  useEffect(() => {
    if (unicodeNow) return;
    let live = true;
    const go = () => void loadUnicode().then(() => { if (live) setLoaded(true); }, () => {});
    const idle = typeof requestIdleCallback === "function" ? requestIdleCallback(go, { timeout: 2000 }) : null;
    const timer = idle === null ? setTimeout(go, 300) : null;
    return () => {
      live = false;
      if (idle !== null) cancelIdleCallback(idle);
      if (timer !== null) clearTimeout(timer);
    };
  }, []);
  // The server's emojis: a manager's page, never a member's (the route is for managers) nor a public dashboard's.
  const server = host.useServerEmojis && host.tree.access !== "member" ? host.useServerEmojis(open) : null;
  const custom = readCustom(value);
  const shown: ReactNode = !value ? <span className="dash-pick-none">{t("Pick an emoji")}</span>
    : custom ? <><QueuedEmoji emoji={custom} className="dash-emoji-chosen" /><bdi className="dash-pick-name">:{custom.name}:</bdi></>
      : <><span className="dash-emoji-chosen is-text">{value}</span><bdi className="dash-pick-name">{nameOf(value)}</bdi></>;
  return <Popover.Root open={open} onOpenChange={next => {
    if (next && busy) return;
    if (next) void loadUnicode().catch(() => {});
    setOpen(next);
  }}>
    <Popover.Trigger asChild>
      <button ref={box} id={id} type="button" className="dash-input dash-pick dash-emoji-pick dash-focus" aria-haspopup="dialog" aria-expanded={open} aria-labelledby={`${labelId} ${valueId}`}
        aria-invalid={invalid || undefined} aria-disabled={busy || undefined} aria-describedby={describedBy}
        onPointerEnter={() => void loadUnicode().catch(() => {})}>
        <span id={valueId} className="dash-pick-value">{shown}</span>
        {value ? <ChevronDown className="dash-pick-arrow" aria-hidden="true" /> : <SmilePlus className="dash-pick-arrow" aria-hidden="true" />}
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      {/* Under its field, or over it with more room there; kept inside the screen sideways (a phone is narrower than it). */}
      <Popover.Content className="dash-pick-menu is-field dash-emoji-menu" align="start" sideOffset={6} collisionPadding={8} aria-label={t("Choose an emoji")}
        onOpenAutoFocus={event => {
          event.preventDefault();
          const root = event.currentTarget as HTMLElement;
          (fieldFirst() ? root.querySelector<HTMLElement>(".dash-emoji-search") : root.querySelector<HTMLElement>(".dash-emoji-grid"))?.focus({ preventScroll: true });
        }}>
        <EmojiPicker value={value} server={server} required={required} onPick={next => { onChange(next); setOpen(false); }} />
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

/** A server's picture as a small square (its first letters when it has none), as Discord marks a server's emojis. */
function ServerMark({ server }: { server: { name: string; iconUrl?: string | null } }) {
  const [broken, setBroken] = useState(false);
  const letters = server.name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0] ?? "").join("");
  return <span className="dash-emoji-server" aria-hidden="true">
    {server.iconUrl && !broken ? <img src={server.iconUrl} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} /> : letters}
  </span>;
}

/** A unicode emoji's `:name:`, once the list is in (else nothing: the emoji says enough). */
/**
 * Kit 5, round 3: the words a closed emoji field shows after the emoji, its `:name:` (a server emoji's, or a unicode
 * one's once the list is in), so a FieldList can size its cell to them (field-list.tsx).
 */
export function emojiWords(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const custom = readCustom(value);
  return custom ? `:${custom.name}:` : nameOf(value);
}

function nameOf(value: string): string {
  for (const group of unicodeNow ?? []) for (const emoji of group.emojis) if (emoji.char === value) return `:${emoji.code}:`;
  return "";
}

function EmojiPicker({ value, server, required, onPick }: { value: string; server: ServerEmojiList | null; required: boolean; onPick: (next: string) => void }) {
  const host = usePageHost();
  const { t } = host;
  const [groups, setGroups] = useState<UnicodeGroup[] | null>(unicodeNow);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const listId = useId();
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (groups) return;
    let live = true;
    loadUnicode().then(loaded => { if (live) setGroups(loaded); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [groups]);

  const sections = useMemo<Section[]>(() => {
    const words: Record<string, string> = {
      server: t("Server emojis"), people: t("People"), nature: t("Nature"), food: t("Food"), activities: t("Activities"),
      travel: t("Travel"), objects: t("Objects"), symbols: t("Symbols"), flags: t("Flags"),
    };
    const all: Section[] = [];
    const own = (server?.emojis ?? []).map(emoji => ({ key: `c${emoji.id}`, text: customText(emoji), code: emoji.name, name: emoji.name, custom: emoji }));
    // Discord's own picker heads a server's emojis with the server: its picture and its name.
    if (own.length) all.push({ id: "server", label: host.server?.name ?? words.server!, icon: GROUP_ICONS.server!, items: own, ...(host.server ? { server: host.server } : {}) });
    for (const group of groups ?? []) all.push({ id: group.id, label: words[group.id] ?? group.id, icon: GROUP_ICONS[group.id] ?? Smile, items: group.emojis.map(emoji => ({ key: emoji.char, text: emoji.char, code: emoji.code, name: emoji.name })) });
    return all;
  }, [server?.emojis, groups, t, host.server]);
  const typed = query.trim();
  // While something is typed: what matches, in one grid, the server's first.
  const shown = useMemo<Section[]>(() => (typed ? [{ id: "found", label: t("Results"), icon: Smile, items: sections.flatMap(section => section.items.filter(item => emojiMatches(typed, item))) }] : sections), [sections, typed, t]);
  const items = useMemo(() => shown.flatMap(section => section.items), [shown]);
  // The grid's lines across its sections: what the up and down arrows move along.
  const lines = useMemo(() => {
    const out: number[][] = [];
    let at = 0;
    for (const section of shown) {
      for (let start = 0; start < section.items.length; start += COLUMNS) out.push(Array.from({ length: Math.min(COLUMNS, section.items.length - start) }, (_, column) => at + start + column));
      at += section.items.length;
    }
    return out;
  }, [shown]);
  const lit = active >= 0 && active < items.length ? active : -1;
  const activeId = lit >= 0 ? `${listId}-${lit}` : undefined;

  // The grid is drawn once per list; the lit emoji is marked on the page itself, so a move of the pointer redraws
  // only the foot, not 1,800 emojis.
  useLayoutEffect(() => {
    const root = grid.current;
    if (!root) return;
    root.querySelector("[data-active]")?.removeAttribute("data-active");
    if (activeId) {
      const at = root.querySelector<HTMLElement>(`#${CSS.escape(activeId)}`);
      at?.setAttribute("data-active", "");
      at?.scrollIntoView({ block: "nearest" });
    }
  }, [activeId, items]);

  const move = (key: string) => {
    if (!items.length) return;
    if (lit < 0) { setActive(0); return; }
    const row = lines.findIndex(line => line.includes(lit));
    const column = lines[row]!.indexOf(lit);
    if (key === "ArrowRight") setActive(Math.min(items.length - 1, lit + 1));
    else if (key === "ArrowLeft") setActive(Math.max(0, lit - 1));
    else {
      const next = lines[row + (key === "ArrowDown" ? 1 : -1)];
      if (next) setActive(next[Math.min(column, next.length - 1)]!);
    }
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const key = rtl && event.key === "ArrowLeft" ? "ArrowRight" : rtl && event.key === "ArrowRight" ? "ArrowLeft" : event.key;
    if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(key)) { event.preventDefault(); move(key); }
    else if (event.key === "Enter" || (event.key === " " && event.currentTarget === grid.current)) {
      event.preventDefault();
      if (lit >= 0) onPick(items[lit]!.text);
    }
  };
  const jump = (section: string) => {
    setQuery("");
    setActive(-1);
    requestAnimationFrame(() => grid.current?.querySelector<HTMLElement>(`[data-section="${section}"]`)?.scrollIntoView({ block: "start" }));
  };

  const cells = useMemo(() => {
    let at = 0;
    return shown.map(section => {
      const start = at;
      at += section.items.length;
      const headId = `${listId}-h-${section.id}`;
      return <div key={section.id} role="group" aria-labelledby={headId} data-section={section.id} className="dash-emoji-section">
        <div id={headId} className="dash-emoji-head">{section.server ? <ServerMark server={section.server} /> : <section.icon aria-hidden="true" />}<bdi>{section.label}</bdi></div>
        <div className="dash-emoji-cells">
          {section.items.map((item, index) => <div key={item.key} id={`${listId}-${start + index}`} role="option" aria-selected={item.text === value} aria-label={item.custom ? `:${item.name}:` : item.name}
            className={cn("dash-emoji-cell", item.text === value && "is-on")} data-at={start + index}
            onPointerDown={event => event.preventDefault()} onClick={() => onPick(item.text)}>
            {item.custom ? <QueuedEmoji emoji={item.custom} named /> : <span aria-hidden="true">{item.text}</span>}
          </div>)}
        </div>
      </div>;
    });
  }, [shown, listId, value, onPick]);

  const current = lit >= 0 ? items[lit] : undefined;
  const loading = !groups && !failed;
  return <>
    <div className="dash-emoji-top">
      <input type="text" role="combobox" className="dash-input dash-pick-search dash-emoji-search" autoComplete="off" spellCheck={false} placeholder={t("Find an emoji")} aria-label={t("Find an emoji")}
        aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-activedescendant={activeId}
        value={query} onChange={event => { setQuery(event.target.value); setActive(event.target.value.trim() ? 0 : -1); }} onKeyDown={keys} />
      {!typed && sections.length > 1 ? <div className="dash-emoji-tabs" role="toolbar" aria-label={t("Categories")}>
        {sections.map(section => <Tip key={section.id} text={() => ({ main: section.label })}>
          <button type="button" className="dash-emoji-tab dash-focus" aria-label={section.label} onClick={() => jump(section.id)}>
            {section.server ? <ServerMark server={section.server} /> : <section.icon aria-hidden="true" />}
          </button>
        </Tip>)}
      </div> : null}
    </div>
    <div ref={grid} id={listId} role="listbox" tabIndex={-1} className="dash-emoji-grid" aria-label={t("Emojis")} aria-activedescendant={activeId} onKeyDown={keys}
      onPointerMove={event => {
        const at = (event.target as HTMLElement).closest<HTMLElement>("[data-at]")?.dataset.at;
        if (at !== undefined && Number(at) !== lit) setActive(Number(at));
      }}>
      {cells}
      {loading ? <p className="dash-pick-note" role="status">{t("Loading emojis…")}</p> : null}
      {failed ? <p className="dash-pick-note">{t("Couldn't load the emojis.")} <button type="button" className="dash-pick-retry dash-focus" onClick={() => { setFailed(false); setGroups(null); }}>{t("Try again")}</button></p> : null}
      {!loading && typed && !items.length ? <p className="dash-pick-note">{t("Nothing matches.")}</p> : null}
      {server?.loading && !typed ? <p className="dash-pick-note" role="status">{t("Loading the server's emojis…")}</p> : null}
    </div>
    <div className="dash-emoji-foot">
      {current ? <>
        <span className="dash-emoji-big" aria-hidden="true">{current.custom ? <QueuedEmoji emoji={current.custom} /> : current.text}</span>
        <bdi className="dash-emoji-name">:{current.code}:</bdi>
      </> : <span className="dash-emoji-name is-quiet">{t("Pick an emoji")}</span>}
      {!required && value ? <button type="button" className="dash-cal-link dash-focus dash-emoji-clear" onClick={() => onPick("")}>{t("Clear emoji")}</button> : null}
    </div>
  </>;
}
