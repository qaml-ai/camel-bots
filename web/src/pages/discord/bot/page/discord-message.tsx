import { useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, Download, ExternalLink, File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, ImageIcon, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { imageUrl, initialOf, pageDate, tintOf } from "./format";
import { usePageHost } from "./host";
import { chatTime, colorOf, CustomEmoji, InlineMarkdown, Markdown, useRevealFocus } from "./markdown-view";
import { usePictureSrc } from "./pictures";
import { Tip } from "./tip";

/**
 * `<Message of={…}>` (docs/design/pages.md, Kit 3; spec 6): what a bot passes to `ctx.discord.send`, drawn the way
 * Discord draws it, as the bot: its picture, its name, the APP tag and the time; the words in Discord's markdown; its
 * embeds; its rows of buttons and selects; or a layout (Components V2: containers, sections, text, separators,
 * galleries, files). It shows; it does nothing. Buttons and selects can't be pressed, links have no address, and
 * pictures come only through the page's image rules (Discord's hosts and ours, by the proxy); anything else is a grey
 * picture. Keys it doesn't draw are left out, as Discord leaves them.
 */

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" ? value : undefined);
const list = (value: unknown, most: number) => (Array.isArray(value) ? value.filter(isObj).slice(0, most) : []);

export type MessageShape =
  | { kind: "content"; content: string; embeds: Obj[]; rows: Obj[] }
  | { kind: "layout"; layout: Obj[] };

/**
 * What one message may hold, as Discord limits it, and so the most a preview draws: the words 2,000 characters; all
 * its embeds' words 6,000 together, each part to its own limit; a layout's text 4,000 and 40 components, nested ones
 * counted. Past a limit the words end on "…". A bot's data can be any size; a stranger's tab draws no more than this.
 */
export const MESSAGE_LIMITS = Object.freeze({
  content: 2000, embeds: 10, embedText: 6000, title: 256, description: 4096, fields: 25, fieldName: 256, fieldValue: 1024, footer: 2048, author: 256,
  layoutText: 4000, components: 40, rows: 5, perRow: 5, label: 80, placeholder: 150, url: 2048,
});

/** A count of characters left: each string taken is cut to what is left (and to its own limit), ending on "…". */
class Budget {
  constructor(private left: number) {}
  take(value: unknown, most: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const room = Math.min(most, this.left);
    // Once the message's words are used up, what is after them is not drawn.
    if (room <= 0) return undefined;
    this.left -= Math.min(value.length, room);
    return cut(value, room);
  }
}
/** Words cut to `most` characters, ending on "…", never through the middle of an emoji's two halves. */
function cut(value: string, most: number): string {
  if (value.length <= most) return value;
  let end = Math.max(0, most - 1);
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${value.slice(0, end)}…`;
}
const short = (value: unknown, most: number) => (typeof value === "string" ? cut(value, most) : undefined);
/** A copy of `value` with `key` set, leaving the key out when there is nothing to set. */
const withPart = (into: Obj, key: string, value: unknown) => { if (value !== undefined) into[key] = value; };

function clipEmbed(embed: Obj, words: Budget): Obj {
  const L = MESSAGE_LIMITS, out: Obj = {};
  withPart(out, "color", embed.color);
  withPart(out, "url", short(embed.url, L.url));
  withPart(out, "timestamp", embed.timestamp);
  if (isObj(embed.author)) out.author = { name: words.take(embed.author.name, L.author), icon_url: short(embed.author.icon_url ?? embed.author.iconUrl, L.url) };
  withPart(out, "title", words.take(embed.title, L.title));
  withPart(out, "description", words.take(embed.description, L.description));
  const fields = list(embed.fields, L.fields).map(field => ({ name: words.take(field.name, L.fieldName), value: words.take(field.value, L.fieldValue), inline: field.inline === true }));
  if (fields.length) out.fields = fields;
  if (isObj(embed.footer)) out.footer = { text: words.take(embed.footer.text, L.footer), icon_url: short(embed.footer.icon_url ?? embed.footer.iconUrl, L.url) };
  for (const key of ["thumbnail", "image"] as const) if (isObj(embed[key])) out[key] = { url: short(embed[key].url, L.url) };
  return out;
}

/** A button or a select, its words cut to Discord's limits. */
function clipControl(item: Obj): Obj {
  const L = MESSAGE_LIMITS;
  const options = Array.isArray(item.options) ? list(item.options, 25).map(option => ({
    ...option, label: short(option.label, 100), description: short(option.description, 100), emoji: short(option.emoji, 64),
  })) : undefined;
  return { ...item, label: short(item.label, L.label), placeholder: short(item.placeholder, L.placeholder), emoji: short(item.emoji, 64), url: short(item.url, L.url), ...(options ? { options } : {}) };
}
function clipRow(row: Obj): Obj {
  return { type: "row", components: list(row.components, MESSAGE_LIMITS.perRow).map(clipControl) };
}

/** A layout's parts, in order, until its 40 components or its 4,000 characters of text are used. */
function clipLayout(parts: readonly Obj[], state: { count: number; text: Budget }, inBox: boolean): Obj[] {
  const L = MESSAGE_LIMITS, out: Obj[] = [];
  const media = (item: Obj) => ({ url: short(item.url, L.url), description: short(item.description, 1024), spoiler: item.spoiler === true });
  for (const part of parts) {
    if (state.count >= L.components) break;
    state.count++;
    switch (part.type) {
      case "text": out.push({ type: "text", content: state.text.take(part.content, L.layoutText) }); break;
      case "section": {
        const texts = (Array.isArray(part.text) ? part.text : [part.text]).filter((text): text is string => typeof text === "string").slice(0, 3);
        state.count += texts.length;
        const accessory = isObj(part.accessory) ? (part.accessory.type === "thumbnail" ? { type: "thumbnail", ...media(part.accessory) } : clipControl(part.accessory)) : null;
        if (accessory) state.count++;
        out.push({ type: "section", text: texts.map(text => state.text.take(text, L.layoutText) ?? ""), accessory });
        break;
      }
      case "gallery": {
        const items = list(part.items, 10).map(media);
        state.count += items.length;
        out.push({ type: "gallery", items });
        break;
      }
      case "row": {
        const row = clipRow(part);
        state.count += (row.components as Obj[]).length;
        out.push(row);
        break;
      }
      case "container":
        if (inBox) break;
        out.push({ type: "container", accentColor: part.accentColor, spoiler: part.spoiler === true, components: clipLayout(list(part.components, L.components), state, true) });
        break;
      case "file": out.push({ type: "file", url: short(part.url, L.url), spoiler: part.spoiler === true }); break;
      case "separator": out.push({ type: "separator", divider: part.divider, spacing: part.spacing }); break;
      default: break;
    }
  }
  return out;
}

/**
 * A value as a message: a string, a content message, or a layout, cut to what Discord lets a message hold (above).
 * null for one with nothing Discord would show. It never throws, whatever the bot's data is.
 */
export function messageShape(value: unknown): MessageShape | null {
  const L = MESSAGE_LIMITS;
  if (typeof value === "string") return value.trim() ? { kind: "content", content: cut(value, L.content), embeds: [], rows: [] } : null;
  if (!isObj(value)) return null;
  if (Array.isArray(value.layout)) {
    const layout = clipLayout(list(value.layout, L.components), { count: 0, text: new Budget(L.layoutText) }, false);
    return layout.length ? { kind: "layout", layout } : null;
  }
  const content = cut(str(value.content) ?? "", L.content);
  const words = new Budget(L.embedText);
  const embeds = list(value.embeds, L.embeds).map(embed => clipEmbed(embed, words));
  const rows = list(value.components, L.rows).filter(row => row.type === "row").map(clipRow);
  return content.trim() || embeds.length || rows.length ? { kind: "content", content, embeds, rows } : null;
}

/** The bot's round picture: its own, else its emoji on its colour, else its first letter. */
function BotFace() {
  const { botName, botFace } = usePageHost();
  const [broken, setBroken] = useState(false);
  const picture = botFace?.picture;
  if (picture && !broken) return <span aria-hidden="true" className="dash-pic dash-dcm-pic"><img src={picture} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} /></span>;
  if (botFace?.emoji) return <span aria-hidden="true" className="dash-pic dash-pic-emoji dash-dcm-pic" style={botFace.color ? { background: botFace.color } : undefined}>{botFace.emoji}</span>;
  return <span aria-hidden="true" className="dash-pic dash-dcm-pic" style={{ background: tintOf(botName) }}>{initialOf(botName)}</span>;
}

/** Something hidden until pressed: a spoiler picture or a spoiler box, blurred under Discord's "SPOILER" chip. */
function SpoilerCover({ children, className }: { children: ReactNode; className?: string }) {
  const { t } = usePageHost();
  const [shown, setShown] = useState(false);
  // Opened, what it hid takes its place and the focus (code review 7), never dropped to the page.
  const revealed = useRevealFocus<HTMLDivElement>(shown);
  if (shown) return <div ref={revealed.ref} tabIndex={-1} className={cn("dash-dcm-revealed dash-focus", className)}>{children}</div>;
  const show = (event: { currentTarget: HTMLElement }) => { revealed.held(event.currentTarget); setShown(true); };
  const key = (event: KeyboardEvent<HTMLElement>) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); show(event); } };
  return <div role="button" tabIndex={0} aria-label={t("Spoiler")} className={cn("dash-dcm-cover dash-focus", className)} onClick={event => { event.stopPropagation(); show(event); }} onKeyDown={key}>
    <div aria-hidden="true" inert className="dash-dcm-cover-in">{children}</div>
    <span aria-hidden="true" className="dash-dcm-cover-chip">{t("Spoiler")}</span>
  </div>;
}

/**
 * A picture of the message: through the image proxy when its address is one a page may show, else (an attachment, any
 * other host, or one that won't load) a flat tile of its size with a small picture mark, as Discord shows a picture
 * it can't: it reads "a picture goes here", never "still loading".
 */
function Media({ url, alt, spoiler, className }: { url: unknown; alt?: string; spoiler?: boolean; className?: string }) {
  const { imageHost, t } = usePageHost();
  const [broken, setBroken] = useState(false);
  // Kit 5: one of the server's pictures (a picture field's id) loads from its signed link, else the image proxy's way.
  const signed = usePictureSrc();
  const src = signed(url) ?? imageUrl(url, imageHost);
  const picture = src && !broken
    ? <img src={src} alt={alt ?? ""} loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} onError={() => setBroken(true)} />
    : <span role="img" aria-label={alt || t("Image")} className="dash-dcm-ph"><ImageIcon aria-hidden="true" /></span>;
  const shown = Boolean(src && !broken);
  // Hidden by a spoiler, the cover takes the picture's place and size, and the picture fills it.
  if (spoiler) return <SpoilerCover className={cn("dash-dcm-media", !shown && "is-ph", className)}><div className={cn("dash-dcm-media", !shown && "is-ph")}>{picture}</div></SpoilerCover>;
  return <div className={cn("dash-dcm-media", !shown && "is-ph", className)}>{picture}</div>;
}

/** A button's or select option's emoji: "🎫" or a server's `<:name:id>`. */
function ButtonEmoji({ emoji }: { emoji: string }) {
  const custom = /^<(a?):([A-Za-z0-9_]{2,32}):(\d{15,21})>$/.exec(emoji.trim());
  if (custom) return <CustomEmoji name={custom[2]!} id={custom[3]!} animated={custom[1] === "a"} className="dash-dcm-btn-emoji" />;
  return <span aria-hidden="true" className="dash-dcm-btn-emoji is-text">{emoji}</span>;
}

const STYLES = ["primary", "secondary", "success", "danger", "link"] as const;
/** A button as Discord draws it: its style's colour, its emoji, its label, the "opens outside" mark on a link. Inert. */
function DcButton({ button }: { button: Obj }) {
  const dm = button.dm === true;
  const style = STYLES.find(one => one === button.style) ?? (str(button.url) && !dm ? "link" : "primary");
  const label = str(button.label) ?? (dm ? "Chat in DMs" : "");
  const emoji = str(button.emoji);
  return <span className={cn("dash-dcm-btn", `is-${style}`, button.disabled === true && "is-off")}>
    {emoji ? <ButtonEmoji emoji={emoji} /> : null}
    {label ? <span className="dash-dcm-btn-label">{label}</span> : null}
    {style === "link" ? <ExternalLink aria-hidden="true" className="dash-dcm-btn-away" /> : null}
  </span>;
}

/** A select (a list of choices, or Discord's pickers of people, roles and channels) as Discord draws it shut. Inert. */
function DcSelect({ select }: { select: Obj }) {
  const { t } = usePageHost();
  const options = select.type === "select" ? list(select.options, 25) : [];
  const chosen = options.filter(option => option.default === true && str(option.label));
  const placeholder = str(select.placeholder) || t("Make a selection");
  const emoji = chosen.length === 1 ? str(chosen[0]!.emoji) : undefined;
  return <span className={cn("dash-dcm-select", select.disabled === true && "is-off")}>
    {emoji ? <ButtonEmoji emoji={emoji} /> : null}
    <span className="dash-dcm-select-text">{chosen.length ? chosen.map(option => str(option.label)).join(", ") : placeholder}</span>
    <ChevronDown aria-hidden="true" className="dash-dcm-select-chev" />
  </span>;
}

const SELECTS = new Set(["select", "userSelect", "roleSelect", "mentionableSelect", "channelSelect"]);
/** A row: up to five buttons, or one select. */
function ActionRow({ row }: { row: Obj }) {
  const items = list(row.components, 5);
  if (!items.length) return null;
  return <div className="dash-dcm-row">
    {items.map((item, index) => (item.type === "button" ? <DcButton key={index} button={item} />
      : typeof item.type === "string" && SELECTS.has(item.type) ? <DcSelect key={index} select={item} /> : null))}
  </div>;
}

/**
 * An embed's fields in Discord's grid of twelve: one that isn't inline takes the row; inline ones that follow each
 * other share it, three at most (two beside a thumbnail), evenly.
 */
export function fieldSpans(fields: readonly Obj[], thumbnail: boolean): number[] {
  const most = thumbnail ? 2 : 3;
  const spans: number[] = [];
  let run: number[] = [];
  const flush = () => { for (const at of run) spans[at] = 12 / run.length; run = []; };
  fields.forEach((field, at) => {
    if (field.inline !== true) { flush(); spans[at] = 12; return; }
    if (run.length === most) flush();
    run.push(at);
  });
  flush();
  return spans;
}

/** An embed's time, as Discord writes one under it: "Today at 3:04 PM". */
function EmbedTime({ value }: { value: unknown }) {
  const { locale, t } = usePageHost();
  const date = pageDate(value);
  return date ? <>{chatTime(date.getTime(), Date.now(), locale, t)}</> : null;
}

/** A small round picture beside an embed's author or footer. Nothing when it can't be shown. */
function EmbedIcon({ url, className }: { url: unknown; className: string }) {
  const { imageHost } = usePageHost();
  const [broken, setBroken] = useState(false);
  const signed = usePictureSrc();
  const src = signed(url) ?? imageUrl(url, imageHost);
  return src && !broken ? <img src={src} alt="" aria-hidden="true" loading="lazy" referrerPolicy="no-referrer" className={className} onError={() => setBroken(true)} /> : null;
}

const urlOf = (value: unknown) => (isObj(value) ? value.url : undefined);
const iconOf = (value: unknown) => (isObj(value) ? value.icon_url ?? value.iconUrl : undefined);

/** An embed: the colour bar at its left, its author, title, words, fields, thumbnail, picture, and footer with its time. */
function Embed({ embed }: { embed: Obj }) {
  const color = colorOf(embed.color);
  const title = str(embed.title), description = str(embed.description), url = str(embed.url);
  const author = isObj(embed.author) ? str(embed.author.name) : undefined;
  const fields = list(embed.fields, 25).filter(field => str(field.name) !== undefined || str(field.value) !== undefined);
  const footer = isObj(embed.footer) ? str(embed.footer.text) : undefined;
  const thumb = urlOf(embed.thumbnail), image = urlOf(embed.image);
  const time = pageDate(embed.timestamp) ? embed.timestamp : undefined;
  const spans = fieldSpans(fields, thumb !== undefined);
  if (!title && !description && !author && !fields.length && !footer && !thumb && !image && !time) return null;
  return <div className={cn("dash-dcm-embed", thumb !== undefined && "has-thumb")} style={color ? { "--bar": color } as CSSProperties : undefined}>
    <div className="dash-dcm-embed-grid">
      {author ? <div className="dash-dcm-embed-author"><EmbedIcon url={iconOf(embed.author)} className="dash-dcm-embed-author-icon" /><span>{author}</span></div> : null}
      {/* The title's address is its tip, never a link (as a masked link's in its words). */}
      {title && url ? <Tip text={() => ({ main: url })}><div className="dash-dcm-embed-title is-link"><InlineMarkdown source={title} /></div></Tip>
        : title ? <div className="dash-dcm-embed-title"><InlineMarkdown source={title} /></div> : null}
      {description ? <Markdown source={description} size="embed" className="dash-dcm-embed-desc" /> : null}
      {fields.length ? <div className="dash-dcm-embed-fields">
        {fields.map((field, at) => <div key={at} className={`dash-dcm-field is-${spans[at]}`}>
          <div className="dash-dcm-field-name"><InlineMarkdown source={str(field.name) ?? ""} /></div>
          <Markdown source={str(field.value) ?? ""} size="embed" className="dash-dcm-field-value" />
        </div>)}
      </div> : null}
      {thumb !== undefined ? <Media url={thumb} className="dash-dcm-embed-thumb" /> : null}
      {image !== undefined ? <Media url={image} className="dash-dcm-embed-image" /> : null}
      {footer || time ? <div className="dash-dcm-embed-footer">
        <EmbedIcon url={iconOf(embed.footer)} className="dash-dcm-embed-footer-icon" />
        <span>{footer}{footer && time ? <span aria-hidden="true" className="dash-dcm-embed-dot">•</span> : null}{time ? <EmbedTime value={time} /> : null}</span>
      </div> : null}
    </div>
  </div>;
}

/** A gallery's tiles: how many across each row has, as Discord lays 1 to 10 pictures out. */
const GALLERY_ROWS: Record<number, number[]> = { 1: [1], 2: [2], 3: [1, 2], 4: [2, 2], 5: [2, 3], 6: [3, 3], 7: [1, 3, 3], 8: [2, 3, 3], 9: [3, 3, 3], 10: [1, 3, 3, 3] };

function Gallery({ items }: { items: Obj[] }) {
  const shown = items.filter(item => item.url !== undefined).slice(0, 10);
  if (!shown.length) return null;
  // Three: one tall picture at the left, two at the right, as Discord does.
  if (shown.length === 3) return <div className="dash-dcm-gallery is-three">
    {shown.map((item, at) => <Media key={at} url={item.url} alt={str(item.description)} spoiler={item.spoiler === true} className="dash-dcm-tile" />)}
  </div>;
  const rows = GALLERY_ROWS[shown.length]!;
  let at = 0;
  return <div className="dash-dcm-gallery">
    {rows.map((across, row) => <div key={row} className={`dash-dcm-gallery-row is-${across}`}>
      {shown.slice(at, (at += across)).map((item, index) => <Media key={index} url={item.url} alt={str(item.description)} spoiler={item.spoiler === true} className="dash-dcm-tile" />)}
    </div>)}
  </div>;
}

/** A file's name from its address (`attachment://<name>`), decoded; as written when it isn't a valid escape. */
export function fileName(url: string): string {
  const raw = url.replace(/^attachment:\/\//, "").split(/[?#]/)[0]!.split("/").pop() ?? "";
  try { return decodeURIComponent(raw) || url; } catch { return raw || url; }
}

/** A file's mark by its kind, coloured as Discord colours its file marks, and its type in capitals ("PDF"). */
const FILE_KINDS: Array<[RegExp, LucideIcon, string]> = [
  [/^pdf$/, FileText, "#ed4245"],
  [/^(png|jpe?g|gif|webp|avif)$/, FileImage, "#3ba55c"],
  [/^(mp3|ogg|wav|m4a|flac)$/, FileAudio, "#eb459e"],
  [/^(mp4|mov|mkv|webm)$/, FileVideo, "#9b84ec"],
  [/^(zip|rar|7z|gz|tar)$/, FileArchive, "#faa61a"],
  [/^(csv|tsv|xlsx?)$/, FileSpreadsheet, "#3ba55c"],
  [/^(json|ya?ml|toml|xml|lua|luau|rbxmx|rbxlx|js|ts|py)$/, FileCode, "#949ba4"],
  [/^(txt|log|md|docx?)$/, FileText, "#5865f2"],
];
export function fileKind(name: string): { icon: LucideIcon; color: string; type: string } {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  const found = FILE_KINDS.find(([test]) => test.test(ext));
  return { icon: found?.[1] ?? File, color: found?.[2] ?? "#949ba4", type: ext.toUpperCase() };
}

/** A file: its name from `attachment://<name>`, as Discord's download box. Its bytes never reach the page. */
function FileBox({ file }: { file: Obj }) {
  const name = fileName(str(file.url) ?? "");
  const kind = fileKind(name);
  const Icon = kind.icon;
  // Discord's second line is the file's size, which a preview can't know (the bytes never reach the page): its type.
  const box = <div className="dash-dcm-file">
    <Icon aria-hidden="true" className="dash-dcm-file-icon" style={{ color: kind.color }} />
    <span className="dash-dcm-file-words">
      <span className="dash-dcm-file-name"><bdi>{name}</bdi></span>
      {kind.type ? <span className="dash-dcm-file-type">{kind.type}</span> : null}
    </span>
    <Download aria-hidden="true" className="dash-dcm-file-get" />
  </div>;
  return file.spoiler === true ? <SpoilerCover className="dash-dcm-file-cover">{box}</SpoilerCover> : box;
}

/** A section: one to three texts, with a thumbnail or a button at their right. */
function LayoutSection({ section }: { section: Obj }) {
  const texts = (Array.isArray(section.text) ? section.text : [section.text]).filter((text): text is string => typeof text === "string").slice(0, 3);
  const accessory = isObj(section.accessory) ? section.accessory : null;
  return <div className={cn("dash-dcm-section", accessory?.type === "button" && "has-button")}>
    <div className="dash-dcm-section-text">{texts.map((text, at) => <Markdown key={at} source={text} />)}</div>
    {accessory?.type === "thumbnail" ? <Media url={accessory.url} alt={str(accessory.description)} spoiler={accessory.spoiler === true} className="dash-dcm-section-thumb" />
      : accessory?.type === "button" ? <div className="dash-dcm-section-act"><DcButton button={accessory} /></div> : null}
  </div>;
}

/** One of a layout's parts. A container holds the others (never another container). */
function LayoutPart({ part, inBox }: { part: Obj; inBox?: boolean }) {
  switch (part.type) {
    case "text": return typeof part.content === "string" ? <Markdown source={part.content} /> : null;
    case "section": return <LayoutSection section={part} />;
    case "gallery": return <Gallery items={list(part.items, 10)} />;
    case "file": return <FileBox file={part} />;
    case "separator": return <div role="separator" className={cn("dash-dcm-sep", part.divider === false && "is-space", part.spacing === "large" && "is-large")} />;
    case "row": return <ActionRow row={part} />;
    case "container": {
      if (inBox) return null;
      const accent = colorOf(part.accentColor);
      const box = <div className={cn("dash-dcm-box", accent && "has-accent")} style={accent ? { "--bar": accent } as CSSProperties : undefined}>
        {list(part.components, 40).map((inner, at) => <LayoutPart key={at} part={inner} inBox />)}
      </div>;
      return part.spoiler === true ? <SpoilerCover className="dash-dcm-box-cover">{box}</SpoilerCover> : box;
    }
    default: return null;
  }
}

/** The message, drawn as the bot sent it. `shape` from `messageShape`. */
/** A folded message's first words, as plain text: its words, else its first embed's or its layout's first text. */
export function firstWords(shape: MessageShape): string {
  const first = (parts: readonly Obj[]): string | undefined => {
    for (const part of parts) {
      if (typeof part.content === "string" && part.content.trim()) return part.content;
      if (Array.isArray(part.text) && typeof part.text[0] === "string") return part.text[0];
      if (Array.isArray(part.components)) { const inner = first(part.components as Obj[]); if (inner) return inner; }
    }
    return undefined;
  };
  const words = shape.kind === "layout" ? first(shape.layout) : shape.content.trim() || str(shape.embeds[0]?.title) || str(shape.embeds[0]?.description);
  const line = (words ?? "").trim().split("\n")[0]!.replace(/[*_~`|>#]+/g, "").trim();
  return cut(line, 140);
}

/**
 * The message, drawn as the bot sent it. `shape` from `messageShape`. `at` (the Message's `time`, epoch ms): when it
 * is or was sent, which its head says as Discord does ("Today at 4:49 PM", "Tomorrow at …", else the date); without
 * it, now.
 */
export function DiscordMessage({ shape, at, folded = false }: { shape: MessageShape; at?: number | null; folded?: boolean }) {
  const host = usePageHost();
  const { botName, t, locale } = host;
  const [opened, setOpened] = useState(false);
  const now = Date.now();
  const sent = typeof at === "number" && Number.isFinite(at) && Math.abs(at) <= 8.64e15 ? at : now;
  return <article className="dash-dcm" aria-label={t("Message from {bot}", { bot: botName })}>
    <BotFace />
    <div className="dash-dcm-main">
      <div className="dash-dcm-head">
        <span className="dash-dcm-name"><bdi>{botName}</bdi></span>
        <span className="dash-dcm-app">{t("APP")}</span>
        <time className="dash-dcm-time" dateTime={new Date(sent).toISOString()}>{chatTime(sent, now, locale, t)}</time>
      </div>
      {/* Past the page's budget (render.tsx, MESSAGE_BUDGET): its first words as plain text, and the rest on a press. */}
      {folded && !opened ? <div className="dash-dcm-folded">
        <span className="dash-dcm-folded-words">{firstWords(shape)}</span>
        <button type="button" className="dash-dcm-more dash-focus" onClick={event => { event.stopPropagation(); setOpened(true); }}>{t("Show message")}</button>
      </div> : shape.kind === "layout"
        ? <div className="dash-dcm-layout">{shape.layout.map((part, at) => <LayoutPart key={at} part={part} />)}</div>
        : <>
          {shape.content.trim() ? <Markdown source={shape.content} jumbo className="dash-dcm-content" /> : null}
          {shape.embeds.length || shape.rows.length ? <div className="dash-dcm-extras">
            {shape.embeds.map((embed, at) => <Embed key={at} embed={embed} />)}
            {shape.rows.map((row, at) => <ActionRow key={`row-${at}`} row={row} />)}
          </div> : null}
        </>}
    </div>
  </article>;
}
