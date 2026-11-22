import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonValueProblem, type JsonSchema } from "@shared/bot-ui";
import type { PageViewer } from "@shared/pages";
import type { Api } from "../contract";
import { ApiError } from "../types";
import { TEMPLATE_DATA, TEMPLATE_METHODS, templateBook, templateCall, templateData, templateMode, type ModBook, type ModCase, type TemplateMode } from "./pages-template";
import { TEMPLATE_MODERATION_TREE } from "./pages-template-trees";

// The moderation template's page in the mock (`?mockPages=template`): the tree is the compiled page, and every answer
// fits the output its handler declares. Both fixtures are held to the module by tests/templates-moderation-page-mock.test.ts.
const FIXTURES = fileURLToPath(new URL("../../../../tests/fixtures/pages/template/", import.meta.url));
const fixture = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");
interface Handler { needs?: string[]; input?: JsonSchema; output?: JsonSchema }
const UI = JSON.parse(fixture("moderation-ui.json")) as { data: Record<string, Handler>; methods: Record<string, Handler> };
const NOW = Date.UTC(2026, 10, 11, 15, 0);
const BUSY: TemplateMode = { empty: false, noBan: false };
const short = (name: string) => name.replace(/^moderation_/, "");
type Answer = Record<string, any>;

/** A data handler's answer, after checking the args against its input and the answer against its output. */
function read(book: ModBook, name: string, args: Record<string, unknown> = {}, viewer: PageViewer = "owner"): Answer {
  const handler = UI.data[short(name)]!;
  expect(jsonValueProblem(handler.input ?? { type: "object", properties: {} }, args), `${name} ${JSON.stringify(args)}: its input`).toBeNull();
  const answer = templateData(book, name, args, viewer);
  expect(jsonValueProblem(handler.output!, answer, Infinity), `${name} ${JSON.stringify(args)}: its output`).toBeNull();
  return answer as Answer;
}

/** A method's answer, checked the same way. */
function call(book: ModBook, name: string, args: Record<string, unknown>, viewer: PageViewer = "owner"): Answer {
  const handler = UI.methods[short(name)]!;
  expect(jsonValueProblem(handler.input ?? { type: "object", properties: {} }, args), `${name} ${JSON.stringify(args)}: its input`).toBeNull();
  const answer = templateCall(book, name, args, viewer);
  expect(jsonValueProblem(handler.output!, answer, Infinity), `${name} ${JSON.stringify(args)}: its output`).toBeNull();
  expect((answer as { done: string }).done).not.toBe("");
  return answer as Answer;
}

/** The words a method says no with (400 refused), and nothing changed. */
function refusal(book: ModBook, name: string, args: Record<string, unknown>, viewer: PageViewer = "owner"): string {
  const before = JSON.stringify([...book.cases, ...book.members.values()]);
  let thrown: unknown;
  try { templateCall(book, name, args, viewer); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(ApiError);
  expect((thrown as ApiError).code).toBe("refused");
  expect(JSON.stringify([...book.cases, ...book.members.values()])).toBe(before);
  return (thrown as ApiError).message;
}

const memberNamed = (book: ModBook, name: string) => [...book.members.values()].find(member => member.name === name)!.user_id;
const open = (book: ModBook, page = 1) => read(book, "moderation_cases", { view: "open", page, limit: 10 });

describe("the moderation template's page in the mock", () => {
  it("is the compiled page, byte for byte", () => {
    expect(JSON.stringify(TEMPLATE_MODERATION_TREE)).toBe(JSON.stringify(JSON.parse(fixture("moderation.json"))));
  });

  it("answers each data and method the module has, and the page asks for those only", () => {
    expect(TEMPLATE_DATA.map(short).sort()).toEqual(Object.keys(UI.data).sort());
    expect(TEMPLATE_METHODS.map(short).sort()).toEqual(Object.keys(UI.methods).sort());
    expect(TEMPLATE_MODERATION_TREE.data.every(fetch => (TEMPLATE_DATA as readonly string[]).includes(fetch.name))).toBe(true);
    expect([...TEMPLATE_MODERATION_TREE.methods].sort()).toEqual([...TEMPLATE_METHODS].sort());
  });

  it("answers every list, row, member and case in its handlers' shapes: a busy server, a new one, and a viewer without Ban Members", () => {
    let checked = 0;
    for (const mode of [BUSY, { empty: true, noBan: false }, { empty: false, noBan: true }]) {
      const book = templateBook(NOW, mode);
      read(book, "moderation_overview");
      for (const page of [1, 2, 3]) {
        for (const view of ["open", "appeals"]) read(book, "moderation_cases", { view, page, limit: 10 });
        for (const who of ["strikes", "all"]) read(book, "moderation_people", { who, page, limit: 10 });
      }
      for (const what of ["all", "warn", "timeout", "kick", "ban", "remove", "note"]) {
        for (const by of ["all", "bot", "staff"]) for (const when of ["all", "today", "7d", "30d"]) read(book, "moderation_cases", { view: "all", what, by, when, page: 1, limit: 10 });
      }
      for (const q of ["mika", "1236", "nobody at all"]) {
        read(book, "moderation_cases", { view: "all", what: "all", by: "all", when: "all", q, page: 1, limit: 10 });
        read(book, "moderation_people", { who: "all", q, page: 1, limit: 10 });
      }
      for (const member of book.members.keys()) {
        read(book, "moderation_person", { member });
        read(book, "moderation_cases", { view: "member", member, page: 1, limit: 10 });
        checked++;
      }
      for (const c of book.cases) { read(book, "moderation_case", { case: c.case_id }); checked++; }
    }
    expect(checked).toBe(2 * (300 + 1240));
  });

  it("does what each method does, and answers { done }", () => {
    const fresh = () => templateBook(NOW, BUSY);
    let book = fresh();
    expect(call(book, "moderation_answer", { case: 1240, answer: "right" })).toEqual({ done: "Thanks. The bot will keep doing this." });
    expect(refusal(book, "moderation_answer", { case: 1240, answer: "right" })).toBe("Someone already handled this.");
    call(book, "moderation_answer", { case: 1235, answer: "fine" });
    // Remove it says what the rule's response did, as respond.ts's done lines say it: the strike, its step, how they were told.
    expect(call(book, "moderation_answer", { case: 1233, answer: "remove", strike: true }).done)
      .toMatch(/^Deleted\. Gave strike (\d+)\. (At \1 strikes, timed out for [^.]+\. )?Told them in the channel and by DM\.$/);
    expect(call(book, "moderation_answer", { case: 1227, answer: "remove", strike: false })).toEqual({ done: "Deleted." });
    expect(call(book, "moderation_answer", { case: 1232, answer: "delete" })).toEqual({ done: "Deleted." });
    call(book, "moderation_answer", { case: 1237, answer: "onit" });
    call(book, "moderation_answer", { case: 1231, answer: "joke" });
    expect(call(book, "moderation_undo", { case: 1238 })).toEqual({ done: "Done." });
    // mika's timeout is her case's own, and the bot can't lift it (her role is above the bot's): nothing changes.
    expect(refusal(book, "moderation_undo", { case: 1239 })).toBe("The bot's role isn't above mika, so it can't lift their timeout.");
    // Remove it on an Unsure flag is the rule's own removal: the flag a right call, and a removal of its own, the
    // presser's right call as it is made (nothing new in Needs a look).
    expect(book.cases.filter(c => c.user_id === memberNamed(book, "kato") && c.at === book.cases.find(one => one.case_id === 1233)!.at).map(c => [c.kind, c.status, c.strikes, c.handled_by]))
      .toEqual([["unsure", "right", 0, book.viewer.id], ["remove", "right", 1, book.viewer.id]]);
    // kato's strike from that removal counts, and can be taken off.
    const counted = read(book, "moderation_cases", { view: "member", member: memberNamed(book, "kato"), page: 1, limit: 10 }).rows.find((row: Answer) => row.counts);
    expect(counted.unstrike_line).toMatch(/^Their next strike (becomes a .+ timeout|sets off nothing)\.$/);
    expect(call(book, "moderation_unstrike", { case: counted.case_id })).toEqual({ done: "Done." });
    expect(refusal(book, "moderation_unstrike", { case: counted.case_id })).toBe("That strike doesn't count any more.");
    // kato's staff timeout is lifted.
    book = fresh();
    expect(call(book, "moderation_undo", { case: 1224 })).toEqual({ done: "Undone. Their timeout is lifted." });
    expect(refusal(book, "moderation_undo", { case: 1224 })).toBe("This is already undone.");
    // A member still in the server whom the bot can act on.
    const plainMember = [...book.members.values()].slice(40).find(member => member.joined_at !== null && !member.aboveBot)!.user_id;
    for (const what of ["warn", "timeout", "kick", "ban", "note"]) {
      book = fresh();
      const length = what === "timeout" ? { length: "1d" } : what === "ban" ? { length: "7d", delete: "day" } : {};
      call(book, "moderation_act", { member: plainMember, what, reason: "Spamming invites in #general.", note: "Asked them to stop.", ...length });
      expect(book.cases.at(-1)!.kind).toBe(what);
    }
    book = fresh();
    expect(call(book, "moderation_appeal", { case: 1225, answer: "accept", note: "Thanks for explaining." })).toEqual({ done: "Accepted. Told them by DM." });
    expect(call(book, "moderation_appeal", { case: 1226, answer: "keep" })).toEqual({ done: "Kept. They'll see it when they press Check my appeal." });
    call(book, "moderation_appeal", { case: 1226, answer: "stop" });
    call(book, "moderation_allow_appeals", { member: memberNamed(book, "tov") });
    expect(refusal(book, "moderation_allow_appeals", { member: memberNamed(book, "tov") })).toBe("Their appeals aren't stopped.");
    for (const what of ["end", "not"]) {
      book = fresh();
      call(book, "moderation_raid", { raid: "1", what });
      expect(refusal(book, "moderation_raid", { raid: "1", what })).toBe("That raid is over.");
    }
    // Ban bans the accounts its window counted; those caught since wait for the next press.
    book = fresh();
    expect(call(book, "moderation_raid", { raid: "1", what: "ban", accounts: 30 })).toEqual({ done: "Banning 30 accounts. 7 more joined since." });
    expect(read(book, "moderation_overview").raid).toMatchObject({ accounts: 7, ban_title: "Ban 7 accounts?", can_ban: true });
    expect(call(book, "moderation_raid", { raid: "1", what: "ban", accounts: 7 })).toEqual({ done: "Banning 7 accounts." });
    expect(read(book, "moderation_overview").raid).toMatchObject({ accounts: 0, can_ban: false, done_line: expect.stringMatching(/ · Banned 37 of 37$/) });
    expect(refusal(book, "moderation_raid", { raid: "1", what: "ban", accounts: 1 })).toBe("They're already being banned.");
    // One Undo takes back a card's removals together.
    book = fresh();
    call(book, "moderation_undo", { case: 1228 });
    expect(refusal(book, "moderation_undo", { case: 1229 })).toBe("This is already undone.");
  });

  it("holds the open cases of the last 30 days in Needs a look, urgent first, then the check-ins, then the rest oldest first", () => {
    const book = templateBook(NOW, BUSY);
    expect(read(book, "moderation_overview").open).toBe(13);
    const first = open(book), second = open(book, 2);
    expect(first.total).toBe(13);
    expect([...first.rows, ...second.rows].map((row: Answer) => [row.case_id, row.tag])).toEqual([
      [1232, "Urgent"], [1238, "Urgent"], [1231, "Check on them"], [1237, "Check on them"], [1227, "Unsure"], [1228, "Removed"], [1229, "Removed"],
      [1230, "Removed"], [1233, "Unsure"], [1234, "Removed"], [1235, "Unsure"], [1236, "Removed"], [1240, "Removed"],
    ]);
    // Removal cards nobody pressed, from before the 30 days: open, in History with no tag, and not in Needs a look.
    for (const q of ["612", "645", "690"]) {
      const [row] = read(book, "moderation_cases", { view: "all", what: "all", by: "all", when: "all", q, page: 1, limit: 10 }).rows;
      expect([row.case_id, row.tag, row.headline]).toEqual([Number(q), undefined, "Removed by the bot"]);
      expect(read(book, "moderation_case", { case: Number(q) }).stands_line).toBe("Nobody has looked yet.");
    }
  });

  it("says each row's lines in the module's words", () => {
    const book = templateBook(NOW, BUSY);
    const rows = new Map([...open(book).rows, ...open(book, 2).rows].map((row: Answer) => [row.case_id, row]));
    expect(rows.get(1232)).toMatchObject({ note_line: "The message stays up for 10 minutes so staff can report it.", can_delete: true, can_undo: true, can_right: false,
      delete_line: "It goes now, not in 10 minutes. tov stays timed out.", undo_line: "The message stays up. Their timeout is lifted, unless it was changed since. tov gets a DM that says sorry." });
    // A safety rule's message is a spoiler (Protect minors, Check on people at risk); every other row's is its text.
    for (const row of rows.values()) {
      const spoilered = row.rule === "Protect minors" || row.rule === "Check on people at risk";
      if (row.text || row.spoiler_text) expect([Boolean(row.spoiler_text), Boolean(row.text)]).toEqual([spoilered, !spoilered]);
    }
    expect(rows.get(1232)!.spoiler_text).toBe("send me a picture of you, you seem really mature for 13");
    // A flag's small lines in the card's words.
    expect(rows.get(1238)).toMatchObject({ can_right: true, can_undo: true, ai_line: "The AI was 97% sure" });
    expect(rows.get(1238)!.message_id).toBeUndefined();
    expect(rows.get(1236)!.ai_line).toBe("The AI was 93% sure");
    const times = [...rows.values()].map(row => row.times_line).filter(Boolean);
    expect(times.length).toBeGreaterThan(0);
    for (const line of times) expect(line).toMatch(/^\d+ times in 30 days$/);
    expect(rows.get(1237)).toMatchObject({ note_line: "The message is still up. They weren't told or punished. Press I'm on it to tell other staff you have it, or It was a joke to close it.",
      can_onit: true, can_joke: true, message_id: expect.any(String) });
    expect(rows.get(1235)!.note_line).toBe("2 people sent this same message.");
    expect(rows.get(1227)!.note_line).toBe("2 people sent this same message.");
    expect(rows.get(1235)).toMatchObject({ can_remove: true, can_fine: true, gives_strike: true, remove_line: expect.stringMatching(/^With a strike, noor is at \d+ strikes?/) });
    // A message that had only a file says so.
    expect(rows.get(1234)).toMatchObject({ gone_line: "It had 1 file.", rule: "No risky files" });
    // A scam link's Undo puts back the other messages its cleanup deleted too.
    expect(rows.get(1240)).toMatchObject({ note_line: "The bot timed them out too.",
      undo_line: "The message goes back up and their timeout is lifted, unless it was changed since. This also puts back 2 more messages of theirs that the bot deleted with the scam link. gift4u gets a DM that says sorry." });
    // Two removals on one card, for the same rule: each row says so, and its Undo puts back the other too.
    for (const id of [1228, 1229]) {
      expect(rows.get(id)).toMatchObject({ note_line: "Removed with 1 more message.",
        undo_line: "The message goes back up. This also puts back the other message removed with it. lumen gets a DM that says sorry." });
    }
    // A staff timeout's Undo lifts it only while it is the case's own; kato's can be lifted. mika's can't: the bot's role
    // isn't above hers, so no Undo, and the window says why.
    expect(read(book, "moderation_case", { case: 1224 })).toMatchObject({ can_undo: true, undo_cases: 1, undo_line: "Their timeout is lifted, unless it was changed since." });
    const mika = read(book, "moderation_case", { case: 1239 });
    expect(mika).toMatchObject({ can_undo: false, missing_line: "The bot's role isn't above mika, so it can't lift their timeout." });
    expect([mika.undo_line, mika.undo_cases]).toEqual([undefined, undefined]);
    for (const row of rows.values()) expect(Object.values(row)).not.toContain(null);
    expect(read(book, "moderation_overview").help_line).toBe("Change the rules with /mochi mod rules and everything else with /mochi settings, in Discord.");
    const urgent = read(book, "moderation_case", { case: 1238 });
    expect(urgent.report_line).toMatch(/^If it's real, report their account to Discord: .* The message is gone, so give Discord their user ID \(\d+\) and what it said\. How to report: dis\.gd\/report\.$/);
    // Why the bot acted is the card's Why field alone; the rule is its own fact.
    expect(read(book, "moderation_case", { case: 1236 })).toMatchObject({ files_line: "It had 1 file.", rule: "Be respectful", why_line: "The AI was 93% sure, after reading the 2 messages before it.", text: expect.any(String) });
    expect(read(book, "moderation_case", { case: 1228 })).toMatchObject({ rule: "No flooding", why_line: "They sent 7 messages in 8 seconds." });
  });

  it("has a raid on, whose Ban window counts its accounts and says who, and no raid field once it ends", () => {
    const book = templateBook(NOW, BUSY);
    const raiders = book.raid!.raiders.map(id => book.members.get(id)!.name);
    expect(read(book, "moderation_overview").raid).toEqual({
      raid_id: "1", accounts: 37, ban_title: "Ban 37 accounts?", can_ban: true, can_not: true,
      ban_line: `This bans ${raiders.slice(0, 5).join(", ")} and 32 more.`,
      started_line: "Started 4 minutes ago. 37 new accounts joined in a minute (usually 2).",
      done_line: "12 messages deleted · 9 accounts timed out for 1 day · 4 new accounts held until it ends",
    });
    // The raid's accounts are new here: no record of earlier visits.
    for (const id of book.raid!.raiders) expect(book.cases.some(c => c.user_id === id)).toBe(false);
    call(book, "moderation_raid", { raid: "1", what: "end" });
    expect(Object.keys(read(book, "moderation_overview"))).toEqual(["open", "removed", "undone", "people", "help_line"]);
  });

  it("answers its appeals, one of them in a ticket", () => {
    const book = templateBook(NOW, BUSY);
    const rows = read(book, "moderation_cases", { view: "appeals", page: 1, limit: 10 }).rows as Answer[];
    // Oldest appeal first; each appeal came after its case.
    expect(rows.map(row => [row.case_id, row.can_answer, row.can_accept])).toEqual([[1225, true, true], [1226, true, true], [1224, false, false]]);
    for (const row of rows) expect(book.cases.find(c => c.case_id === row.case_id)!.appeal!.at).toBeGreaterThan(row.at);
    // Each says what happened in History's words for the same case.
    expect(rows.map(row => row.what)).toEqual([expect.stringMatching(/^Removed( and timed out)?$/), "Banned", "Timed out for 1 hour"]);
    for (const row of rows) {
      const [history] = read(book, "moderation_cases", { view: "all", what: "all", by: "all", when: "all", q: String(row.case_id), page: 1, limit: 10 }).rows as Answer[];
      expect(row.what).toBe(history!.what);
    }
    expect(rows[1]).toMatchObject({ accept_line: "The ban is lifted. They need an invite to join again. You can paste one in the note. dax sees it when they press Check my appeal.", keep_line: "dax sees it when they press Check my appeal." });
    expect(rows[2]).toMatchObject({ ticket_id: expect.any(String), ticket_name: "ticket-0412" });
    expect(rows[2]!.accept_line).toBeUndefined();
    expect(refusal(book, "moderation_appeal", { case: 1224, answer: "accept" })).toBe("This appeal is in a ticket. Answer it there.");
  });

  it("keeps a kick's or a ban's appeal `gone`, as appeals.ts does: they read the answer with Check my appeal, never by DM", () => {
    let book = templateBook(NOW, BUSY);
    // Every appeal in the book: gone exactly when its case is a kick or a ban (goneKinds), and none of those in a ticket.
    const appealed = book.cases.filter(c => c.appeal);
    expect(appealed.map(c => [c.case_id, c.appeal!.gone])).toEqual(appealed.map(c => [c.case_id, c.kind === "kick" || c.kind === "ban"]));
    expect([appealed.some(c => c.appeal!.gone), appealed.some(c => !c.appeal!.gone)]).toEqual([true, true]);
    expect(appealed.filter(c => c.appeal!.gone && c.appeal!.ticket)).toEqual([]);
    // dax's ban, in its window and on its Appeals row: both lines say Check my appeal; tov's removal: by DM when it can, and Check my appeal.
    const CHECK = "dax sees it when they press Check my appeal.";
    const rows = read(book, "moderation_cases", { view: "appeals", page: 1, limit: 10 }).rows as Answer[];
    for (const lines of [read(book, "moderation_case", { case: 1226 }), rows.find(row => row.case_id === 1226)!]) {
      expect(lines).toMatchObject({ accept_line: `The ban is lifted. They need an invite to join again. You can paste one in the note. ${CHECK}`, keep_line: CHECK });
    }
    expect(read(book, "moderation_case", { case: 1225 }).keep_line).toBe("tov is told by DM when the bot can reach them, and sees it when they press Check my appeal.");
    // The answers' done words say the same.
    expect(call(book, "moderation_appeal", { case: 1226, answer: "accept", note: "Welcome back." })).toEqual({ done: "Accepted. They'll see it when they press Check my appeal." });
    expect(call(book, "moderation_appeal", { case: 1225, answer: "keep" })).toEqual({ done: "Kept. Told them by DM." });
    book = templateBook(NOW, BUSY);
    expect(call(book, "moderation_appeal", { case: 1226, answer: "keep" })).toEqual({ done: "Kept. They'll see it when they press Check my appeal." });
  });

  it("keeps the bot's role in mind: mika's record has no Kick or Ban, and Discord says no to her timeout", () => {
    const book = templateBook(NOW, BUSY), mika = memberNamed(book, "mika");
    // Time out hides like Kick and Ban: the bot can't act on her.
    expect(read(book, "moderation_person", { member: mika })).toMatchObject({ can_warn: true, can_timeout: false, can_kick: false, can_ban: false, now_line: expect.stringMatching(/^Timed out for \d+ more (minutes|hours?|day)\.$/),
      // Warn never promises the step's timeout, and the window says why the other buttons are missing.
      warn_line: expect.stringMatching(/^That will be strike \d+\. The strike is kept, but the bot's role isn't above mika, so it can't time them out\.$/),
      missing_line: "The bot's role isn't above mika, so it can only warn them." });
    expect(refusal(book, "moderation_act", { member: mika, what: "timeout", length: "1h", reason: "Rude in #general." }))
      .toBe("Discord won't let the bot time out mika. Its role must be above theirs (Server Settings > Roles), and it needs Timeout Members.");
  });

  it("shows an admin without Ban Members no Ban anywhere, and turns their ban's Accept away", () => {
    const book = templateBook(NOW, { empty: false, noBan: true });
    for (const member of book.members.keys()) expect(read(book, "moderation_person", { member }).can_ban).toBe(false);
    expect(read(book, "moderation_overview").raid.can_ban).toBe(false);
    const dax = (read(book, "moderation_cases", { view: "appeals", page: 1, limit: 10 }).rows as Answer[]).find(row => row.case_id === 1226);
    expect([dax!.can_answer, dax!.can_accept]).toEqual([true, false]);
    expect(read(book, "moderation_case", { case: 1226 })).toMatchObject({ can_undo: false, can_answer: true, can_accept: false, missing_line: "You need Ban Members to lift a ban." });
    expect(read(book, "moderation_person", { member: memberNamed(book, "noor") })).toMatchObject({ can_warn: true, can_kick: true, can_ban: false, missing_line: "You need Ban Members to ban." });
    expect(refusal(book, "moderation_appeal", { case: 1226, answer: "accept" })).toBe("You need Ban Members in this server to do that.");
    expect(refusal(book, "moderation_raid", { raid: "1", what: "ban" })).toBe("You need Ban Members in this server to do that.");
  });

  it("gives each open flag's case window its row's buttons, and no Undo beside Accept while an appeal waits", () => {
    const book = templateBook(NOW, BUSY);
    expect(read(book, "moderation_case", { case: 1235 })).toMatchObject({ can_remove: true, can_fine: true, can_onit: false, can_joke: false, can_delete: false, can_undo: false,
      gives_strike: true, remove_line: expect.stringMatching(/^With a strike, noor is at \d+ strikes?/) });
    expect(read(book, "moderation_case", { case: 1237 })).toMatchObject({ can_onit: true, can_joke: true, can_remove: false, can_undo: false });
    expect(read(book, "moderation_case", { case: 1232 })).toMatchObject({ can_delete: true, delete_line: "It goes now, not in 10 minutes. tov stays timed out.", can_undo: true, can_remove: false });
    // History's row of an open Unsure flag carries the switch's gives_strike; others don't.
    const history = (q: string) => read(book, "moderation_cases", { view: "all", what: "all", by: "all", when: "all", q, page: 1, limit: 10 }).rows[0] as Answer;
    expect(history("1235")).toMatchObject({ gives_strike: true, what: "Unsure", headline: "Flagged by the bot" });
    expect(history("1236").gives_strike).toBeUndefined();
    // A held Protect minors message, still up: what is happening now, and what the case did.
    expect(history("1232")).toMatchObject({ headline: "Left up for staff to report", what: "Timed out for 1 day, message left up" });
    expect(history("1237")).toMatchObject({ headline: "Flagged by the bot", what: "Flagged to check on them" });
    expect(read(book, "moderation_case", { case: 1232 }).report_line).toMatch(/ The bot deletes it 10 minutes after it was posted, so you can report it until then\. /);
    // A Check on them window says what its buttons do, as its row.
    expect(read(book, "moderation_case", { case: 1237 }).report_line).toBe("The message is still up. They weren't told or punished. Press I'm on it to tell other staff you have it, or It was a joke to close it.");
    expect(history("1240")).toMatchObject({ headline: "Removed by the bot", what: "Removed and timed out" });
    // dax's ban: Accept is its undo while the appeal waits, and it stands as appealed. kato's, in a ticket, keeps Undo and
    // says where to answer it.
    expect(read(book, "moderation_case", { case: 1226 })).toMatchObject({ can_undo: false, can_answer: true, can_accept: true, stands_line: "Appealed 14 minutes ago." });
    const kato = read(book, "moderation_case", { case: 1224 });
    expect(kato).toMatchObject({ can_undo: true, can_answer: false, ticket_id: expect.any(String), ticket_name: "ticket-0412", stands_line: "Appealed 10 minutes ago." });
    expect(kato.accept_line).toBeUndefined();
    // Once its message is deleted, the held case is a removal like any other, and says the message is gone.
    call(book, "moderation_answer", { case: 1232, answer: "delete" });
    expect(read(book, "moderation_case", { case: 1232 })).toMatchObject({ can_delete: false, can_undo: false, report_line: expect.stringMatching(/ The message is gone, so give Discord their user ID \(\d+\) and what it said\. /) });
    expect(history("1232")).toMatchObject({ headline: "Removed by the bot", what: "Removed and timed out" });
  });

  it("says a record's rows in the board's words: the bot's rule its own part, staff's reason theirs", () => {
    const book = templateBook(NOW, BUSY);
    for (const member of book.members.keys()) {
      for (const row of read(book, "moderation_cases", { view: "member", member, page: 1, limit: 10 }).rows as Answer[]) {
        const c = book.cases.find(one => one.case_id === row.case_id)!;
        if (!c.by_id && c.kind !== "note") expect([row.rule, row.reason]).toEqual([expect.any(String), undefined]);
        else expect(row.rule).toBeUndefined();
        expect(row.by).not.toMatch(/@/);
        if (c.kind === "note") expect(row.what).toBe("Note");
      }
    }
  });

  it("has every member in the server joined before their oldest case", () => {
    const book = templateBook(NOW, BUSY);
    let inServer = 0;
    for (const member of book.members.keys()) {
      const own = book.cases.filter(c => c.user_id === member);
      const { joined_at } = read(book, "moderation_person", { member });
      if (!own.length || joined_at === undefined) continue;
      expect(joined_at).toBeLessThan(Math.min(...own.map(c => c.at)));
      inServer++;
    }
    expect(inServer).toBeGreaterThan(100);
  });

  it("takes back only the cases still open on a card, and never one's own case", () => {
    let book = templateBook(NOW, BUSY);
    // lumen's second message was put back alone (from its card): the first's row and Undo say nothing of it.
    const second = book.cases.find(c => c.case_id === 1229)!;
    Object.assign(second, { status: "undone", handled_by: "399999999999999998" });
    const [row] = (open(book).rows as Answer[]).filter(one => one.case_id === 1228);
    expect(row).toMatchObject({ note_line: "The bot timed them out too.", undo_line: "The message goes back up. lumen gets a DM that says sorry." });
    call(book, "moderation_undo", { case: 1228 });
    expect(second.handled_by).toBe("399999999999999998");
    // The viewer as tov: no Undo, Accept, Remove strike or Allow appeals on their own case or record.
    book = templateBook(NOW, BUSY);
    const tov = memberNamed(book, "tov");
    book.viewer.id = tov;
    expect((open(book).rows as Answer[]).find(one => one.case_id === 1232)!.can_undo).toBe(false);
    expect(read(book, "moderation_case", { case: 1232 }).can_undo).toBe(false);
    expect(read(book, "moderation_person", { member: tov }).can_allow).toBe(false);
    expect((read(book, "moderation_cases", { view: "member", member: tov, page: 1, limit: 10 }).rows as Answer[]).some(one => one.counts)).toBe(false);
    expect(refusal(book, "moderation_undo", { case: 1232 })).toBe("You can't answer your own case.");
    expect(refusal(book, "moderation_appeal", { case: 1225, answer: "accept" })).toBe("You can't answer your own case.");
    expect(refusal(book, "moderation_allow_appeals", { member: tov })).toBe("You can't answer your own case.");
  });

  it("names a timeout Discord wouldn't set off, and lifts only the raid's own", () => {
    let book = templateBook(NOW, BUSY);
    // mika's warn: the strike stands, and Discord won't time her out (her role is above the bot's): said after "Done.".
    const mika = memberNamed(book, "mika"), before = book.members.get(mika)!.timedOutUntil;
    expect(call(book, "moderation_act", { member: mika, what: "warn", reason: "Rude in #general." })).toEqual({ done: "Done. They couldn't be timed out." });
    expect([book.cases.at(-1)!.kind, book.cases.at(-1)!.timed_out_until, book.members.get(mika)!.timedOutUntil]).toEqual(["warn", 0, before]);
    // A warn whose step the bot can take says "Done." alone.
    book = templateBook(NOW, BUSY);
    expect(call(book, "moderation_act", { member: memberNamed(book, "noor"), what: "warn", reason: "Spam." })).toEqual({ done: "Done." });
    // It's not a raid lifts only the timeouts that are still the raid's own: the first nine caught, for a day. One
    // staff set since stays, shorter or longer.
    book = templateBook(NOW, BUSY);
    const raiders = book.raid!.raiders.map(id => book.members.get(id)!);
    for (const raider of raiders.slice(0, 9)) expect(raider.timedOutUntil).toBeGreaterThan(NOW + 23 * 60 * 60_000);
    raiders[1]!.timedOutUntil = NOW + 20 * 60 * 60_000;
    raiders[2]!.timedOutUntil = NOW + 28 * 24 * 60 * 60_000;
    expect(call(book, "moderation_raid", { raid: "1", what: "not" })).toEqual({ done: "You said it's not a raid. The raid's holds and timeouts are lifted." });
    expect(raiders.slice(0, 4).map(raider => raider.timedOutUntil)).toEqual([0, NOW + 20 * 60 * 60_000, NOW + 28 * 24 * 60 * 60_000, 0]);
  });

  it("answers J's batch as the handlers do: own flags, a banned record, a ban a newer case changed, the 30 days, names' case", () => {
    let book = templateBook(NOW, BUSY);
    // The viewer as noor: no Remove it or It's fine on their own flag, and both refused in the module's words.
    const noor = memberNamed(book, "noor");
    book.viewer.id = noor;
    expect(([...open(book).rows, ...open(book, 2).rows] as Answer[]).find(row => row.case_id === 1235)).toMatchObject({ can_remove: false, can_fine: false });
    expect(read(book, "moderation_case", { case: 1235 })).toMatchObject({ can_remove: false, can_fine: false });
    expect(refusal(book, "moderation_answer", { case: 1235, answer: "remove", strike: true })).toBe("You can't answer your own case.");
    expect(refusal(book, "moderation_answer", { case: 1235, answer: "fine" })).toBe("You can't answer your own case.");
    // dax is banned: nothing to ban or warn on their record, as Discord's Bans list.
    book = templateBook(NOW, BUSY);
    const dax = memberNamed(book, "dax");
    expect(read(book, "moderation_person", { member: dax })).toMatchObject({ now_line: "Banned.", can_warn: false, can_ban: false, can_timeout: false, can_kick: false });
    expect(read(book, "moderation_person", { member: dax }).missing_line).toBeUndefined();
    // A newer unban (in Discord) replaced dax's ban: the window says where it stands (unbanned, since N's ruling 67),
    // Keep it keeps nothing (O's ruling 70), and Accept closes the appeal, lifting nothing (P's ruling 71: its own test).
    book.cases.push({ ...book.cases.find(c => c.case_id === 1226)!, case_id: 1241, kind: "discord-unban", by_id: "399999999999999998", by_name: "kai", appeal: null, card: null, status: "right", at: NOW - 60_000 });
    expect(read(book, "moderation_case", { case: 1226 })).toMatchObject({ can_answer: true, can_accept: true, can_undo: false, stands_line: "They're unbanned now." });
    expect(read(book, "moderation_case", { case: 1226 }).missing_line).toBeUndefined();
    expect((read(book, "moderation_cases", { view: "appeals", page: 1, limit: 10 }).rows as Answer[]).find(row => row.case_id === 1226)).toMatchObject({ can_answer: true, can_accept: true });
    expect(refusal(book, "moderation_appeal", { case: 1226, answer: "keep" })).toBe("They're unbanned now, so there's nothing to keep.");
    // A flag older than Needs a look's 30 days has no buttons in its window: History's alone.
    book = templateBook(NOW, BUSY);
    book.cases.find(c => c.case_id === 1235)!.at = NOW - 31 * 24 * 60 * 60_000;
    expect(read(book, "moderation_case", { case: 1235 })).toMatchObject({ can_remove: false, can_fine: false });
    // A name keeps its case at the start of "Where it stands"; the module's own words take a capital.
    const kais = book.cases.find(c => !c.by_id && c.status === "right" && c.handled_by === "399999999999999998")!;
    expect(read(book, "moderation_case", { case: kais.case_id }).stands_line).toBe("kai said it was the right call.");
    expect(read(book, "moderation_case", { case: 1240 }).stands_line).toBe("Nobody has looked yet.");
    call(book, "moderation_answer", { case: 1240, answer: "right" });
    expect(read(book, "moderation_case", { case: 1240 }).stands_line).toBe("You said it was the right call.");
    // People's next strike, when it sets off no step: "Only a strike".
    const nexts = (read(book, "moderation_people", { who: "all", page: 1, limit: 100 }).rows as Answer[]).map(row => row.next);
    expect(nexts).toContain("Only a strike");
  });

  it("answers K's last fixes as the handlers do: Undo's cases, Undone of those, raid removals, can_not, undone appeals, own Check on them", () => {
    let book = templateBook(NOW, BUSY);
    // Undo takes back what its window counted: lumen's card held 2, a third flood message came onto it since.
    const rows = new Map([...open(book).rows, ...open(book, 2).rows].map((row: Answer) => [row.case_id, row]));
    expect([rows.get(1228)!.undo_cases, rows.get(1229)!.undo_cases, rows.get(1240)!.undo_cases, rows.get(1232)!.undo_cases]).toEqual([2, 2, 1, 1]);
    expect(read(book, "moderation_case", { case: 1229 }).undo_cases).toBe(2);
    const third = { ...book.cases.find(c => c.case_id === 1229)!, case_id: 1241, card_case: 1228, text: "gg gg gg gg gg", at: NOW - 60_000 };
    book.cases.push(third);
    expect(call(book, "moderation_undo", { case: 1229, cases: 2 })).toEqual({ done: "Done. 1 more message was removed since. It stays removed." });
    expect([1228, 1229, 1241].map(id => book.cases.find(c => c.case_id === id)!.status)).toEqual(["undone", "undone", "open"]);
    // An old tab sends no count: the whole card.
    book = templateBook(NOW, BUSY);
    book.cases.push({ ...third });
    expect(call(book, "moderation_undo", { case: 1228 })).toEqual({ done: "Done." });
    expect([1228, 1229, 1241].map(id => book.cases.find(c => c.case_id === id)!.status)).toEqual(["undone", "undone", "undone"]);
    // "Undone of those": of the bot's removals today; Undo of one counts.
    book = templateBook(NOW, BUSY);
    const before = read(book, "moderation_overview");
    call(book, "moderation_undo", { case: 1240 });
    expect(read(book, "moderation_overview")).toMatchObject({ open: before.open - 1, removed: before.removed, undone: before.undone + 1 });
    // A raider's removal is the raid's: not in Needs a look or its count, but in History and the removals of today.
    book = templateBook(NOW, BUSY);
    const raider = book.raid!.raiders[20]!;
    book.cases.push({ ...book.cases.find(c => c.case_id === 1230)!, case_id: 1241, user_id: raider, user_name: book.members.get(raider)!.name, at: NOW - 2 * 60_000, raid: true });
    expect(read(book, "moderation_overview")).toMatchObject({ open: before.open, removed: before.removed + 1 });
    expect(open(book).total).toBe(13);
    expect(read(book, "moderation_cases", { view: "all", what: "all", by: "all", when: "all", q: "1241", page: 1, limit: 10 }).rows).toHaveLength(1);
    // It's not a raid takes Timeout Members.
    book = templateBook(NOW, BUSY);
    book.viewer.timeout = false;
    expect(read(book, "moderation_overview").raid).toMatchObject({ can_not: false, can_ban: true });
    // An appeal whose case was undone since has nothing left to answer: out of Appeals, and refused.
    book = templateBook(NOW, BUSY);
    Object.assign(book.cases.find(c => c.case_id === 1225)!, { status: "undone", handled_by: book.viewer.id });
    const appeals = read(book, "moderation_cases", { view: "appeals", page: 1, limit: 10 });
    expect([appeals.total, appeals.rows.map((row: Answer) => row.case_id)]).toEqual([2, [1226, 1224]]);
    expect(read(book, "moderation_case", { case: 1225 })).toMatchObject({ can_answer: false, can_accept: false, stands_line: "Undone by you." });
    expect(refusal(book, "moderation_appeal", { case: 1225, answer: "keep" })).toBe("This case was undone, so the appeal has nothing left to answer.");
    // The viewer as wren: no I'm on it or It was a joke on their own Check on them flag, and both refused.
    book = templateBook(NOW, BUSY);
    book.viewer.id = memberNamed(book, "wren");
    expect(([...open(book).rows, ...open(book, 2).rows] as Answer[]).find(row => row.case_id === 1237)).toMatchObject({ can_onit: false, can_joke: false });
    expect(read(book, "moderation_case", { case: 1237 })).toMatchObject({ can_onit: false, can_joke: false });
    for (const answer of ["onit", "joke"]) expect(refusal(book, "moderation_answer", { case: 1237, answer })).toBe("You can't answer your own case.");
  });

  it("says the same message only of the bot's open flags of the 30 days, never warns a bot, and tells a timed-out viewer why", () => {
    let book = templateBook(NOW, BUSY);
    book.cases.find(c => c.case_id === 1227)!.at = NOW - 31 * 24 * 60 * 60_000;
    expect(([...open(book).rows, ...open(book, 2).rows] as Answer[]).find(row => row.case_id === 1235)!.note_line).toBeUndefined();
    // A bot in the server gets no Warn (no strikes for bots).
    book = templateBook(NOW, BUSY);
    const noor = memberNamed(book, "noor");
    book.members.get(noor)!.bot = true;
    expect(read(book, "moderation_person", { member: noor })).toMatchObject({ can_warn: false, can_timeout: true });
    // A viewer Discord timed out holds no moderation permission till it ends: the windows say that, not "You need …".
    book = templateBook(NOW, BUSY);
    Object.assign(book.viewer, { ban: false, kick: false, timeout: false });
    book.members.set(book.viewer.id, { user_id: book.viewer.id, name: "Rowan", avatar: "", joined_at: NOW - 400 * 24 * 60 * 60_000, timedOutUntil: NOW + 30 * 60_000, banUntil: 0, noAppeals: false, aboveBot: false, bot: false });
    expect(read(book, "moderation_person", { member: noor }).missing_line).toBe("You're timed out in this server, so you can't do that until it ends.");
    expect(read(book, "moderation_case", { case: 1226 })).toMatchObject({ can_accept: false, missing_line: "You're timed out in this server, so you can't do that until it ends." });
  });

  it("answers L's last fixes as the handlers do: a replaced ban's words follow what replaced it, and a step's kept ban holds", () => {
    const KAI = "399999999999999998";
    let book = templateBook(NOW, BUSY);
    const ban = book.cases.find(c => c.case_id === 1226)!, newer = (fields: Partial<ModCase>): ModCase => ({ ...ban, case_id: 1241, appeal: null, card: null, status: "right", at: NOW - 60_000, ...fields });
    // kai's /mod unban: there is no ban to lift, and staff are never told to unban them (Accept on its appeal closes it:
    // P's ruling 71, below).
    book.cases.push(newer({ kind: "unban", by_id: KAI, by_name: "kai", reason: "Talked it over in DMs." }));
    expect(refusal(book, "moderation_undo", { case: 1226 })).toBe("They were unbanned since, so there's no ban to lift.");
    // A newer ban still has ruling 53's words.
    book = templateBook(NOW, BUSY);
    book.cases.push(newer({ kind: "discord-ban", by_id: KAI, by_name: "kai" }));
    expect(read(book, "moderation_case", { case: 1226 }).missing_line).toBe("The ban was changed since. Unban with /mochi mod unban in Discord, or answer the newer case.");
    expect(refusal(book, "moderation_appeal", { case: 1226, answer: "accept" })).toBe("The ban was changed since. Unban them in Discord, or answer the newer case.");
    // The newest of several says what replaced it: a ban, then an unban again (Accept closes the appeal then).
    book.cases.push(newer({ case_id: 1242, kind: "unban", by_id: KAI, by_name: "kai" }));
    expect(read(book, "moderation_case", { case: 1226 }).accept_line).toMatch(/^They were unbanned since, so this closes the appeal\. /);
    // Undo of a removal whose strike's step banned them, after that ban was unbanned: refused in the same words.
    book = templateBook(NOW, BUSY);
    const scam = book.cases.find(c => c.case_id === 1240)!;
    book.cases.push({ ...scam, case_id: 1241, kind: "ban", rule_id: "", card: "staff", status: "right", text: "", appeal: null, swept: 0, at: NOW - 60_000 });
    scam.ban = 1241;
    book.cases.push({ ...scam, case_id: 1242, kind: "unban", by_id: KAI, by_name: "kai", rule_id: "", card: null, status: "right", text: "", ban: 0, swept: 0, at: NOW - 30_000 });
    expect(([...open(book).rows, ...open(book, 2).rows] as Answer[]).find(row => row.case_id === 1240)).toMatchObject({ can_undo: false });
    expect(refusal(book, "moderation_undo", { case: 1240 })).toBe("They were unbanned since, so there's no ban to lift.");
    // A warn whose step banned them, that ban's own appeal kept: Accept on the warn's appeal is hidden and refused (the
    // ban stays), the window names the ban; Keep it answers, and Undo of the warn lifts no ban.
    book = templateBook(NOW, BUSY);
    const noor = memberNamed(book, "noor"), at = NOW - 2 * 60 * 60_000;
    const own = { user_id: noor, user_name: "noor", user_avatar: "", rule_id: "", cleared: false, why: "", channel_id: "", message_id: "", text: "", files: 0, score: 0,
      deleted: false, card_case: 0, timed_out_until: 0, length: "", swept: 0, raid: false, by_id: KAI, by_name: "kai" };
    book.cases.push({ ...own, case_id: 1241, kind: "warn", strikes: 1, reason: "Spam.", card: "staff", status: "right", ban: 1242, handled_by: "", at,
      appeal: { what: "Warned", why: "It wasn't spam.", at: at + 60 * 60_000, gone: false } });
    book.cases.push({ ...own, case_id: 1242, kind: "ban", strikes: 0, reason: "At 5 strikes, banned.", card: "staff", status: "kept", ban: 0, handled_by: KAI, at: at + 1000,
      appeal: { what: "Banned", why: "Please.", at: at + 30 * 60_000, gone: true, answer: "kept" } });
    expect(read(book, "moderation_case", { case: 1241 })).toMatchObject({ can_answer: true, can_accept: false,
      missing_line: "The ban's appeal was kept, so the ban stays. Unban with /mochi mod unban in Discord." });
    expect(refusal(book, "moderation_appeal", { case: 1241, answer: "accept" })).toBe("The ban's appeal was kept, so the ban stays. Unban them in Discord.");
    expect(call(book, "moderation_appeal", { case: 1241, answer: "keep" })).toEqual({ done: "Kept. Told them by DM." });
    book.cases.find(c => c.case_id === 1241)!.appeal = null;
    Object.assign(book.cases.find(c => c.case_id === 1241)!, { status: "right" });
    expect(call(book, "moderation_undo", { case: 1241 })).toEqual({ done: "Undone. The strike is gone." });
    expect(book.cases.find(c => c.case_id === 1242)!.status).toBe("kept");
  });

  it("answers N's last fixes as the handlers do: where a waiting ban's appeal stands once unbanned, a kick's Accept line while a ban stands, Accept ending a timed ban", () => {
    const KAI = "399999999999999998";
    let book = templateBook(NOW, BUSY);
    const ban = book.cases.find(c => c.case_id === 1226)!, newer = (fields: Partial<ModCase>): ModCase => ({ ...ban, case_id: 1241, appeal: null, card: null, status: "right", at: NOW - 60_000, ...fields });
    // dax's ban, its appeal waiting: unbanned since (by kai, or at its time's end), "Where it stands" says so; a newer ban
    // still says when it was appealed (ruling 67).
    book.cases.push(newer({ kind: "discord-unban", by_id: KAI, by_name: "kai" }));
    expect(read(book, "moderation_case", { case: 1226 })).toMatchObject({ stands_line: "They're unbanned now.", can_accept: true });
    book = templateBook(NOW, BUSY);
    book.cases.push(newer({ kind: "unban", by_id: "", by_name: "", reason: "The ban's time is up" }));
    expect(read(book, "moderation_case", { case: 1226 }).stands_line).toBe("The ban's time ran out.");
    book = templateBook(NOW, BUSY);
    book.cases.push(newer({ kind: "discord-ban", by_id: KAI, by_name: "kai" }));
    expect(read(book, "moderation_case", { case: 1226 }).stands_line).toBe("Appealed 14 minutes ago.");

    // A kick's appeal: Accept's line, in its window and on its Appeals row, says they can join again, and while a ban of
    // theirs stands, that they stay banned (ruling 66).
    book = templateBook(NOW, BUSY);
    const [first, second] = [...book.members.values()].filter(member => member.joined_at !== null && !member.aboveBot && !member.bot && member.user_id !== book.viewer.id);
    call(book, "moderation_act", { member: first!.user_id, what: "kick", reason: "Spam." });
    const kick = book.cases.at(-1)!;
    kick.appeal = { what: "Kicked", why: "It wasn't spam.", at: NOW - 60_000, gone: true };
    const lines = () => [read(book, "moderation_case", { case: kick.case_id }).accept_line,
      [1, 2, 3].flatMap(page => read(book, "moderation_cases", { view: "appeals", page, limit: 25 }).rows as Answer[]).find(row => row.case_id === kick.case_id)?.accept_line];
    const KICK = "Being kicked can't be taken back, so this only marks it.", keep = read(book, "moderation_case", { case: kick.case_id }).keep_line;
    const join = `${KICK} They can join again with an invite. ${keep}`, stays = `${KICK} A ban of theirs stands, so they stay banned. ${keep}`;
    expect(lines()).toEqual([join, join]);
    call(book, "moderation_act", { member: first!.user_id, what: "ban", reason: "Back and spamming." });
    expect(lines()).toEqual([stays, stays]);
    book.cases.push({ ...book.cases.at(-1)!, case_id: book.cases.at(-1)!.case_id + 1, kind: "discord-unban", by_id: KAI, by_name: "kai", card: null, appeal: null, at: NOW });
    expect(lines()).toEqual([join, join]);

    // Accept on a 7-day ban's appeal ends it, its time with it: no "Banned for" in the member's window (ruling 64).
    call(book, "moderation_act", { member: second!.user_id, what: "ban", reason: "Spam.", length: "7d" });
    const timed = book.cases.at(-1)!;
    timed.appeal = { what: "Banned", why: "Sorry.", at: NOW - 60_000, gone: true };
    expect(read(book, "moderation_person", { member: second!.user_id }).now_line).toMatch(/^Banned for /);
    expect(call(book, "moderation_appeal", { case: timed.case_id, answer: "accept" })).toEqual({ done: "Accepted. They'll see it when they press Check my appeal." });
    expect(read(book, "moderation_person", { member: second!.user_id }).now_line).toBe("Not in the server.");
  });

  it("answers O's last fix as the handlers do: Keep it on a ban's appeal once they were unbanned keeps nothing, and a newer ban's still keeps", () => {
    const KAI = "399999999999999998", NOTHING = "They're unbanned now, so there's nothing to keep.";
    let book = templateBook(NOW, BUSY);
    const ban = book.cases.find(c => c.case_id === 1226)!, newer = (fields: Partial<ModCase>): ModCase => ({ ...ban, case_id: 1241, appeal: null, card: null, status: "right", at: NOW - 60_000, ...fields });
    // dax unbanned by kai in Discord, or at the ban's time's end: refused, and nothing changes (ruling 70).
    for (const fields of [{ kind: "discord-unban", by_id: KAI, by_name: "kai" }, { kind: "unban", by_id: "", by_name: "", reason: "The ban's time is up" }]) {
      book = templateBook(NOW, BUSY);
      book.cases.push(newer(fields));
      expect(refusal(book, "moderation_appeal", { case: 1226, answer: "keep" })).toBe(NOTHING);
    }
    // A newer ban: the old ban's appeal can still be kept.
    book = templateBook(NOW, BUSY);
    book.cases.push(newer({ kind: "discord-ban", by_id: KAI, by_name: "kai" }));
    expect(call(book, "moderation_appeal", { case: 1226, answer: "keep" })).toEqual({ done: "Kept. They'll see it when they press Check my appeal." });
  });

  it("answers P's last fix as the handlers do: Accept closes a ban's appeal once they were unbanned, lifting nothing, and a newer ban's is still refused", () => {
    const KAI = "399999999999999998";
    const ban = templateBook(NOW, BUSY).cases.find(c => c.case_id === 1226)!, newer = (fields: Partial<ModCase>): ModCase => ({ ...ban, case_id: 1241, appeal: null, card: null, status: "right", at: NOW - 60_000, ...fields });
    // dax unbanned by kai in Discord, or at the ban's time's end (ruling 71).
    for (const [fields, closes] of [[{ kind: "discord-unban", by_id: KAI, by_name: "kai" }, "They were unbanned since, so this closes the appeal."],
      [{ kind: "unban", by_id: "", by_name: "", reason: "The ban's time is up" }, "The ban already ended, so this closes the appeal."]] as const) {
      let book = templateBook(NOW, BUSY);
      book.cases.push(newer(fields));
      const window = read(book, "moderation_case", { case: 1226 });
      expect(window).toMatchObject({ can_answer: true, can_accept: true, accept_line: `${closes} ${window.keep_line}` });
      expect(window.missing_line).toBeUndefined();
      // A viewer without Ban Members has no Accept: the window says what they need, and the press is refused.
      book = templateBook(NOW, BUSY);
      book.cases.push(newer(fields));
      book.viewer.ban = false;
      expect(read(book, "moderation_case", { case: 1226 })).toMatchObject({ can_accept: false, missing_line: "You need Ban Members to answer a ban's appeal." });
      expect(refusal(book, "moderation_appeal", { case: 1226, answer: "accept" })).toBe("You need Ban Members in this server to do that.");
      // Accept: answered, out of Appeals, and nothing else changes; Keep it is refused as before.
      book = templateBook(NOW, BUSY);
      book.cases.push(newer(fields));
      expect(refusal(book, "moderation_appeal", { case: 1226, answer: "keep" })).toBe("They're unbanned now, so there's nothing to keep.");
      // dax is out of the server, so reads the answer with Check my appeal (a ban's appeal is `gone`).
      expect(call(book, "moderation_appeal", { case: 1226, answer: "accept" })).toEqual({ done: `Accepted. ${closes} They'll see it when they press Check my appeal.` });
      const after = book.cases.find(c => c.case_id === 1226)!;
      expect([after.status, after.appeal?.answer, book.cases.find(c => c.case_id === 1241)!.status]).toEqual(["accepted", "accepted", "right"]);
      expect([1, 2, 3].flatMap(page => read(book, "moderation_cases", { view: "appeals", page, limit: 25 }).rows as Answer[]).some(row => row.case_id === 1226)).toBe(false);
    }
    // A newer ban: Accept is still refused in ruling 53's words.
    const book = templateBook(NOW, BUSY);
    book.cases.push(newer({ kind: "discord-ban", by_id: KAI, by_name: "kai" }));
    expect(read(book, "moderation_case", { case: 1226 }).can_accept).toBe(false);
    expect(refusal(book, "moderation_appeal", { case: 1226, answer: "accept" })).toBe("The ban was changed since. Unban them in Discord, or answer the newer case.");
  });

  it("gives quill a record of more than a page with mockMod=long, in the same shapes", () => {
    const book = templateBook(NOW, { empty: false, noBan: false, long: true }), quill = memberNamed(book, "quill");
    const first = read(book, "moderation_cases", { view: "member", member: quill, page: 1, limit: 10 });
    expect(first.total).toBeGreaterThanOrEqual(11);
    expect(first.rows).toHaveLength(10);
    expect(read(book, "moderation_cases", { view: "member", member: quill, page: 2, limit: 10 }).rows).toHaveLength(first.total - 10);
    expect(read(book, "moderation_person", { member: quill }).joined_at).toBeLessThan(Math.min(...book.cases.filter(c => c.user_id === quill).map(c => c.at)));
    expect(templateMode("?mockMod=noban,long")).toEqual({ empty: false, noBan: true, long: true });
  });

  it("is a new server's: nothing to look at, and the foot line", () => {
    const book = templateBook(NOW, { empty: true, noBan: false });
    expect(read(book, "moderation_overview")).toEqual({ open: 0, removed: 0, undone: 0, people: 0, help_line: "Change the rules with /mochi mod rules and everything else with /mochi settings, in Discord." });
    expect(open(book)).toEqual({ rows: [], total: 0 });
    expect(read(book, "moderation_people", { who: "strikes", page: 1, limit: 10 })).toEqual({ rows: [], total: 0 });
  });

  it("turns away a plain member as the server does: 403, never the bot's words", () => {
    const book = templateBook(NOW, BUSY);
    expect(() => templateData(book, "moderation_overview", {}, "member")).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => templateCall(book, "moderation_raid", { raid: "1", what: "end" }, "member")).toThrow(expect.objectContaining({ status: 403 }));
  });
});

// Each load imports the whole mock API afresh (vi.resetModules): about half a second here, but well over the default
// 5 seconds on a busy runner that is transforming those modules alongside the other suites (2026-11-22, shard 1).
describe("?mockPages=template", { timeout: 30_000 }, () => {
  let api: Api;
  afterEach(() => vi.unstubAllGlobals());
  async function load(search: string) {
    vi.resetModules();
    const stored = new Map<string, string>();
    const storage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); }, removeItem: (k: string) => { stored.delete(k); } };
    vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search }, sessionStorage: storage, localStorage: storage });
    vi.stubGlobal("sessionStorage", storage);
    ({ mockApi: api } = await import("./index"));
  }
  const live = { guild: "900000000000000002", preview: false };

  it("puts the template's page on bot_mochi, answered by its handlers", async () => {
    await load("?mock=seeded&fast&mockPages=template");
    const pages = await api.botPages("bot_mochi", live);
    expect(pages.find(page => page.id === "moderation")).toEqual({ id: "moderation", title: "Moderation", access: "guildAdmin", sourceHash: TEMPLATE_MODERATION_TREE.sourceHash });
    const view = await api.botPage("bot_mochi", "moderation", live);
    expect(view.tree.sourceHash).toBe(TEMPLATE_MODERATION_TREE.sourceHash);
    // The page is kit 3's (its spoilers), and this build draws it, so the page has no line asking an old tab to reload.
    expect(view.tree.kit).toBe(3);
    expect(JSON.stringify(view.tree)).not.toContain("Reload this tab");
    const [overview, people] = await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: "moderation_overview", args: {} }, { name: "moderation_people", args: { who: "strikes", page: 1, limit: 10 } }] });
    expect(overview).toMatchObject({ ok: true, value: { open: 13, help_line: expect.stringContaining("/mochi mod rules") } });
    expect(people).toMatchObject({ ok: true });
    expect(await api.botPageCall("bot_mochi", { ...live, version: 1, id: "tmpl-call-1", method: "moderation_answer", args: { case: 1240, answer: "right" } })).toEqual({ ok: true, result: { done: "Thanks. The bot will keep doing this." } });
  });

  it("is a new server's with mockMod=empty, and a viewer without Ban Members with mockMod=noban", async () => {
    await load("?mock=seeded&fast&mockPages=template&mockMod=empty");
    const [empty] = await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: "moderation_overview", args: {} }] });
    expect(empty).toMatchObject({ ok: true, value: { open: 0, people: 0 } });
    await load("?mock=seeded&fast&mockPages=template&mockMod=noban");
    const [busy] = await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: "moderation_overview", args: {} }] });
    expect(busy).toMatchObject({ ok: true, value: { raid: { can_ban: false } } });
  });
});
