// Trivia's recorded page (tests/page-replay.ts): the dashboard tests' own server (tests/templates-trivia-page-seed.ts,
// `seed`): a few weeks of points over 44 players, a round playing now and four that ended this week, a month of the
// question of the day with today's open, 42 of the server's own questions, reported and benched ones of each kind, and
// a week of AI use. Ada, the owner, looks.
// The test server names no channels and calls everyone "user <id>", so this seed gives it the channels and members a
// real one has (fetchMember, for Give or take points' done words).
import { RecordingDiscordHost } from "../../src/app/preview.ts";
import type { ReplaySeed } from "../page-replay.ts";
import type { TemplateRig } from "../template-harness.ts";
import { ADA, BO, CHANNELS, CY, PLAYERS, seed as seedServer } from "../templates-trivia-page-seed.ts";

const NAMES: Record<string, string> = {
  [CHANNELS.general]: "general", [CHANNELS.night]: "trivia-night", [CHANNELS.movies]: "movies", [CHANNELS.staff]: "staff-room",
  [CHANNELS.offTopic]: "off-topic", [CHANNELS.old]: "game-room", [CHANNELS.daily]: "question-of-the-day",
};
const PEOPLE: Record<string, string> = Object.fromEntries([[ADA.id, ADA.name], [BO.id, BO.name], [CY.id, CY.name], ...PLAYERS]);

let patched = false;
/** The test server as this seed has it: its members' names. */
function serverOf() {
  if (patched) return;
  patched = true;
  const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const fetchMember = host.fetchMember!;
  host.fetchMember = async function (this: unknown, ...args: unknown[]) {
    const member = (await fetchMember.apply(this, args)) as Record<string, unknown> | null;
    const name = PEOPLE[String(args[1])];
    return member && name ? { ...member, name } : member;
  };
}

const seed: ReplaySeed = {
  module: "trivia",
  names: { users: PEOPLE, channels: NAMES },
  async seed(rig: TemplateRig) {
    serverOf();
    const { own } = await seedServer(rig);
    const mika = PLAYERS[0]![0];
    return {
      extra: [
        { name: "trivia_board", args: { view: "board", when: "week", page: 1, limit: 10, q: "mi" } },
        { name: "trivia_questions", args: { view: "own", show: "all", page: 1, limit: 10, q: "server" } },
      ],
      // Done words worth a picture, one of each kind of press (they run after every read, in this order).
      press: [
        { method: "trivia_notify", args: { on: false } },
        { method: "trivia_points", args: { member: mika, what: "give", amount: 250 } },
        { method: "trivia_question", args: { what: "add", question: "Which channel hosts the Friday quiz?", answer: "trivia-night", trivia_wrong: ["general", "movies", "off-topic"], category: "Server history" } },
        { method: "trivia_question", args: { what: "edit", question_id: 2, question: "Which month is the server's birthday party?", answer: "March", trivia_wrong: ["May", "July", "October"], trivia_also: [], category: "Server history" } },
        { method: "trivia_question", args: { what: "import", text: "Who hosts movie night?|Jun Park|Mika|Noor|Theo|Server history\nWhat is our server's mascot's favourite food?|Fish|Carrots|Pizza|Cake|Server history" } },
        { method: "trivia_question", args: { what: "keep", key: "b:sci07" } },
        { method: "trivia_question", args: { what: "drop", key: `q:${own[0]}` } },
        { method: "trivia_settings", args: { dailySource: "topic", dailyTopic: "Minecraft" } },
        { method: "trivia_settings", args: { answerMode: "buttons", questions: 10 } },
        { method: "trivia_points", args: { everyone: true } },
      ],
    };
  },
};
export default seed;
