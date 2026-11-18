// Stream alerts' recorded page (tests/page-replay.ts): a creator community's server, from the page tests' own seed
// (seedServer in templates-streams-page-rig.ts): 25 Twitch and YouTube channels it follows, one live now, one Twitch
// can't find, one whose last alert couldn't post and a YouTube feed that has gone quiet; 12 members' channels, one held
// back and one blocked; and about 40 things in its history over ten days, a long title among them. The presses are the
// page's everyday ones, in an order the server allows (a channel removed before one is added, as it follows 25).
// Its alerts channels and ping roles are ones the web mock's server has (Dice Goblins in web/src/api/mock: #tavern,
// #off-topic, @Players, @Game Master), so the Settings form's pickers name them as the tables do.
import type { ReplaySeed } from "../page-replay.ts";
import { RecordingDiscordHost } from "../../src/app/preview.ts";
import type { ChannelInfo, GuildRole } from "../../src/types.ts";
import { SETTINGS } from "../../templates/lib/streams/settings.ts";
import { FakeFeeds, FakeTwitch, IDS, seedServer } from "../templates-streams-page-rig.ts";

const TAVERN = "920000000000000001", OFF_TOPIC = "920000000000000003";
const PLAYERS = "925000000000000002", GAME_MASTER = "925000000000000001";
/** The members' names, as the server shows them (the rig calls everyone else "user <id>"). */
const MEMBER_NAMES = ["Eli", "Fay", "Gus", "Hana", "Ivy", "Jo", "Kai", "Luna", "Milo"];

let patched = false;
/** The rig's server, as the mock's: its two channels the alerts use, and its two roles the pings use. */
function serverOf() {
  if (patched) return;
  patched = true;
  const host = RecordingDiscordHost.prototype;
  const channels = host.listChannels, roles = host.listRoles;
  const channel = (id: string, name: string, type: ChannelInfo["type"], position: number): ChannelInfo => ({
    id, guild: IDS.guildA, name, type, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [],
  });
  host.listChannels = async function (this: RecordingDiscordHost, guild: string | null) {
    const found = await channels.call(this, guild);
    return [...found, channel(TAVERN, "tavern", "text", found.length), channel(OFF_TOPIC, "off-topic", "text", found.length + 1)];
  };
  host.listRoles = async function (this: RecordingDiscordHost, guild: string) {
    const made = (id: string, name: string, color: number, position: number, mentionable: boolean): GuildRole =>
      ({ id, name, color, position, hoist: false, mentionable, managed: false, permissions: [] });
    return [...await roles.call(this, guild), made(GAME_MASTER, "Game Master", 0x9b59b6, 4, true), made(PLAYERS, "Players", 0, 3, true)];
  };
}

const settingsForm = {
  part: "alerts", streams_channel: TAVERN, streams_ping_role: PLAYERS, liveMessage: SETTINGS.liveMessage.default,
  videoMessage: SETTINGS.videoMessage.default, ended: "edit", streams_quiet_for: 7_200_000, shorts: false,
};

const seed: ReplaySeed = {
  module: "streams",
  async seed(rig) {
    serverOf();
    // Add channels asks Twitch about the name it is given: answered by the streams tests' stand-in.
    const twitch = new FakeTwitch();
    rig.twitchApi = twitch;
    rig.feedsApi = new FakeFeeds();
    twitch.know("tess_tinkers", { name: "Tess Tinkers" });
    const { ids } = await seedServer(rig, IDS.guildA, { channel: TAVERN, memberChannel: OFF_TOPIC, pingRole: PLAYERS, ownRole: GAME_MASTER });
    return {
      extra: [
        { name: "streams_channels", args: { scope: "server", q: "sam", show: "all", page: 1, limit: 25 } },
        { name: "streams_history", args: { q: "pasta", show: "all", page: 1, limit: 25 } },
        // The Settings form's live preview asks with what Save would send: the form's values as they load.
        { name: "streams_preview", args: settingsForm },
      ],
      press: [
        { method: "streams_run", args: { action: "test" } },
        { method: "streams_edit", args: { id: ids.kim, streams_where: OFF_TOPIC, streams_ping: GAME_MASTER, message: "{ping} {name} is cooking again! {title}" } },
        { method: "streams_settings", args: settingsForm },
        { method: "streams_remove", args: { id: ids.lee } },
        { method: "streams_add", args: { links: "tess_tinkers" } },
      ],
      names: {
        users: { [IDS.cy]: "Cy", [IDS.bo]: "Bo", "300000000000000004": "Dee",
          ...Object.fromEntries(MEMBER_NAMES.map((name, i) => [String(300000000000000020n + BigInt(i)), name])) },
        roles: { [PLAYERS]: { name: "Players", color: 0 }, [GAME_MASTER]: { name: "Game Master", color: 0x9b59b6 } },
        channels: { [TAVERN]: "tavern", [OFF_TOPIC]: "off-topic" },
      },
    };
  },
};

export default seed;
