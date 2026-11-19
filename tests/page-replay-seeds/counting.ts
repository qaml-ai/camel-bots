// Counting's recorded page (tests/page-replay.ts): the count at 1,234 with a best of 1,500, 2 saves, 60 counters with
// real-looking numbers and mistakes, and a problem the bot kept (it can't add reactions). Written into the module's
// tables (store.ts) and core's problems table.
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { CH, DAY, HOUR, MINUTE, NAMES, person, serverHasChannels, emptySeed, serverNames, warm } from "./setup-server.ts";

const seed: ReplaySeed = {
  module: "counting",
  search: ["mika", "zzzz"],
  async seed(rig) {
    serverHasChannels();
    await warm(rig, "counting");
    const now = Date.now(), guild = IDS.guildA;
    rig.exec("insert into core_settings (guild, module, value) values (?, 'counting', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({
      channel: CH.counting, twice: false, onMistake: "reset", saves: true, react: true,
    }));
    rig.exec(
      `insert into counting_channels (guild_id, channel_id, current, last_user_id, last_name, last_message_id, last_at, best, best_at, beaten, saves, runs, looked_at, blanks, guard_id)
       values (?, ?, 1234, ?, 'Priya', '940000000000001234', ?, 1500, ?, 0, 2, 17, ?, 0, '940000000000001234')`,
      guild, CH.counting, person("Priya"), now - 4 * MINUTE, now - 12 * DAY, now - 4 * MINUTE);
    // 60 counters, the most active first: counts fall off as a real channel's do, mistakes are a few percent of them.
    NAMES.slice(0, 60).forEach((name, at) => {
      const counts = Math.max(3, Math.round(520 * Math.pow(0.9, at) + (at * 7) % 11));
      const mistakes = Math.round(counts * (0.01 + ((at * 13) % 7) / 200));
      rig.exec("insert into counting_members (guild_id, user_id, name, counts, mistakes) values (?, ?, ?, ?, ?)", guild, person(name), name, counts, mistakes);
    });
    // The bot's last try to react was refused: the problem line.
    rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'counting', 'counting-react', ?, 3, 'no_permission', 'Missing Permissions', ?)", guild, CH.counting, now - 2 * HOUR);
    return { names: serverNames(), press: [{ method: "counting_rule", args: { rule: "react", on: true } }] };
  },
};
export default seed;
/** A new server: nothing set up yet. */
export const empty = emptySeed("counting", ["mika", "zzzz"]);
