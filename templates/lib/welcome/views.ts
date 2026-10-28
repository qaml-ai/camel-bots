// What welcome shows: the welcome card new members get, and the role pickers. Components V2 cards (core's `card`).
// Change the look here; the words are in config.ts.
import type { LayoutMessage, Row, ServerInfo } from "camel-bots";
import { card, channelMention, escapeMarkdown, fillTemplate, fitText, formatNumber, userMention } from "../core/index.ts";
import { GUIDE_TEXT, WELCOME_FOOTER, WELCOME_TITLE, type RolePanel } from "./config.ts";
import type { WelcomeSettings } from "./settings.ts";

/** customIds: a picker's buttons are `welcome:role:<role id>`, its select `welcome:roles`. */
export const ROLE = "welcome:role";
export const ROLES = "welcome:roles";

/** A role on a picker: config's, with its id in this server. */
export type PickerRole = { id: string; name: string; emoji?: string; description?: string };

/** What the placeholders stand for: {user}, {name}, {server}, {count}. */
export function placeholders(user: { id: string; name: string }, server: ServerInfo): Record<string, string> {
  return { user: userMention(user.id), name: escapeMarkdown(user.name), server: escapeMarkdown(server.name), count: formatNumber(server.members) };
}

/** The welcome card: heading, the server's message, the channels to start in, their picture, and the member count. */
export function welcomeCard(user: { avatar?: string }, settings: WelcomeSettings, values: Record<string, string>, footer = fillTemplate(WELCOME_FOOTER, values)): LayoutMessage {
  return card({
    title: fillTemplate(WELCOME_TITLE, values),
    text: [fillTemplate(settings.message, values), settings.guide.length ? `${GUIDE_TEXT} ${settings.guide.map(channelMention).join(" · ")}` : ""],
    ...(user.avatar ? { thumbnail: user.avatar } : {}),
    footer,
  });
}

/** A role picker: a button per role (rows of 5, 20 at most), or a select (25 at most). */
export function rolePanelMessage(panel: RolePanel, roles: readonly PickerRole[]): LayoutMessage {
  const rows: Row[] = [];
  if (panel.style === "select") {
    rows.push({
      type: "row", components: [{
        type: "select", customId: ROLES, placeholder: panel.choice === "single" ? "Pick one" : "Pick any", min: 0, max: panel.choice === "single" ? 1 : Math.min(roles.length, 25),
        options: roles.slice(0, 25).map(role => ({
          label: fitText(`${role.emoji ?? ""} ${role.name}`.trim(), 100), value: role.id, ...(role.description ? { description: fitText(role.description, 100) } : {}),
        })),
      }],
    });
  } else {
    const shown = roles.slice(0, 20);
    for (let at = 0; at < shown.length; at += 5) {
      rows.push({
        type: "row", components: shown.slice(at, at + 5).map(role => ({
          type: "button" as const, customId: `${ROLE}:${role.id}`, label: fitText(role.name, 80), style: "secondary" as const, ...(role.emoji ? { emoji: role.emoji } : {}),
        })),
      });
    }
  }
  const how = panel.choice === "single" ? "One at a time: picking one takes the others." : "Pick as many as you like.";
  return card({ title: panel.title, text: panel.text, rows, footer: how });
}
