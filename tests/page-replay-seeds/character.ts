// The character's recorded page (tests/page-replay.ts): a cozy community server where Mochi has chatted for a few
// months. 39 people it remembers, made as the page tests make them (templates-character-page-seed.ts): one turned
// memory off for themselves, one was remembered through voice only. Today's replies are 312 of 800. Then Ada (the
// owner) sets it up from the page, so the fold has changes: a chat channel and a quiet one, Joining in, What it should
// know, and one member's notes forgotten (38 left: a page and a half of the Memory table). The page has no search (an
// owner has names, not IDs, and a page can't search members by name), so there are no search words.
// Variants: `empty` (a server where nobody has talked to it yet), `resting` (the bot is out of AI),
// `capped` (Replies a day reached here) and `memoryOff` (Memory turned off from the page).
import { botAiUsed } from "../../src/app/ai-back.ts";
import type { ReplayNames, ReplaySeed } from "../page-replay.ts";
import { IDS, type TemplateRig } from "../template-harness.ts";
import { listServerChannels, ready, seedRichServer } from "../templates-character-page-seed.ts";

const CHAT = IDS.levels, QUIET = IDS.spam;
const NOTES = "We're a cozy art and games server. Friday is game night in #voice-hangout, and the monthly drawing challenge starts on the 1st. Our mascot is a sleepy fox called Biscuit. Be extra kind to new members.";
/** The server's channels, as the pickers list them (the same the page tests' server lists). */
const CHANNELS: ReplayNames = {
  channels: { [IDS.general]: "general", [CHAT]: "mochi-chat", [QUIET]: "announcements", [IDS.lounge]: "lounge" },
  kinds: { [IDS.general]: "text", [CHAT]: "text", [QUIET]: "text", [IDS.lounge]: "voice" },
};

async function press(rig: TemplateRig, method: string, args: Record<string, unknown>): Promise<void> {
  const run = await rig.pageAs("owner", "method", `character_${method}`, args);
  if (!run.outcome.ok) throw new Error(`character's seed: ${method} ${JSON.stringify(args)}: ${run.outcome.reason}: ${run.outcome.error}`);
}

const seed: ReplaySeed = {
  module: "character",
  async seed(rig) {
    const restore = listServerChannels();
    try {
      const server = await seedRichServer(rig, IDS.guildA, 39);
      await press(rig, "set", { character_chatChannels: [CHAT], character_quietChannels: [QUIET] });
      await press(rig, "set", { joinIn: "sometimes" });
      await press(rig, "set", { serverNotes: NOTES });
      const left = server.people[20]!;
      await press(rig, "forget", { scope: "person", member: left.id, count: left.texts.length });
      const first = server.people[0]!;
      return {
        press: [
          { method: "character_forget", args: { scope: "person", member: first.id, count: first.texts.length } },
          { method: "character_forget", args: { scope: "person", character_member: server.people[1]!.id } },
          { method: "character_set", args: { joinIn: "sometimes", content: "teen", dailyReplies: 800 } },
          { method: "character_set", args: { memory: false } },
          { method: "character_set", args: { pictures: false } },
          { method: "character_set", args: { starter: false } },
        ],
        names: { ...CHANNELS, users: { ...server.names, [IDS.ada]: "Ada" } },
      };
    } finally { restore(); }
  },
};
export default seed;

/** A server where nobody has talked to it yet: its tables made, no notes or people, the default settings. */
export const empty: ReplaySeed = {
  module: "character",
  async seed(rig) {
    await ready(rig);
    return { names: CHANNELS };
  },
};

/** The same busy server at its Replies a day: it rests here (amber bar, "Resting here", how to let it answer now). */
export const capped: ReplaySeed = {
  module: "character",
  async seed(rig) {
    const made = await seed.seed(rig);
    rig.execIn(IDS.guildA, "update character_servers set replies = 800 where guild_id = ?", IDS.guildA);
    return made;
  },
};

/** The same busy server with Memory turned off from the page: both warning lines, and the notes kept until the sweep. */
export const memoryOff: ReplaySeed = {
  module: "character",
  async seed(rig) {
    const made = await seed.seed(rig);
    await press(rig, "set", { memory: false });
    return made;
  },
};

/** The same busy server while it rests: the owner has used this month's free AI (as converse.ts's markRest keeps it). */
export const resting: ReplaySeed = {
  module: "character",
  async seed(rig) {
    const made = await seed.seed(rig);
    rig.execIn(null, "create table if not exists kv (key text primary key not null, value text not null)");
    rig.execIn(null, "insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + 3_600_000));
    const said = botAiUsed({ period: "month", at: Date.UTC(2026, 11, 1) });
    rig.execIn(null, "insert into kv (key, value) values ('character:rest-said', ?) on conflict (key) do update set value = excluded.value", JSON.stringify({ said, back: null }));
    return made;
  },
};
