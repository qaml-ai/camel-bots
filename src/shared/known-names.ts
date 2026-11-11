/**
 * Names a bot can't newly take wherever Discord shows it: the most popular Discord bots', Discord's own names and
 * roles, and camel's own. Discord's Developer Policy forbids an app impersonating other apps, people, Discord or its
 * staff, and on Camel's app the app is ours. One list for the server (a bot's name on create and rename, a server
 * profile's display name, an own app's name) and the web app, which imports this file as `@shared/known-names` (it
 * has no imports, so it builds in either; the Dockerfile copies src/shared into the web stage).
 *
 * Only new names are refused: a bot that has one already keeps it (src/discord/directory.ts doesn't check it, so it
 * still binds, releases and moves between servers), and so does a profile or an app saving the name it has.
 *
 * A name matches only when it is one of these as a whole, once both are normalized (`nameKey`: case, accents, spaces
 * and punctuation dropped), with or without a "bot" after it. Never a part of a name: many of these are short or
 * ordinary words (dyno, craig, arcane, wick, apollo, tempo), so a substring match would refuse dynamo,
 * craigslist-helper or mudae-fan, which pretend to be nobody. The name on its own is what reads as the real bot.
 */

/** Why a name is kept: a popular bot's, Discord's own, or camel's own. */
export type KnownKind = "bot" | "discord" | "camel";

/** Copy for an own-app public page's name_reserved reason; Camel's-app link refusals keep their existing words. */
export const OWN_APP_PUBLIC_NAME_RESERVED = "Pick a name that doesn't look like camelBot's, Discord's or another bot's.";

/**
 * About the 100 most popular Discord bots by server count, as each is called. "Bot" is written only when it is part of
 * the name (Carl-bot, GiveawayBot): "carl" alone is fine, while "midjourney" is Midjourney's.
 *
 * Sources, read 2026-10-13: the server-count leaderboard of bots listed on top.gg, bots.topstats.gg/discord/leaderboard/servers
 * (its top 100); Discord's own add-bot pages' counts, gist.github.com/advaith1/451dcbca2d7c3503d4f48d63eb918cb0 (its
 * top 25); discordbotlist.com/bots and discord.bots.gg (their larger bots); Discord's App Directory staples (Midjourney,
 * Double Counter, Disboard). Left out on purpose: names that only say what a bot does, which people pick for their own
 * bots without pretending to be anyone's (Server Stats, Invite Tracker, InviteLogger, counting, Welcomer, Security,
 * Translator, Confessions, Reaction Roles, Member Count, Birthday Bot, Simple Poll, Truth or Dare, TTS Bot, Tickets v2,
 * TempVoice, NotifyMe, Musical Tune, Idle Miner, StickyBot, swear jar, 24/7, Cat Bot).
 */
const BOTS = [
  // bots.topstats.gg, by servers (19.7M down to 0.3M)
  "Rythm", "MEE6", "Dyno", "ProBot", "Jockie Music", "Jockie", "Dank Memer", "Ticket Tool", "Nekotina", "Loritta", "Mimu",
  "Koya", "Pancake", "YAGPDB", "YAGPDB.xyz", "Carl-bot", "Mudae", "Arcane", "UnbelievaBoat", "Lawliet", "FlaviBot", "Zira",
  "MarriageBot", "Sapphire", "Maki", "Ayana", "Green-bot", "Tatsu", "Tatsumaki", "Pokétwo", "ZeroTwo", "Bloxlink",
  "JuniperBot", "Streamcord", "NQN", "DraftBot", "Musico", "Aki", ".fmbot", "Wick", "Appy", "Karuta", "Statbot",
  "Color-Chan", "VoiceMaster", "Ticket King", "노래하는하리보", "ErensiBOT", "Tempo", "YouTube", "EPIC RPG", "Nero", "Craig",
  "Giveaway Boat", "Uzox", "Captcha.bot", "dabBot", "PokéMeow", "StartIT", "Dice Maiden", "알로항", "Ballsdex", "PatchBot",
  "Katheryne", "RaidProtect", "Virtual Fisher", "SlotBot", "Akinator", "Avrae", "Euphony", "AniGame", "Fibo", "Boogie",
  "Manybaht", "AmariBot", "Poké-Name", "Apollo", "Sesh",
  // Discord's add-bot pages (advaith1's list), besides those above
  "Midjourney", "Groovy", "FredBoat", "Hydra", "Tupperbox", "OwO", "Disboard", "DISBOARD.org", "GiveawayBot", "Vexera",
  // discordbotlist.com and discord.bots.gg
  "LunaBot", "TacoShack", "NekoBot", "Soccer Guru",
  // The App Directory and the big guides
  "Double Counter", "Xenon", "Octave", "Polaris", "Nadeko",
];

/** Discord's own names and roles, which Discord's own messages and people use. */
const DISCORD = [
  "Discord", "Discord Staff", "Discord Support", "Discord Official", "Official Discord", "Discord Team", "Discord Admin",
  "Discord Moderator", "Discord Mod", "Discord Safety", "Discord Trust and Safety", "Discord Trust & Safety", "Discord System",
  "System", "Clyde", "AutoMod", "Wumpus", "Nelly",
];

/** Camel's own: the shared app's member and camel-builder. */
const CAMEL = ["camel", "camel builder", "camel bots", "camel ai"];

/** A name as these are compared: accents and compatibility forms dropped (NFKD), lowercase, letters and digits only. */
export function nameKey(name: string): string {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export interface KnownName {
  /** As the list has it ("Carl-bot"). */
  name: string;
  kind: KnownKind;
}

/** Every name kept, as the list has it. */
export const KNOWN_NAMES: readonly KnownName[] = Object.freeze([
  ...BOTS.map(name => ({ name, kind: "bot" as const })),
  ...DISCORD.map(name => ({ name, kind: "discord" as const })),
  ...CAMEL.map(name => ({ name, kind: "camel" as const })),
]);
const KNOWN = new Map(KNOWN_NAMES.map(known => [nameKey(known.name), known]));

/** The known name `name` is, as a whole, normalized, with or without a "bot" after it ("Carl Bot", "dyno-bot"), or null. */
export function knownName(name: string): KnownName | null {
  const key = nameKey(name);
  if (!key) return null;
  return KNOWN.get(key) ?? (key.endsWith("bot") ? KNOWN.get(key.slice(0, -3)) : undefined) ?? null;
}

/** Whether two names are the same once compared (`nameKey`): "automod" and "Automod" are; a name with no letters never is. */
export function sameName(name: string, other: string | null | undefined): boolean {
  const key = nameKey(name);
  return key !== "" && other !== null && other !== undefined && key === nameKey(other);
}

export interface KnownNameRefusal {
  known: KnownName;
  /** What to say: "mee6 is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one." */
  text: string;
  /** What the name is, for a sentence of its own ("dyno is a well-known bot's name, so …"). */
  is: string;
}

/** What a known name is, after "dyno is …". */
const IS: Record<KnownKind, string> = { bot: "a well-known bot's name", discord: "a name Discord uses for itself", camel: "a name Camel uses for itself" };

/**
 * Why `name` (as the person typed it) can't be taken, in plain words, or null when it can. It asks for a different
 * name and suggests none: a copy of a famous name with a number after it is still that name.
 */
export function knownNameRefusal(name: string): KnownNameRefusal | null {
  const known = knownName(name);
  if (!known) return null;
  const shown = name.trim().replace(/\s+/g, " ");
  const text = known.kind === "bot"
    ? `${shown} is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.`
    : `${shown} is ${IS[known.kind]}. Pick another.`;
  return { known, text, is: IS[known.kind] };
}

/**
 * The refusal for `name` as a new name: a known one, unless it's the same name (`sameName`) as `current`, the one the
 * bot, profile or app has already, which stays however it's written ("automod" for an app called Automod).
 */
export function newNameRefusal(name: string, current?: string | null): KnownNameRefusal | null {
  return sameName(name, current) ? null : knownNameRefusal(name);
}
