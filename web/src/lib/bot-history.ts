import { botVoice } from "@shared/voices";
import { translate as translateText } from "@/i18n";
import type { BotHistoryChange, HistoryPerson } from "@/api/types";

/**
 * A bot's history in words (GET /api/bots/:id/history, src/api/bot-changes.ts): one sentence per change, with the
 * person's name in it ("Sam renamed it from screener to raided"), never "You", so every language can say it the same
 * way. The names and values in a sentence are parts of their own, for the page to make them stand out.
 */

type Values = Record<string, { text: string; quiet?: boolean; code?: boolean; person?: boolean; emoji?: boolean; mention?: boolean; app?: boolean }>;

/**
 * A sentence's text, and its names and values (`strong`), in order: `person`, who made it (`app`: Camel itself);
 * `mention`, a #channel or @username, drawn as Discord's mentions; `emoji`; `code`, a secret's or webhook's name.
 */
export type Part = string | { text: string; strong?: boolean; code?: boolean; person?: boolean; emoji?: boolean; mention?: boolean; app?: boolean };

/** One row: the change (the newest, for code changes made one after another), how many it stands for, its words. */
export interface HistoryEntry {
  key: string;
  change: BotHistoryChange;
  count: number;
  parts: Part[];
  /** A muted line under it: the settings it changed, the limits it raised, a module it removed. */
  note: string | null;
}

/** Their display name, else their @username, else "Discord user", as the Editors tab says them. */
export const personName = (person: HistoryPerson) => person.name ?? (person.username ? `@${person.username}` : translateText("Discord user"));

/**
 * `template` (already translated, with its {placeholders}) with each placeholder's value as a part of its own. A
 * value `quiet` stays plain text (a fallback such as "a server").
 */
export function fill(template: string, values: Values): Part[] {
  const parts: Part[] = [];
  let last = 0;
  for (const match of template.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)) {
    const value = values[match[1]!];
    if (!value) continue;
    if (match.index > last) parts.push(template.slice(last, match.index));
    const { quiet, ...kind } = value;
    parts.push(quiet ? value.text : { ...kind, strong: true });
    last = match.index + match[0].length;
  }
  if (last < template.length) parts.push(template.slice(last));
  return parts;
}

const text = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : null);
const fromTo = (value: unknown): { from: string | null; to: string | null } | null =>
  value && typeof value === "object" && "from" in value && "to" in value ? { from: text((value as { from: unknown }).from), to: text((value as { to: unknown }).to) } : null;
const voiceName = (id: string | null) => (id ? (botVoice(id)?.name ?? id) : null);

/** What the Discord look's and app profile's fields are called on their pages. */
function fieldNames(fields: unknown): string | null {
  if (!Array.isArray(fields)) return null;
  const names: Record<string, string> = {
    displayName: translateText("Name"), bio: translateText("About me"), description: translateText("About me"), avatar: translateText("Picture"),
    banner: translateText("Banner"), activity: translateText("Status"), presenceStatus: translateText("Status"), activityType: translateText("Status"), activityUrl: translateText("Status"),
  };
  const shown = [...new Set(fields.filter((field): field is string => typeof field === "string").map((field) => names[field] ?? field))];
  return shown.length ? shown.join(", ") : null;
}

/** The sentence and note of one change; `count`: code changes made one after another, said once. */
export function changeWords(change: BotHistoryChange, count = 1): { parts: Part[]; note: string | null } {
  const detail = change.detail;
  // Nobody: Camel itself (its automatic safety fixes), an app as Discord tags one.
  const values: Values = { who: change.by ? { text: personName(change.by), person: true } : { text: "Camel", person: true, app: true } };
  const say = (template: string, more: Values = {}, note: string | null = null) => ({ parts: fill(template, { ...values, ...more }), note });
  const server = (): Values => ({ server: detail.server ? { text: String(detail.server) } : { text: translateText("a server"), quiet: true } });
  switch (change.kind) {
    case "created":
      return text(detail.name) ? say(translateText("{who} made {name}"), { name: { text: text(detail.name)! } }) : say(translateText("{who} made it"));
    case "renamed": {
      const name = fromTo(detail.name);
      return name?.from && name.to ? say(translateText("{who} renamed it from {from} to {to}"), { from: { text: name.from }, to: { text: name.to } }) : say(translateText("{who} renamed it"));
    }
    case "description":
      return say(translateText("{who} changed its description"));
    case "picture": {
      const emoji = fromTo(detail.emoji);
      if (detail.uploaded === "added" || detail.uploaded === "changed") return say(translateText("{who} uploaded a new picture"));
      if (emoji?.to && emoji.from) return say(translateText("{who} changed its picture from {from} to {to}"), { from: { text: emoji.from, emoji: true }, to: { text: emoji.to, emoji: true } });
      if (emoji?.to) return say(translateText("{who} changed its picture to {to}"), { to: { text: emoji.to, emoji: true } });
      if (detail.uploaded === "removed") return say(translateText("{who} removed its uploaded picture"));
      if (detail.color) return say(translateText("{who} changed its picture's color"));
      return say(translateText("{who} changed its picture"));
    }
    case "image_asset_saved":
    case "image_asset_removed": {
      if (typeof detail.name !== "string" || !detail.name) break;
      const name = { text: detail.name, code: true };
      if (change.kind === "image_asset_saved") {
        return say(detail.replaced ? translateText("{who} replaced the card picture {name}") : translateText("{who} saved the card picture {name}"), { name });
      }
      return say(detail.team ? translateText("The camelBots team removed the card picture {name}") : translateText("{who} removed the card picture {name}"), { name });
    }
    case "voice": {
      const voice = fromTo(detail.voice);
      const [from, to] = [voiceName(voice?.from ?? null), voiceName(voice?.to ?? null)];
      if (from && to) return say(translateText("{who} changed its voice from {from} to {to}"), { from: { text: from }, to: { text: to } });
      if (to) return say(translateText("{who} set its voice to {to}"), { to: { text: to } });
      return say(translateText("{who} changed its voice"));
    }
    case "paused":
      return say(translateText("{who} paused it"));
    case "resumed":
      return say(translateText("{who} turned it back on"));
    // The camelBots team's ban (docs/operations/bans.md): nobody by name, and never its reason.
    case "banned":
      return say(translateText("Banned by the camelBots team"));
    case "unbanned":
      return say(translateText("The camelBots team lifted its ban"));
    // The team's repair of a live version that dropped its database steps: a new version, and never the team's reason.
    case "migrations_restored":
      return say(translateText("The camelBots team published version {version} to fix its database"), { version: { text: text(detail.version) ?? "?" } });
    // The team's audited source repair: a new version, and never the team's reason.
    case "sources_repaired":
      return say(translateText("The camelBots team published version {version} with a maintenance fix"), { version: { text: text(detail.version) ?? "?" } });
    case "schedule_resumed":
      return text(detail.schedule)
        ? say(translateText("{who} restarted its {schedule} schedule"), { schedule: { text: text(detail.schedule)! } })
        : say(translateText("{who} restarted its paused schedules"));
    case "look": {
      if (detail.cleared) return say(translateText("{who} removed its look in Discord"));
      const name = fromTo(detail.displayName);
      const others = Array.isArray(detail.fields) ? detail.fields.filter((field) => field !== "displayName") : [];
      const fields = fieldNames(others);
      // The name its look gives it in servers (Look in Discord's "Name people see in its servers"): Discord's display name.
      const also = fields && translateText("Also changed: {fields}", { fields });
      if (name?.from && name.to) return say(translateText("{who} changed its display name from {from} to {to}"), { from: { text: name.from }, to: { text: name.to } }, also);
      if (name?.to) return say(translateText("{who} set its display name to {to}"), { to: { text: name.to } }, also);
      if (name) return say(translateText("{who} removed its display name"), {}, also);
      return say(translateText("{who} changed its look in Discord"), {}, fields);
    }
    case "app_moved": {
      const app = detail.app as { from?: string; to?: string } | undefined;
      if (app?.to === "camel") return say(translateText("{who} moved it back to Camel's app"));
      if (app?.from === "own") return say(translateText("{who} moved it to another Discord app"));
      return say(translateText("{who} moved it to its own Discord app"));
    }
    case "app_profile":
      return say(translateText("{who} changed its Discord app's profile"), {}, fieldNames(detail.fields));
    case "app_token":
      return say(translateText("{who} gave its Discord app a new token"));
    case "app_settings":
      if (detail.clientSecret === "set") return say(translateText("{who} added its Discord app's client secret"));
      if (detail.clientSecret === "removed") return say(translateText("{who} removed its Discord app's client secret"));
      if (detail.messageContent === "on") return say(translateText("{who} let its Discord app read messages"));
      if (detail.serverMembers === "on") return say(translateText("{who} let its Discord app see server members"));
      return say(translateText("{who} changed its Discord app's settings"));
    case "app_removed":
      return say(translateText("{who} disconnected its Discord app"));
    case "settings": {
      const fields = Array.isArray(detail.fields) ? detail.fields.filter((field): field is string => typeof field === "string") : [];
      const note = fields.length ? fields.join(", ") : null;
      // Someone who manages that server (not its owner or an editor) changes its settings there only.
      if ("server" in detail && detail.manager) {
        return detail.reset
          ? say(translateText("{who} reset its settings in {server}, a server they manage"), server(), note)
          : say(translateText("{who} changed its settings in {server}, a server they manage"), server(), note);
      }
      if ("server" in detail) {
        return detail.reset ? say(translateText("{who} reset its settings in {server}"), server(), note) : say(translateText("{who} changed its settings in {server}"), server(), note);
      }
      return detail.reset ? say(translateText("{who} reset its settings"), {}, note) : say(translateText("{who} changed its settings"), {}, note);
    }
    case "safety_limits":
      return detail.raised === "back to the defaults"
        ? say(translateText("{who} put its safety limits back to the defaults"))
        : say(translateText("{who} changed its safety limits"), {}, text(detail.raised));
    case "secret_set":
      return text(detail.secret) ? say(translateText("{who} saved the secret {secret}"), { secret: { text: text(detail.secret)!, code: true } }) : say(translateText("{who} saved a secret"));
    case "secret_removed":
      return text(detail.secret) ? say(translateText("{who} removed the secret {secret}"), { secret: { text: text(detail.secret)!, code: true } }) : say(translateText("{who} removed a secret"));
    case "webhook_added":
      return say(translateText("{who} added the webhook {webhook}"), { webhook: { text: text(detail.webhook) ?? "", code: true } });
    case "webhook_rotated":
      return say(translateText("{who} made a new link for the webhook {webhook}"), { webhook: { text: text(detail.webhook) ?? "", code: true } });
    case "webhook_removed":
      return say(translateText("{who} removed the webhook {webhook}"), { webhook: { text: text(detail.webhook) ?? "", code: true } });
    case "made_with":
      return detail.shown === false ? say(translateText("{who} hid “Made with camelAI”")) : say(translateText("{who} turned on “Made with camelAI”"));
    case "channel_added": {
      if (detail.all) return say(translateText("{who} added it to every channel in {server}"), server());
      if (typeof detail.channels === "number") return say(translateText("{who} added it to {count} channels in {server}"), { ...server(), count: { text: String(detail.channels), quiet: true } });
      return say(translateText("{who} added it to {channel} in {server}"), { ...server(), ...channel(detail.channel) });
    }
    case "channel_removed": {
      if (detail.all) return say(translateText("{who} removed it from {server}"), server());
      // Its last channel there: it left the server too.
      if (detail.leftServer) return say(translateText("{who} removed it from {channel} and from {server}"), { ...server(), ...channel(detail.channel) });
      return say(translateText("{who} removed it from {channel} in {server}"), { ...server(), ...channel(detail.channel) });
    }
    case "code_saved":
      return count > 1 ? say(translateText("{who} changed its code {count} times"), { count: { text: String(count), quiet: true } }) : say(translateText("{who} changed its code"));
    case "released": {
      const version: Values = { version: { text: text(detail.version) ?? "?" } };
      // A template update (docs/operations/template-updates.md): Camel's safety fixes, published by itself or as asked.
      if (detail.templateUpdate) {
        return change.by
          ? say(translateText("{who} published a fix from Camel as version {version}"), version)
          : say(translateText("{who} published a safety fix as version {version}"), version);
      }
      if (detail.again) return say(translateText("{who} published version {version} again"), version);
      if (text(detail.label)) return say(translateText("{who} published version {version}, “{label}”"), { ...version, label: { text: text(detail.label)! } });
      return say(translateText("{who} published version {version}"), version);
    }
    case "rolled_back":
      return say(translateText("{who} went back to version {version}"), { version: { text: text(detail.copyOf) ?? text(detail.version) ?? "?" } });
    case "version_label":
      return text(detail.label)
        ? say(translateText("{who} named version {version} “{label}”"), { version: { text: text(detail.version) ?? "?" }, label: { text: text(detail.label)! } })
        : say(translateText("{who} removed the name of version {version}"), { version: { text: text(detail.version) ?? "?" } });
    case "shared":
      return say(translateText("{who} turned on editing with others"));
    // Its link anyone can post (docs/design/public-add-link.md).
    case "public_link_on":
      return say(translateText("{who} turned on its link anyone can post"));
    case "public_link_off":
      return detail.remove ? say(translateText("{who} turned off its link and took it out of other servers")) : say(translateText("{who} turned off its link anyone can post"));
    case "public_link_code":
      // Nobody: Camel gave a page on its own app a new address, as the old one was a link turned off on Camel's app.
      return change.by ? say(translateText("{who} replaced its link anyone can post")) : say(translateText("{who} gave its page a new address"));
    // Its Terms of Service and Privacy Policy: written by its owner, or the ready-made ones again. Never their words.
    case "public_text":
      if (detail.kind === "terms") return detail.reset ? say(translateText("{who} went back to the ready-made Terms of Service")) : say(translateText("{who} edited its Terms of Service"));
      if (detail.kind === "privacy") return detail.reset ? say(translateText("{who} went back to the ready-made Privacy Policy")) : say(translateText("{who} edited its Privacy Policy"));
      return say(translateText("{who} edited its Terms of Service or Privacy Policy"));
    case "public_server_removed":
      return say(translateText("{who} took it out of {server}"), server());
    case "unshared":
      return typeof detail.editors === "number" && detail.editors > 0 ? say(translateText("{who} removed all editors")) : say(translateText("{who} turned off editing with others"));
    case "invite_made":
      return say(translateText("{who} made an editor link for {username}"), { username: { text: `@${text(detail.username) ?? ""}`, mention: true } });
    case "invite_cancelled":
      return text(detail.username)
        ? say(translateText("{who} canceled the editor link for {username}"), { username: { text: `@${text(detail.username)}`, mention: true } })
        : say(translateText("{who} canceled an editor link"));
    case "editor_joined":
      return say(translateText("{who} joined as an editor"));
    case "editor_left":
      return say(translateText("{who} left as an editor"));
    case "editor_removed": {
      const editor = detail.editor as HistoryPerson | null | undefined;
      return editor ? say(translateText("{who} removed {editor} as an editor"), { editor: { text: personName(editor) } }) : say(translateText("{who} removed an editor"));
    }
    // A transfer of its ownership (src/api/bot-transfers.ts), said from the giver's side: `editor` is the other side, the
    // editor it was for or (declined, accepted) the owner it was from. One that ran out has no row.
    case "transfer_sent": {
      const editor = detail.editor as HistoryPerson | null | undefined;
      return editor ? say(translateText("{who} sent a transfer to {editor}"), { editor: { text: personName(editor) } }) : say(translateText("{who} sent a transfer"));
    }
    case "transfer_cancelled": {
      const editor = detail.editor as HistoryPerson | null | undefined;
      return editor ? say(translateText("{who} canceled the transfer to {editor}"), { editor: { text: personName(editor) } }) : say(translateText("{who} canceled a transfer"));
    }
    case "transfer_declined": {
      const editor = detail.editor as HistoryPerson | null | undefined;
      return editor ? say(translateText("{who} declined the transfer from {editor}"), { editor: { text: personName(editor) } }) : say(translateText("{who} declined a transfer"));
    }
    case "owner_changed": {
      const editor = detail.editor as HistoryPerson | null | undefined;
      return editor ? say(translateText("{who} became the owner (from {editor})"), { editor: { text: personName(editor) } }) : say(translateText("{who} became the owner"));
    }
  }
  return say(translateText("{who} changed it"));
}

const channel = (name: unknown): Values => ({ channel: typeof name === "string" ? { text: `#${name}`, mention: true } : { text: translateText("a channel"), quiet: true } });

/** The same person, as the history names them (it has no ids). */
const samePerson = (a: HistoryPerson | null, b: HistoryPerson | null) =>
  a === b || (!!a && !!b && a.you === b.you && a.username === b.username && a.name === b.name);
const day = (at: string) => new Date(at).toDateString();

/**
 * The rows of a history: code changes one person made one after another, the same way and the same day, are one row
 * ("Sam changed its code 14 times"), with the newest's time. Everything else is a row of its own.
 */
export function historyEntries(changes: BotHistoryChange[]): HistoryEntry[] {
  const entries: Array<{ change: BotHistoryChange; count: number }> = [];
  for (const change of changes) {
    const last = entries.at(-1);
    if (last && change.kind === "code_saved" && last.change.kind === "code_saved" && samePerson(last.change.by, change.by) && last.change.via === change.via && day(last.change.at) === day(change.at)) {
      last.count++;
      continue;
    }
    entries.push({ change, count: 1 });
  }
  return entries.map(({ change, count }) => ({ key: change.id, change, count, ...changeWords(change, count) }));
}

/**
 * How a change was made, after its time: "with camel-builder"; Camel's own, "automatically". Null when not known, and
 * for the camelBots team's (`byTeam`, a ban): its sentence says who.
 */
export function viaText(via: BotHistoryChange["via"], by: BotHistoryChange["by"] = null, byTeam = false): string | null {
  if (byTeam) return null;
  if (via === "web") return translateText("on the website");
  if (via === "camel-builder" || via === "manager") return translateText("with camel-builder");
  if (via === "discord") return translateText("in Discord");
  if (via === "mcp") return translateText("with an AI app");
  return by ? null : translateText("automatically");
}

/** A day's divider, as Discord's between messages ("November 3, 2026"), with "Today" and "Yesterday" for the last two. */
export function dayLabel(at: string, now = Date.now(), locale = "en"): string {
  const date = new Date(at);
  if (date.toDateString() === new Date(now).toDateString()) return translateText("Today");
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return translateText("Yesterday");
  return new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(date);
}

/** The entries in days, newest first, each with its divider. */
export function byDay(entries: HistoryEntry[], now = Date.now(), locale = "en"): Array<{ day: string; label: string; entries: HistoryEntry[] }> {
  const days: Array<{ day: string; label: string; entries: HistoryEntry[] }> = [];
  for (const entry of entries) {
    const key = day(entry.change.at);
    const last = days.at(-1);
    if (last?.day === key) last.entries.push(entry);
    else days.push({ day: key, label: dayLabel(entry.change.at, now, locale), entries: [entry] });
  }
  return days;
}
