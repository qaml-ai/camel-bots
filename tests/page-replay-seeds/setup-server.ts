// The server the setup batch's seeds share (welcome, announce, counting, events, voice): its people, channels and roles
// as pictures name them. The test server names no channels and calls everyone "user <id>", so a seed gives it the ones
// a real server has (listChannels), and returns `names` for the ids in answers. Not a seed itself (index.ts lists them).
import { RecordingDiscordHost } from "../../src/app/preview.ts";
import { IDS, type TemplateRig } from "../template-harness.ts";
import type { ReplayNames, ReplaySeed } from "../page-replay.ts";

export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const ZONE = "America/New_York";

/** A person's id is the same for the same name in every seed. The first 30 are the server's regulars, the rest newer people. */
export const NAMES = ["Mika", "Rowan", "Ada Lin", "Noor", "Kai", "Jun Park", "Priya", "Theo", "Lena", "Sam", "Yuki", "Ezra", "Mateo", "Inès", "Oskar", "Hana", "Felix", "Zoë",
  "Ravi", "Nia", "Ola", "Bea", "Leo", "Iris", "Tomás", "Amara", "Finn", "Sora", "Dax", "Elif",
  "Bianca", "Cole", "Dina", "Emeka", "Freya", "Gus", "Hiro", "Isla", "Jonas", "Kira", "Luca", "Mina", "Nate", "Orla", "Pia", "Quinn", "Rhea", "Soren", "Tess", "Uri",
  "Vera", "Wes", "Xena", "Yara", "Zed", "Alma", "Bruno", "Cleo", "Dev", "Eden"] as const;
export const person = (name: string): string => {
  const at = NAMES.indexOf(name as (typeof NAMES)[number]);
  if (at < 0) throw new Error(`no test person ${name}`);
  return String(218340561972840000n + BigInt(at * 7919));
};

type Kind = "text" | "voice";
const CHANNEL_LIST: Array<[string, string, Kind]> = [
  [IDS.general, "general", "text"], ["200000000000000041", "rules", "text"], ["200000000000000042", "games", "text"], ["200000000000000043", "announcements", "text"],
  ["200000000000000044", "events", "text"], ["200000000000000045", "clips", "text"], ["200000000000000046", "town-hall", "text"], ["200000000000000047", "staff-lounge", "text"],
  ["200000000000000048", "counting", "text"], ["200000000000000049", "join-log", "text"],
  [IDS.lounge, "Lounge", "voice"], ["200000000000000050", "Game night", "voice"],
];
export const CH = {
  general: IDS.general, rules: "200000000000000041", games: "200000000000000042", announcements: "200000000000000043", events: "200000000000000044",
  clips: "200000000000000045", townHall: "200000000000000046", staffLounge: "200000000000000047", counting: "200000000000000048", joinLog: "200000000000000049",
  lounge: IDS.lounge, gameNight: "200000000000000050",
} as const;

const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
let patched = false;
/** The test server lists these channels from now on (once: the seeds of a run share it). */
export function serverHasChannels() {
  if (patched) return;
  patched = true;
  // The host reads a channel's permissions only for channels it knows (its labels and types): these are known.
  const types = new Map(CHANNEL_LIST.map(([id, , type]) => [id, type]));
  const hostType = host as unknown as { channelType: (this: unknown, id: string) => string | null };
  const channelType = hostType.channelType;
  hostType.channelType = function (this: unknown, id: string) { return types.get(id) ?? channelType.call(this, id); };
  host.listChannels = async function (this: unknown, ...args: unknown[]) {
    const guild = typeof args[0] === "string" ? args[0] : IDS.guildA;
    return CHANNEL_LIST.map(([id, name, type], position) => ({ id, guild, name, type, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  };
}

/** What a seed gives ReplayNames: every person by name, the channels (and which aren't text), the roles, members and emojis the pickers list. */
export function serverNames(): ReplayNames {
  return {
    users: Object.fromEntries(NAMES.map(name => [person(name), name])),
    channels: Object.fromEntries(CHANNEL_LIST.map(([id, name]) => [id, name])),
    kinds: Object.fromEntries(CHANNEL_LIST.filter(([, , type]) => type === "voice").map(([id]) => [id, "voice" as const])),
    roles: {
      "400000000000000951": { name: "Server Booster", color: 0xf47fff }, "400000000000000952": { name: "Giveaway Host", color: 0x2ecc71 },
      "400000000000000956": { name: "VIP", color: 0xf1c40f },
    },
    members: Object.fromEntries(NAMES.map(name => [person(name), name])),
    emojis: [{ id: "500000000000000001", name: "camel" }, { id: "500000000000000002", name: "gg" }, { id: "500000000000000003", name: "party", animated: true }],
  };
}

/** A new server's page: the module set up and nothing written, its settings at their defaults, so each first-time screen can be seen. */
export function emptySeed(module: string, search: string[]): ReplaySeed {
  return {
    module, search,
    async seed(rig) {
      serverHasChannels();
      await warm(rig, module);
      return { names: serverNames() };
    },
  };
}

/** The moment `days` from now (local calendar days in `zone`) at hour:minute local time. */
export async function localAt(days: number, hour: number, minute = 0, zone = ZONE): Promise<number> {
  const { localDate, zonedTime } = await import("../../templates/lib/core/index.ts");
  const [year, month, day] = localDate(Date.now() + days * DAY, zone).split("-").map(Number);
  return zonedTime({ year: year!, month: month!, day: day!, hour, minute }, zone);
}

/** Runs the bot's first event, so its tables exist (core and each module migrate on it), as moderation's seed does with /help. */
export async function warm(rig: TemplateRig, module: string): Promise<void> {
  const done = await rig.command("help");
  if (!done?.outcome.ok) throw new Error(`${module}'s seed: /help: ${done?.outcome.error ?? "nothing ran"}`);
}
