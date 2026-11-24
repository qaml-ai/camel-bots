import { createContext, Fragment, useContext, useLayoutEffect, type ReactNode, type RefObject } from "react";
import { ChevronRight } from "lucide-react";
import { isPageNode, resolveProps, resolveValue, type PageFormat, type PageNode, type PageResolver } from "@shared/pages";
import { cn } from "@/lib/utils";
import { Avatar, DiscordLinkView, PersonTime, text } from "./cells";
import { formatPageValue, knownZone, plain } from "./format";
import { dataIndexes, useFetchRow, usePageHost } from "./host";
import { ChannelMentions, MarkdownLine, RoleMentions, Spoiler } from "./markdown-view";
import { isCut, Tip } from "./tip";

/**
 * How a List's row is laid out (docs/design/pages.md, Kit 2; spec 13.1), and a message in a window or a section
 * (13.5). Nothing in the tree says it: the renderer looks at the kind of each part, in the order written.
 *
 * A row that starts with a Person is drawn like a Discord message: the picture in a column of its own, the name and its
 * time on the first line, the person's `detail` in small grey under them, the rest under that. The time wraps under
 * the name whole and is cut only when the line is narrower than the time itself. Its Tags and Buttons go to the
 * right in their own columns once its card has the room (720px with one of them, 840px with both), and line up down the
 * list. Under that the Buttons go under the words and the Tags sit at the right of the name's line; on a phone a list
 * keeps them there only when they fit beside every row's name and whole time, else every row has them at the end of
 * its detail's line, or on a line of their own under the name (`useMessageTags`).
 *
 * A row that starts with anything else stays parts one under another, with four rules: Buttons that follow each other
 * share a line, small parts that follow each other share a line joined by " · ", a Tag sits at the right end of the
 * first line, and the Buttons written last go to a column at the right once the row has 560px of room (index.css),
 * under the words below that.
 *
 * Every row that opens a window ends on a chevron, with Buttons or without (2026-11-24: staff couldn't tell that a row
 * with Buttons opens). In a message it sits on the name's line, and in the wide shape level with the picture and the
 * Buttons; in another row that shows Buttons or a switch, by its first line. Buttons keep their width on a phone.
 *
 * Parts a row draws as it always did come back through `draw` (render.tsx), so this file needs nothing of it.
 */

export type Draw = (node: PageNode, key: number) => ReactNode;

/** A part that joins the " · " line: a small Text, a DiscordLink. */
export const isSmall = (node: PageNode) => node.t === "DiscordLink" || (node.t === "Text" && node.p?.size !== undefined && !("args" in node.p.size) && "lit" in node.p.size && node.p.size.lit === "sm" && node.p?.quote === undefined && node.p?.title === undefined);
/**
 * A fact (`<Section title fact>`, spec 7.7): a small label over one Text, Tag, DiscordLink or Person. A hand-made one
 * the compiler would not have made (no title, two parts, a Button inside) is a plain Section.
 */
export const isFact = (node: PageNode) => node.t === "Section" && node.p?.fact !== undefined && node.p?.title !== undefined
  && kidsOf(node).length === 1 && ["Text", "Tag", "DiscordLink", "Person"].includes(kidsOf(node)[0]!.t);
/** Whether a fact is drawn in a row of facts (a `<dl>` around them), or alone (a `<dl>` of one). */
export const FactsContext = createContext(false);

/** Someone's words: a `<Text quote>`. */
export const isQuote = (node: PageNode) => node.t === "Text" && node.p?.quote !== undefined;
const kidsOf = (node: PageNode | undefined) => (node?.c ?? []).filter(isPageNode);

/**
 * The parts of a row as written: the root's own when it is a Section (with no title), else the root alone. A titled
 * Section keeps its heading (render.tsx draws it).
 */
export const rowParts = (root: PageNode | undefined): PageNode[] => (!root ? [] : root.t === "Section" && root.p?.title === undefined ? kidsOf(root) : [root]);

/** A row's Buttons and Switches. In a message row they take the actions' column. */
export const isControl = (node: PageNode) => node.t === "Button" || node.t === "Switch";

/** A Text of the usual size and tone, not a quote, a spoiler or a title: plain words. */
const isPlainText = (node: PageNode) => node.t === "Text" && !isSmall(node) && !isQuote(node) && !isSpoiler(node) && node.p?.title === undefined
  && (node.p?.size === undefined || ("lit" in node.p.size && node.p.size.lit === "md")) && (node.p?.tone === undefined || ("lit" in node.p.tone && node.p.tone.lit === "default"));

/**
 * A list's rows' shape, decided once from the template as written, so every row of the list lines up even when `when`
 * hides some row's buttons: whether its rows start with a person, have a Tag, have Buttons, and open a window with
 * a chevron at the end.
 *
 * For a row that does not start with a Person: `ends`, whether its last Buttons can take a column of their own
 * (`endButtons`), so every row's Tag follows its first line's words, with that row's Buttons shown or not (index.css);
 * and `name`, whether its first part is its name: plain words that always show, with a line of words or small print
 * under them, drawn in the strong colour at 500 as a Discord list row's name over its quieter lines (the boards'
 * record, `.m-case-line b`). Words with only a Tag or Buttons beside them (a report's message and its Remove it) are
 * no name over anything, and a row of one Text is a list of lines: both keep their plain look.
 */
export interface RowShape { person: boolean; tag: boolean; acts: boolean; go: boolean; ends: boolean; name: boolean }
export function rowShape(root: PageNode | undefined, opens: boolean): RowShape {
  const parts = rowParts(root);
  const acts = parts.some(isControl);
  const person = parts[0]?.t === "Person";
  const first = parts[0], lines = rowLines(root);
  return {
    person, tag: parts.some(part => part.t === "Tag"), acts, go: opens,
    ends: !person && endButtons(parts).length > 0,
    name: !person && first !== undefined && isPlainText(first) && first.p?.when === undefined && first.p?.unless === undefined && (lines.words || lines.small),
  };
}

/**
 * The Buttons written last in a row that does not start with a Person (the run of Buttons at its end, after at least one
 * other part): they go to the row's right-hand column (index.css). Read from the row as written, so a row never changes
 * its shape while its data loads.
 */
export function endButtons(written: readonly PageNode[]): readonly PageNode[] {
  let start = written.length;
  while (start > 0 && isControl(written[start - 1]!)) start--;
  return start > 0 ? written.slice(start) : [];
}

/**
 * The lines a list's rows will have, read from its template as written, for its first load (render.tsx): a row that
 * starts with a Person has its name's line, its detail if written, then its quote or other words and its small print.
 * Any other row has its first line, a second when more words follow, and its small print.
 * `when` is not asked, as the rows' shape never is. Tags and Buttons draw nothing while it loads (C11).
 * A template with no words to read keeps the two lines a loading row always had.
 */
export interface RowLines { person: boolean; detail: boolean; quote: boolean; words: boolean; small: boolean }
export function rowLines(root: PageNode | undefined): RowLines {
  const parts = rowParts(root).filter(part => part.t !== "Tag" && !isControl(part));
  const under = parts.slice(1);
  const readable = parts.some(part => part.t === "Text" || part.t === "DiscordLink" || part.t === "Person");
  return {
    person: parts[0]?.t === "Person",
    detail: parts[0]?.t === "Person" && parts[0].p?.detail !== undefined,
    quote: under.some(isQuote),
    words: under.some(part => isQuote(part) || (part.t === "Text" && !isSmall(part))),
    small: under.some(isSmall) || !readable,
  };
}

/** The classes a list of these rows takes: the shape of its columns (index.css). */
export const shapeClasses = (shape: RowShape) => cn(shape.person && "is-msgs", shape.tag && "has-tag", shape.acts && "has-acts", shape.go && "has-go", shape.ends && "has-ends", shape.name && "has-name");

/** Whether every tagged row has room beside its whole head, with a 32px picture and 12px between columns. */
export function tagsFit(rows: readonly { head: number; tags: number[]; go: boolean }[], width: number): boolean {
  return width <= 0 || rows.every(({ head, tags, go }) => {
    if (!tags.length || (!head && tags.every(tag => tag === 0))) return true;
    const pills = tags.reduce((sum, tag) => sum + tag, 0) + 4 * (tags.length - 1);
    return pills <= 120 && 32 + 12 + head + 12 + pills + (go ? 28 : 0) <= width;
  });
}

function markMessageTags(list: HTMLUListElement) {
  const beside = list.closest('[data-room~="560"]') || Array.from(list.querySelectorAll<HTMLElement>(":scope > .dash-msg")).every(item => {
    const style = getComputedStyle(item);
    const width = item.clientWidth - parseFloat(style.paddingLeft || "0") - parseFloat(style.paddingRight || "0");
    const parts = item.querySelectorAll<HTMLElement>(":scope > .dash-msg-body > .dash-msg-head > *");
    const head = Array.from(parts).reduce((sum, part, i) => sum + part.scrollWidth + (i ? 8 : 0), 0);
    const tags = Array.from(item.querySelectorAll<HTMLElement>(":scope > .dash-msg-tag > .dash-tag"), pill => pill.scrollWidth);
    return tagsFit([{ head, tags, go: item.classList.contains("is-go") }], width);
  });
  const mode = beside ? "beside" : "under";
  if (list.dataset.tags !== mode) list.dataset.tags = mode;
}

/** Measure after each render and when a row's words change on their own. */
export function useMessageTags(at: RefObject<HTMLUListElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const list = at.current;
    if (!list) return;
    if (enabled) markMessageTags(list);
    else delete list.dataset.tags;
  });
  useLayoutEffect(() => {
    const list = at.current;
    if (!list || !enabled) return;
    let active = true;
    let frame: number | null = null;
    const measure = () => {
      if (!active || frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        markMessageTags(list);
      });
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(list);
    const words = typeof MutationObserver === "undefined" ? null : new MutationObserver(measure);
    words?.observe(list, { childList: true, characterData: true, subtree: true });
    void document.fonts?.ready.then(measure, measure);
    return () => {
      active = false;
      observer?.disconnect();
      words?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [at, enabled]);
}

/**
 * A row that opens a window (window.tsx): the whole row is the target, and its name (or first part) is a real button
 * for the keyboard. The row's own press handler opens it, so the button only has to be there.
 */
export interface Opener { opens: true }

/** A part's value, as words: a Text's children through its format; a DiscordLink's name or label. */
function useWords(node: PageNode, scope: { row?: unknown }): { ready: boolean; at: PageResolver } {
  const host = usePageHost();
  const indexes = dataIndexes(node);
  const { states } = host.useData(indexes, useFetchRow());
  const data: unknown[] = [];
  let ready = true;
  for (const index of indexes) {
    const state = states.get(index);
    if (state?.status === "ready") data[index] = state.value;
    else ready = false;
  }
  return { ready, at: { data, config: host.config, row: scope.row } };
}

/** A Text's format, from its resolved props. */
const formatOf = (p: Record<string, unknown>) => (typeof p.format === "string" ? p.format as PageFormat : undefined);
/** Kit 5: the clock a Text's times are shown on (`zone`), from its resolved props: one the browser knows, else the viewer's. */
export const zoneOf = (p: Record<string, unknown>) => knownZone(p.zone);

/** A Text's words, as it shows them: each child through its format (kit 5: on its `zone`'s clock). */
export function textOf(node: PageNode, at: PageResolver, locale: string): string {
  const p = resolveProps(node, at), format = formatOf(p), zone = zoneOf(p);
  return (node.c ?? []).map(child => (isPageNode(child) ? "" : formatPageValue(resolveValue(child, at), format, locale, undefined, zone))).join("");
}

/**
 * A Text's children as they are drawn (spec 9.2), each through `format`: the page's own words (`lit`) in a `<span>`,
 * and each value (a row field, data or a setting, which can hold a stranger's words) in a `<bdi>`, a box of its own
 * direction, so a direction character in it (U+202E) cannot reorder the words around it. A quote does not use it: its
 * words take their direction as a whole (`dir="auto"`), which a `<bdi>` inside would hide from it.
 */
export function textParts(children: PageNode["c"], at: PageResolver, format: PageFormat | undefined, locale: string, zone?: string): ReactNode[] {
  // Kit 4: Discord's markdown, read from the Text's words together (a mark may open in one part and close in another),
  // on one line here; a page's Text draws its blocks (render.tsx).
  if (format === "markdown") {
    const source = (children ?? []).map(child => (isPageNode(child) ? "" : formatPageValue(resolveValue(child, at), format, locale))).join("");
    return [<MarkdownLine key="md" source={source} />];
  }
  return (children ?? []).map((child, index) => {
    if (isPageNode(child)) return null;
    const value = resolveValue(child, at);
    const words = formatPageValue(value, format, locale, undefined, zone);
    // Kit 4: a role id, or a channel id, drawn as Discord's mention of it, named by the server.
    if (format === "role" && !("lit" in child)) return <bdi key={index}><RoleMentions value={value} fallback={words} /></bdi>;
    if (format === "channel" && !("lit" in child)) return <bdi key={index}><ChannelMentions value={value} fallback={words} /></bdi>;
    return "lit" in child ? <span key={index}>{words}</span> : <bdi key={index}>{words}</bdi>;
  });
}

/**
 * One part of a " · " line. A part with nothing to show is left out, with its dot. The dot belongs to the part after it
 * and is drawn in the 16px before it, so a line that wraps never starts or ends on one (index.css cuts the first 16px
 * of the line). The dots are not read out.
 */
function MetaItem({ node, row }: { node: PageNode; row?: unknown }) {
  const { locale } = usePageHost();
  const { ready, at } = useWords(node, { row });
  if (!ready) return null;
  if (node.t === "DiscordLink") {
    const p = resolveProps(node, at);
    const named = node.p?.name !== undefined;
    const name = named ? p.name : undefined;
    if (named ? !plain(name ?? "") || name === null : !p.label) return null;
    return <span className="dash-meta-i"><DiscordLinkView to={{ channel: p.channel, message: p.message, user: p.user }} label={p.label} name={named ? name ?? "" : undefined} kind={node.p?.channel !== undefined ? "channel" : "user"} /></span>;
  }
  if (!textOf(node, at, locale)) return null;
  const p = resolveProps(node, at);
  const words = textParts(node.c, at, formatOf(p), locale, zoneOf(p));
  return <span className={cn("dash-meta-i", p.tone === "success" && "is-success", p.tone === "warning" && "is-warning", p.tone === "danger" && "is-danger")}><span>{isSpoiler(node) ? <Spoiler>{words}</Spoiler> : words}</span></span>;
}

/** Kit 3: `<Text spoiler>`, its words hidden until pressed (markdown-view.tsx). */
export const isSpoiler = (node: PageNode) => node.t === "Text" && node.p?.spoiler !== undefined && "lit" in node.p.spoiler && node.p.spoiler.lit === true;

/** Small parts that follow each other: one line, joined by " · ", wrapping. */
export function MetaLine({ parts, row }: { parts: readonly PageNode[]; row?: unknown }) {
  return <div className="dash-meta">{parts.map((part, index) => <MetaItem key={index} node={part} row={row} />)}</div>;
}

/**
 * Someone's words: a 4px bar, the words 12px from it. In a row, three lines at most; in a window, whole. They take
 * their direction from their own first letter (`dir="auto"`, spec 9.2).
 */
function Quote({ node, row, whole }: { node: PageNode; row?: unknown; whole?: boolean }) {
  const { locale } = usePageHost();
  const { ready, at } = useWords(node, { row });
  if (!ready) return <span className="dash-skel dash-quote-skel" />;
  const words = textOf(node, at, locale);
  if (!words) return null;
  return <blockquote dir="auto" className={cn("dash-quote", whole && "is-whole")}>{isSpoiler(node) ? <Spoiler>{words}</Spoiler> : words}</blockquote>;
}

/**
 * A row's or a message's parts under the name, in the order written: a quote as a quote, small parts as one " · " line,
 * Buttons that follow each other on one line, anything else as it always is.
 */
export function Flow({ parts, written = parts, row, draw, whole, buttons = true }: { parts: readonly PageNode[]; written?: readonly PageNode[]; row?: unknown; draw: Draw; whole?: boolean; buttons?: boolean }) {
  // Keys are where a part was written, so one that `when` shows or hides never moves its neighbours' state.
  const key = (node: PageNode) => written.indexOf(node);
  const out: ReactNode[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (isQuote(part)) { out.push(<Quote key={key(part)} node={part} row={row} whole={whole} />); continue; }
    if (isSmall(part)) {
      let end = i;
      while (parts[end] && isSmall(parts[end]!)) end++;
      out.push(<MetaLine key={key(part)} parts={parts.slice(i, end)} row={row} />);
      i = end - 1;
      continue;
    }
    if (isFact(part)) {
      let end = i;
      while (parts[end] && isFact(parts[end]!)) end++;
      out.push(<dl key={key(part)} className="dash-facts"><FactsContext.Provider value={true}>{parts.slice(i, end).map(fact => <Fragment key={key(fact)}>{draw(fact, key(fact))}</Fragment>)}</FactsContext.Provider></dl>);
      i = end - 1;
      continue;
    }
    if (part.t === "Button" && buttons) {
      let end = i;
      while (parts[end]?.t === "Button") end++;
      out.push(<div key={key(part)} className="dash-btns">{parts.slice(i, end).map(button => <Fragment key={key(button)}>{draw(button, key(button))}</Fragment>)}</div>);
      i = end - 1;
      continue;
    }
    out.push(<Fragment key={key(part)}>{draw(part, key(part))}</Fragment>);
  }
  return <>{out}</>;
}

/** A person's name in a message, as the button that opens the row's window when the row opens one. */
function MessageName({ name, opener }: { name: string; opener?: Opener }) {
  const label = <Tip text={line => (isCut(line) ? { main: name } : null)}><bdi className="dash-msg-name-text">{name}</bdi></Tip>;
  if (!opener) return <span className="dash-msg-name">{label}</span>;
  return <button type="button" className="dash-msg-name dash-open">{label}</button>;
}

/** The name, its whole time on the same line or the next, and the person's detail under them. */
function Head({ person, row, opener }: { person: PageNode; row?: unknown; opener?: Opener }) {
  const { ready, at } = useWords(person, { row });
  const p = ready ? resolveProps(person, at) : {};
  const name = plain(p.name ?? "") || "—";
  const detail = ready && person.p?.detail !== undefined ? text(p.detail) : "";
  const you = useContext(LitRowContext);
  return <>
    <div className="dash-msg-head">
      <MessageName name={ready ? name : "…"} opener={opener} />
      {you ? <YouTag /> : null}
      {person.p?.time !== undefined && ready ? <PersonTime value={p.time} /> : null}
    </div>
    {detail ? <div className="dash-msg-sub"><bdi>{detail}</bdi></div> : null}
  </>;
}

/**
 * Round 5 (critic 2, item 10): the viewer's own row (`highlight`) says so in words, not by its colour alone: a small
 * "You" tag after its name. A row's parts read whether they are in it.
 */
export const LitRowContext = createContext(false);
export function YouTag() {
  const { t } = usePageHost();
  return <span className="dash-you">{t("You")}</span>;
}

/** The picture of a message, in its column. */
function Picture({ person, row }: { person: PageNode; row?: unknown }) {
  const { ready, at } = useWords(person, { row });
  const p = ready ? resolveProps(person, at) : {};
  return <div className="dash-msg-pic"><Avatar name={plain(p.name ?? "") || "—"} src={ready ? p.avatar : null} waiting={!ready} className="dash-msg-avatar" /></div>;
}

/** The chevron at the end of a row that opens a window. */
export const Chevron = () => <span className="dash-msg-go" aria-hidden="true"><ChevronRight /></span>;

/**
 * A List's row that starts with a Person (13.1): its parts, already without those `when` hides. Its Tags and Buttons
 * go to their own cells. A row that opens a window ends on a chevron. The whole row is the target and the name
 * is its button.
 */
export function MessageRow({ parts, written = parts, row, shape, draw, opener, go }: { parts: readonly PageNode[]; written?: readonly PageNode[]; row?: unknown; shape: RowShape; draw: Draw; opener?: Opener; go?: boolean }) {
  const key = (node: PageNode) => written.indexOf(node);
  const person = parts[0]!;
  const tags = parts.filter(part => part.t === "Tag");
  const buttons = parts.filter(isControl);
  const rest = parts.slice(1).filter(part => part.t !== "Tag" && !isControl(part));
  return <>
    <Picture person={person} row={row} />
    <div className="dash-msg-body">
      <Head person={person} row={row} opener={opener} />
      <Flow parts={rest} written={written} row={row} draw={draw} />
    </div>
    {shape.tag ? <div className="dash-msg-tag">{tags.map(tag => <Fragment key={key(tag)}>{draw(tag, key(tag))}</Fragment>)}</div> : null}
    {shape.acts ? <div className="dash-msg-acts">{buttons.map(button => <Fragment key={key(button)}>{draw(button, key(button))}</Fragment>)}</div> : null}
    {go ? <Chevron /> : null}
  </>;
}

/**
 * A row that does not start with a Person: parts one under another, small parts on one " · " line, Buttons that
 * follow each other on one line, a Tag at the right end of the first line, and the Buttons written last in a cell of
 * their own after the words (`dash-row-end`: under them, or at the right with room). On a row that opens a window, its
 * first part is the button that opens it and a chevron marks its end.
 */
export function PlainRow({ parts, written = parts, row, draw, opener, go }: { parts: readonly PageNode[]; written?: readonly PageNode[]; row?: unknown; draw: Draw; opener?: Opener; go?: boolean }) {
  const key = (node: PageNode) => written.indexOf(node);
  const last = endButtons(written);
  const ends = parts.filter(part => last.includes(part));
  const words = parts.filter(part => !last.includes(part));
  const end = ends.length ? <div className="dash-btns dash-row-end">{ends.map(button => <Fragment key={key(button)}>{draw(button, key(button))}</Fragment>)}</div> : null;
  const tags = words.filter(part => part.t === "Tag");
  const you = useContext(LitRowContext);
  // A row with neither: its parts as they always stood, with the two "follow each other" rules.
  if (!tags.length && !opener && !you) return <><div className="dash-row"><Flow parts={words} written={written} row={row} draw={draw} /></div>{end}</>;
  const rest = words.filter(part => part.t !== "Tag");
  const [first, ...after] = rest;
  // A spoiler's words are a button of their own, so a row that opens a window gets a hidden button for the keyboard.
  const lead = !first ? null : opener && first.t === "Text" && !isQuote(first) && !isSpoiler(first) ? <OpenLead node={first} row={row} /> : <>
    {isSmall(first) || isQuote(first) ? <Flow parts={[first]} written={written} row={row} draw={draw} /> : draw(first, key(first))}
    {opener ? <OpenHidden /> : null}
  </>;
  return <>
    <div className="dash-row-body">
      {first || tags.length ? <div className="dash-row-first">
        <div className="dash-row-lead">{lead}{you ? <YouTag /> : null}</div>
        {tags.length ? <div className="dash-row-tags">{tags.map(tag => <Fragment key={key(tag)}>{draw(tag, key(tag))}</Fragment>)}</div> : null}
      </div> : null}
      <Flow parts={after} written={written} row={row} draw={draw} />
    </div>
    {end}
    {go ? <Chevron /> : null}
  </>;
}

/** A row's first Text, as the real button that opens its window: its words, underlined on hover and focus. */
function OpenLead({ node, row }: { node: PageNode; row?: unknown }) {
  const { locale } = usePageHost();
  const { ready, at } = useWords(node, { row });
  const p = ready ? resolveProps(node, at) : {};
  return <button type="button" className={cn("dash-open dash-open-lead", p.size === "sm" && "is-sm", p.tone === "muted" && "is-muted")}>{ready ? textParts(node.c, at, formatOf(p), locale, zoneOf(p)) : "…"}</button>;
}
/** For a row whose first part cannot be a button (a link, a tile, a titled Section): a button for the keyboard only. */
export function OpenHidden() {
  const { t } = usePageHost();
  return <button type="button" className="dash-open sr-only">{t("Open")}</button>;
}

/**
 * A message outside a row (13.5): in a Window's body or a Section, a Person with `time` and a `<Text quote>` written
 * right after it. It is that Person, the quote, and every Text and DiscordLink after the quote up to a part of another
 * kind; drawn as a row is from 560px (a 40px picture, the name and its time, the rest under the name), with no tag or
 * button columns, the quote whole. Decided from the tree as written, so nothing jumps while data loads.
 */
export function messageLength(parts: readonly PageNode[], at: number): number {
  const person = parts[at];
  if (person?.t !== "Person" || person.p?.time === undefined || !parts[at + 1] || !isQuote(parts[at + 1]!)) return 0;
  let end = at + 2;
  while (parts[end] && (parts[end]!.t === "Text" || parts[end]!.t === "DiscordLink")) end++;
  return end - at;
}
export function MessageBlock({ parts, row, draw }: { parts: readonly PageNode[]; row?: unknown; draw: Draw }) {
  const [person, ...rest] = parts;
  return <div className="dash-msg is-block">
    <Picture person={person!} row={row} />
    <div className="dash-msg-body">
      <Head person={person!} row={row} />
      <Flow parts={rest} row={row} draw={draw} whole />
    </div>
  </div>;
}
