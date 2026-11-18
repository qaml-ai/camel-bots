// The character's recorded page (tests/page-replay.ts): a cozy community server where Mochi has chatted for a few
// months. 39 people it remembers, made as the page tests make them (templates-character-page-seed.ts): one turned
// memory off for themselves, one was remembered through voice only. Today's replies are 312 of 800. Then Ada (the
// owner) sets it up from the page, so the fold has changes: a chat channel and a quiet one, Joining in, What it should
// know, and one member's notes forgotten (38 left: a page and a half of the Memory table).
import type { ReplaySeed } from "../page-replay.ts";
import { IDS, type TemplateRig } from "../template-harness.ts";
import { seedRichServer } from "../templates-character-page-seed.ts";

const CHAT = IDS.levels, QUIET = IDS.spam;
const NOTES = "We're a cozy art and games server. Friday is game night in #voice-hangout, and the monthly drawing challenge starts on the 1st. Our mascot is a sleepy fox called Biscuit. Be extra kind to new members.";

async function press(rig: TemplateRig, method: string, args: Record<string, unknown>): Promise<void> {
  const run = await rig.pageAs("owner", "method", `character_${method}`, args);
  if (!run.outcome.ok) throw new Error(`character's seed: ${method} ${JSON.stringify(args)}: ${run.outcome.reason}: ${run.outcome.error}`);
}

const seed: ReplaySeed = {
  module: "character",
  async seed(rig) {
    const server = await seedRichServer(rig, IDS.guildA, 39);
    await press(rig, "set", { character_chatChannels: [CHAT], character_quietChannels: [QUIET] });
    await press(rig, "set", { joinIn: "sometimes" });
    await press(rig, "set", { serverNotes: NOTES });
    const left = server.people[20]!;
    await press(rig, "forget", { scope: "person", member: left.id, count: left.texts.length });
    const first = server.people[0]!;
    return {
      extra: [
        { name: "character_people", args: { show: "notes", page: 1, limit: 25, q: first.id.slice(0, 17) } },
        { name: "character_people", args: { show: "notes", page: 1, limit: 25, q: "biscuit" } },
      ],
      press: [
        { method: "character_forget", args: { scope: "person", member: first.id, count: first.texts.length } },
        { method: "character_set", args: { joinIn: "sometimes", content: "teen", dailyReplies: 800 } },
        { method: "character_set", args: { memory: false } },
        { method: "character_set", args: { pictures: false } },
        { method: "character_set", args: { starter: false } },
      ],
      names: {
        users: { ...server.names, [IDS.ada]: "Ada" },
        channels: { [IDS.general]: "general", [CHAT]: "mochi-chat", [QUIET]: "announcements" },
      },
    };
  },
};
export default seed;
