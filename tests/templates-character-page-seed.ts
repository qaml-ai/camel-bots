// The character page's seeded server, with no test runner or pool of its own, so the page tests
// (templates-character-page-rig.ts re-exports it) and the replay mock's seed (page-replay-seeds/character.ts) share
// it. Notes and people are written as the character writes them; one command makes the module's tables first.
import { RecordingDiscordHost } from "../src/app/preview.ts";
import type { BotEvent, ChannelInfo } from "../src/types.ts";
import { BOT, IDS, type Run, type TemplateRig } from "./template-harness.ts";
import { DAY, utcDay } from "../templates/lib/character/store.ts";

/** The test servers' channels as a real server lists them: what core.checkSettingIn reads to save channel settings. */
const CHANNELS: Record<string, ReadonlyArray<readonly [string, string, ChannelInfo["type"]]>> = {
  [IDS.guildA]: [[IDS.general, "general", "text"], [IDS.levels, "mochi-chat", "text"], [IDS.spam, "announcements", "text"], [IDS.lounge, "lounge", "voice"]],
  [IDS.guildB]: [[IDS.otherGeneral, "general", "text"]],
};
/**
 * The preview host isn't per server: it lists every channel it has seen (guild B's in guild A too), and getChannel
 * answers any id as a stand-in channel of the event's server. So each test server lists exactly its own channels, and
 * getChannel gives a known channel's own server; anything else keeps the host's answers. Restore when done.
 */
export function listServerChannels(): () => void {
  const proto = RecordingDiscordHost.prototype;
  const list = proto.listChannels, get = proto.getChannel;
  const info = (guild: string, [id, name, type]: readonly [string, string, ChannelInfo["type"]], position: number): ChannelInfo =>
    ({ id, guild, name, type, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] });
  proto.listChannels = async function (this: RecordingDiscordHost, guild: string | null) {
    const ours = CHANNELS[String(guild)];
    return ours ? ours.map((channel, position) => info(String(guild), channel, position)) : list.call(this, guild);
  };
  proto.getChannel = async function (this: RecordingDiscordHost, id: string) {
    for (const [guild, channels] of Object.entries(CHANNELS)) {
      const at = channels.findIndex(([known]) => known === id);
      if (at >= 0) return info(guild, channels[at]!, at);
    }
    return get.call(this, id);
  };
  return () => { proto.listChannels = list; proto.getChannel = get; };
}

/** DMs live in the shared store on server-storage bots, in the one database on legacy bots. */
export const place = (rig: TemplateRig, guild: string | null) => guild || (rig.version.manifest.storage === "server" ? null : IDS.guildA);

export function notes(rig: TemplateRig, guild: string | null, user: string, texts: readonly string[], at = Date.now()): void {
  for (const [n, text] of texts.entries()) rig.execIn(place(rig, guild),
    "insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, ?, ?, ?)", guild ?? "", user, n + 1, text, at + n);
}

export type PersonFields = { first_at: number; last_at: number; days: number; memory_off: number; notes_rev: number };
export function person(rig: TemplateRig, guild: string | null, user: string, fields: Partial<PersonFields> = {}): void {
  const now = Date.now(), row = { first_at: now - DAY, last_at: now, days: 1, memory_off: 0, notes_rev: 0, ...fields };
  rig.execIn(place(rig, guild), `insert into character_people (guild_id, user_id, first_at, last_at, days, last_day, memory_off, notes_rev)
    values (?, ?, ?, ?, ?, ?, ?, ?)`, guild ?? "", user, row.first_at, row.last_at, row.days, utcDay(row.last_at), row.memory_off, row.notes_rev);
}

/** The module's tables in that server, made by a cheap event (/memories there). */
export async function ready(rig: TemplateRig, guild: string = IDS.guildA): Promise<void> {
  const run = await rig.command("memories", {}, { guild, channel: guild === IDS.guildB ? IDS.otherGeneral : IDS.general });
  if (!run.outcome.ok) throw new Error(`/memories in ${guild}: ${run.outcome.error}`);
}

let nextId = 790000000000000000n;
export const send = (rig: TemplateRig, event: Record<string, unknown>) =>
  (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
export const freshId = () => String(++nextId);

const FACTS = [
  "Has a corgi named Biscuit", "Learning bass guitar", "Calls the cat 'Professor'", "Night shift nurse, chats after 2am",
  "Collects postcards from seaside towns", "Grows tomatoes on the balcony", "Practising Spanish before a trip",
  "Makes cinnamon rolls on Sundays", "Plays goalkeeper on a local team", "Favourite game is Stardew Valley",
  "Working on a knitted scarf", "Takes the train to college", "Likes jasmine tea", "Wants to learn pottery",
  "Volunteers at the animal shelter", "Reads science fiction on the bus", "Keeps a sketchbook of birds",
  "Building a small model railway", "Enjoys rainy walks", "Learning to cook lentil soup", "Has two younger sisters",
  "Keeps houseplants by the kitchen window", "Prefers co-op games", "Sings in a community choir", "Learning chess openings",
];
/** Names a real server's members have, for the mock's `format="user"` lookups. */
export const SEED_NAMES = [
  "maple.syrup", "Juniper", "kaito_", "bramble", "Noor", "pixelfox", "Rowan", "tess", "Odette", "ziggy", "Marisol", "Ezra",
  "lumen", "quill", "Sable", "wren.exe", "Dax", "Ivy", "rook", "Bea", "Juno", "Mika", "Tovah", "ash_", "Kato", "vexx",
  "Orla", "Pip", "Selene", "Haru", "Cass", "Nova", "Arlo", "Fen", "Moss", "Zuri", "Lark", "Remy", "Theo", "Gwen",
] as const;

export type SeededPerson = { id: string; texts: string[]; noted: number; first_at?: number; last_at?: number; days?: number; memory_off: boolean };

/**
 * A realistic server: `size` regulars (12 by default; the mock takes 38, a page and a half), 1 to 25 notes each,
 * days talked from 1 to 140, last talked from minutes to weeks ago; the fourth turned memory off for themselves; the
 * last was remembered through voice only (no character_people row); today's replies 312 of 800.
 */
export async function seedRichServer(rig: TemplateRig, guild: string = IDS.guildA, size = 12) {
  await ready(rig, guild);
  const now = Date.now();
  const counts = [25, 8, 4, 12, 1, 6, 3, 9, 2, 5, 7, 4];
  const ages = [5 / 1440, 40 / 1440, 2 / 24, 1, 2, 3, 5, 8, 14, 21, 28];
  const days = [140, 60, 24, 38, 1, 15, 12, 8, 21, 4, 2];
  const people: SeededPerson[] = Array.from({ length: size }, (_, n) => {
    const voice = n === size - 1, count = counts[n % counts.length]!;
    const id = String(320000000000000001n + BigInt(n));
    const texts = Array.from({ length: count }, (_, i) => FACTS[(i + n) % FACTS.length]!);
    const age = ages[n % ages.length]! + Math.floor(n / ages.length) * 0.5;
    const noted = now - (voice ? 20 * 60_000 : age * DAY);
    const talked = days[n % days.length]!;
    return { id, texts, noted, memory_off: n === 3, ...(voice ? {} : { first_at: now - (talked + 30) * DAY, last_at: noted, days: talked }) };
  });
  for (const row of people) {
    notes(rig, guild, row.id, row.texts, row.noted);
    if (row.days !== undefined) person(rig, guild, row.id, { first_at: row.first_at!, last_at: row.last_at!, days: row.days, memory_off: Number(row.memory_off) });
  }
  rig.execIn(guild, "insert into character_servers (guild_id, day, replies) values (?, ?, 312) on conflict (guild_id) do update set day = excluded.day, replies = excluded.replies", guild, utcDay(now));
  return {
    now, people, ids: people.map(row => row.id), notes: people.reduce((n, row) => n + row.texts.length, 0),
    peopleKept: people.length, peopleWeek: people.filter(row => (row.last_at ?? 0) > now - 7 * DAY).length,
    off: people[3]!, voice: people[size - 1]!, texts: people.flatMap(row => row.texts),
    names: Object.fromEntries(people.map((row, n) => [row.id, SEED_NAMES[n % SEED_NAMES.length]!])),
  };
}
