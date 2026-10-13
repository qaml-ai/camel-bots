/**
 * Names a bot can't newly take wherever Discord shows it: the most popular Discord bots', Discord's own names and
 * roles, and camel's own. Discord's Developer Policy forbids an app impersonating other apps, people, Discord or its
 * staff, and on Camel's app the app is ours. One list for the server (a bot's name on create and rename, a server
 * profile's display name, an own app's name) and the web app, which imports this file as `@known-names` (it has no
 * imports, so it builds in either; the Dockerfile copies it into the web stage).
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

export interface KnownNameOptions {
  /** The longest the fix may be (32: a bot's name, a nick, a Discord username). */
  max?: number;
  /** Names the fix may not be: the person's other bots'. */
  taken?: Iterable<string>;
}

/**
 * For a known bot's name, a small tweak that is clearly another bot: a number after it ("mee6-1", "Dank Memer 1"),
 * cut to fit, the first that isn't taken or known. Null for any other name, and for Discord's and camel's own: a
 * number after those still reads as theirs.
 */
export function knownNameFix(name: string, { max = 32, taken = [] }: KnownNameOptions = {}): string | null {
  if (knownName(name)?.kind !== "bot") return null;
  const base = name.trim().replace(/\s+/g, " ");
  const space = base.includes(" ") ? " " : "-";
  const used = new Set(taken);
  for (let n = 1; n < 1000; n++) {
    const suffix = `${space}${n}`;
    const fix = `${base.slice(0, max - suffix.length).replace(/[\s_-]+$/, "")}${suffix}`;
    if (!used.has(fix) && !knownName(fix)) return fix;
  }
  return null;
}

export interface KnownNameRefusal {
  known: KnownName;
  /** The name to offer instead (`knownNameFix`), when there is one. */
  fix: string | null;
  /** What to say, with the fix in it: "mee6 is a known bot. … Choose another name, like mee6-1." */
  text: string;
  /** The same without the fix, for a page that offers it as a button. */
  problem: string;
  /** Only why: "mee6 is a known bot. Discord doesn't allow pretending to be other bots or people." */
  why: string;
}

/** Why `name` (as the person typed it) can't be taken, in plain words, with a fix to offer, or null when it can. */
export function knownNameRefusal(name: string, options: KnownNameOptions = {}): KnownNameRefusal | null {
  const known = knownName(name);
  if (!known) return null;
  const shown = name.trim().replace(/\s+/g, " ");
  const fix = knownNameFix(name, options);
  const why = known.kind === "bot" ? `${shown} is a known bot. Discord doesn't allow pretending to be other bots or people.`
    : known.kind === "discord" ? `${shown} is one of Discord's own names. Discord doesn't allow pretending to be Discord or its staff.`
    : `${shown} is camel's own name.`;
  return { known, fix, text: `${why} Choose another name${fix ? `, like ${fix}` : ""}.`, problem: `${why} Choose another name.`, why };
}
