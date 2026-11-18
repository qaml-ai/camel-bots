// A game community after a busy evening. It posted 33 log entries. Another 14 are waiting on the messages channel,
// where Discord refuses the bot permission to post.
import { IDS, type TemplateRig } from "../template-harness.ts";
import { A, B, C, LOG, seedLogsServer } from "../templates-logs-rig.ts";

// tests/page-replay.ts's ReplaySeed. Replace with import type { ReplaySeed } from "../page-replay.ts" when the mock lands.
type SeedResult = {
  extra?: Array<{ name: string; args: Record<string, unknown> }>;
  press?: Array<{ method: string; args: Record<string, unknown> }>;
  names?: {
    users?: Record<string, string>;
    roles?: Record<string, { name: string; color: number }>;
    channels?: Record<string, string>;
  };
};
type ReplaySeed = SeedResult & {
  module: string;
  modules?: string[];
  seed(rig: TemplateRig): Promise<SeedResult | void>;
};

const seed = {
  module: "logs",
  async seed(rig) {
    await seedLogsServer(rig);
    return {
      names: { channels: { [LOG]: "server-log", [A]: "message-log", [B]: "memes", [C]: "bot-commands", [IDS.general]: "general" } },
      press: [
        { method: "logs_post", args: { action: "test" } },
        { method: "logs_settings", args: { action: "switch", key: "logEdits", on: false } },
        { method: "logs_settings", args: { action: "save", group: "joins", post: "log", logJoins: "all" } },
      ],
    };
  },
} satisfies ReplaySeed;

export default seed;
