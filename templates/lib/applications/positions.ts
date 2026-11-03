// Positions: the ones every server gets (DEFAULT_POSITIONS), the presets staff start new ones from (PRESETS), and the
// rule between code and Discord. What a position says (name, emoji, description, what staff look for, questions) comes
// from this file until a server edits it in `apply positions`; then that server keeps its own copy (`custom`), and
// `based_on` remembers which version of the code it copied, so the builder can say when the code changed since. What a
// position does in a server (open, roles, who can apply, reviewers) is always the server's (store.ts).

/** Long answer, short answer (200 characters), pick one, pick several, yes or no, picture or file. */
export type Kind = "long" | "short" | "one" | "many" | "yesno" | "file";

export interface Question {
  /** Stable within the position: answers are stored by it. */
  id: string;
  kind: Kind;
  text: string;
  /** A hint under the question. */
  help?: string;
  /** For "one" and "many": 2 to 25. */
  choices?: string[];
  /** What a good answer says: only reviewers and the AI notes see it. */
  good?: string;
  optional?: boolean;
}

/** What a position says. */
export interface Content { name: string; emoji: string; description: string; criteria: string; questions: Question[] }

/** A position in code: what it says, and how it starts in a server that hasn't changed it. */
export interface CodePosition extends Content {
  /** Never change a shipped position's id: servers' settings for it are stored by it. */
  id: string;
  open?: boolean;
  /** Minimum account age, in days (0: any). */
  minAccountDays?: number;
  /** Minimum time in the server, in days (0: any). */
  minMemberDays?: number;
}

export const KIND_NAMES: Readonly<Record<Kind, string>> = {
  long: "Long answer", short: "Short answer", one: "Pick one", many: "Pick several", yesno: "Yes or no", file: "Picture or file",
};

const HOURS = ["Less than 3", "3 to 7", "7 to 15", "More than 15"];
const SIZES = ["Under 100", "100 to 1,000", "1,000 to 10,000", "Over 10,000"];
const ZONE: Question = { id: "q5", kind: "short", text: "What's your time zone?", help: "For example UTC+2, or New York time." };

/** What `apply positions` offers in New position from… (the form's empty name takes the preset's). */
export const PRESETS: Readonly<Record<string, Content & { minAccountDays: number }>> = {
  staff: {
    name: "Staff", emoji: "🛡️", description: "Help run the server and keep it friendly.", minAccountDays: 7,
    criteria: "Calm and fair with people. Active most weeks. Knows the rules and warns before punishing. Explains things kindly. Honest about their experience.",
    questions: [
      { id: "q1", kind: "long", text: "Why do you want to join the staff team?", help: "A few sentences in your own words." },
      { id: "q2", kind: "long", text: "Have you been staff anywhere before? Tell us about it.", help: "No experience is fine. Say what you'd bring instead." },
      { id: "q3", kind: "one", text: "How many hours a week could you help?", choices: HOURS },
      { ...ZONE, id: "q4" },
      { id: "q5", kind: "long", text: "Someone keeps posting insults after being asked to stop. What do you do?", good: "Stays calm, warns first, uses a timeout if it goes on, tells the other staff." },
      { id: "q6", kind: "long", text: "Two members are arguing in chat and others are joining in. What do you do?", good: "Moves it to DMs or a ticket, stays neutral, doesn't punish both by reflex." },
      { id: "q7", kind: "yesno", text: "Have you read the server rules?" },
      { id: "q8", kind: "long", text: "Anything else you'd like us to know?", optional: true },
    ],
  },
  helper: {
    name: "Helper", emoji: "🙋", description: "Help new members find their way.", minAccountDays: 7,
    criteria: "Friendly and patient with new people. Knows the server well. Says so when unsure and asks the staff. Active most weeks.",
    questions: [
      { id: "q1", kind: "long", text: "Why do you want to be a helper?" },
      { id: "q2", kind: "long", text: "A new member says they're lost and don't know where to start. What do you tell them?" },
      { id: "q3", kind: "long", text: "Tell us about a question you'd be unsure how to answer. What would you do?" },
      { id: "q4", kind: "one", text: "How many hours a week could you help?", choices: HOURS },
      ZONE,
      { id: "q6", kind: "many", text: "Which languages do you speak?", choices: ["English", "Spanish", "Portuguese", "French", "German", "Other"] },
    ],
  },
  host: {
    name: "Event host", emoji: "🎉", description: "Plan and run events for the server.", minAccountDays: 7,
    criteria: "Creative, well-planned event ideas. Reliable about times. Keeps events friendly and fair.",
    questions: [
      { id: "q1", kind: "long", text: "What kinds of events would you run?" },
      { id: "q2", kind: "long", text: "Tell us one event idea in detail. How would it work?" },
      { id: "q3", kind: "long", text: "Have you hosted events before? Tell us about them.", help: "No experience is fine." },
      { id: "q4", kind: "many", text: "Which days are you usually free?", choices: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] },
      { id: "q5", kind: "file", text: "A recording or picture of an event you ran", optional: true },
    ],
  },
  partner: {
    name: "Partnership", emoji: "🤝", description: "Partner your server with ours.", minAccountDays: 7,
    criteria: "An active, friendly server that fits ours. A clear reason to partner. Follows Discord's rules.",
    questions: [
      { id: "q1", kind: "short", text: "What's your server called?" },
      { id: "q2", kind: "short", text: "Your server's invite link" },
      { id: "q3", kind: "one", text: "How many members does it have?", choices: SIZES },
      { id: "q4", kind: "long", text: "What is your server about?" },
      { id: "q5", kind: "long", text: "Why do you want to partner with us?" },
      { id: "q6", kind: "long", text: "Your ad text, if you'd like us to post it", optional: true },
    ],
  },
  department: {
    name: "Roleplay department", emoji: "🚓", description: "Join one of the server's departments.", minAccountDays: 7,
    criteria: "Serious about roleplay. Stays in character and follows the department's rules. Available for sessions. Works well with others.",
    questions: [
      { id: "q1", kind: "short", text: "What's your in-game or character name?" },
      { id: "q2", kind: "long", text: "How old is your character, or how much roleplay experience do you have?" },
      { id: "q3", kind: "long", text: "Why do you want to join this department?" },
      { id: "q4", kind: "long", text: "You're called to a scene that is getting out of hand. What do you do?", good: "Stays in character, follows the department's rules, calls for backup." },
      { id: "q5", kind: "many", text: "When are you usually available?", choices: ["Weekday mornings", "Weekday afternoons", "Weekday evenings", "Weekends"] },
      { id: "q6", kind: "yesno", text: "Have you read the department handbook?" },
    ],
  },
  creator: {
    name: "Content creator", emoji: "🎥", description: "Make content with the server.", minAccountDays: 7,
    criteria: "Makes content regularly. Their content fits the server and its rules. Would share the server with their audience.",
    questions: [
      { id: "q1", kind: "short", text: "A link to your channel" },
      { id: "q2", kind: "one", text: "Which platform do you make content on?", choices: ["YouTube", "Twitch", "TikTok", "Kick", "Other"] },
      { id: "q3", kind: "one", text: "How many followers do you have?", choices: SIZES },
      { id: "q4", kind: "long", text: "What kind of content do you make?" },
      { id: "q5", kind: "short", text: "A link to your best piece" },
    ],
  },
  blank: { name: "", emoji: "📝", description: "", criteria: "", questions: [], minAccountDays: 0 },
};

/** The New position from… select's options, in order. */
export const PRESET_NAMES: Readonly<Record<string, string>> = {
  blank: "Blank", staff: "Staff", helper: "Helper", host: "Event host", partner: "Partnership", department: "Roleplay department", creator: "Content creator",
};

/**
 * The positions every server has (out of the box: Staff, open). camel-builder adds a server-wide position here, with
 * its own id, emoji, description, criteria and questions; a server that edited one in Discord keeps its own copy.
 */
export const DEFAULT_POSITIONS: readonly CodePosition[] = [
  { ...PRESETS.staff!, id: "staff", open: true },
];

/** A position's words as one value: what `based_on` compares, to tell when the code changed since a server's copy. */
export function contentOf(position: Content): Content {
  return { name: position.name, emoji: position.emoji, description: position.description, criteria: position.criteria, questions: position.questions };
}

/** A 64-bit FNV-1a hash, as hex (plain code: no crypto needed). */
export function hash64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) hash = ((hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n) & 0xffffffffffffffffn;
  return hash.toString(16);
}

export const contentHash = (position: Content) => hash64(JSON.stringify(contentOf(position)));
