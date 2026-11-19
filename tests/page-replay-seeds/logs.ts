// A game community after a busy evening. It posted 33 log entries. Another 14 are waiting on the messages channel,
// where Discord refuses the bot permission to post.
import { IDS, type TemplateRig } from "../template-harness.ts";
import type { ReplaySeed } from "../page-replay.ts";
import { A, B, C, D, LOG, audit, bufferRows, flushRun, ok, seedLogsServer, setModule } from "../templates-logs-rig.ts";

/** The name the web mock shows signed in (web/src/api/mock/db.ts ME): the samples' "you". */
const VIEWER = "Rowan";
/**
 * The recorder calls the page as the bot's owner, Ada. The samples show whoever views the page, so the owner's calls
 * here carry the mock's signed-in name, and Ada's id is named Rowan too: "with you in them" is true in the pictures.
 */
function asViewer(rig: TemplateRig): void {
  const pageAs = rig.pageAs.bind(rig);
  rig.pageAs = (who, op, name, args = {}, as = {}) => pageAs(who, op, name, args, who === "owner" ? { user: { id: IDS.ada, name: VIEWER }, ...as } : as);
}
const users = { [IDS.ada]: VIEWER };
const channels = { [LOG]: "server-log", [A]: "message-log", [B]: "memes", [C]: "bot-commands", [IDS.general]: "general" };

const seed = {
  module: "logs",
  async seed(rig) {
    asViewer(rig);
    await seedLogsServer(rig);
    return {
      names: { users, channels },
      press: [
        { method: "logs_post", args: { action: "test" } },
        { method: "logs_settings", args: { action: "switch", key: "logEdits", on: false } },
        { method: "logs_settings", args: { action: "save", group: "joins", post: "log", logJoins: "all" } },
        { method: "logs_settings", args: { action: "switch", key: "logJoins", on: false } },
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
    asViewer(rig);
    await seedLogsServer(rig, { noLog: true });
    return {
      names: { users, channels },
      press: [{ method: "logs_settings", args: { action: "save", group: "log", logs_logChannel: LOG } }],
    };
  },
} satisfies ReplaySeed;

/**
 * The same server with moderation in the bot (its Keep message text for is used), joins and server changes switched
 * off, and roles and staff actions in their own #mod-actions, which the bot can't see. The one entry that waited there
 * was dropped after its hour, so Needs fixing shows with nothing waiting.
 */
export const moderation = {
  module: "logs",
  modules: ["moderation"],
  async seed(rig) {
    asViewer(rig);
    ok(await rig.command("help"));
    setModule(rig, "moderation", { alertChannel: IDS.spam });
    rig.exec("insert into moderation_server (guild_id, key, value) values (?, 'ended_gentle', '1')", IDS.guildA);
    await seedLogsServer(rig, { waiting: false, moderation: true });
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A, rolesChannel: D, logSkip: [B, C], logJoins: "off", logServer: false });
    rig.refuse.set(D, "Missing Access (50001)");
    ok(await audit(rig, { action: "memberRoleUpdate", target: IDS.cy, changes: [{ key: "$add", new: [{ id: IDS.roleA, name: "Event host" }] }] }));
    await flushRun(rig);
    // The hour's sweep: an entry that couldn't post within an hour is dropped, and the channel's problem stays.
    rig.exec("delete from logs_buffer where guild_id = ?", IDS.guildA);
    if (bufferRows(rig) !== 0) throw new Error("the moderation seed's waiting entry is still there");
    return {
      names: { users, channels: { ...channels, [D]: "mod-actions" } },
      press: [
        { method: "logs_settings", args: { action: "switch", key: "logJoins", on: true } },
        { method: "logs_settings", args: { action: "switch", key: "logServer", on: true } },
        { method: "logs_post", args: { action: "test" } },
      ],
    };
  },
} satisfies ReplaySeed;
