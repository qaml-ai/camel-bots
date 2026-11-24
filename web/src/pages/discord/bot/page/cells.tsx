import { useRef, type CSSProperties } from "react";
import { ExternalLink, Hash, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAvatar } from "./avatar-queue";
import { avatarUrl, chatTime, dateFormat, discordUrl, pageDate, plain } from "./format";
import { usePageHost } from "./host";
import { isCut, Tip } from "./tip";

/**
 * Kit 2's three small parts (docs/design/pages.md, "The new parts"; spec 4.4): a person, a label, a link into Discord.
 * They fetch nothing of their own: they sit in a block that loads, or in a row. Every word is React text, and a link's
 * address is made here from ids, never taken from the bot.
 */

const TONES = ["default", "muted", "success", "warning", "danger"] as const;
export type TagTone = (typeof TONES)[number];
/** A tone the bot sent: one of the five, else the plain one. Never a class name from the bot. */
export const toneOf = (value: unknown): TagTone => TONES.find(tone => tone === value) ?? "default";

export const text = (value: unknown) => (value === undefined || value === null ? "" : plain(value));
/** A line in full, while it is cut short where it sits. */
const whole = (main: string) => (line: HTMLElement) => (isCut(line) ? { main } : null);

/** Discord's six default avatars' colours, in Discord's order (embed/avatars/0.png to 5.png). */
const DEFAULT_AVATAR_COLORS = ["#5865f2", "#757e8a", "#3ba55c", "#faa61a", "#ed4245", "#eb459e"] as const;
/**
 * Which of Discord's default avatars a person gets: Discord's own pick from a user id (the id's timestamp part, mod 6),
 * else one from the name, the same every time.
 */
export function defaultAvatarIndex(name: string, id?: unknown): number {
  if (typeof id === "string" && /^\d{15,21}$/.test(id)) return Number((BigInt(id) >> 22n) % 6n);
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return hash % 6;
}

/**
 * A person's round picture. While it loads, a grey circle of its size, so nothing moves when it comes. With no
 * picture, or one that is not Discord's own: Discord's default avatar for them (cdn.discordapp.com/embed/avatars, by
 * the image proxy like any picture), as Discord shows a member with none. If that won't load either: the same colour
 * with a person's mark, drawn here. Never initials: Discord draws those for a server, not a person. `waiting`: the
 * row's words are not in yet, so the grey circle, and nothing is loaded.
 */
export function Avatar({ name, src, size, className, waiting = false }: { name: string; src: unknown; size?: number; className?: string; waiting?: boolean }) {
  const at = useRef<HTMLSpanElement>(null);
  const index = defaultAvatarIndex(name);
  const state = useAvatar(waiting ? null : avatarUrl(src) ?? avatarUrl(`https://cdn.discordapp.com/embed/avatars/${index}.png`), at);
  if (waiting) return <span ref={at} aria-hidden="true" className={cn("dash-pic dash-avatar is-waiting", className)} style={size ? { "--size": `${size}px` } as CSSProperties : undefined} />;
  const style = { ...(size ? { "--size": `${size}px` } : {}), "--tint": DEFAULT_AVATAR_COLORS[index] } as CSSProperties;
  return <span ref={at} aria-hidden="true" className={cn("dash-pic dash-avatar", state.status === "waiting" && "is-waiting", className)} style={style}>
    {state.status === "shown" ? <img src={state.url} alt="" /> : state.status === "letter" ? <UserRound className="dash-avatar-mark" /> : null}
  </span>;
}

/**
 * A time beside a name, as Discord's chat says it ("Today at 3:12 PM", "Aujourd'hui à 21:32", "今日 21:32"), the whole
 * date and time on hover: the one form a Message's head uses too (format.ts, `chatTime`). Not a date: nothing.
 */
export function PersonTime({ value }: { value: unknown }) {
  const { locale, t } = usePageHost();
  const date = pageDate(value);
  if (!date) return null;
  const full = dateFormat(locale, { dateStyle: "full", timeStyle: "short" }).format(date);
  return <Tip text={() => ({ main: full })}><time className="dash-stamp" dateTime={date.toISOString()}>{chatTime(date.getTime(), Date.now(), locale, t)}</time></Tip>;
}

export type PersonSize = "part" | "cell" | "fact" | "head";

/**
 * `<Person>`: the picture, the name on one line, and a small grey line under it (`detail`). `time` sits beside the
 * name. In a table cell the picture is 32px, 12px from the name (the boards' People); as a fact's value it is 24px,
 * 8px from it; in both the small line is left out. As a window's head it is 40px with the name at 20/24. A List row
 * and a message draw their person themselves (message.tsx).
 */
export function PersonView({ name, avatar, detail, time, size = "part" }: { name: unknown; avatar: unknown; detail?: unknown; time?: unknown; size?: PersonSize }) {
  const shown = text(name) || "—";
  const small = size === "cell" || size === "fact";
  const sub = small ? "" : text(detail);
  return <span className={cn("dash-person", `is-${size}`)}>
    <Avatar name={shown} src={avatar} size={size === "fact" ? 24 : size === "head" ? 40 : 32} />
    <span className="dash-person-text">
      <span className="dash-person-line">
        <Tip text={whole(shown)}><bdi className="dash-person-name">{shown}</bdi></Tip>
        {time !== undefined && !small ? <PersonTime value={time} /> : null}
      </span>
      {sub ? <span className="dash-person-sub">{sub}</span> : null}
    </span>
  </span>;
}

/**
 * `<Tag>`: a small grey pill. A tone is a dot before the word (green, amber); `danger` is the one filled red pill. A
 * tone is never all it says: the words say it too. Cut with "…" when it is wider than its room, whole on hover.
 */
export function TagView({ text: words, tone }: { text: unknown; tone?: unknown }) {
  const shown = text(words);
  if (!shown) return null;
  const kind = toneOf(tone);
  return <Tip text={whole(shown)}><span className={cn("dash-tag", `is-${kind}`)}>{shown}</span></Tip>;
}

/**
 * `<DiscordLink>`: a link into Discord, made from ids for the server the page is open in. With `name` it is Discord's
 * own mention (the mark is the kind of id written: # for a channel, @ for a person; the name is shown as it came);
 * with `label`, plain words with the "opens outside" mark. With no server, or an id that is not one, the same words
 * as plain text. It opens in a new tab.
 */
export function DiscordLinkView({ to, label, name, kind }: { to: { channel?: unknown; message?: unknown; user?: unknown }; label?: unknown; name?: unknown; kind: "channel" | "user" }) {
  const { guild, t } = usePageHost();
  const href = discordUrl(to, guild);
  const away = <span className="sr-only"> {t("(opens Discord in a new tab)")}</span>;
  if (name !== undefined) {
    const shown = text(name);
    if (!shown) return null;
    const words = <>
      {kind === "channel" ? <Hash aria-hidden="true" className="dash-mention-mark" /> : <span className="dash-mention-mark is-at" aria-hidden="true">@</span>}
      <bdi className="dash-mention-name">{shown}</bdi>
    </>;
    return href
      ? <a className="dash-mention dash-focus" href={href} target="_blank" rel="noopener noreferrer">{words}{away}</a>
      : <span className="dash-mention is-plain">{words}</span>;
  }
  const shown = text(label);
  if (!shown) return null;
  return href
    ? <a className="dash-link dash-focus" href={href} target="_blank" rel="noopener noreferrer">{shown}<ExternalLink aria-hidden="true" />{away}</a>
    : <span className="dash-link is-plain">{shown}</span>;
}
