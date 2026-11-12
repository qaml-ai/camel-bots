// Components V2 builders with one look across modules: a card (title, text, picture, buttons, footer), page buttons,
// and customIds that carry state ("leveling:top:2").
import type { LayoutComponent, LayoutContainer, LayoutMessage, Row } from "camel-bots";
import { LIMITS, fitText } from "./text.ts";

/** Accent colors: brand for normal cards, good/warn/bad for outcomes. */
export const COLORS = { brand: 0x5865f2, good: 0x57f287, warn: 0xfee75c, bad: 0xed4245, muted: 0x99aab5 } as const;

type InContainer = Exclude<LayoutComponent, LayoutContainer>;

export interface CardOptions {
  /** Shown as a heading. */
  title?: string;
  /** Paragraphs (markdown). */
  text?: string | readonly string[];
  /** 0xRRGGBB; COLORS.brand by default. */
  color?: number;
  /** An image beside the title and first paragraph (an avatar). */
  thumbnail?: string;
  /** Rows of buttons and selects, inside the card. */
  rows?: ReadonlyArray<Row | null>;
  /** A small grey line at the bottom. */
  footer?: string;
  ephemeral?: boolean;
}

/** A message laid out as one card. Texts are cut to fit the layout's 4,000 characters. */
export function card(options: CardOptions): LayoutMessage {
  const paragraphs = typeof options.text === "string" ? [options.text] : [...(options.text ?? [])];
  const texts = [...(options.title ? [`## ${options.title}`] : []), ...paragraphs].filter(text => text.trim() !== "");
  const room = Math.floor((LIMITS.layoutText - 100) / Math.max(1, texts.length + 1));
  const fitted = texts.map(text => fitText(text, room));
  const components: InContainer[] = [];
  if (options.thumbnail && fitted.length) {
    components.push({ type: "section", text: fitted.slice(0, 2), accessory: { type: "thumbnail", url: options.thumbnail } });
    for (const text of fitted.slice(2)) components.push({ type: "text", content: text });
  } else {
    for (const text of fitted) components.push({ type: "text", content: text });
  }
  const rows = (options.rows ?? []).filter((row): row is Row => row !== null && row.components.length > 0);
  if (rows.length && components.length) components.push({ type: "separator", divider: false });
  components.push(...rows);
  if (options.footer) components.push({ type: "text", content: `-# ${fitText(options.footer, 300)}` });
  if (!components.length) components.push({ type: "text", content: "…" });
  return { layout: [{ type: "container", accentColor: options.color ?? COLORS.brand, components }], ...(options.ephemeral ? { ephemeral: true } : {}) };
}

/** A short private answer to a command or button. */
export function privately(text: string) {
  return { content: fitText(text, LIMITS.content), ephemeral: true };
}

/**
 * ◀ and ▶ buttons for page `page` (from 0) of `pages`, their customIds `<prefix>:<page>`: null for one page. A click's
 * page is `pageOf(customId)`.
 */
export function pager(prefix: string, page: number, pages: number): Row | null {
  if (pages <= 1) return null;
  return {
    type: "row", components: [
      { type: "button", customId: `${prefix}:${Math.max(0, page - 1)}`, label: "◀", style: "secondary", disabled: page <= 0 },
      { type: "button", customId: `${prefix}:at`, label: `${page + 1} / ${pages}`, style: "secondary", disabled: true },
      { type: "button", customId: `${prefix}:${Math.min(pages - 1, page + 1)}:next`, label: "▶", style: "secondary", disabled: page >= pages - 1 },
    ],
  };
}

/** The page a pager button asks for (its customId's part after `prefix:`), 0 when none. */
export function pageOf(customId: string, prefix: string): number {
  const page = Number(customId.slice(prefix.length + 1).split(":")[0]);
  return Number.isInteger(page) && page >= 0 ? page : 0;
}

/** A customId's parts after the module's id: "leveling:top:2" → ["top", "2"]. */
export function idParts(customId: string): string[] {
  return customId.split(":").slice(1);
}
