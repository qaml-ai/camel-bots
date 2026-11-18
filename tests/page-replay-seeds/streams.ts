// Stream alerts' recorded page (tests/page-replay.ts): a creator community's server, from the page tests' own seed
// (seedServer in templates-streams-page-rig.ts): 25 Twitch and YouTube channels it follows, one live now, one Twitch
// can't find, one whose last alert couldn't post and a YouTube feed that has gone quiet; 12 members' channels, one held
// back and one blocked; and about 40 things in its history over ten days, a long title among them. The presses are the
// page's everyday ones, in an order the server allows (a channel removed before one is added, as it follows 25).
import type { ReplaySeed } from "../page-replay.ts";
import { ALERTS, FakeFeeds, FakeTwitch, IDS, MEMBERS, PING, QUIET, seedServer, TEXT_CHANNELS } from "../templates-streams-page-rig.ts";

/** The members' names, as the server shows them (the rig calls everyone else "user <id>"). */
const MEMBER_NAMES = ["Eli", "Fay", "Gus", "Hana", "Ivy", "Jo", "Kai", "Luna", "Milo"];

const seed: ReplaySeed = {
  module: "streams",
  async seed(rig) {
    // Add channels asks Twitch about the name it is given: answered by the streams tests' stand-in.
    const twitch = new FakeTwitch();
    rig.twitchApi = twitch;
    rig.feedsApi = new FakeFeeds();
    twitch.know("tess_tinkers", { name: "Tess Tinkers" });
    const { ids } = await seedServer(rig);
    return {
      extra: [
        { name: "streams_channels", args: { scope: "server", q: "sam", show: "all", page: 1, limit: 25 } },
        { name: "streams_history", args: { q: "pasta", show: "all", page: 1, limit: 25 } },
      ],
      press: [
        { method: "streams_run", args: { action: "test" } },
        { method: "streams_edit", args: { id: ids.kim, streams_where: ALERTS, streams_ping: PING, message: "{ping} {name} is cooking! {title}" } },
        { method: "streams_settings", args: { part: "alerts", streams_channel: ALERTS, streams_ping_role: PING, liveMessage: "{ping} **{name}** is live on {platform}!",
          videoMessage: "{ping} **{name}** posted a new video!", ended: "edit", streams_quiet_for: 7_200_000, shorts: false } },
        { method: "streams_remove", args: { id: ids.lee } },
        { method: "streams_add", args: { links: "tess_tinkers" } },
      ],
      names: {
        users: { [IDS.cy]: "Cy", [IDS.bo]: "Bo", "300000000000000004": "Dee",
          ...Object.fromEntries(MEMBER_NAMES.map((name, i) => [String(300000000000000020n + BigInt(i)), name])) },
        roles: { [PING]: { name: "Stream pings", color: 0x9146ff }, [QUIET]: { name: "Cooking crew", color: 0xe67e22 } },
        channels: { ...TEXT_CHANNELS, [MEMBERS]: "member-streams" },
      },
    };
  },
};

export default seed;
