// Events' recorded page (tests/page-replay.ts): 5 upcoming events (one weekly, one full with a waiting list, one in the
// staff-only channel), 3 past (two ended, one cancelled), one paused series, and sign-ups spread across them. Starts are on
// the hour or half hour in the server's zone. Game night, the first of Coming up, has the most sign-ups; the paused series
// comes later in the list. Written into the module's tables (store.ts).
import { zonedParts } from "../../templates/lib/core/index.ts";
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { CH, DAY, HOUR, NAMES, ZONE, localAt, person, serverHasChannels, emptySeed, serverNames, warm } from "./setup-server.ts";

const seed: ReplaySeed = {
  module: "events",
  search: ["trivia", "zzzz"],
  async seed(rig) {
    serverHasChannels();
    await warm(rig, "events");
    const now = Date.now(), guild = IDS.guildA;
    rig.exec("insert into core_settings (guild, module, value) values (?, 'events', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({
      eventChannel: CH.events, alertChannel: CH.staffLounge, eventReminder: "30m",
    }));
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({ timezone: ZONE }));

    const mika = person("Mika");
    let id = 0;
    const event = (fields: { title: string; details?: string; place?: string; start: number; hours?: number; channel?: string; spots?: number | null; state?: string; weekly?: boolean; hostName?: string }): number => {
      id++;
      const length = (fields.hours ?? 2) * HOUR, ends = fields.start + length, live = !fields.state || fields.state === "scheduled";
      const parts = zonedParts(fields.start, ZONE);
      const rule = fields.weekly ? { kind: "weekly", time: `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`, days: [parts.weekday], anchor: fields.start } : null;
      const host = fields.hostName ?? "Mika";
      rig.exec(
        `insert into events_events (guild_id, id, channel_id, message_id, home_channel_id, host_id, host_name, title, details, place, starts_at, ends_at, zone, spots, remind, rule, series_id, series_at, series_zone, series_len, next_step, next_at, state, card_gone, ping_role, next_id, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '30m', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, null, ?, ?)`,
        guild, id, fields.channel ?? CH.events, `95000000000000${String(id).padStart(4, "0")}`, CH.events, host === "Mika" ? mika : person(host), host, fields.title, fields.details ?? "", fields.place ?? "",
        fields.start, ends, ZONE, fields.spots ?? null, rule ? JSON.stringify(rule) : null, id, rule ? fields.start : null, rule ? ZONE : null, rule ? length : null,
        live ? "start" : null, live ? fields.start : null, fields.state ?? "scheduled", now - 12 * DAY, now - DAY);
      return id;
    };
    // Upcoming, earliest first.
    const game = event({ title: "Game night", details: "Co-op games and chaos. Bring a friend.", place: "Game night voice channel", start: await localAt(1, 20), hours: 3, weekly: true });
    const staff = event({ title: "Mod team sync", details: "Rules review and the new appeals process.", place: "Staff lounge", start: await localAt(2, 17, 30), hours: 1, channel: CH.staffLounge, hostName: "Noor" });
    const tourney = event({ title: "Mario Kart tournament", details: "Eight players, single elimination. Sign up early.", place: "Game night voice channel", start: await localAt(3, 19, 30), spots: 8, hostName: "Rowan" });
    const movie = event({ title: "Movie night", details: "Vote for the movie in #events.", place: "Lounge", start: await localAt(5, 21), hours: 3 });
    const art = event({ title: "Art share", details: "Show what you made this month.", place: "Clips forum", start: await localAt(8, 18), hostName: "Priya" });
    // A series paused: Discord refused its next card.
    const brunch = event({ title: "Sunday brunch chat", details: "Slow chat, good food pictures.", place: "Lounge", start: await localAt(6, 11), weekly: true, state: "paused", hostName: "Lena" });
    // Past: two ended, one cancelled.
    const trivia = event({ title: "Trivia night", details: "Five rounds, prizes for the top three.", start: await localAt(-5, 19, 30), state: "ended" });
    const party = event({ title: "Welcome party", start: await localAt(-11, 18), state: "ended", hostName: "Rowan" });
    event({ title: "Karaoke", details: "Cancelled: the host was sick.", start: await localAt(-8, 20), state: "cancelled", hostName: "Kai" });

    const rsvp = (event: number, name: string, status: string, at: number, went = 0) =>
      rig.exec("insert into events_rsvps (guild_id, event_id, user_id, name, status, at, went) values (?, ?, ?, ?, ?, ?, ?)", guild, event, person(name), name, status, at, went);
    // Game night: 8 going, 2 maybe, 1 not. The tournament is full: 8 going and 4 on the waiting list.
    NAMES.slice(0, 8).forEach((name, at) => rsvp(game, name, "going", now - (6 - at * 0.5) * DAY));
    NAMES.slice(8, 10).forEach((name, at) => rsvp(game, name, "maybe", now - (2 - at) * DAY));
    rsvp(game, NAMES[10]!, "no", now - DAY);
    NAMES.slice(10, 18).forEach((name, at) => rsvp(tourney, name, "going", now - (5 - at * 0.5) * DAY));
    NAMES.slice(18, 22).forEach((name, at) => rsvp(tourney, name, "waiting", now - (1.5 - at * 0.3) * DAY));
    ["Mika", "Rowan", "Noor"].forEach((name, at) => rsvp(staff, name, "going", now - (3 - at) * DAY));
    ["Theo", "Lena", "Hana", "Felix", "Zoë"].forEach((name, at) => rsvp(movie, name, "going", now - (2 - at * 0.3) * DAY));
    rsvp(movie, "Kai", "maybe", now - DAY);
    rsvp(art, "Yuki", "maybe", now - DAY);
    ["Priya", "Sam"].forEach((name, at) => rsvp(brunch, name, "going", now - (4 - at) * DAY));
    // Past: who said they would go, and who did.
    ["Kai", "Jun Park", "Sam", "Theo"].forEach((name, at) => rsvp(trivia, name, "going", now - (8 - at) * DAY, at < 3 ? 1 : 0));
    ["Priya", "Theo"].forEach((name, at) => rsvp(party, name, "going", now - (13 - at) * DAY, 1));
    return { names: serverNames(), press: [{ method: "events_signup", args: { event: art, status: "going" } }] };
  },
};
export default seed;
/** A new server: nothing set up yet. */
export const empty = emptySeed("events", ["trivia", "zzzz"]);
