// What modules tell each other, in one place: the bus's events (`core.emit(name, data)`, `on: { name: handler }`),
// what a listener may answer, and what a module lets others read (`core.module(id)`, its `api`). No module imports
// another's files: they meet here. A module that emits or exposes something new adds its lines here (and only here).
// Names are "<module>:<what happened>"; every event's data names its `guild`.
import type { Row } from "camel-bots";

/** Someone, as events carry them. */
export interface Person { id: string; name: string; avatar?: string }

/** A ticket as tickets tells others about it (tickets.md 5.9). */
export interface TicketInfo {
  number: number; type: string; opener: string; channel: string; from: string | null; ref: string | null;
  status: string; claimedBy: string | null; outcome: string | null; rating: number | null;
}

/** `tickets:open`: another module opens a ticket for someone during its own event (tickets.md 5.9). */
export interface TicketOpen {
  guild: string; user: { id: string; name: string }; type: string;
  /** The emitting module's id, and its own key, echoed in every event about this ticket. */
  from: string; ref: string;
  heading: string; answers: Array<{ label: string; value: string }>; lines?: string[]; rows?: Row[];
  /** Where its thread goes when no panel offers the type. */
  channel?: string;
  /** false: the emitter answers the event itself. */
  answer: boolean;
}

/** The bus's events and their data. */
export interface Events {
  // core (core.raid): raid mode started or ended in a server. `by` is a module's id or a person's.
  "raid:started": { guild: string; since: number; until: number; by: string; reason: string };
  "raid:ended": { guild: string; since: number; endedAt: number; by: string; /** It ended by itself, after quiet. */ quiet: boolean };

  // leveling
  "leveling:level-up": { guild: string; user: string; name: string; level: number; from: number };

  // verification (verification.md 12). `newHere`: false for members from before setup and people coming back.
  "verification:verified": { guild: string; user: Person; via: string; newHere: boolean };
  /** Let someone in as verification would (an accepted application): answers whether it did. */
  "verification:grant": { guild: string; user: string; by: string };

  // tickets (tickets.md 5.9): four in, three out.
  "tickets:open": TicketOpen;
  "tickets:update": { guild: string; number: number; heading?: string; lines?: string[]; rows?: Row[] };
  "tickets:close": { guild: string; number: number; by: string; reason: string; outcome: string };
  "tickets:ping": { guild: string; number: number; text: string };
  "tickets:opened": { guild: string; ticket: TicketInfo };
  "tickets:closed": { guild: string; ticket: TicketInfo; by: string; reason: string };
  "tickets:rated": { guild: string; ticket: TicketInfo; stars: number; comment: string };

  // applications (applications.md 8)
  "applications:sent": { guild: string; number: number; user: string; position: { id: string; name: string } };
  "applications:decided": {
    guild: string; number: number; user: string; position: { id: string; name: string };
    outcome: "accepted" | "denied"; by: string; gaveRoles: string[]; tookRoles: string[];
  };
  "applications:reopened": { guild: string; number: number; user: string; position: { id: string; name: string }; by: string; was: "accepted" | "denied" };

  // moderation (moderation.md 5.2)
  "moderation:case": { guild: string; user: string; case: number; rule: string; kind: string };

  // games (games.md 8.10)
  "trivia:points": { guild: string; user: string; name: string; points: number; reason: "round" | "daily"; players: number; rank: number };

  // collecting (collecting.md 8)
  "collecting:found": { guild: string; user: string; name: string; item: string; rarity: string; how: string; first: boolean };
  "collecting:completed": { guild: string; user: string; name: string; set: string };
  "collecting:won": { guild: string; user: string; name: string; wild: string };

  // rp-community (rp-community.md 8). Its implementer fills in each one's data.
  "roster:profile": { guild: string; user: string };
  "roster:apply": { guild: string; user: string; action: string; by: string };
  "shifts:may-clock-in": { guild: string; user: string };
  "discipline:issue": { guild: string; user: string; by: string; reason: string };
}

/** What a listener may answer, for the events that ask (`emit` gives the answers back, in compose order). */
export interface Answers {
  "verification:grant": boolean;
  "tickets:open": { opened: { number: number; channel: string } } | { refused: string };
  /** A line for the member's service record, or null. */
  "roster:profile": string | null;
  "roster:apply": { ok: boolean; text: string };
  /** A refusal sentence while suspended, or null. */
  "shifts:may-clock-in": string | null;
  /** The case number. */
  "discipline:issue": number;
}

/** What a module lets others read (`core.module(id)`): its `api(ctx, core)` returns this. Reads only: writes are events. */
export interface Apis {
  leveling: {
    /** Their level and XP here, or null when they have none. */
    levelOf(guild: string, user: string): Promise<{ level: number; xp: number } | null>;
    /** The roles levels give (so other modules don't hand them out). */
    rewardRoles(guild: string): Promise<string[]>;
  };
  helpdesk: {
    notesFor(guild: string, text: string, maxChars: number): Promise<string>;
    handoffFor(guild: string, user: string): Promise<{ question: string; answer: string; link: string } | null>;
    noteCount(guild: string): Promise<number>;
  };
  tickets: {
    isTicketStaff(guild: string, user: string, type?: string): Promise<boolean>;
    ticketIn(guild: string, channel: string): Promise<TicketInfo | null>;
    getTicket(guild: string, number: number): Promise<TicketInfo | null>;
    faqText(guild: string): Promise<string>;
  };
  verification: {
    /** The role that opens the server, or null before setup. */
    verifiedRole(guild: string): Promise<string | null>;
  };
  character: {
    /** Who the character is, for the voice persona (ai-character.md 12). */
    persona: { name: string; names: readonly string[]; oneLine: string; spoken: string; language?: string };
    notesAbout(guild: string, user: string): Promise<string[]>;
    serverNotes(guild: string): Promise<string>;
  };
}

export type EventName = keyof Events;
/** What a listener of `K` answers: nothing, for most events. */
export type AnswerOf<K extends EventName> = K extends keyof Answers ? Answers[K] : never;
/** A module's `api`, by its id: one of Apis's, or anything for a module that has no entry there (the bot's own). */
export type ApiOf<I extends string> = I extends keyof Apis ? Apis[I] : object;
