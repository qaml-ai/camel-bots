// A role-application server: four positions, forty applications in every state, votes, notes and AI notes.
import type { ReplayFetch, ReplaySeed } from "../page-replay.ts";
import { IDS, type TemplateRig } from "../template-harness.ts";
import { DAY, G, MEMBER, MODERATOR, STAFF_ANSWERS, answerAll, appRow, apply, bo, cy, ok, onCard, postServer, sendIt, setModule } from "../templates-applications-rig.ts";
import { COPY } from "../../templates/lib/applications/copy.ts";
import { PRESETS, contentHash, contentOf, hash64, type Question } from "../../templates/lib/applications/positions.ts";
import type { Facts, Notes, Status } from "../../templates/lib/applications/store.ts";

const names = ["kato", "mika", "juno", "wren", "pixel", "sable", "ember", "sol", "lark", "raine", "bee", "noor",
  "orio", "luna", "ren", "tess", "puck", "rue", "nyx", "kit", "sage", "mina", "arlo", "ash", "nova",
  "jasper", "max", "olive", "nico", "eiko", "remi", "maya", "ari", "moss", "finn", "adae", "jun", "ivy", "mo", "river"];
const person = (n: number) => ({ id: String(310000000000000000n + BigInt(n)), name: names[n - 1]!.trim() });
const snow = (kind: number, n: number) => String(610000000000000000n + BigInt(kind * 1000 + n));
const presets = ["staff", "helper", "host", "partner"] as const;
const ids = ["staff", "p-helper", "p-event-host", "p-partnership"];
const summaries = [
  "They have helped at game nights for a season. They can cover the quiet hours on Thursdays.",
  "They gave a specific example of welcoming a new player and asking staff when unsure.",
  "They have an idea for a small weekend event and a plan for helping first-time players.",
  "Their community runs a weekly drawing circle. They want to share a spring showcase.",
];
const modelAnswers = [
  STAFF_ANSWERS,
  ["I remember how confusing the channels felt when I first joined.", "I would offer to walk them through the welcome thread.", "I would check with the team before giving an answer.", "", "Pacific time"],
  ["Cooperative puzzle nights with a quieter table for beginners.", "We tried this at the library. Everyone got a turn to explain a clue.", "I helped host our winter games."],
  ["The Drawing Room", "https://example.org/drawing-room", "", "We draw together on Sunday afternoons.", "Our two groups have been asking for a joint sketch night."],
];
export const longAnswer = [
  "I want to join because this was the first server where I could be quiet for a whole evening and still get invited back. My first game was a puzzle night. I knew none of the regulars and spent ten minutes looking for the voice room before somebody spotted my message and walked me there. I would like the next person to get that welcome even when the usual hosts are busy.",
  "I've helped with the Thursday sessions since winter. I usually arrive a little early to pin the start time, check which rooms people can see and put the first clue in both text and voice. Last month the permissions on the beginners' table were wrong. Instead of making everyone wait in the lobby, I moved the opening round to general and asked one moderator to fix the room while we played.",
  "The part I enjoy most is noticing the people who haven't had a turn. At the last drawing game a new player kept typing guesses just after somebody said them in voice. We started collecting the first round of guesses in chat and reading them out together. They came back the following week with a friend. I wrote that format down so we could use it again without asking them to explain why it helped.",
  "I used to think helping meant having an answer ready for everything. An argument about a tournament rule changed my mind. I was sure I remembered the rule and started explaining it before I had read what the hosts had actually posted. I corrected my message, linked the right rule, and asked both players to finish describing what had happened. It took less time than defending my first answer would have.",
  "If somebody is making the room unpleasant, I can say exactly which comment crossed the line and ask them to stop. If the conversation moves quickly, I save the message link and the context for the moderator on duty. I don't want a second moderator to walk in cold, see only the last reply and warn the person who spent the evening trying to defuse it.",
  "I can reliably cover Thursday evenings and Sunday afternoons, including the first half hour when a game ends and people spill back into general. Saturdays vary with work. I've learned to put my real hours on the schedule instead of signing up for everything and quietly hoping someone else turns up. When I need a swap, I'll ask while there's still time to find one.",
  "One small thing I would change is the welcome post for events. It explains the rules well but doesn't say whether it's fine to come late, listen without a microphone, or leave after one round. Those are the questions I get every week. I have a short draft and would like to try it for two sessions, then ask the hosts which questions they still had to answer.",
  "I would also keep better notes at handover. A useful note from my last shift said that a clue had two possible answers, both teams had been given the point, and the next host should swap the clue before Friday. That was three sentences and saved a repeat argument. A note that simply called one team difficult would have left the next host guessing what happened.",
  "I won't know everybody's history on day one. I'd like to shadow someone during a busy shift and have them shadow me the next time. Afterwards we could compare which questions we answered in public, which we moved to a ticket, and whether either of us left a new member waiting. That kind of feedback is easier for me to use than a general score at the end of the month.",
  "What keeps me coming back is that the regulars remember what it felt like to be new. Someone saved a spot for me when my headset stopped working. Somebody else noticed that the puzzle image was hard to read on a phone and typed it out. A staff role would let me take a regular shift doing those things, help a host who needs a night off, and leave the room ready for whoever is on next. If there is a trial shift available, I can bring the puzzle pack and arrive half an hour early. I would be happy to start with one table while someone else runs the rest of the event.",
].join("\n\n");

const staff = { ...contentOf(PRESETS.staff!), description: "Keep game nights welcoming and help the next shift settle in." };
const noteTexts = ["I saw them help with last week's session.", "Can cover the early shift.", "Asked about weekend availability.",
  "Their example matches what we saw on Friday.", "Follow up on the handover.", "They sent their schedule.", "Looks good for the next intake."];

function aiFor(n: number, p: number, priorAnswerAt: number): Notes {
  if (n === 22) return { state: "failed", why: "budget", flags: {}, fit: {} };
  if (n === 23) return { state: "reading", flags: {}, fit: {} };
  if (n === 12) return {
    state: "done", overall: 3, summary: summaries[0], fit: { q1: 3, q2: 2, q4: 1, q5: 0 },
    flags: {
      q2: [COPY.flagNames.notOwnWords!, COPY.sameAs("mika", priorAnswerAt)], q4: [COPY.flagNames.lowEffort!],
      q5: [COPY.flagNames.short!, COPY.flagNames.concern!, COPY.flagNames.steers!]
    },
  };
  return { state: "done", overall: n % 5, summary: summaries[p], fit: { q1: n % 4 }, flags: {} };
}

/**
 * The busy server (`last` 40). With a smaller `last`, only the first applications: kato accepted with their role
 * refused (newest, so History opens it first), mika denied and, from 3, one waiting with a vote and a note.
 */
export async function seedApplications(rig: TemplateRig, last = 40, staffOnly = false) {
  const { panel, review } = await postServer(rig);
  rig.roles.set(bo.id, new Set([MODERATOR]));
  rig.roles.set(cy.id, new Set([MODERATOR, MEMBER]));
  setModule(rig, "applications", { reviewChannel: review, reviewerRoles: [MODERATOR], announceChannel: IDS.levels, keepAnswers: 7 * DAY });
  rig.exec("update applications_positions set give_roles = ?, take_roles = ?, custom = ?, based_on = ? where guild_id = ? and id = 'staff'",
    JSON.stringify([MODERATOR]), JSON.stringify([MEMBER]), JSON.stringify(staff), contentHash(PRESETS.staff!), G);
  for (let i = 1; i < (staffOnly ? 1 : presets.length); i++) {
    const p = PRESETS[presets[i]!]!;
    rig.exec("insert into applications_positions (guild_id,id,open,sort,custom,min_account_days,reviewer_roles,review_channel) values (?,?,?,?,?,?,?,?)",
      G, ids[i]!, 1, i, JSON.stringify(contentOf(p)), p.minAccountDays, JSON.stringify(i === 2 ? [MEMBER] : []), i === 2 ? IDS.spam : null);
  }
  // Closing the last position on the builder refreshes the posted panel with all four positions.
  if (!staffOnly) {
    const builder = await rig.command("apply positions");
    ok(builder);
    ok(await rig.click("applications:toggle:p-partnership", { messageId: rig.lastMessageId(builder) }));
  }
  ok(await rig.click("applications:pings", { user: bo }));
  const users: Record<string, string> = { [IDS.ada]: "Ada", [bo.id]: "Bo", [cy.id]: "Cy" };
  const now = Date.now(), hour = DAY / 24;
  // First a few weeks of history, then a rush of applications for the upcoming weekend.
  const sentAt = (n: number) => now - (n < 20 ? (29 - n) * DAY + hour / 2 : (41 - n) * 3 * hour + hour / 2);
  for (let n = 1; n <= Math.min(3, last); n++) {
    const user = person(n);
    users[user.id] = user.name;
    rig.ai = async () => ({ text: summaries[0]! });
    const { thread } = await apply(rig, panel, user);
    await answerAll(rig, thread, user, n);
    await sendIt(rig, thread, user, n);
    const card = appRow(rig, n).review_message_id;
    if (n === 1) {
      // Voted on and noted by the reviewers, then accepted by Cy, an hour ago: the bot's role was below Moderator.
      ok(await onCard(rig, review, card, "applications:vote:1:up", bo));
      ok(await onCard(rig, review, card, "applications:note:1", cy, { modal: "applications-note", fields: { note: "Ran the spring puzzle night with me. Calm with new players." } }));
      rig.refuseRoles.set(MODERATOR, "Missing Permissions");
      try { ok(await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: { message: "Thanks for helping at game night!" } })); }
      finally { rig.refuseRoles.delete(MODERATOR); }
    } else if (n === 2) {
      ok(await onCard(rig, review, card, "applications:deny:2", bo, { modal: "applications-deny", fields: { reason: "Our shifts overlap this month. Thanks for offering to help.", again: "now" } }));
    } else {
      ok(await onCard(rig, review, card, "applications:vote:3:up", bo));
      ok(await onCard(rig, review, card, "applications:note:3", cy, { modal: "applications-note", fields: { note: "We met at the spring session." } }));
    }
    // Put these real events on the same timeline as the stored history, including the card's facts.
    const sent = n === 1 ? now - 2.5 * hour : sentAt(n), facts: Facts = JSON.parse(appRow(rig, n).facts);
    facts.joinedAt = sent - 15 * DAY;
    rig.exec("update applications_apps set started_at=?,last_at=?,sent_at=?,decided_at=?,facts=? where guild_id=? and number=?",
      sent - 17 * 60000, sent, sent, n === 3 ? null : n === 1 ? now - hour : sent + 3 * hour, JSON.stringify(facts), G, n);
    rig.exec("update applications_answers set at=? where guild_id=? and number=?", sent - 60000, G, n);
    rig.exec("update applications_notes set at=? where guild_id=? and number=?", sent + hour, G, n);
    rig.exec("update applications_votes set at=? where guild_id=? and number=?", sent + hour, G, n);
  }
  const names = {
    users, roles: { [MODERATOR]: { name: "Moderator", color: 0x3498db }, [MEMBER]: { name: "Member", color: 0 } },
    channels: { [review]: "staff-applications", [IDS.general]: "general", [IDS.levels]: "welcome", [IDS.spam]: "event-applications" }
  };
  if (last <= 3) {
    rig.exec("update applications_state set next_number = ? where guild_id = ?", last + 1, G);
    return { extra: [] as ReplayFetch[], press: [], names, panel, review, users };
  }
  // A module problem (the failed role above) and a core.post refusal that names a channel.
  rig.refuse.set(IDS.general, "Missing Permissions");
  try { ok(await rig.command("apply post-panel")); } finally { rig.refuse.delete(IDS.general); }

  for (let n = 4; n <= last; n++) {
    const open = n === 4 || n === 12 || (n >= 20 && n <= 31);
    const position = open && n % 4 === 3 ? 1 : n % 4;
    const content = position === 0 ? staff : PRESETS[presets[position]!]!;
    const user = person(n === 10 ? 12 : n);
    users[user.id] = user.name;
    const status: Status = open ? (n === 27 ? "interview" : "waiting")
      : n % 5 === 0 ? "withdrawn" : n % 3 === 0 ? "denied" : "accepted";
    const deleted = n === 19, sent = sentAt(n);
    const decided = open ? null : Math.min(now - 60000, sent + 3 * hour);
    const facts: Facts = {
      avatar: "", joinedAt: sent - 15 * DAY, before: n === 12 ? 1 : 0,
      lastOutcome: n === 12 ? COPY.outcomes.withdrawn! : "", lastAt: n === 12 ? sentAt(10) + 3 * hour : 0
    };
    // This intake also asked for an example from the applicant's portfolio.
    const questions: Question[] = n === 12 ? [...content.questions, { id: "portfolio", kind: "file", text: "A photo from an event you helped run", optional: true }] : content.questions;
    const role = status === "accepted" && position === 0;
    const reason = status === "denied" ? "Thank you for taking the time. We need a little more coverage on Sundays." : "";
    const thread = deleted || status === "withdrawn" ? "" : snow(1, n);
    const ai = !deleted && status !== "withdrawn" ? aiFor(n, position, sentAt(2) - 60000) : null;
    rig.exec(`insert into applications_apps (guild_id,number,position_id,position_name,emoji,user_id,user_name,status,questions,step,
      thread_id,review_channel,review_message_id,facts,ai,started_at,last_at,sent_at,decided_at,decided_by,reason,reapply_at,
      given_roles,taken_roles,outcome,reopened_at,reopened_by,answers_deleted_at,pinged)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?)`,
      G, n, ids[position]!, content.name, content.emoji, user.id, user.name, status, JSON.stringify(questions), questions.length,
      thread, n === 4 || n === 12 ? "" : position === 2 ? IDS.spam : review, n === 4 || n === 12 ? "" : snow(2, n), JSON.stringify(facts), ai && JSON.stringify(ai),
      sent - 17 * 60000, sent, sent, decided, open ? "" : status === "withdrawn" ? user.id : cy.id, reason, n === 18 ? -1 : null,
      JSON.stringify(role ? [MODERATOR] : []), JSON.stringify(role ? [MEMBER] : []), open || status === "withdrawn" ? null : JSON.stringify(status === "accepted" && !role ? { noRole: true } : {}),
      n === 26 ? sent + hour : null, n === 26 ? bo.id : "", deleted ? decided! + 7 * DAY : null, JSON.stringify([bo.id]));
    if (!ai) continue;
    for (const [i, q] of questions.entries()) {
      if (q.optional && q.kind !== "file") continue;
      const message = snow(3 + i, n);
      const files = q.kind === "file" ? { names: ["puzzle-night.png"], link: `https://discord.com/channels/${G}/${thread}/${message}` } : null;
      const answer = files ? "" : n === 12 && i === 0 ? longAnswer : n === 12 && i === 4 ? "I warn them." : q.kind === "many" ? q.choices!.slice(0, 2).join("\n")
        : q.kind === "one" ? q.choices![1]! : modelAnswers[position]![i] ?? "I help out on Sundays.";
      const hash = (q.kind === "long" || q.kind === "short") && answer.length >= 40 ? hash64(answer.toLowerCase().replace(/[\s\p{P}]/gu, "")) : null;
      rig.exec("insert into applications_answers (guild_id,number,question_id,text,files,message_id,hash,at) values (?,?,?,?,?,?,?,?)",
        G, n, q.id, answer, files && JSON.stringify(files), message, hash, sent - (questions.length - i) * 60000);
    }
    if (n % 3 === 0) {
      for (const [actor, vote] of [[bo, 1], [cy, -1]] as const)
        rig.exec("insert into applications_votes values (?,?,?,?,?)", G, n, actor.id, vote, sent + (vote === 1 ? 1 : 2) * 60000);
      for (const [i, text] of noteTexts.slice(0, n === 12 ? 7 : 2).entries())
        rig.exec("insert into applications_notes values (?,?,?,?,?,?)", G, n, i + 1, i % 2 ? cy.id : bo.id, text, sent + (i + 3) * 60000);
    }
  }
  rig.exec("update applications_state set next_number = ? where guild_id = ?", last + 1, G);
  const extra: ReplayFetch[] = ["noor", "#12"].map(q => ({ name: "applications_list", args: { view: "history", q } }));
  for (const app of [12, 1, 2, 40]) for (const part of [undefined, "answers", "notes"])
    extra.push({ name: "applications_app", args: { app, ...(part ? { part } : {}) } });
  return {
    extra, press: [
      { method: "applications_review", args: { action: "for", app: 3 } },
      { method: "applications_review", args: { action: "note", app: 3, note: "Available for a chat before the next game night." } },
    ], names, panel, review, users,
  };
}

/**
 * The busy server, with a name (kato, History's first row, voted on and noted) and a reopened one's number searched.
 * The bot's role is still below Moderator (kato's was refused), so a Staff application's Accept window says so first.
 */
export default {
  module: "applications",
  async seed(rig: TemplateRig) {
    const made = await seedApplications(rig);
    // #19's answers aged out. Resume its last cut-down attempt with Discord still refusing the card edit and delete.
    const card = appRow(rig, 19).review_message_id;
    rig.exec("insert into core_queue (module,guild,kind,lane,data,tries,not_before) values ('applications',?,'card','send',?,2,0)", G, JSON.stringify({ number: 19 }));
    rig.exec("insert or replace into core_timers (module,guild,kind,key,due) values ('core','','queue','drain',0)");
    rig.refusals.set(`edit:${card}`, "Missing Permissions");
    rig.refusals.set(`delete:${card}`, "Missing Permissions");
    try { ok(await rig.schedule("core:timer")); } finally {
      rig.refusals.delete(`edit:${card}`);
      rig.refusals.delete(`delete:${card}`);
    }
    rig.botRole = { id: "100000000000000010", name: "camel", position: 1 };
    return made;
  },
  search: ["kato", "#26"],
} satisfies ReplaySeed;

/**
 * A quiet day (`applications-quiet`) on a server with only Staff: nothing waits, so History's first row (kato,
 * accepted, the role refused) opens the window whose confirms are pictured: Reopen. (With one position Waiting draws no
 * By position table, which the pictures would otherwise take for the empty queue.)
 */
export const quiet = { module: "applications", seed: rig => seedApplications(rig, 2, true) } satisfies ReplaySeed;

/**
 * A manager who isn't a reviewer (`applications-manager`): Bo, with Manage Server and no Moderator role any more, reads
 * the page. Waiting's first row is someone else's Staff application (they can't act on it), and History's first is
 * Bo's own, denied by Cy (its votes, notes and AI notes hidden from him). The recording asks as Bo, not the owner.
 */
export const manager = {
  module: "applications",
  async seed(rig: TemplateRig) {
    const made = await seedApplications(rig, 3), hour = DAY / 24, now = Date.now();
    // Bo stepped down from Moderator (his vote on #3 stays), then applied for Staff himself.
    rig.roles.set(bo.id, new Set());
    const { thread } = await apply(rig, made.panel, bo);
    await answerAll(rig, thread, bo, 4);
    await sendIt(rig, thread, bo, 4);
    ok(await onCard(rig, made.review, appRow(rig, 4).review_message_id, "applications:deny:4", cy, { modal: "applications-deny", fields: { reason: "Thanks, Bo. You already help as a manager, so let's keep the staff spots for new people.", again: "wait" } }));
    rig.exec("update applications_apps set started_at=?,last_at=?,sent_at=?,decided_at=? where guild_id=? and number=4", now - hour, now - 40 * 60000, now - 40 * 60000, now - 20 * 60000, G);
    const real = rig.pageAs.bind(rig);
    rig.pageAs = ((who, op, name, args, as) => real(who === "owner" ? "manager" : who, op, name, args, as)) as typeof rig.pageAs;
    return { names: made.names };
  },
} satisfies ReplaySeed;

/** A new server: applications added, no positions changed and nobody has applied. Its channels are there to pick from. */
export const empty = {
  module: "applications",
  async seed() {
    return { names: { channels: { [IDS.general]: "general", [IDS.levels]: "welcome", [IDS.spam]: "apply-here" } } };
  },
} satisfies ReplaySeed;
