// A month at Lantern Club, with busier weekends, forty notes from staff, rules, files, setup and tickets,
// and a live Ask the staff card beside claimed, private and voice requests. The extra views show repeated
// questions about the late ferry, poorly rated notes and questions that went to staff.
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { utcDay } from "../../templates/lib/helpdesk/store.ts";
import { ADA, BO, CY, DEE, GENERAL, HOUR, KAI, act, channels, emptyDay, freshWords, isoDay, ok, people, requestProblem, seedBusy, setSettings, writeRows } from "../templates-helpdesk-page-rig.ts";

const names = { channels, users: Object.fromEntries([ADA, BO, CY, DEE, ...people].map(p => [p.id, p.name])), roles: { [IDS.roleA]: { name: "Welcome hosts", color: 0x397969 } } };

const replay: ReplaySeed = {
  module: "helpdesk",
  // Every list's search: requests, unanswered wordings, notes and questions about the walks.
  search: ["walk"],
  async seed(rig) {
    const seed = await seedBusy(rig);
    // Members who rated the Refunds note down said what they asked, in their own words: its window shows them.
    const by = (name: string) => people.find(p => p.name === name)!;
    const refund = (name: string, text: string, age: number) => ({
      text, user_id: by(name).id, user_name: name, asked_at: Date.now() - age, status: "answered", mode: "notes", rating: -1,
      notes: JSON.stringify([seed.noteIds[1]]), answer: "Open a billing ticket with your receipt number. Refunds usually take three working days.",
    });
    const refunds = writeRows(rig, IDS.guildA, { questions: [
      refund("sable", "I opened a ticket but there's no billing option. Where do refunds go?", 3 * HOUR),
      refund("dax", "My refund still hasn't come after a week. Who do I ask?", 26 * HOUR),
    ] });
    ok(await act(rig, "question", { action: "check", question: refunds.questions[1] }, "manager"));
    // The month's other askers rotate by day of week. Keep this pictured question Noor's in every recording.
    const noor = by("noor");
    rig.exec("update helpdesk_questions set user_id = ?, user_name = ? where guild_id = ? and id = ?", noor.id, noor.name, IDS.guildA, seed.distress);
    ok(await act(rig, "question", { action: "check", question: seed.distress }, "manager"));
    // The newest question was answered from a note, so the Questions tab's first window shows "From the notes".
    writeRows(rig, IDS.guildA, { questions: [{
      text: "How do I verify on my phone?", user_id: by("wren").id, user_name: "wren", asked_at: Date.now(), status: "answered", mode: "notes",
      notes: JSON.stringify([seed.noteIds[0]]), answer: "Tap the server name to open the channel browser, then Channels & Roles, and press the green Verify button.",
      answered_at: Date.now(),
    }] });
    const page = { page: 1, limit: 10 };
    return {
      names,
      extra: [
        { name: "helpdesk_questions", args: { view: "unanswered", q: freshWords, ...page } },
        { name: "helpdesk_notes", args: { source: "all", show: "flagged", order: "used", ...page } },
        { name: "helpdesk_questions", args: { view: "all", what: "handed", rating: "all", ...page } },
      ],
    };
  },
};
export default replay;

/** A new server: the help desk added, no notes and no questions yet. Its channels are there to pick from. */
export const empty: ReplaySeed = {
  module: "helpdesk",
  async seed() {
    return { names: { channels } };
  },
};

/**
 * The same month on a bad day: the bot can't post in the help requests channel (the notice, core's words and the
 * channel, Check again), and the bot's AI allowance for today is used (AI answers paused, on the bar). The newest
 * question it couldn't answer was asked privately with /ask, so Teach opens with Save off and no title from their words.
 */
export const down: ReplaySeed = {
  module: "helpdesk",
  async seed(rig) {
    await seedBusy(rig);
    const dax = people.find(p => p.name === "dax")!;
    writeRows(rig, IDS.guildA, { questions: [{
      text: "Can I swap my workshop seat to Sunday?", user_id: dax.id, user_name: dax.name, asked_at: Date.now() - 0.2 * HOUR,
      status: "unknown", mode: "private", message_id: "", answer: "",
    }] });
    requestProblem(rig);
    rig.exec("update helpdesk_state set ai_off = ? where guild_id = ?", utcDay(), IDS.guildA);
    return { names };
  },
};

/**
 * A server partway set up: a few notes from the staff and a week of questions, but no help channels and no help
 * requests channel yet (the setup notice lists both steps), AI answers turned off (0 a day), and Discord turning down
 * the bot's answers in #general (the answers' notice).
 */
export const setup: ReplaySeed = {
  module: "helpdesk",
  async seed(rig) {
    ok(await rig.command("help"));
    setSettings(rig, { dailyAnswers: 0, topic: "Lantern Club walks and open studios" });
    const now = Date.now();
    const notes = [
      ["How do I verify?", "Open Channels & Roles, read the welcome screen, then press the green Verify button."],
      ["Event signups", "Use Interested on the event post. The host posts the meeting spot an hour before."],
      ["Quiet hours", "Keep music off in the shared voice rooms after ten in the evening."],
      ["Rain plan", "If the path closes, we meet in the covered hall instead."],
      ["Guest passes", "A member can invite one guest to an open studio session."],
    ].map(([title, body], i) => ({ title: title!, body: body!, source: "staff", author_name: KAI.name, author_id: KAI.id, uses: 6 - i, helpful: i % 2, unhelpful: 0 }));
    const made = writeRows(rig, IDS.guildA, { notes, state: { server_name: "Lantern Club" } });
    // Asked by mentioning the bot in #general, and answered with a note word for word (AI answers are off).
    const words = ["Where do I sign up for the next walk?", "When do quiet hours start?", "What happens if it rains on Saturday?", "Can my friend visit the open studio?"];
    const questions = words.map((text, i) => {
      const person = people[i + 1]!;
      return { text, user_id: person.id, user_name: person.name, channel_id: GENERAL, asked_at: now - (i * 20 + 3) * HOUR, status: "quoted", mode: "quote",
        notes: JSON.stringify([made.notes[i + 1]]), answer: notes[i + 1]!.body };
    });
    const days = new Map<string, ReturnType<typeof emptyDay>>();
    for (const q of questions) {
      const day = days.get(isoDay(q.asked_at)) ?? emptyDay(isoDay(q.asked_at));
      day.asked++; day.quoted++;
      days.set(day.day, day);
    }
    writeRows(rig, IDS.guildA, { questions, days: [...days.values()] });
    rig.exec("insert into core_problems (guild,module,purpose,channel_id,kind,detail,at) values (?, 'helpdesk','answer',?,'no_permission',?,?)",
      IDS.guildA, GENERAL, `I can't send messages in <#${GENERAL}>.`, now);
    return { names: { ...names, channels } };
  },
};
