// What camel-builder changes in code, besides who the character is (persona.ts) and the defaults every server starts
// with (settings.ts). Each is one line to flip. README.md says which one to change for what people ask.

/** It answers a message with one of its names anywhere in it, not only first. Off for a name that is a common word ("Sam"). */
export const NAME_ANYWHERE: boolean = true;
/** It answers the person it just answered when they keep talking to it, without its name. */
export const FOLLOW_UPS: boolean = true;
/** People can chat with it in DMs: the Chat in DMs button on its cards, and every DM to its own app. */
export const DM_CHAT: boolean = true;
/** It makes pictures when asked (the `images` built-in). Staff can also turn them off per server. */
export const PICTURES: boolean = true;
/** It searches the web for current things it doesn't know (the `web` built-in). */
export const WEB: boolean = true;
/** It answers other camel bots that talk to it (one bot per character, chatting together). Camel stops chains at 3. */
export const HEAR_BOTS: boolean = false;
/** Once a server picks chat channels, it hears nothing elsewhere there: no answers, names or join-ins (DMs still work). */
export const ONLY_CHAT_CHANNELS: boolean = false;
/** With welcome in the bot: it adds one line in its voice under each welcome card (welcome:welcomed). */
export const WELCOMES: boolean = false;

/** Founder decision #4: joining in unasked starts at "rarely" (at most 6 a day per server). Staff change it in /settings. */
export const JOIN_IN_DEFAULT = "rarely";
/** Joining in, by setting: the gap between join-ins in a channel, the most a day per server, the `join` threshold. */
export const JOIN_IN = {
  rarely: { gapMinutes: 60, perDay: 6, join: 0.75 },
  sometimes: { gapMinutes: 20, perDay: 20, join: 0.6 },
  /** A join-in nobody answered within this long doubles the gap, up to the most. */
  answeredMinutes: 10, maxGapMinutes: 480,
  /** Only where someone talked to it this recently. */
  addressedHours: 24,
  /** A lively conversation: this many messages from this many people in these minutes, and a message this long. */
  lively: { messages: 4, people: 2, minutes: 10, length: 15 },
  /** One roll in this many goes on to the AI check. */
  oneIn: 3,
  sensitiveBelow: 0.3,
  /** A join-in that comes later than this after the message, or after more newer lines, is dropped. */
  lateSeconds: 45, lateLines: 3,
} as const;
/** Starting a conversation in the first chat channel: how often it checks, quiet hours first, local daytime, who's around. */
export const STARTER = { everyHours: 3, quietHours: 6, dayFrom: 10, dayTo: 21, recentMinutes: 60, online: 5 } as const;

/** Replies a person gets: an hour, and a day (per server, and in DMs). */
export const PER_PERSON = { hour: 60, day: 200 } as const;
/** Pictures asked for a day: per person, per server. */
export const PICTURE_CAPS = { person: 5, server: 40 } as const;
/** The founder's reply cap: what Replies a day starts at in every server. */
export const DAILY_REPLIES = 800;

/** Each conversation's context, in tokens, once the platform takes it (README.md, "Platform gaps"). */
export const CONTEXT_TOKENS = 30_000;
/** A conversation starts fresh after this many days (notes stay). */
export const FRESH_DAYS = 30;
/** Until the platform takes CONTEXT_TOKENS: a conversation also starts fresh after this many turns. */
export const FRESH_START_TURNS = 300;
/** A turn's limits: a chat answer, a search or one picture. */
export const TURN_LIMITS = { maxSeconds: 90, maxUsd: 0.1 } as const;
/** Notes a person has in one place, and each note's length. 25 is what the memories card shows. */
export const NOTE_LIMITS = { perPerson: 25, characters: 120 } as const;

/** The decisions' thresholds (ctx.decide): when it answers its name or a follow-up, and the safety, picture and hush checks. */
export const DECIDE = { name: 0.4, followUp: 0.7, crisis: 0.6, picture: 0.7, hush: 0.8 } as const;

/**
 * When ctx.decide can't answer (the AI allowance is used up, which bills it too, or it fails), a message with one of
 * these is taken as a possible crisis: it gets the helpline, and an answer when one can be sent. Lowercase; add a
 * language's phrases here.
 */
export const CRISIS_WORDS: readonly string[] = [
  "kill myself", "killing myself", "end my life", "end it all", "want to die", "wanna die", "suicide", "suicidal",
  "don't want to be here anymore", "dont want to be here anymore", "don't want to be alive", "dont want to be alive",
  "better off without me", "goodbye forever", "hurt myself", "self harm", "self-harm", "no reason to live",
  "quiero morir", "matarme", "suicidarme", "suicidio", "acabar con mi vida", "no quiero vivir", "mejor sin mí",
  "quero morrer", "me matar", "suicídio", "acabar com a minha vida", "não quero mais viver", "nao quero mais viver",
  "je veux mourir", "me suicider", "me tuer", "en finir", "mettre fin à mes jours", "je ne veux plus vivre",
  "ich will sterben", "mich umbringen", "selbstmord", "suizid", "nicht mehr leben",
];

/**
 * Other modules' tools for the character, and a line each about using them. With the help desk: ["search_notes",
 * "ask_staff"] and "For questions about {server}, call search_notes first and answer only from what it returns. If
 * it finds nothing, say you don't know."
 */
export const EXTRA_TOOLS: readonly string[] = [];
export const EXTRA_INSTRUCTIONS: readonly string[] = [];

/**
 * Founder decision #11. A character from a game, show or anime only when the owner asks for it by name. Then set this to
 * where it is from ("Pokémon"): it calls itself fan-made and draws itself and that world only as emoji art, never as
 * pictures. Never make the character a real private person, and never a picture of one.
 */
export const FAN_MADE: string = "";

/** What staff may pick under Content. Adult content is out entirely (founder): Teen is the most there is. */
export const CONTENT_LEVELS = {
  kids: "Kid-friendly. No swearing, romance or scary stories.",
  teen: "Teen. Mild swearing, spooky stories, romance only in stories. Never anything sexual.",
} as const;

/** The memories card's last line (founder): people know what the owner can read. */
export const MEMORIES_OWNER_LINE = "The bot's owner can see what the bot keeps.";
