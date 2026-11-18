// Stream alerts' recorded page (tests/page-replay.ts): a creator community's server, from the page tests' own seed
// (seedServer in templates-streams-page-rig.ts): 24 Twitch and YouTube channels it follows, one live now, one Twitch
// can't find, one whose last alert couldn't post and a YouTube feed that has gone quiet; 12 members' channels, one held back and one blocked; about 40 things in its history over ten days, a
// long title among them. The presses are the page's everyday ones, in an order the server allows (a channel removed
// before one is added). `empty` is a new server: nothing followed yet, Add channels open.
import type { ReplayNames, ReplaySeed } from "../page-replay.ts";
import { SETTINGS } from "../../templates/lib/streams/settings.ts";
import { ALERTS, FakeFeeds, FakeTwitch, IDS, MEMBERS, ok, PING, QUIET, seedServer, TEXT_CHANNELS } from "../templates-streams-page-rig.ts";

/** The members' names, as the server shows them (the rig calls everyone else "user <id>"). */
const MEMBER_NAMES = ["Eli", "Fay", "Gus", "Hana", "Ivy", "Jo", "Kai", "Luna", "Milo"];

/** The server's lists, which the mock's pickers answer with: its text channels, and the two roles the pings use. */
const NAMES: ReplayNames = {
  users: { [IDS.cy]: "Cy", [IDS.bo]: "Bo", "300000000000000004": "Dee",
    ...Object.fromEntries(MEMBER_NAMES.map((name, i) => [String(300000000000000020n + BigInt(i)), name])) },
  members: { [IDS.ada]: "Ada", [IDS.bo]: "Bo", [IDS.cy]: "Cy" },
  channels: { ...TEXT_CHANNELS },
  kinds: Object.fromEntries(Object.keys(TEXT_CHANNELS).map(id => [id, "text" as const])),
  roles: { [PING]: { name: "Stream pings", color: 0x9146ff }, [QUIET]: { name: "Cooking crew", color: 0xe67e22 } },
};

/** What the Settings form's live preview asks with as it loads (what Save would send): the saved values. */
const settingsForm = (channel: string | null, role: string | null) => ({
  part: "alerts", ...(channel ? { streams_channel: channel } : {}), ...(role ? { streams_ping_role: role } : {}),
  liveMessage: SETTINGS.liveMessage.default, videoMessage: SETTINGS.videoMessage.default, ended: "edit", streams_quiet_for: 7_200_000, shorts: false,
});

const seed: ReplaySeed = {
  module: "streams",
  search: ["sam", "zzzz"],
  names: NAMES,
  extra: [{ name: "streams_preview", args: settingsForm(ALERTS, PING) }],
  async seed(rig) {
    // Add channels asks Twitch about the name it is given: answered by the streams tests' stand-in.
    const twitch = new FakeTwitch();
    rig.twitchApi = twitch;
    rig.feedsApi = new FakeFeeds();
    twitch.know("tess_tinkers", { name: "Tess Tinkers" });
    const { ids } = await seedServer(rig);
    // 24 of 25, so Add channels opens (the screenshot spec waits for a window a greyed button never opens).
    rig.execIn(null, "delete from streams_channels where guild_id = ? and key = 'sage_stories'", IDS.guildA);
    return {
      press: [
        { method: "streams_run", args: { action: "test" } },
        { method: "streams_edit", args: { id: ids.kim, streams_where: MEMBERS, streams_ping: QUIET, message: "{ping} {name} is cooking again! {title}" } },
        { method: "streams_settings", args: settingsForm(ALERTS, PING) },
        { method: "streams_remove", args: { id: ids.lee } },
        { method: "streams_add", args: { links: "tess_tinkers" } },
      ],
    };
  },
};

/** A new server: the module's tables, nothing followed, nothing set. */
export const empty: ReplaySeed = {
  module: "streams",
  search: ["sam", "zzzz"],
  names: NAMES,
  extra: [{ name: "streams_preview", args: settingsForm(null, null) }],
  async seed(rig) {
    ok(await rig.command("help"));
  },
};

export default seed;
