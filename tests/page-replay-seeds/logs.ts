// A game community after a busy evening. It posted 33 log entries. Another 14 are waiting on the messages channel,
// where Discord refuses the bot permission to post.
import { IDS } from "../template-harness.ts";
import type { ReplaySeed } from "../page-replay.ts";
import { A, B, C, LOG, seedLogsServer } from "../templates-logs-rig.ts";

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

/** A new server: logs added, nothing set and nothing logged yet. Its channels are there to pick from. */
export const empty = {
  module: "logs",
  async seed() {
    return { names: { channels: { [IDS.general]: "general", [A]: "rules", [B]: "memes", [C]: "mod-chat" } } };
  },
} satisfies ReplaySeed;

/** The same server after Stop logging: its settings kept, no log channel, so the page asks for one. */
export const unset = {
  module: "logs",
  async seed(rig) {
    await seedLogsServer(rig, { noLog: true });
    return {
      names: { channels: { [LOG]: "server-log", [A]: "message-log", [B]: "memes", [C]: "bot-commands", [IDS.general]: "general" } },
      press: [{ method: "logs_settings", args: { action: "save", group: "log", logs_logChannel: LOG } }],
    };
  },
} satisfies ReplaySeed;
