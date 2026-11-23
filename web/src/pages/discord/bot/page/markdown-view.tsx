import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { Hash, Lock } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { chatTime, clockOf, dateFormat, imageUrl, relativeFormat } from "./format";
import { usePageHost } from "./host";
import { flatInline, parseInline, parseMarkdown, parsePageMarkdown, plainText, type MdBlock, type MdInline, type MdTimeStyle } from "./markdown";
import { NamelessContext, useMentions } from "./mentions";
import { Tip, TIP } from "./tip";

/**
 * Discord's markdown drawn (docs/design/pages.md, Kit 3; spec 6), from markdown.ts's tree into React elements: every
 * word a text child, no HTML. Links are link-coloured words with no href (a page still holds no web address); the
 * address is the words' tip. Mentions are Discord's pills, named by the server (mentions.tsx). The look is the
 * `dash-dcm-*` rules in index.css.
 */

export { chatTime, clockOf };

/** A time as Discord writes `<t:unix:style>`, in the viewer's own language and time zone. Formatters are cached (format.ts). */
export function discordTimestamp(at: number, style: MdTimeStyle, locale: string, now = Date.now()): string {
  const date = new Date(at);
  const format = (options: Intl.DateTimeFormatOptions) => dateFormat(locale, options).format(date);
  const time = (seconds: boolean) => clockOf(locale, seconds).format(date);
  switch (style) {
    case "t": return time(false);
    case "T": return time(true);
    case "d": return format({ year: "numeric", month: "2-digit", day: "2-digit" });
    case "D": return format({ year: "numeric", month: "long", day: "numeric" });
    case "F": return `${format({ weekday: "long", year: "numeric", month: "long", day: "numeric" })} ${time(false)}`;
    case "R": return relativeTime(at, now, locale);
    default: return `${format({ year: "numeric", month: "long", day: "numeric" })} ${time(false)}`;
  }
}

/** "in 2 hours", "3 days ago": the largest unit that says it, at the points Discord moves from one to the next. */
export function relativeTime(at: number, now: number, locale: string): string {
  const diff = at - now, abs = Math.abs(diff) / 1000;
  const rtf = relativeFormat(locale, "always");
  const units: Array<[Intl.RelativeTimeFormatUnit, number, number]> = [["second", 1, 45], ["minute", 60, 45 * 60], ["hour", 3600, 22 * 3600], ["day", 86400, 26 * 86400], ["month", 30.44 * 86400, 320 * 86400]];
  for (const [unit, size, below] of units) if (abs < below) return rtf.format(Math.round(diff / 1000 / size) || 0, unit);
  return rtf.format(Math.round(diff / 1000 / (365.25 * 86400)), "year");
}

/**
 * An emoji in words: a flag, a keycap, or a picture character shown as one (with U+FE0F, or one drawn as a picture by
 * default), with its skin tone and its joined parts. "©" and "™" stay words.
 */
const EMOJI = /\p{Regional_Indicator}{2}|[#*0-9]️?⃣|\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?(?:‍\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?)*/gu;
const isShownAsEmoji = (sequence: string) => sequence.length > 1 || /\p{Emoji_Presentation}/u.test(sequence);

/** Words with their emoji a little larger than the letters, as Discord draws them. */
function Words({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let from = 0;
  for (const m of text.matchAll(EMOJI)) {
    if (!isShownAsEmoji(m[0])) continue;
    const at = m.index ?? 0;
    if (at > from) out.push(text.slice(from, at));
    out.push(<span key={at} className="dash-dcm-uemoji">{m[0]}</span>);
    from = at + m[0].length;
  }
  if (!out.length) return <>{text}</>;
  if (from < text.length) out.push(text.slice(from));
  return <>{out}</>;
}

/** Whether these blocks are only emoji (and spaces), 30 at most: Discord draws them large. */
export function isOnlyEmoji(blocks: readonly MdBlock[]): boolean {
  if (blocks.length !== 1 || blocks[0]!.k !== "p") return false;
  let count = 0;
  for (const node of blocks[0]!.c) {
    if (node.k === "emoji") { count++; continue; }
    if (node.k !== "text") return false;
    const rest = node.v.replace(EMOJI, sequence => (isShownAsEmoji(sequence) ? (count++, "") : sequence));
    if (rest.trim()) return false;
  }
  return count > 0 && count <= 30;
}

/**
 * `||words||`, and a page's `<Text spoiler>`: hidden until pressed (or Enter or Space), then shown for good in this
 * view, as in Discord. A screen reader hears "Spoiler" until then, and the words after.
 */
export function Spoiler({ children }: { children: ReactNode }) {
  const { t } = usePageHost();
  const [shown, setShown] = useState(false);
  const revealed = useRevealFocus<HTMLSpanElement>(shown);
  if (shown) return <span ref={revealed.ref} tabIndex={-1} className="dash-dcm-spoiler is-shown dash-focus">{children}</span>;
  const show = (event: { currentTarget: HTMLElement }) => { revealed.held(event.currentTarget); setShown(true); };
  const key = (event: KeyboardEvent<HTMLElement>) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); show(event); } };
  return <span role="button" tabIndex={0} aria-label={t("Spoiler")} className="dash-dcm-spoiler dash-focus" onClick={event => { event.stopPropagation(); show(event); }} onKeyDown={key}>
    <span aria-hidden="true" className="dash-dcm-spoiler-in">{children}</span>
  </span>;
}

/**
 * Where the focus goes when a spoiler opens (code review 7): onto the words it showed, so the keyboard and a screen
 * reader stay where they were, never dropped to the page. Only when the spoiler had the focus as it opened.
 */
export function useRevealFocus<T extends HTMLElement>(shown: boolean) {
  const ref = useRef<T>(null);
  const had = useRef(false);
  useEffect(() => {
    if (shown && had.current) { had.current = false; ref.current?.focus({ preventScroll: true }); }
  }, [shown]);
  return { ref, held: (from: HTMLElement) => { had.current = from === document.activeElement || from.contains(document.activeElement); } };
}

/**
 * A tip mounted only once it is wanted (security review b2, finding 2): a page of messages holds hundreds of time chips
 * and links, and a tooltip each would cost more than the chips. The first pointer or focus mounts it, open.
 */
function LazyTip({ text, children }: { text: string; children: ReactElement<{ onPointerEnter?: () => void; onFocus?: () => void }> }) {
  const [wanted, setWanted] = useState(false);
  if (!wanted) return <span className="contents" onPointerEnter={() => setWanted(true)} onFocus={() => setWanted(true)}>{children}</span>;
  return <Tooltip defaultOpen disableHoverableContent>
    <TooltipTrigger asChild>{children}</TooltipTrigger>
    <TooltipContent side="bottom" sideOffset={6} collisionPadding={8} arrow={false} className={TIP}>{text}</TooltipContent>
  </Tooltip>;
}

/** The `#rrggbb` of a Discord colour number; null for none (0, or not a colour). */
export const colorOf = (value: unknown): string | null =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffff ? `#${value.toString(16).padStart(6, "0")}` : null;

/** A name the server sent, without an "@" it may already have; null when it isn't words. */
const bare = (name: unknown) => (typeof name === "string" && name ? name.replace(/^@/, "") : null);

/**
 * A mention, as Discord's pill: a person or a role by the server's name for it, a channel by its name or Discord's "No
 * Access" for one this viewer can't see. One the server couldn't name reads as Discord shows it ("@unknown-user").
 */
function Mention({ node }: { node: Extract<MdInline, { k: "user" | "role" | "channel" | "everyone" | "here" | "command" }> }) {
  const { t } = usePageHost();
  const mentions = useMentions();
  // Kit 5: a Modal's text names no one: a plain pill of the mention's kind. Round 3 (critic 1, item 8): the pill is
  // part of the bot's own words, so it is never in the admin's language: neutral, untranslated placeholders,
  // "@member", "@role" and "#channel", the way Discord's own pill for a mention it can't name looks.
  const nameless = useContext(NamelessContext);
  if (nameless && (node.k === "user" || node.k === "role")) return <span className="dash-dcm-mention">@<bdi>{node.k === "user" ? "member" : "role"}</bdi></span>;
  if (nameless && node.k === "channel") return <span className="dash-dcm-mention"><Hash aria-hidden="true" className="dash-dcm-mention-icon" /><bdi>channel</bdi></span>;
  switch (node.k) {
    case "user": {
      const name = bare(mentions.users?.[node.id]);
      return <span className="dash-dcm-mention">@<bdi>{name ?? t("unknown-user")}</bdi></span>;
    }
    case "role": return <RoleMention id={node.id} />;
    case "channel": return <ChannelMention id={node.id} />;
    case "command": return <span className="dash-dcm-mention">/<bdi>{node.name}</bdi></span>;
    case "everyone": return <span className="dash-dcm-mention">@everyone</span>;
    case "here": return <span className="dash-dcm-mention">@here</span>;
  }
}

/**
 * A role, as Discord's mention draws it: "@Name" in the role's colour on a 10% wash of it, or blurple when the role has
 * no colour; one the server couldn't name (deleted, or not this server's) as Discord's "@deleted-role". Names and
 * colours are the server's (`mentions.roles`), never the bot's data.
 */
export function RoleMention({ id }: { id: string }) {
  const { t } = usePageHost();
  const role = useMentions().roles?.[id];
  const name = bare(role?.name);
  if (!role || !name) return <span className="dash-dcm-mention">@<bdi>{t("deleted-role")}</bdi></span>;
  const color = colorOf(role.color);
  return <span className={cn("dash-dcm-mention", color && "is-role")} style={color ? { "--role": color } as CSSProperties : undefined}>@<bdi>{name}</bdi></span>;
}

/**
 * A channel, as Discord's mention draws it: "#name" by the server's name for it; one this viewer can't see (a member
 * and a channel the whole server can't see), or one the server couldn't name, as Discord's "No Access". Names are the
 * server's (`mentions.channels`), never the bot's data.
 */
export function ChannelMention({ id }: { id: string }) {
  const { t } = usePageHost();
  const name = useMentions().channels?.[id];
  if (typeof name !== "string") return <span className="dash-dcm-mention is-locked"><Lock aria-hidden="true" className="dash-dcm-mention-icon" />{t("No Access")}</span>;
  return <span className="dash-dcm-mention"><Hash aria-hidden="true" className="dash-dcm-mention-icon" /><bdi>{name}</bdi></span>;
}

/** A channel's id in a value: a bare id, or a mention of it (`<#id>`). null for anything else. */
export function channelIdOf(value: unknown): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  const m = /^(?:<#(\d{15,21})>|(\d{15,21}))$/.exec(text);
  return m ? m[1] ?? m[2]! : null;
}

/**
 * Kit 4, `format="channel"`: a channel id, or a list of them, as Discord's channel mentions, as `format="role"` draws
 * roles. A value that isn't one is shown as it came.
 */
export function ChannelMentions({ value, fallback }: { value: unknown; fallback: string }) {
  const values = Array.isArray(value) ? value : [value];
  const ids = values.map(channelIdOf);
  if (!values.length || ids.some(id => id === null)) return <>{fallback}</>;
  return <>{ids.map((id, at) => <Fragment key={at}>{at ? " " : null}<ChannelMention id={id!} /></Fragment>)}</>;
}

/** The words a channel value reads as ("#general", or "No Access"), for a name a screen reader hears. */
export function channelWords(value: unknown, channels: Record<string, string | null> | undefined, locked: string): string | null {
  const values = Array.isArray(value) ? value : [value];
  const ids = values.map(channelIdOf);
  if (!values.length || ids.some(id => id === null)) return null;
  return ids.map(id => { const name = channels?.[id!]; return typeof name === "string" ? `#${name}` : locked; }).join(" ");
}

/** A role's id in a value: a bare id, or a mention of it (`<@&id>`). null for anything else. */
export function roleIdOf(value: unknown): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  const m = /^(?:<@&(\d{15,21})>|(\d{15,21}))$/.exec(text);
  return m ? m[1] ?? m[2]! : null;
}

/**
 * Kit 4, `format="role"` (spec 12): a role id, or a list of them, as Discord's role mentions, one after another. A value
 * that isn't one is shown as it came, as a tab from before kit 4 shows it.
 */
export function RoleMentions({ value, fallback }: { value: unknown; fallback: string }) {
  const values = Array.isArray(value) ? value : [value];
  const ids = values.map(roleIdOf);
  if (!values.length || ids.some(id => id === null)) return <>{fallback}</>;
  return <>{ids.map((id, at) => <Fragment key={at}>{at ? " " : null}<RoleMention id={id!} /></Fragment>)}</>;
}

/** The words a role value reads as ("@Moderators"), for a name a screen reader hears. */
export function roleWords(value: unknown, roles: Record<string, { name: string }> | undefined, deleted: string): string | null {
  const values = Array.isArray(value) ? value : [value];
  const ids = values.map(roleIdOf);
  if (!values.length || ids.some(id => id === null)) return null;
  return ids.map(id => `@${bare(roles?.[id!]?.name) ?? deleted}`).join(" ");
}

/** A page's markdown as plain words (mentions left out): a row's name for a screen reader. */
export const wordsOfMarkdown = (source: string) => plainText(flatInline(parsePageMarkdown(source))).trim();

/**
 * Kit 4: a line's pieces, each cut whole: a word, the spaces or the marks between words, or a pill, code, an emoji, a
 * time or a spoiler. `wraps`: the marks around the piece (bold, a link…), outermost first. `stop`: "…" may follow it
 * (a word or a pill; never a space or a lone ":" or "."). At most `MOST_PIECES`: a line that long never fits a cell,
 * so the rest would only be measured and never shown.
 */
interface LinePiece { wraps: MdInline[]; node: MdInline; stop: boolean }
const MOST_PIECES = 160;
let wordSegments: Intl.Segmenter | null | undefined;
/** Words and the spaces between them, by the browser's own word rules (a Japanese line has words too). */
function wordsOf(text: string): string[] {
  if (wordSegments === undefined) { try { wordSegments = new Intl.Segmenter(undefined, { granularity: "word" }); } catch { wordSegments = null; } }
  const parts = wordSegments ? [...wordSegments.segment(text)].map(one => one.segment) : text.split(/(\s+)/);
  const out: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const blank = !part.trim();
    if (blank && out.length && !out.at(-1)!.trim()) out[out.length - 1] += part;
    else out.push(part);
  }
  return out;
}
/** A line's pieces, and whether there were more than `MOST_PIECES` (then it always ends on "…"). */
export function piecesOf(nodes: readonly MdInline[]): { pieces: LinePiece[]; more: boolean } {
  const out: LinePiece[] = [];
  const walk = (list: readonly MdInline[], wraps: MdInline[]) => {
    for (const node of list) {
      if (out.length > MOST_PIECES) return;
      if (node.k === "text") for (const word of wordsOf(node.v)) out.push({ wraps, node: { k: "text", v: word }, stop: /[\p{L}\p{N}]/u.test(word) });
      else if (node.k === "b" || node.k === "i" || node.k === "u" || node.k === "s" || node.k === "link") walk(node.c, [...wraps, node]);
      else out.push({ wraps, node, stop: true });
    }
  };
  walk(nodes, []);
  return { pieces: out.slice(0, MOST_PIECES), more: out.length > MOST_PIECES };
}
/** A piece drawn inside its marks. */
function pieceOf(piece: LinePiece): ReactNode {
  let out: ReactNode = piece.node.k === "text" ? <Words text={piece.node.v} /> : inline(piece.node);
  for (const mark of [...piece.wraps].reverse()) {
    if (mark.k === "b") out = <strong className="dash-dcm-b">{out}</strong>;
    else if (mark.k === "i") out = <em className="dash-dcm-i">{out}</em>;
    else if (mark.k === "u") out = <u className="dash-dcm-u">{out}</u>;
    else if (mark.k === "s") out = <s className="dash-dcm-s">{out}</s>;
    else if (mark.k === "link") out = <LazyTip text={mark.url}><span className="dash-dcm-link">{out}</span></LazyTip>;
  }
  return out;
}

/**
 * How many pieces show before "…" in `box` (a MarkdownLine), measured on its full copy; null when they all fit. A
 * piece is shown whole or not at all: a pill is never cut, and "…" follows the last word that fits, with no space or
 * lone mark before it. When not even the first piece fits, it shows alone and the line's own "…" cuts it.
 */
export function cutAt(box: HTMLElement, pieces: readonly { stop: boolean }[], more = false): number | null {
  const room = box.clientWidth, left = box.getBoundingClientRect().left;
  const spans = [...box.querySelectorAll<HTMLElement>(":scope > .dash-md-size > [data-piece]")];
  const right = (at: number) => spans[at]!.getBoundingClientRect().right - left;
  if (!spans.length || (!more && right(spans.length - 1) <= room + 0.5)) return null;
  const dots = box.querySelector<HTMLElement>(":scope > .dash-md-size > [data-dots]")?.getBoundingClientRect().width ?? 12;
  for (let count = spans.length; count > 1; count--) {
    if (!pieces[count - 1]!.stop) continue;
    if (right(count - 1) + dots <= room + 0.5) return count;
  }
  return 1;
}

/**
 * Kit 4, a Table cell with `format="markdown"` (spec 7): its marks on one line, cut by whole pieces with "…" where it
 * doesn't fit (`cutAt`), the whole line in the app's tip while it is cut. A full copy, hidden, keeps the cell as wide as
 * the whole line would want and is what is measured, so cutting never changes the width it is cut to.
 */export function MarkdownLine({ source }: { source: string }) {
  const { pieces, more } = useMemo(() => piecesOf(flatInline(parsePageMarkdown(source))), [source]);
  const box = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    let width = -1;
    const fit = () => { width = element.clientWidth; setShown(cutAt(element, pieces, more)); };
    fit();
    void document.fonts?.ready.then(fit);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (element.clientWidth !== width) fit(); });
    observer.observe(element);
    return () => observer.disconnect();
  }, [pieces, more]);
  if (!pieces.length) return null;
  let last = shown ?? pieces.length;
  while (shown !== null && last > 1 && !pieces[last - 1]!.stop) last--;
  return <Tip text={line => (shown !== null ? { main: line.querySelector(".dash-md-size")?.textContent?.replace(/…$/, "") ?? "" } : null)}>
    <span ref={box} className="dash-cell-md">
      <span className="dash-md-size" aria-hidden="true">
        {pieces.map((piece, at) => <span key={at} data-piece="">{pieceOf(piece)}</span>)}
        <span className="dash-md-dots" data-dots="">…</span>
      </span>
      <span className="dash-md-shown">
        {pieces.slice(0, last).map((piece, at) => <Fragment key={at}>{pieceOf(piece)}</Fragment>)}
        {shown !== null ? <span className="dash-md-dots">…</span> : null}
      </span>
    </span>
  </Tip>;
}

/** `<t:unix:style>`: the time in the viewer's words, on a faint chip, the whole date and time in its tip. */
function TimeChip({ at, style }: { at: number; style: MdTimeStyle }) {
  const { locale } = usePageHost();
  const now = Date.now();
  return <LazyTip text={discordTimestamp(at, "F", locale, now)}><time className="dash-dcm-stamp-chip" dateTime={new Date(at).toISOString()}>{discordTimestamp(at, style, locale, now)}</time></LazyTip>;
}

/** A server emoji (`<:name:id>`), from Discord's own emoji address through the image proxy; its name where it can't load. */
export function CustomEmoji({ name, id, animated, className }: { name: string; id: string; animated: boolean; className?: string }) {
  const { imageHost } = usePageHost();
  const [broken, setBroken] = useState(false);
  const url = imageUrl(`https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "webp"}?size=96`, imageHost);
  if (!url || broken) return <>{`:${name}:`}</>;
  return <img src={url} alt={`:${name}:`} draggable={false} loading="lazy" decoding="async" referrerPolicy="no-referrer" className={cn("dash-dcm-emoji", className)} onError={() => setBroken(true)} />;
}

function Inline({ nodes }: { nodes: readonly MdInline[] }) {
  return <>{nodes.map((node, index) => <Fragment key={index}>{inline(node)}</Fragment>)}</>;
}
function inline(node: MdInline): ReactNode {
  switch (node.k) {
    case "text": return <Words text={node.v} />;
    case "b": return <strong className="dash-dcm-b"><Inline nodes={node.c} /></strong>;
    case "i": return <em className="dash-dcm-i"><Inline nodes={node.c} /></em>;
    case "u": return <u className="dash-dcm-u"><Inline nodes={node.c} /></u>;
    case "s": return <s className="dash-dcm-s"><Inline nodes={node.c} /></s>;
    case "spoiler": return <Spoiler><Inline nodes={node.c} /></Spoiler>;
    case "code": return <code className="dash-dcm-code">{node.v}</code>;
    // The address is the words' tip; it is never a link's href.
    case "link": return <LazyTip text={node.url}><span className="dash-dcm-link"><Inline nodes={node.c} /></span></LazyTip>;
    case "emoji": return <CustomEmoji name={node.name} id={node.id} animated={node.animated} />;
    case "time": return <TimeChip at={node.at} style={node.style} />;
    default: return <Mention node={node} />;
  }
}

function Blocks({ blocks }: { blocks: readonly MdBlock[] }) {
  return <>{blocks.map((block, index) => <Fragment key={index}>{blockOf(block)}</Fragment>)}</>;
}
function blockOf(block: MdBlock): ReactNode {
  switch (block.k) {
    case "p": {
      // A line break at the very end of a block draws no line of its own, but Discord shows that empty line.
      const last = block.c.at(-1);
      return <div className="dash-dcm-p"><Inline nodes={block.c} />{last?.k === "text" && last.v.endsWith("\n") ? "\n" : null}</div>;
    }
    case "h": {
      const H = (["h1", "h2", "h3"] as const)[block.level - 1]!;
      return <H className={`dash-dcm-h dash-dcm-h${block.level}`}><Inline nodes={block.c} /></H>;
    }
    case "sub": return <small className="dash-dcm-sub"><Inline nodes={block.c} /></small>;
    case "quote": return <div className="dash-dcm-quote"><span aria-hidden="true" className="dash-dcm-quote-bar" /><blockquote><Blocks blocks={block.c} /></blockquote></div>;
    case "pre": return <pre className="dash-dcm-pre"><code>{block.v}</code></pre>;
    case "list": {
      const items = block.items.map((item, index) => <li key={index}><Blocks blocks={item} /></li>);
      return block.ordered
        ? <ol className="dash-dcm-list" start={block.start} style={{ "--digits": String(block.start + block.items.length - 1).length } as CSSProperties}>{items}</ol>
        : <ul className="dash-dcm-list">{items}</ul>;
    }
  }
}

/** One line of marks with no blocks: an embed's title, a field's name. */
export function InlineMarkdown({ source }: { source: string }) {
  return <Inline nodes={parseInline(source.replace(/\r?\n/g, " "))} />;
}

/**
 * Some Discord markdown, drawn. `size`: a message's own words and a layout's text are 16px; an embed's description and
 * fields 14px. `jumbo`: a message whose words are only emoji draws them large, as Discord does (its content only).
 */
export function Markdown({ source, size = "message", jumbo, page, className }: { source: string; size?: "message" | "embed"; jumbo?: boolean; page?: boolean; className?: string }) {
  // Kit 4: a page's own Text (`page`) also takes `</name>` as a command.
  const blocks = page ? parsePageMarkdown(source) : parseMarkdown(source);
  if (!blocks.length) return null;
  return <div className={cn("dash-dcm-md", size === "embed" && "is-small", jumbo && isOnlyEmoji(blocks) && "is-jumbo", className)}><Blocks blocks={blocks} /></div>;
}
