// Welcome's recorded page (tests/page-replay.ts): a lived-in server written into the module's tables (store.ts) and core's
// settings row: a styled card, 40 joins over the last week (3 left, 2 with hidden names, 2 still waiting for the next card),
// 3 guide channels with notes, 6 rules, a role menu and join roles (Member).
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { CH, DAY, HOUR, MINUTE, NAMES, person, serverHasChannels, emptySeed, serverNames, warm } from "./setup-server.ts";

const MEMBER_ROLE = "100000000000000012";

const seed: ReplaySeed = {
  module: "welcome",
  search: ["kira", "zzzz"],
  async seed(rig) {
    serverHasChannels();
    await warm(rig, "welcome");
    const now = Date.now(), guild = IDS.guildA;
    rig.exec("insert into core_settings (guild, module, value) values (?, 'welcome', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({
      channel: CH.general,
      message: "Hi {user}, make yourself at home in **{server}**. Grab a role in #rules and say hi!",
      guide: [CH.rules, CH.general, CH.games],
      picture: "https://cdn.discordapp.com/embed/avatars/3.png",
      autoRoles: [MEMBER_ROLE],
      sayHi: true, checkNames: true, goodbye: true, goodbyeChannel: CH.general,
      logChannel: CH.joinLog,
      title: "Welcome to {server}, {name}!", emoji: "🎉", accent: 5763719,
    }));

    // 40 joins, the newest last, spread over the last six days (the page's days are today and the six before).
    const rows = NAMES.slice(0, 40).map((name, at) => ({ id: person(name), name, at, joined: now - 6 * DAY + Math.floor(((at + 1) / 41) * 6 * DAY) - 20 * MINUTE - (at % 5) * 17 * MINUTE }));
    const LEFT = new Set([4, 11, 23]), HIDDEN = new Set([8, 19]), WAITING = new Set([38, 39]);
    for (const { id, name, joined, at } of rows) {
      const waiting = WAITING.has(at), hidden = HIDDEN.has(at), left = LEFT.has(at);
      const leftAt = at === 23 ? joined + 4 * MINUTE : at === 11 ? joined + 6 * HOUR : joined + 2 * DAY;
      rig.exec(
        "insert into welcome_joins (guild_id, user_id, joined_at, name, avatar, state, roles, card_id, welcomed_at, left_at, named) values (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)",
        guild, id, joined, name, `https://cdn.discordapp.com/embed/avatars/${at % 6}.png`, waiting ? "waiting" : hidden ? "hidden" : "welcomed",
        waiting ? null : `91000000000000${String(at).padStart(4, "0")}`, waiting ? null : joined + MINUTE, left ? leftAt : null, at === 19 ? 1 : 0);
    }
    const state = {
      count: 1284, lastCard: now - 3 * HOUR, batchDue: now + 40_000, waveUntil: 0, namesBusySince: 0, lastWave: null, lastLog: now - HOUR, logDue: null,
      start: { channel: CH.general, message: "920000000000000001", ok: true }, menuSeq: 1, joins: "yes", joinsCheckedAt: now - HOUR, lastJoinAt: now - 3 * HOUR,
      postProblem: null, roleProblem: null,
      rules: [
        "Be kind. No harassment, hate or personal attacks.",
        "Keep each channel on its topic. Memes go in #general.",
        "No spam, invite links or self-promotion without asking a mod.",
        "No NSFW content anywhere in the server.",
        "Spoilers go behind spoiler tags for the first week.",
        "Listen to the mods. If you disagree, message one of them.",
      ],
      notes: {
        [CH.rules]: { name: "rules", note: "Read these first, then press I agree." },
        [CH.general]: { name: "general", note: "Chat about anything, and say hi." },
        [CH.games]: { name: "games", note: "Find people to play with." },
      },
    };
    rig.exec("insert into welcome_state (guild_id, data) values (?, ?) on conflict (guild_id) do update set data = excluded.data", guild, JSON.stringify(state));
    rig.exec("insert into welcome_menus (guild_id, menu_id, data) values (?, 1, ?)", guild, JSON.stringify({
      id: 1, title: "Pick your roles", text: "Choose what you want to hear about.", mode: "any", max: 0, look: "buttons", only: null, onlyName: "",
      roles: [{ id: "400000000000000952", name: "Giveaway Host", emoji: "🎁" }, { id: "400000000000000956", name: "VIP", emoji: "⭐" }, { id: "400000000000000951", name: "Server Booster", emoji: "💎" }],
      channel: CH.rules, message: "920000000000000002", stale: false,
    }));
    // The join log: the last arrivals.
    for (const { id, name, joined, at } of rows.slice(-6)) {
      rig.exec("insert into welcome_log (guild_id, at, user_id, kind, line) values (?, ?, ?, 'join', ?)", guild, joined, id, `${name} joined (account ${20 + at} days old)`);
    }
    return {
      names: serverNames(),
      press: [{ method: "welcome_save", args: { part: "sayHi", on: true } }],
    };
  },
};
export default seed;
/** A new server: nothing set up yet. */
export const empty = emptySeed("welcome", ["kira", "zzzz"]);
