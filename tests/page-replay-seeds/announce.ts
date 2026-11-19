// Announce's recorded page (tests/page-replay.ts): 6 scheduled posts (2 weekly, 1 daily, 1 monthly, 2 once), one switched
// off by hand, one one-off that didn't go out (with its reason), 8 posts sent in the last 30 days (4 of them the repeating
// ones' last sends), a ping list of 40 and two members' reminders. Written into the module's tables (store.ts).
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { CH, DAY, HOUR, NAMES, ZONE, localAt, person, serverHasChannels, emptySeed, serverNames, warm } from "./setup-server.ts";

const seed: ReplaySeed = {
  module: "announce",
  search: ["game", "zzzz"],
  async seed(rig) {
    serverHasChannels();
    await warm(rig, "announce");
    const now = Date.now(), guild = IDS.guildA;
    rig.exec("insert into core_settings (guild, module, value) values (?, 'announce', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({
      postChannel: CH.announcements, alertChannel: CH.staffLounge, pingList: true, reminders: true, postStyle: "card", postColor: 15105570,
    }));
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({ timezone: ZONE }));

    const mika = person("Mika"), rowan = person("Rowan");
    let id = 0;
    const post = (fields: { title: string; body: string; channel?: string; rule?: object | null; next?: number | null; state?: string; reason?: string; fails?: number; posts?: number; last?: number | null; by?: string; picture?: string }) => {
      id++;
      const created = now - (40 - id) * DAY / 2, channel = fields.channel ?? CH.announcements;
      rig.exec(
        `insert into announce_posts (guild_id, id, channel_id, home_channel_id, author_id, title, body, picture, rule, zone, next_at, ping_list, ping_role, state, reason, fails, posts, variant, last_at, last_message_id, last_channel_id, created_at, updated_at, updated_by)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        guild, id, channel, CH.announcements, fields.by ?? mika, fields.title, fields.body, fields.picture ?? "",
        fields.rule ? JSON.stringify(fields.rule) : null, ZONE, fields.next ?? null, fields.state ?? "scheduled", fields.reason ?? "", fields.fails ?? 0,
        fields.posts ?? 0, fields.last ?? null, fields.last ? `93000000000000${String(id).padStart(4, "0")}` : null, fields.last ? channel : null, created, fields.last ?? created, fields.by ?? mika);
    };

    // Scheduled: two weekly, one daily, one monthly, two once. Their last sends are among the 8 sent in 30 days.
    post({ title: "Game night", body: "Game night is tonight at 8 PM in the Game night voice channel. Bring a friend!", rule: { kind: "weekly", time: "18:00", days: [5] }, next: await localAt(2, 18), posts: 14, last: now - 5 * DAY, channel: CH.events });
    post({ title: "Weekly clip contest", body: "Post your best clip of the week in #clips. Voting opens Sunday.", rule: { kind: "weekly", time: "12:00", days: [1] }, next: await localAt(4, 12), posts: 9, last: now - 3 * DAY, channel: CH.general, by: rowan });
    post({ title: "Good morning", body: "Good morning, everyone. What are you playing today?", rule: { kind: "daily", time: "08:00" }, next: await localAt(1, 8), posts: 61, last: now - 10 * HOUR, channel: CH.general });
    post({ title: "Monthly rules reminder", body: "A quick reminder to read #rules again. They changed a little this month.", rule: { kind: "monthly", time: "10:00", day: 1 }, next: await localAt(11, 10), posts: 5, last: now - 19 * DAY, channel: CH.rules });
    post({ title: "Movie night poll", body: "Vote for Saturday's movie in the poll below.", next: await localAt(3, 17, 30), channel: CH.events, by: rowan });
    post({ title: "Server update", body: "We're adding a new #clips forum next week. More soon.", next: await localAt(9, 11), picture: "https://cdn.discordapp.com/embed/avatars/2.png" });
    // Switched off by hand: a weekly post, last sent more than 30 days ago.
    post({ title: "Sunday recap", body: "The week in the server: new members, best clips and what's coming.", rule: { kind: "weekly", time: "19:00", days: [0] }, next: null, state: "paused", posts: 6, last: now - 35 * DAY, channel: CH.townHall });
    // Didn't go out: a one-off the bot couldn't send.
    post({ title: "Town hall tomorrow", body: "Town hall starts at 7 PM tomorrow. Questions go in the thread.", next: null, state: "failed", reason: "no_access", fails: 3, channel: CH.townHall });
    // Sent in the last 30 days: four more, with the four repeating posts' last sends, 8 in all.
    const sent = ["Welcome to the new season", "Giveaway winners", "Tournament signups open", "Thank you for 1,000 members"];
    sent.forEach((title, at) => post({ title, body: `${title}. Thanks for being here.`, state: "sent", posts: 1, last: now - (at === 0 ? 0.25 : 2 + at * 6.5) * DAY, channel: at % 2 ? CH.announcements : CH.general }));

    // The 🔔 ping list: 40 people. Two reminders.
    for (let at = 0; at < 40; at++) {
      rig.exec("insert into announce_people (guild_id, user_id, zone, pings, updated_at) values (?, ?, ?, 1, ?)", guild, person(NAMES[at]!), at % 4 === 0 ? "Europe/London" : null, now - (40 - at) * DAY / 4);
    }
    rig.exec("insert into announce_reminders (guild_id, user_id, channel_id, text, rule, zone, due_at, state, created_at) values (?, ?, ?, ?, null, ?, ?, 'pending', ?)", guild, person("Kai"), CH.general, "Post the tournament bracket", ZONE, now + 5 * HOUR, now - DAY);
    rig.exec("insert into announce_reminders (guild_id, user_id, channel_id, text, rule, zone, due_at, state, created_at) values (?, ?, ?, ?, ?, ?, ?, 'pending', ?)", guild, person("Priya"), CH.general, "Feed the server mascot", JSON.stringify({ kind: "daily", time: "20:00" }), ZONE, now + 9 * HOUR, now - 6 * DAY);
    return { names: serverNames(), press: [{ method: "announce_settings", args: { key: "pingList", on: true } }] };
  },
};
export default seed;
/** A new server: nothing set up yet. */
export const empty = emptySeed("announce", ["game", "zzzz"]);
