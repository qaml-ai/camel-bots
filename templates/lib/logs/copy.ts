// Every text the server log shows. Plain words; {…} parts are filled in.
import { plural } from "../core/index.ts";

/** How long ago, in words: "2 days ago". */
export function agoWords(ms: number): string {
  const units: Array<[number, string]> = [[365 * 86_400_000, "year"], [30 * 86_400_000, "month"], [604_800_000, "week"], [86_400_000, "day"], [3_600_000, "hour"], [60_000, "minute"]];
  for (const [size, unit] of units) if (ms >= size) return `${plural(Math.floor(ms / size), unit)} ago`;
  return "just now";
}

/** A code block whose text can't close it, so mentions and links in it stay inert. */
export const quoted = (text: string) => `\`\`\`\n${(text || " ").replace(/```/g, "ˋˋˋ")}\n\`\`\``;

export const LOG = {
  deleted: "Message deleted", edited: "Message edited", bulk: (n: number, channel: string) => `${n} messages deleted in ${channel}`,
  goTo: (link: string) => `[Go to it](${link})`,
  joined: "Joined", left: "Left", joinLine: (who: string, made: number) => `${who} · account made ${agoWords(Date.now() - made)}`,
  roles: "Roles changed", staffTitle: (what: string) => `Member ${what.toLowerCase()}`, gave: (by: string, to: string, role: string) => `${by} gave ${to} **${role}**.`, took: (by: string, from: string, role: string) => `${by} took **${role}** from ${from}.`,
  staffAction: (what: string, who: string, by: string, reason: string | null) => `${what} in Discord. ${who}, by ${by}${reason ? `, who said '${reason}'` : ""}.`,
  server: (what: string, name: string, by: string) => `${what}. ${name}, by ${by}.`,
  someone: "someone",
};

/** Staff's own actions in Discord, by audit action. */
export const STAFF_ACTIONS: Readonly<Record<string, string>> = { ban: "Banned", kick: "Kicked", unban: "Unbanned" };
/** Server changes, by audit action. */
export const SERVER_CHANGES: Readonly<Record<string, string>> = {
  channelCreate: "Channel created", channelDelete: "Channel deleted", channelUpdate: "Channel changed", roleCreate: "Role created", roleDelete: "Role deleted",
  roleUpdate: "Role changed", permissionCreate: "Permissions changed", permissionUpdate: "Permissions changed", permissionDelete: "Permissions changed",
  webhookCreate: "Webhook made", botAdd: "Bot added", serverUpdate: "Server changed",
};
