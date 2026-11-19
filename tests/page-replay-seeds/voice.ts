// Voice's recorded page (tests/page-replay.ts): in a call now with 3 people, call notes on with 4 summaries, 12 people it
// has notes about, 2 tuned out by moderators and 3 by themselves. Written into the module's tables (store.ts, memory.ts,
// notes.ts) and the rig's voice state.
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { CH, DAY, MINUTE, person, serverHasChannels, emptySeed, serverNames, warm } from "./setup-server.ts";

const seed: ReplaySeed = {
  module: "voice",
  search: ["kai", "zzzz"],
  async seed(rig) {
    serverHasChannels();
    await warm(rig, "voice");
    const now = Date.now(), guild = IDS.guildA;
    rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({
      serverNotes: "Dice Goblins is a board game and co-op video game server. Game night is Friday at 8 PM. The mods are Mika, Rowan and Noor.",
      textReplies: true, memory: true, idleLeave: 15 * MINUTE, hint: true, notes: true, notesChannel: CH.townHall,
    }));

    // In a call now: in the lounge for 24 minutes, with three people who have spoken.
    const since = now - 24 * MINUTE;
    rig.calls.set(guild, { channel: CH.lounge, speaks: true, since });
    ["Kai", "Priya", "Theo"].forEach((name, at) => {
      rig.inVoice.set(person(name), CH.lounge);
      rig.exec("insert into voice_people (guild_id, user_id, name, spoke_at, ignored, ignored_at) values (?, ?, ?, ?, 0, 0)", guild, person(name), name, now - (at + 1) * 45_000);
    });
    rig.exec("insert into voice_calls (guild_id, channel_id, since, last_speech_at, last_addressed_at, hint_at, notes_line_started, outbox, started) values (?, ?, ?, ?, ?, ?, ?, '', ?) on conflict (guild_id) do update set channel_id = excluded.channel_id, since = excluded.since, last_speech_at = excluded.last_speech_at, last_addressed_at = excluded.last_addressed_at, hint_at = excluded.hint_at, notes_line_started = excluded.notes_line_started, started = excluded.started",
      guild, CH.lounge, since, now - 40_000, now - 3 * MINUTE, now - 20 * MINUTE, since, since);
    // What the call has said so far (kept as text, for its summary).
    const lines: Array<[string, string]> = [["Kai", "Okay, who's up for the tournament on Friday?"], ["Priya", "Me. I can't do the early round though."], ["Theo", "Camel, what time does game night start?"], ["Kai", "Let's lock in the bracket tonight."]];
    lines.forEach(([name, text], at) => rig.exec("insert into voice_lines (guild_id, at, user_id, started, name, channel_id, text) values (?, ?, ?, ?, ?, ?, ?)", guild, now - (20 - at * 4) * MINUTE, person(name), since, name, CH.lounge, text));

    // Four summaries of earlier calls, newest first.
    const summaries: Array<{ days: number; minutes: number; people: number; channel: string; sections: string[] }> = [
      { days: 0.6, minutes: 42, people: 5, channel: CH.lounge, sections: ["**What came up**\n- Whether to move game night to Saturdays\n- The new #clips forum", "**Decided**\n- Keep game night on Friday\n- Clips go in the forum from next week", "**To do**\n- Rowan posts the bracket\n- Mika updates the rules"] },
      { days: 1.8, minutes: 18, people: 3, channel: CH.gameNight, sections: ["**What came up**\n- A bug in the bot's welcome message", "**To do**\n- Noor checks the welcome message"] },
      { days: 3.2, minutes: 65, people: 7, channel: CH.lounge, sections: ["**What came up**\n- Planning the Mario Kart tournament\n- Prize ideas", "**Decided**\n- Eight players, single elimination\n- Winner gets the VIP role"] },
      { days: 5.4, minutes: 25, people: 4, channel: CH.gameNight, sections: ["Nothing much came up. People chatted about their week."] },
    ];
    for (const one of summaries) {
      const started = now - one.days * DAY - one.minutes * MINUTE;
      rig.exec("insert into voice_summaries (guild_id, started, channel_id, ended_at, people, minutes, sections, posted, written_at) values (?, ?, ?, ?, ?, ?, ?, 1, ?)",
        guild, started, one.channel, started + one.minutes * MINUTE, one.people, one.minutes, JSON.stringify(one.sections), started + one.minutes * MINUTE + 5 * MINUTE);
    }

    // 12 people it has notes about (what they asked it to remember).
    const remembered: Array<[string, string[]]> = [
      ["Mika", ["Runs the server and likes to be called Boss", "Plays support in every game"]], ["Rowan", ["Hosts the Friday tournaments"]], ["Noor", ["Moderator, based in Berlin"]],
      ["Kai", ["Prefers to be called K", "Is learning guitar"]], ["Jun Park", ["Allergic to peanuts, mention it before food talk"]], ["Priya", ["Streams on weekends"]],
      ["Theo", ["Has a dog named Biscuit"]], ["Lena", ["Painting a Warhammer army"]], ["Sam", ["Doesn't like spoilers"]], ["Yuki", ["Lives in Tokyo, so evenings are mornings"]],
      ["Ezra", ["Wants a reminder about the tournament"]], ["Mateo", ["Plays in Spanish and English"]],
    ];
    remembered.forEach(([name, notes], index) => {
      if (!["Kai", "Priya", "Theo"].includes(name)) {
        rig.exec("insert into voice_people (guild_id, user_id, name, spoke_at, ignored, ignored_at) values (?, ?, ?, ?, 0, 0)", guild, person(name), name, now - (index + 1) * 6 * 3_600_000);
      }
      notes.forEach((text, at) => rig.exec("insert into voice_notes (guild_id, user_id, id, text, at) values (?, ?, ?, ?, ?)", guild, person(name), at + 1, text, now - (14 - index - at) * DAY));
    });

    // Tuned out: two by moderators (ignored 2), three by themselves (ignored 1).
    const tuned: Array<[string, number]> = [["Dax", 2], ["Elif", 2], ["Finn", 1], ["Sora", 1], ["Iris", 1]];
    tuned.forEach(([name, kind], at) => rig.exec("insert into voice_people (guild_id, user_id, name, spoke_at, ignored, ignored_at) values (?, ?, ?, ?, ?, ?)", guild, person(name), name, now - 3 * DAY, kind, now - (6 - at) * DAY));
    return { names: serverNames(), press: [{ method: "voice_settings", args: { key: "hint", on: true } }] };
  },
};
export default seed;
/** A new server: nothing set up yet. */
export const empty = emptySeed("voice", ["kai", "zzzz"]);
