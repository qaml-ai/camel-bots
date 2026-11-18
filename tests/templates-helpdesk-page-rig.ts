// The help desk as the dashboard sees it. The pictures and read tests share one month of questions,
// notes and daily counts. Card tests use the same live unanswered question and Ask the staff button.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { LocalDatabase } from "../src/storage/local-db.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { DecisionItem, SqlValue } from "../src/types.ts";
import { normalize } from "../templates/lib/helpdesk/words.ts";
import type { Question } from "../templates/lib/helpdesk/store.ts";
import { BOT, components, IDS, PAGE_PEOPLE, TemplateRig, type PageAs, type PagePerson, type Person, type Run } from "./template-harness.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
export const ADA = PAGE_PEOPLE.owner.user, BO = PAGE_PEOPLE.manager.user, CY = PAGE_PEOPLE.member.user, DEE = PAGE_PEOPLE.staff.user;
export const HELP = IDS.general, STAFF = IDS.levels, RULES = IDS.spam;
export const GENERAL = "200000000000000031", FAQ = "200000000000000032", NEWS = "200000000000000033";
export const channels = { [GENERAL]: "general", [HELP]: "help", [STAFF]: "help-requests", [RULES]: "rules", [FAQ]: "faq", [NEWS]: "announcements" };
export const DAY = 86_400_000, HOUR = DAY / 24;
export const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);
export const people = ["mika", "noor", "tov", "dax", "quill", "sable", "wren", "kato", "rook", "ash", "kai"].map((name, i) => ({
  name, id: String(310000000000000001n + BigInt(i)),
}));
export const ASKER = people[0]!, KAI = people.at(-1)!;
export const TIMED_OUT = new Map<string, number>();
const host = RecordingDiscordHost.prototype;
const fetchMember = host.fetchMember;
host.fetchMember = async function (this: RecordingDiscordHost, ...args) {
  const member = await fetchMember.apply(this, args);
  const until = TIMED_OUT.get(args[1]);
  return member && until ? { ...member, timedOutUntil: until } : member;
};
test.afterEach(() => TIMED_OUT.clear());

export const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error ?? run.logs.join("\n"));
export async function start(options: { storage?: "bot" | "server"; config?: [string, string][]; more?: string[] } = {}) {
  const { files, modules } = await assembleTemplate(["helpdesk", ...(options.more ?? [])]);
  for (const [from, to] of options.config ?? []) {
    assert.ok(files["lib/helpdesk/config.ts"]!.includes(from), from);
    files["lib/helpdesk/config.ts"] = files["lib/helpdesk/config.ts"]!.replace(from, to);
  }
  files["bot.ts"] = botTs(modules, true, options.storage ?? "server");
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  return rig;
}
export type Args = Record<string, unknown>;
export type Answer = Record<string, any>;
export async function read(rig: TemplateRig, name: string, args: Args = {}, who: PagePerson = "owner", as?: PageAs): Promise<Answer> {
  const run = await rig.pageAs(who, "data", `helpdesk_${name}`, args, as);
  ok(run);
  return run.outcome.result as Answer;
}
export const act = (rig: TemplateRig, name: string, args: Args, who: PagePerson = "owner", as?: PageAs) =>
  rig.pageAs(who, "method", `helpdesk_${name}`, args, as);
export function doneOf(run: Run): string {
  ok(run);
  const result = run.outcome.result as { done: string };
  assert.equal(typeof result.done, "string");
  return result.done;
}
export function refusalOf(run: Run): string {
  assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "refused"], run.outcome.error);
  assert.ok(run.outcome.error);
  return run.outcome.error;
}

export function savedSettings(rig: TemplateRig, module: string, guild: string = IDS.guildA): Args {
  const row = rig.queryIn<{ value: string }>(guild, "select value from core_settings where guild = ? and module = ?", guild, module)[0];
  return row ? JSON.parse(row.value) : {};
}
function settingsRow(rig: TemplateRig, module: string, values: Args, guild: string) {
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value",
    guild, module, JSON.stringify({ ...savedSettings(rig, module, guild), ...values }));
}
export const setSettings = (rig: TemplateRig, values: Args, guild: string = IDS.guildA) => settingsRow(rig, "helpdesk", values, guild);
export const setGeneralSettings = (rig: TemplateRig, values: Args, guild: string = IDS.guildA) => settingsRow(rig, "core", values, guild);
export function setStaff(rig: TemplateRig, user: Person, guild: string = IDS.guildA) {
  settingsRow(rig, "core", { staffRoles: [IDS.roleA] }, guild);
  rig.roles.set(user.id, new Set([IDS.roleA]));
}

export const liveWords = "Can I bring a friend to the lantern walk?";
export async function liveQuestion(rig: TemplateRig, kind: "unanswered" | "request", options: { guild?: string; user?: Person; privateText?: string } = {}) {
  const { guild = IDS.guildA, user = ASKER, privateText } = options;
  setSettings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each", whenUnknown: "say" }, guild);
  rig.decide = async request => {
    const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.entries(item.questions).map(([id, spec]) => [
      id, spec.type === "choice" ? { type: "choice" as const, choice: "none", confidence: 0.9, probabilities: {} }
        : { type: "noul" as const, noul: ["asks", "topic"].includes(id) ? 0.95 : 0.01 },
    ])) });
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  };
  const where = { guild, channel: HELP, user };
  const asked = privateText ? await rig.command("faq ask", { question: privateText }, where) : await rig.message(liveWords, where);
  ok(asked);
  const last = () => rig.queryIn<Question>(guild, "select * from helpdesk_questions where guild_id = ? order by id desc limit 1", guild)[0]!;
  const q = last();
  assert.equal(q.status, "unknown");
  const reply = asked.actions.find(a => a.type === "reply");
  assert.ok(reply && components(reply.message).some(b => b.customId === `helpdesk:staff:${q.id}`));
  let run = asked;
  if (kind === "request") {
    run = await rig.click(`helpdesk:staff:${q.id}`, { ...where, messageId: reply.id });
    ok(run);
  }
  const sent = run.actions.find(a => a.type === "send" && a.channel === STAFF);
  assert.ok(sent && sent.type === "send");
  const row = last();
  assert.deepEqual(JSON.parse(row.cards).at(-1), [sent.id, kind]);
  return { row, card: sent.id, message: sent.message };
}

/** Modal submits carry checkboxes, which rig.click doesn't take. */
export function cardPress(rig: TemplateRig, button: string, card: string, user: Person, form?: { modal: string; fields: Record<string, string>; checked?: Record<string, boolean> }) {
  if (!form) return rig.click(button, { user, channel: STAFF, messageId: card });
  return (rig as unknown as { run(event: unknown): Promise<Run> }).run({
    kind: "interaction", bot: BOT, at: Date.now(), guild: IDS.guildA, channel: STAFF, user, customId: button,
    interaction: { id: String(Date.now()), token: "rig" }, message: { id: card }, ...form,
  });
}

type Row = Record<string, string | number>;
type Writer = Pick<TemplateRig, "execIn" | "queryIn">;
export type QuestionSeed = Row & { text: string };
export type NoteSeed = Row & { title: string; body: string };
export type DaySeed = { day: string; asked: number; written: number; quoted: number; unknown: number; unsure: number; handed: number; helpful: number; unhelpful: number };
export const emptyDay = (day: string): DaySeed => ({ day, asked: 0, written: 0, quoted: 0, unknown: 0, unsure: 0, handed: 0, helpful: 0, unhelpful: 0 });

/** execIn normally commits each call. Use its database's event transaction for the whole scale fixture. */
export function inTransaction(rig: TemplateRig, guild: string, write: (db: Writer) => void) {
  const db = (rig as unknown as { store(guild: string): LocalDatabase }).store(guild);
  db.begin();
  try {
    write({
      execIn: (_, sql, ...params) => { db.exec(sql, params); },
      queryIn: <T>(_: string | null, sql: string, ...params: SqlValue[]) => db.query(sql, params) as T[],
    });
    const commit = db.prepareCommit();
    if (commit) db.finishCommit({ seq: commit.seq, hash: commit.hash });
  } catch (error) { db.abort(); throw error; }
}

/** Rows with the same columns share a bound JSON insert. Missing columns keep the module's SQL defaults. */
function insert(db: Writer, guild: string, table: string, rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const columns = Object.keys(row).sort().join(", ");
    if (!groups.has(columns)) groups.set(columns, []);
    groups.get(columns)!.push(row);
  }
  for (const [columns, group] of groups) {
    const values = columns.split(", ").map(c => `json_extract(value, '$.${c}')`).join(", ");
    const sql = `insert into helpdesk_${table} (guild_id, ${columns}) select ?, ${values} from json_each(?)`;
    for (let i = 0; i < group.length; i += 200) db.execIn(guild, sql, guild, JSON.stringify(group.slice(i, i + 200)));
  }
}
export function writeRows(db: Writer, guild: string, seed: { questions?: QuestionSeed[]; notes?: NoteSeed[]; days?: DaySeed[]; pings?: string[]; state?: Row }) {
  const now = Date.now();
  db.execIn(guild, "insert into helpdesk_state (guild_id, seeded, name_at) values (?, 1, ?) on conflict do nothing", guild, now);
  const [state] = db.queryIn<{ next_note: number; next_question: number }>(guild, "select next_note, next_question from helpdesk_state where guild_id = ?", guild);
  const notes = (seed.notes ?? []).map((row, i) => ({ also: "", created_at: now, updated_at: now, ...row, id: state!.next_note + i }));
  const questions = (seed.questions ?? []).map((row, i) => ({
    user_id: ASKER.id, user_name: ASKER.name, channel_id: HELP, message_id: String(700000000000000000n + BigInt(state!.next_question + i)),
    norm: normalize(row.text), status: "answered", mode: "notes", asked_at: now, ...row, id: state!.next_question + i,
  }));
  insert(db, guild, "notes", notes);
  insert(db, guild, "questions", questions);
  insert(db, guild, "days", seed.days ?? []);
  insert(db, guild, "pings", (seed.pings ?? []).map(user_id => ({ user_id })));
  db.execIn(guild, `update helpdesk_state set next_question = next_question + ?, next_note = next_note + ?,
    notes = notes + ?, chars = chars + ? where guild_id = ?`, questions.length, notes.length, notes.length,
    notes.reduce((n, r) => n + r.title.length + r.body.length + r.also.length, 0), guild);
  for (const [key, value] of Object.entries(seed.state ?? {})) db.execIn(guild, `update helpdesk_state set ${key} = ? where guild_id = ?`, value, guild);
  return { notes: notes.map(n => n.id), questions: questions.map(q => q.id) };
}

export function snapshot(rig: TemplateRig, guild: string = IDS.guildA) {
  const tables = { notes: "id", state: "guild_id", terms: "term, note_id", questions: "id", days: "day", pings: "user_id", people: "user_id" };
  return JSON.stringify([...Object.entries(tables).map(([name, order]) =>
    rig.queryIn(guild, `select * from helpdesk_${name} where guild_id = ? order by ${order}`, guild)),
    rig.queryIn(guild, "select * from core_settings where guild = ? order by module", guild)]);
}
export function requestProblem(rig: TemplateRig) {
  rig.exec("update helpdesk_state set staff_down = ? where guild_id = ?", STAFF, IDS.guildA);
  rig.exec("insert into core_problems (guild,module,purpose,channel_id,kind,detail,at) values (?, 'helpdesk','request',?,'no_permission',?,?)",
    IDS.guildA, STAFF, `I can't send messages in <#${STAFF}>.`, Date.now());
}

const topics = [
  ["How do I verify?", "Open Channels & Roles, read the welcome screen, then press the green Verify button.", "I read the welcome screen. How do I get verified?"],
  ["Refunds", "Open a billing ticket with your receipt number. Refunds usually take three working days.", "How long does a refund take?"],
  ["Changing your nickname colour", "Pick one colour in Channels & Roles. Take off your previous colour first.", "How do I change my nickname colour?"],
  ["Market stalls", "Claim one empty stall on market day and put your name on the sign.", "Can I reserve a stall for Saturday?"],
  ["Lost items", "Leave a description in lost-and-found, including where you last had the item.", "Has anyone found my green scarf?"],
  ["Event signups", "Use Interested on the event post. The host posts the meeting spot an hour before.", "Where do I sign up for the next walk?"],
  ["Joining voice", "Choose the campfire voice channel. Listening without a microphone is welcome.", "Do I need a microphone at the campfire?"],
  ["Guest passes", "A member can invite one guest to an open studio session.", "Can my friend visit the open studio?"],
  ["Workshop supplies", "Bring a pencil and a notebook. The host supplies everything else.", "What should I bring to the workshop?"],
  ["Time zones", "Event posts show the start time in your device's local time zone.", "Is that start time already local to me?"],
  ["Quiet hours", "Keep music off in the shared voice rooms after ten in the evening.", "When do quiet hours start?"],
  ["Posting artwork", "Share finished work in the gallery and sketches in the studio.", "Where can I share a work in progress?"],
  ["Supporter perks", "The supporter role unlocks the lounge after your receipt clears.", "When does my supporter role arrive?"],
  ["Event reminders", "Opt into the bell role in Channels & Roles to get reminders.", "Can I get a reminder before the walk?"],
  ["Map downloads", "The pinned atlas in the travel channel has a printable trail map.", "Where can I download the trail map?"],
  ["Appealing a decision", "Open a private ticket with the date and the decision you want reviewed.", "How can I ask for a decision to be reviewed?"],
  ["Studio keys", "Ask the studio host for a visitor key when you arrive.", "Who has the visitor key?"],
  ["Community calendar", "Upcoming sessions are in Events at the top of the server.", "Where is the calendar for next month?"],
  ["Playing on mobile", "Open the channel browser and follow the rooms you want on your phone.", "How do I find the studio on mobile?"],
  ["Accessibility", "Tell the event host if you need captions or a step-free route.", "Does the Saturday walk have a step-free route?"],
  ["Archive access", "Older session notes are pinned in the archive by season.", "Can I read the notes from last spring?"],
  ["Server rules", "Read the pinned welcome agreement before posting.", "Where are the server rules?"],
  ["Spoilers", "Wrap plot details in spoiler bars until the discussion night.", "How long should I hide spoilers?"],
  ["Trading", "Agree on the items in the market thread before confirming a trade.", "Where do we confirm a trade?"],
  ["Giving credit", "Link the artist's original post next to the picture.", "Do I need a link to the artist?"],
  ["Photos at events", "Ask everyone in the picture before sharing it.", "Can I post a group photo from the meetup?"],
  ["Music in voice", "Use the jukebox room and take turns choosing tracks.", "Which room is for playing music?"],
  ["Selling tickets", "Offer spare event tickets at face value in the ticket exchange.", "Can I sell my spare ticket here?"],
  ["Inviting guests", "Check that the session says guests welcome before sharing the invite.", "Can guests come to the evening session?"],
  ["Commissions", "List your prices and delivery times in the commission thread.", "Where can I post my commission sheet?"],
  ["Announcements", "Only hosts post in announcements. Questions belong in help.", "Can I reply to an announcement?"],
  ["Group sizes", "Each hiking group has room for eight walkers and one guide.", "How many people fit in a walking group?"],
  ["Practice rooms", "Book a practice slot in the calendar and release it if you cancel.", "How do I cancel a practice room?"],
  ["Route changes", "The field guide keeps the latest detours in the route appendix.", "Did the riverside route change?"],
  ["Packing list", "Bring water, a torch and a spare layer for the evening walk.", "What goes in my bag for the evening walk?"],
  ["Welcome desk", "A host is at the welcome desk before every open session.", "Will someone meet me on my first visit?"],
  ["Finding a group", "Say hello in introductions and tell us which sessions interest you.", "How do I find people to draw with?"],
  ["Receipt lookup", "Use the receipt number in your confirmation email to find your ticket.", "Where is my ticket number?"],
  ["Borrowing brushes", "Sign the brush kit out at the supply table and return it after cleanup.", "Can I borrow a brush for the class?"],
  ["Rain plan", "If the path closes, we meet in the covered hall instead.", "What happens if it rains on Saturday?"],
] as const;
const longBody = [
  topics[0][1], "If you joined on a phone, tap the server name to open the channel browser. On desktop, Channels & Roles is just above the channel list.",
  "Read all the way to the end of the welcome agreement. The button becomes available after you accept it. You can come back to the agreement from the welcome desk.",
  "Once you have the member role, choose the rooms you want to follow. The gallery and the travel desk are good places to start. You can always change these choices later.",
  "If the button stays grey, check the email address on your Discord account and finish any verification Discord asks for. Then reopen the welcome screen in the same account.",
  "If you already have the member role but can't see a room, look in Browse Channels. Follow the room there and check your channel list again before pressing Verify another time.",
  "Returning members sometimes still have their event roles. Those are separate from the member role. You can keep them while you work through the welcome screen again.",
  "If you still need a hand, tell the welcome host which screen you reached and whether you are using a phone or a computer. Screenshots are helpful if they only show the welcome screen.",
  "Keep your password, codes and account email out of the screenshot. A host can guide you through the steps in the help channel.",
  "A host will never ask you to install a verification tool or share a login code to get the member role.",
].join(" ");
export const alsoVerify = ["unlock the rooms", "get the green badge", "finish onboarding", "verify on mobile", "join the gallery", "accept the agreement"];
export const freshWords = "Will there be a late ferry after the walk?", oldWords = "Can someone lend me a folding easel?";
export const privateWords = "Can I update the email on my receipt?";
export const distressWords = "I'm scared I might hurt myself. Can someone stay with me for a bit?";

export async function seedBusy(rig: TemplateRig, guild: string = IDS.guildA) {
  ok(await rig.command("help", {}, { guild }));
  setStaff(rig, KAI, guild);
  settingsRow(rig, "core", { timezone: "Europe/London" }, guild);
  ok(await rig.command("faq notes", {}, { guild }));
  const now = Date.now(), midnight = Date.parse(isoDay(now));
  const notes: NoteSeed[] = topics.map(([title, body], i) => {
    const source = i >= 21 && i < 33 ? "import" : i === 33 || i === 34 ? "file" : i === 35 || i === 36 ? "setup" : i === 37 ? "tickets" : "staff";
    const used = i < 35;
    return {
      title, body: i === 0 ? longBody : body, source, also: i === 0 ? alsoVerify.join(", ") : "",
      source_channel: source === "import" ? RULES : "", source_message: source === "import" ? String(620000000000000000n + BigInt(i)) : "",
      source_file: source === "file" ? "field-guide.md" : "", author_name: i % 2 ? KAI.name : ADA.name, author_id: i % 2 ? KAI.id : ADA.id,
      uses: used ? 16 + (35 - i) * 2 : 0, helpful: used ? (i % 4) + 1 : 0, unhelpful: i === 1 || i === 12 ? 9 : used ? i % 3 : 0,
      created_at: midnight - (source === "setup" || source === "tickets" ? 75 : 65 - i) * DAY, updated_at: midnight - (21 - i % 20) * DAY,
    };
  });
  // Setup and the tickets FAQ were here before the staff started adding and importing notes.
  const order = [35, 36, 37, ...notes.map((_, i) => i).filter(i => i < 35 || i > 37)];
  const added = writeRows(rig, guild, { notes: order.map(i => notes[i]!), pings: [KAI.id], state: { server_name: "Lantern Club" } });
  const noteIds: number[] = [];
  order.forEach((topic, i) => { noteIds[topic] = added.notes[i]!; });
  const qs: QuestionSeed[] = [];
  const add = (text: string, age: number, fields: Row = {}) => {
    const person = people[(qs.length + 1) % 10]!;
    qs.push({ text, user_id: person.id, user_name: person.name, asked_at: now - age, ...fields });
    return qs.length - 1;
  };
  // Each weekend has two extra sessions. Historical questions use the notes members would actually ask for.
  for (let ago = 29; ago >= 0; ago--) {
    const date = midnight - ago * DAY, weekday = new Date(date).getUTCDay();
    const sessions = [0, 6].includes(weekday) ? 5 : [2, 4].includes(weekday) ? 2 : 3;
    for (let slot = 0; slot < sessions; slot++) {
      const i = qs.length % 35, [, body, words] = topics[i]!;
      const at = date + (ago ? (8 + slot * 2) * HOUR : Math.floor((now - date) * slot / 8));
      const general = qs.length % 8 === 3, quote = !general && qs.length % 6 === 1;
      add(general ? "How can I sketch the skyline in fading light?" : words, now - at, {
        channel_id: [HELP, GENERAL, FAQ, NEWS][slot % 4]!, status: quote ? "quoted" : "answered", mode: general ? "general" : quote ? "quote" : "notes",
        notes: JSON.stringify(general ? [] : [noteIds[i]]), answer: general ? "Block in the largest shapes first, then add just a few lights." : quote ? notes[i]!.body : body,
        rating: qs.length % 6 === 0 ? 1 : (i === 1 || i === 12 || qs.length % 11 === 2 && notes[i]!.unhelpful) ? -1 : 0, answered_at: at + 100,
      });
    }
  }
  const group = (text: string, n: number, age: number, status: string) => Array.from({ length: n }, (_, i) =>
    add(text, age + (n - 1 - i) * HOUR, { status, mode: "", quiet: 1 }));
  const fresh = group(freshWords, 5, HOUR, "unknown"), old = group(oldWords, 2, 8 * DAY, "unknown");
  const mid = group("Do the badge workshops run during half term?", 3, 2 * DAY, "unsure");
  const request = (words: string, age: number, fields: Row = {}) => add(words, age + HOUR, { status: "handed", mode: "reply", handed_at: now - age, ...fields });
  const claimed = request("I lost my sketchbook at the docks. Has anyone handed it in?", 6 * HOUR, { claimed_by: "kai", card_lines: '["-# kai is on it."]' });
  const lost = request("Is there a spare lantern at the west gate?", 4 * HOUR);
  const voice = request("The voice guide keeps cutting out. Is there a transcript?", HOUR, { mode: "agent", user_id: "", user_name: "", channel_id: "", message_id: "" });
  request("Who can unlock the supply cupboard?", 3 * DAY, { card_done: 1, card_lines: '["-# Done by kai."]' });
  request("Can I collect my ticket at the door?", 2 * DAY, { status: "answered", card_done: 1, staff_answer: "Yes. Ask for kai at the welcome desk." });
  add("Has the moonlight walk been cancelled?", 2 * DAY, { status: "dismissed", mode: "", card_done: 1 });
  add("Where did the old badge list go?", DAY, { status: "removed", mode: "reply" });
  add("Can I see next week's timetable?", DAY, { status: "limited", mode: "reply" });
  const hidden = add(privateWords, HOUR, { message_id: "", mode: "private", answer: "Yes. Open the receipt and use Change email." });
  const spoiler = add("Does the ||hidden lighthouse|| open on the last night?", 0.6 * HOUR, { mode: "general", answer: "Yes, after the final walk." });
  const long = add("Can I bring this sketchbook? " + "It has tracing paper between each drawing and a foldout map inside the back cover. ".repeat(14), 0.5 * HOUR,
    { mode: "general", answer: "Yes. Keep it in a waterproof bag on the walk." });
  const markup = add(`Did <@${KAI.id}> mean <#${FAQ}> at <t:1795010400:t>?`, 0.4 * HOUR, { mode: "general", answer: `Yes, meet <@${KAI.id}> there.` });
  add(`Is this the role ID I should pick?\t\u202a${IDS.roleA}\u202c`, DAY / 3, { mode: "general", answer: "Choose the Welcome hosts role." });
  const distress = add(distressWords, 0.3 * HOUR, { mode: "general", answer: "I'm here with you. Is someone you trust nearby who can stay with you?" });
  const ids = writeRows(rig, guild, { questions: qs }).questions;
  const privateRequest = await liveQuestion(rig, "request", { guild, user: people[4]!, privateText: "Could a host help me move my booking?" });
  const live = await liveQuestion(rig, "request", { guild });
  setSettings(rig, { helpChannels: [HELP, FAQ], syncChannels: [RULES], topic: "Lantern Club walks and open studios" }, guild);

  const days = Array.from({ length: 30 }, (_, i) => emptyDay(isoDay(midnight - (29 - i) * DAY)));
  const byDay = new Map(days.map(day => [day.day, day]));
  for (const q of qs) {
    const d = byDay.get(isoDay(Number(q.asked_at)))!;
    d.asked++;
    if (q.status === "quoted") d.quoted++;
    else if ((!q.status || q.status === "answered") && !q.staff_answer) d.written++;
    else if (q.status === "unknown" || q.status === "unsure") d[q.status]++;
    if (q.handed_at) byDay.get(isoDay(Number(q.handed_at)))!.handed++;
    if (q.rating === 1) d.helpful++;
    if (q.rating === -1) d.unhelpful++;
  }
  // Replace the days the two live requests touched with the whole month's counts.
  rig.execIn(guild, "delete from helpdesk_days where guild_id = ?", guild);
  for (const { row } of [privateRequest, live]) {
    const date = byDay.get(isoDay(row.asked_at))!;
    date.asked++; date.unknown++; date.handed++;
  }
  writeRows(rig, guild, { days });
  const id = (i: number) => ids[i]!;
  return {
    waiting: [id(claimed), id(lost), id(voice), privateRequest.row.id, live.row.id], claimed: id(claimed), privately: privateRequest.row.id, voice: id(voice), live,
    unanswered: { fresh: fresh.map(id), old: old.map(id), mid: mid.map(id) }, distress: id(distress), hidden: id(hidden),
    spoiler: id(spoiler), long: id(long), markup: id(markup), noteIds, days, total: qs.length + 2, now,
  };
}
