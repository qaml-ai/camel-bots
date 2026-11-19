// What a newcomer sees: the welcome card for one person, the group card (2 to 9), the wave card (10 or more, or in a
// raid), and the Start here card staff post; and the small layout helpers every panel here uses. The words are
// config.ts's COPY.
import type { Button, CommandEvent, Ctx, InteractionEvent, LayoutComponent, LayoutContainer, LayoutMessage, Row, ServerInfo } from "camel-bots";
import { channelMention, errorText, escapeMarkdown, fillTemplate, formatNumber, isBusy, joinList, roleMention, userMention } from "../core/index.ts";
import { ACCENT, COPY, EXTRA_BUTTONS, GALLERY_MAX, MILESTONES, ROLE_PINGS, WELCOME_LINES, WELCOME_TEXT } from "./config.ts";
import type { WelcomeSettings } from "./settings.ts";
import { getState, listMenus, type State } from "./store.ts";
import { shownName } from "./names.ts";

export type Part = Exclude<LayoutComponent, LayoutContainer>;

// ---- Layout helpers ----

export const text = (content: string): Part => ({ type: "text", content });
export const button = (customId: string, label: string, more: Partial<Button> = {}): Button => ({ type: "button", customId, label, style: "secondary", ...more });
export const row = (...buttons: Button[]): Row => ({ type: "row", components: buttons });

/** One container (its parts, nulls left out); `ephemeral` for a private reply. */
export function box(parts: ReadonlyArray<Part | null | false>, ephemeral = false, accent = ACCENT): LayoutMessage {
  const components = parts.filter((part): part is Part => !!part);
  return { layout: [{ type: "container", accentColor: accent, components }], ...(ephemeral ? { ephemeral: true } : {}) };
}

/** A short private answer, as a card. */
export const say = (words: string, ...rows: Row[]) => box([text(words), ...rows], true);

/**
 * A last reply or edit. Discord or camel saying wait (isBusy) doesn't fail it: a press that gave a role or posted a card
 * has done it, and failing the event would undo what it wrote (and a second press would post a second card).
 */
export async function kept(act: () => Promise<unknown>): Promise<void> {
  try {
    await act();
  } catch (error) {
    if (!isBusy(error)) throw error;
    console.warn(`[welcome] an answer waited for Discord or camel and was not sent: ${errorText(error)}`);
  }
}

/** Answer a press: the private message it is on edited in place (a panel, a picker), else a new private reply. */
export async function answer(event: InteractionEvent | CommandEvent, ctx: Ctx, message: LayoutMessage, inPlace = true): Promise<void> {
  const on = "message" in event ? event.message : undefined;
  await kept(() => (!inPlace || !on ? ctx.reply({ ...message, ephemeral: true }) : ctx.discord.edit(on.id, message)));
}

/**
 * A panel drawn again after a change (setup's pickers, Post Start here card, Send a test). The change is done and kept
 * when Discord or camel says wait while the panel is drawn: the staff member is told, and opens it again.
 */
export async function answerPanel(event: InteractionEvent, ctx: Ctx, said: string, draw: () => Promise<LayoutMessage>): Promise<void> {
  let panel: LayoutMessage;
  try {
    panel = await draw();
  } catch (error) {
    if (!isBusy(error)) throw error;
    panel = say(`${said || "Done."} Discord asked me to wait, so I couldn't draw this panel again. Open it again in a minute.`);
  }
  await answer(event, ctx, panel);
}

/** A picker's starting picks: none at all when there are none (Discord refuses an empty list). */
export const defaults = (ids: readonly string[]) => (ids.length ? { defaults: [...ids] } : {});

// ---- The cards ----

/** What every card is drawn from: the server's settings and name, its channel notes, and whether it has rules and menus. */
export interface CardBase {
  settings: WelcomeSettings;
  server: { name: string; icon: string | null };
  notes: Record<string, { name: string; note: string }>;
  rules: number;
  menus: number;
}
/** Someone on a card. `hidden`: their name was left out. */
export type Face = { id: string; name: string; avatar: string | null; hidden: boolean };
/** A card, and its foot line without the greeters (Say hi adds them). */
export type Drawn = { message: LayoutMessage; foot: string };

/** `state`: the server's, when this event read it already. */
export async function cardBase(ctx: Ctx, guild: string, settings: WelcomeSettings, server: ServerInfo, state?: State): Promise<CardBase> {
  state ??= await getState(ctx, guild);
  const menus = (await listMenus(ctx, guild)).filter(menu => menu.roles.length).length;
  return { settings, server: { name: server.name, icon: server.icon }, notes: state.notes, rules: state.rules.length, menus };
}

/** "1,234th". */
export function ordinal(n: number): string {
  const tens = n % 100, ones = n % 10;
  return formatNumber(n) + (tens >= 11 && tens <= 13 ? "th" : ones === 1 ? "st" : ones === 2 ? "nd" : ones === 3 ? "rd" : "th");
}

const isMilestone = (n: number) => MILESTONES.includes(n) || (n > MILESTONES[MILESTONES.length - 1]! && n % 1_000 === 0);

export const isDiscordFile = (url: string) => /^https:\/\/(cdn|media)\.discordapp\.(com|net)\/(ephemeral-)?attachments\//i.test(url.trim());

/** A picture link a card can show: https, an image, and not a Discord file link (those stop working after a day). */
export function pictureUrl(link: string): string | null {
  const url = link.trim();
  return /^https:\/\/\S+\.(png|jpe?g|gif|webp)(\?\S*)?$/i.test(url) && !isDiscordFile(url) ? url : null;
}

/** The foot line with who said hi: "-# You're member #12. 👋 Ann, Bo and 3 others said hi." */
export function footText(foot: string, greeters: readonly string[]): string {
  if (!greeters.length) return `-# ${foot}`;
  const names = greeters.map(shownName);
  const list = names.length <= 3 ? names : [...names.slice(0, 2), fillTemplate(COPY.others, { n: formatNumber(names.length - 2) })];
  return `-# ${foot} ${fillTemplate(COPY.saidHi, { names: joinList(list) })}`;
}

/** A card as posted, with a new foot: Say hi changes only that. */
export function withFoot(layout: string, foot: string): LayoutMessage {
  const message = JSON.parse(layout) as LayoutMessage;
  const container = message.layout[0];
  const last = container?.type === "container" ? container.components[container.components.length - 1] : undefined;
  if (last?.type === "text") last.content = foot;
  return message;
}

/** Each guide channel with its note, and Discord's own page when staff chose one. */
export function guideLines(base: CardBase): string[] {
  const lines = base.settings.guide.map(id => `${channelMention(id)} ${base.notes[id]?.note ?? ""}`.trimEnd());
  const page = COPY.discordPages[base.settings.discordPage];
  return page ? [...lines, page] : lines;
}

/** Say hi, Pick your roles and Rules, each when it applies (and other modules' buttons on the Start here card). */
export function cardButtons(base: CardBase, options: { sayHi: boolean; disabled?: boolean; extra?: boolean }): Row | null {
  const more = options.disabled ? { disabled: true } : {};
  const roles = base.menus ? button("welcome:tour:0", COPY.pickRoles, { emoji: "🎭", ...more }) : null;
  const rules = base.rules ? button("welcome:rules", COPY.rules, { emoji: "📜", ...more }) : null;
  const buttons = [
    options.sayHi && base.settings.sayHi ? button("welcome:hi", COPY.sayHi, { emoji: "👋", ...more }) : null,
    // The Start here card says "Press Rules first", so Rules is first on it.
    ...(options.extra ? [rules, roles] : [roles, rules]),
    ...(options.extra ? EXTRA_BUTTONS.slice(0, 2).map(extra => button(extra.customId, extra.label, extra.emoji ? { emoji: extra.emoji } : {})) : []),
  ].filter((found): found is Button => found !== null);
  return buttons.length ? row(...buttons) : null;
}

/** The parts every welcome card shares under its words: the guide, the picture, the buttons. */
function lowerParts(base: CardBase, sayHi: boolean, disabled = false): Array<Part | null> {
  const guide = guideLines(base);
  const picture = pictureUrl(base.settings.picture);
  return [guide.length ? text([COPY.guideTitle, ...guide].join("\n")) : null, picture ? { type: "gallery", items: [{ url: picture }] } : null, cardButtons(base, { sayHi, disabled })];
}

/** The Ping a role setting's line: the one mention of a role in a post here (nothing with ROLE_PINGS off). */
const pingLine = (base: CardBase): Part | null => (ROLE_PINGS && base.settings.pingRole ? text(fillTemplate(COPY.pingLine, { role: roleMention(base.settings.pingRole) })) : null);

/** The server's message: its own, or (kept as the default) one of WELCOME_LINES when there are some. */
function messageOf(settings: WelcomeSettings): string {
  if (settings.message !== WELCOME_TEXT || !WELCOME_LINES.length) return settings.message;
  return WELCOME_LINES[Math.floor(Math.random() * WELCOME_LINES.length)]!;
}

const values = (base: CardBase, count: number, user: string, name: string) =>
  ({ user, name, server: escapeMarkdown(base.server.name), count: formatNumber(count), nth: ordinal(count) });

const titleEmoji = (base: CardBase) => (base.settings.emoji.trim() ? `${base.settings.emoji.trim()} ` : "");

/** One person's card. `test`: setup's Send a test (no ping, no Say hi); `disabled`: setup's preview. */
export function singleCard(base: CardBase, face: Face, count: number, options: { test?: boolean; disabled?: boolean } = {}): Drawn {
  const filled = values(base, count, userMention(face.id), shownName(face.name));
  const title = `## ${titleEmoji(base)}${face.hidden ? COPY.hiddenTitle : fillTemplate(base.settings.title, filled)}`;
  const words = fillTemplate(face.hidden ? COPY.hiddenText : messageOf(base.settings), filled);
  const top: Part = !face.hidden && face.avatar ? { type: "section", text: [title, words], accessory: { type: "thumbnail", url: face.avatar } } : text(`${title}\n${words}`);
  const foot = options.test ? COPY.testFooter : fillTemplate(isMilestone(count) ? COPY.milestone : COPY.footer, filled);
  const quiet = options.test || options.disabled;
  return { message: box([top, quiet ? null : pingLine(base), ...lowerParts(base, !options.test, options.disabled), text(footText(foot, []))], false, base.settings.accent), foot };
}

/** A card for 2 to 9 people: each pinged once; people whose names were left out are counted ("and 1 more"), never shown. */
export function groupCard(base: CardBase, faces: readonly Face[], count: number): Drawn {
  const named = faces.filter(face => !face.hidden);
  const more = faces.length - named.length;
  const list = (items: string[]) => (items.length ? joinList(more ? [...items, fillTemplate(COPY.more, { n: formatNumber(more) })] : items) : fillTemplate(COPY.newMembers, { n: formatNumber(faces.length) }));
  const filled = values(base, count, list(named.map(face => userMention(face.id))), list(named.map(face => shownName(face.name))));
  const pictures = named.filter(face => face.avatar);
  const gallery: Part | null = faces.length <= GALLERY_MAX && pictures.length >= 2 ? { type: "gallery", items: pictures.map(face => ({ url: face.avatar!, description: shownName(face.name) })) } : null;
  const foot = fillTemplate(COPY.groupFooter, { n: formatNumber(faces.length) });
  return { message: box([text(`## ${titleEmoji(base)}${COPY.groupTitle}\n${fillTemplate(messageOf(base.settings), filled)}`), pingLine(base), gallery, ...lowerParts(base, true), text(footText(foot, []))], false, base.settings.accent), foot };
}

/** A card for many (or anyone in a raid): no names, no pings, no pictures, no Say hi. */
export function waveCard(base: CardBase, n: number, count: number): LayoutMessage {
  const filled = { n: formatNumber(n), server: escapeMarkdown(base.server.name), count: formatNumber(count) };
  return box([text(`## ${titleEmoji(base)}${COPY.groupTitle}\n${fillTemplate(COPY.waveText, filled)}`), ...lowerParts(base, false), text(`-# ${fillTemplate(COPY.waveFooter, filled)}`)], false, base.settings.accent);
}

/** The Start here card: the server's words and icon, the guide, Rules, Pick your roles and other modules' buttons. */
export function startCard(base: CardBase): LayoutMessage {
  const title = `## ${COPY.startTitle}`;
  const words = fillTemplate(base.settings.startText, { server: escapeMarkdown(base.server.name) });
  const guide = guideLines(base);
  return box([
    base.server.icon ? { type: "section", text: [title, words], accessory: { type: "thumbnail", url: base.server.icon } } : text(`${title}\n${words}`),
    guide.length ? text(guide.join("\n")) : null, cardButtons(base, { sayHi: false, extra: true }), base.rules ? text(`-# ${COPY.startFooter}`) : null,
  ], false, base.settings.accent);
}
