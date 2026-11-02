// Requirements a linked account must meet before it gets Roblox roles: old enough, in the group (with Must be in our
// group), not banned on Roblox, and not linked to another member here (with One Roblox account per member). A member
// held by one waits for staff (Let in anyway, on their whois). Blocking members of a rival group is one more check in
// `holdFor`.
import type { Ctx } from "camel-bots";
import { escapeMarkdown, userMention } from "../core/index.ts";
import { TEXT } from "./config.ts";
import type { Values } from "./settings.ts";
import type { Flag, Person, Ranks } from "./store.ts";
import { linkedTo } from "./store.ts";

const DAY = 86_400_000;

/** What holds a linked account (null: it passes), read from its row and ranks. `banned` is known only at linking. */
export async function holdFor(ctx: Ctx, guild: string, settings: Values, person: Person, ranks: Ranks, banned: boolean, now: number): Promise<Flag | null> {
  if (settings.minAge > 0 && person.account_at > 0 && now - person.account_at < settings.minAge) return "young";
  if (settings.mustBeInGroup && settings.group > 0 && !((ranks[String(settings.group)]?.[0] ?? 0) >= 1)) return "group";
  if (banned) return "banned";
  if (settings.oneAccount && (await otherHolder(ctx, guild, person)) !== null) return "shared";
  return null;
}

/** Another member here holding the same account (linked to it and not held for sharing it), or null. */
export async function otherHolder(ctx: Ctx, guild: string, person: Pick<Person, "user_id" | "roblox_id">): Promise<string | null> {
  const holders = await linkedTo(ctx, guild, person.roblox_id);
  return holders.find(holder => holder.user_id !== person.user_id && holder.flag !== "shared")?.user_id ?? null;
}

const daysOld = (person: Person, now: number) => Math.max(0, Math.floor((now - person.account_at) / DAY));

/** What a held member is told (5.3). `zone`: the server's time zone, for the date they can verify from. */
export function heldText(flag: Flag, person: Person, settings: Values, groupName: string, zone: string, now: number): string {
  if (flag === "young") {
    const from = new Date(person.account_at + settings.minAge).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: zone });
    return TEXT.young(daysOld(person, now), Math.round(settings.minAge / DAY), from);
  }
  if (flag === "group") return TEXT.mustJoin(groupName);
  if (flag === "banned") return TEXT.banned;
  return TEXT.shared;
}

/** The same, as a reason staff read (verification's review card). */
export async function staffReason(ctx: Ctx, guild: string, flag: Flag, person: Person, settings: Values, groupName: string, now: number): Promise<string> {
  if (flag === "young") return TEXT.staffYoung(daysOld(person, now), Math.round(settings.minAge / DAY));
  if (flag === "group") return TEXT.staffGroup(groupName);
  if (flag === "banned") return TEXT.staffBanned;
  const other = await otherHolder(ctx, guild, person);
  return TEXT.staffShared(other ? userMention(other) : "another member");
}

/** The log line when a member is first held (5.9). */
export async function heldLogLine(ctx: Ctx, guild: string, flag: Flag, person: Person, settings: Values, groupName: string, now: number): Promise<string> {
  const who = userMention(person.user_id);
  if (flag === "young") return TEXT.logYoung(who, daysOld(person, now), Math.round(settings.minAge / DAY));
  if (flag === "group") return TEXT.logNotInGroup(who, groupName);
  if (flag === "banned") return TEXT.logBanned(who, escapeMarkdown(person.roblox_name));
  const other = await otherHolder(ctx, guild, person);
  return TEXT.logShared(who, escapeMarkdown(person.roblox_name), other ? userMention(other) : "another member");
}

/** What staff let someone past, in whois's "Let in past … by" line. */
export const FLAG_WORDS: Record<Flag, string> = {
  young: "the age limit", group: "the group rule", banned: "the Roblox ban", shared: "the one-account rule", unlinked: "the link",
};
