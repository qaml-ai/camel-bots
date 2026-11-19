// How verification looks: the panel in #verify (panelCard), private cards, staff's review card, someone's record and
// the raid alert. Change the panel's picture, color or layout here; its words are the Panel message setting, and every
// other text is in config.ts.
import type { LayoutMessage, Row } from "camel-bots";
import { COLORS, card, fillTemplate, userMention } from "../core/index.ts";
import { PAGE, TEXT } from "./config.ts";
import { PANEL_TEXT, type VerificationSettings } from "./settings.ts";
import type { Member } from "./store.ts";

/** The panel's button (welcome's Start here card may use it too: seams.md). */
export const GO = "verification:go";

/** When a Discord account was made: it is in the id. */
export const madeAt = (id: string) => Number(BigInt(id) >> 22n) + 1_420_070_400_000;

/** Discord's default picture (no profile picture of their own). */
export const noAvatar = (avatar: string | undefined) => !avatar || avatar.includes("/embed/avatars/");

const UNITS: ReadonlyArray<[number, string]> = [[365 * 86_400_000, "year"], [86_400_000, "day"], [3_600_000, "hour"], [60_000, "minute"]];

/** How long, in its largest whole unit: "a minute", "5 hours", "a day", "3 years". */
export function span(ms: number): string {
  const [size, unit] = UNITS.find(([size]) => ms >= size) ?? UNITS[UNITS.length - 1]!;
  const count = Math.max(1, Math.floor(ms / size));
  return count === 1 ? `${unit === "hour" ? "an" : "a"} ${unit}` : `${count} ${unit}s`;
}

/** Member-typed text for a web page: no control or direction characters. */
export const bare = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
/** Only words reach the page, even from text written for a Discord card: a command as typed, a mention as "someone". */
export const pageWords = (text: string) => bare(text).replace(/<\/([^:>]+):\d+>/g, "/$1")
  .replace(/<[@#][^>]*>?|<t:[^>]*>?|<\/[^>]*>?|\d{15,}/g, PAGE.someone);
/** pageWords with Discord's bold, underline, strike, code and spoiler marks taken out. */
export const plain = (text: string) => pageWords(pageWords(text).replace(/\\([\\`*_~|])/g, "$1").replace(/\*\*|__|~~|`|\|\|/g, "")).trim();

/** "Their name" → "Their name", first letter capitalised: for signals and reasons that start a sentence. */
export const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A private card: a heading (###) and its lines, with buttons. */
export function privateCard(title: string | null, lines: ReadonlyArray<string | null | false>, rows: ReadonlyArray<Row | null> = [], color: number = COLORS.brand): LayoutMessage {
  const text = [title ? `### ${title}` : "", ...lines.filter((line): line is string => typeof line === "string" && line !== "")].filter(Boolean).join("\n");
  return card({ text, rows, color, ephemeral: true });
}

/** A row of buttons, leaving out the ones that are null. */
export function buttons(...items: Array<Row["components"][number] | null | false>): Row | null {
  const components = items.filter((item): item is Row["components"][number] => !!item);
  return components.length ? { type: "row", components } : null;
}

export type PanelMode = "plain" | "roblox" | "minecraft";

/**
 * The panel in #verify: the Panel message (with `{server}`), the server's icon, and the Verify button; with the roblox
 * module or Minecraft required, the default words say so and the button says which. With tickets in the bot, tickets'
 * own I need help button (its `verify-help` type) opens a help thread there.
 */
export function panelCard(settings: VerificationSettings, server: { name: string; icon: string | null }, mode: PanelMode, help: boolean): LayoutMessage {
  const lines = settings.panelMessage === PANEL_TEXT && mode !== "plain"
    ? PANEL_TEXT.split("\n").map((line, index) => (index === 1 ? (mode === "roblox" ? TEXT.robloxLine : TEXT.minecraftLine) : line)).join("\n")
    : settings.panelMessage;
  const label = mode === "roblox" ? TEXT.verifyRoblox : mode === "minecraft" ? TEXT.verifyMinecraft : TEXT.verify;
  return card({
    text: fillTemplate(lines, { server: server.name }),
    ...(server.icon ? { thumbnail: server.icon } : {}),
    rows: [buttons(
      { type: "button", customId: GO, label, emoji: "✅", style: "success" },
      help && { type: "button", customId: "tickets:open:verify-help", label: TEXT.help, style: "secondary" },
    )],
  });
}

/** Staff's review card's buttons for someone. */
export const reviewButtons = (user: string): Row => ({
  type: "row", components: [
    { type: "button", customId: `verification:ok:${user}`, label: TEXT.approve, style: "success" },
    { type: "button", customId: `verification:no:${user}`, label: TEXT.deny, style: "danger", modal: "verification-deny" },
    { type: "button", customId: `verification:more:${user}`, label: TEXT.more, style: "secondary" },
  ],
});

/**
 * Staff's card for someone waiting: who, why, their answer, their Roblox account (the roblox module's line), the
 * signals. `outcome`: what staff decided (the card turns green or red, without buttons). `left`: they left meanwhile.
 */
export function reviewCard(row: Member, options: { avatar?: string; question?: string; roblox?: string | null; outcome?: { text: string; good: boolean }; left?: boolean; ephemeral?: boolean; now: number }): LayoutMessage {
  const signals = parseList(row.signals);
  const text = [
    TEXT.reviewWho(userMention(row.user_id), span(options.now - row.account_at), row.joined_at ? span(options.now - row.joined_at) : null),
    row.reason ? TEXT.reviewWhy(row.reason) : "",
    row.answer && options.question ? TEXT.reviewAnswer(options.question, row.answer) : "",
    options.roblox ?? "",
    options.left ? TEXT.reviewLeft : "",
    signals.length ? `-# ${signals.map((signal, index) => (index === 0 ? sentence(signal) : signal)).join(". ")}.` : "",
    options.outcome?.text ?? "",
  ].filter(Boolean);
  return card({
    text: [`### ${TEXT.reviewTitle(row.name || "Someone")}`, ...text], ...(options.avatar ? { thumbnail: options.avatar } : {}),
    color: options.outcome ? (options.outcome.good ? COLORS.good : COLORS.bad) : COLORS.warn,
    rows: options.outcome ? [] : [reviewButtons(row.user_id)],
    ...(options.ephemeral ? { ephemeral: true } : {}),
  });
}

/** A JSON list of strings (a row's signals), or none. */
export function parseList(json: string): string[] {
  try { const list = JSON.parse(json); return Array.isArray(list) ? list.filter(item => typeof item === "string") : []; } catch { return []; }
}
