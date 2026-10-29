// What modules tell each other, in one place: the bus's events (`core.emit(name, data)`, `on: { name: handler }`),
// what a listener may answer, and what a module lets others read (`core.module(id)`, its `api`). No module imports
// another's files: they meet here. A module that emits or exposes something new adds its lines here (and only here),
// and in docs/templates/seams.md, which this file follows. Names are "<owner>:<what>": something that happened in the
// past tense (`tickets:opened`), a request to the owner as a verb (`tickets:open`), a question the owner asks the
// others (`roster:profile`). Every event's data names its `guild`.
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
  /** Over the answers on both cards. */
  heading?: string;
  /** Shown like a form's answers (5 at most). None: the ticket waits on the member, not the staff. */
  answers?: Array<{ label: string; value: string }>;
  /** Under the answers on both cards (3 at most); `rows`: one row of the emitter's own buttons. */
  lines?: string[]; rows?: Row[];
  /** Where its thread goes when no panel offers the type. */
  channel?: string;
  /** false: the emitter answers the event itself. */
  answer: boolean;
}

/** A member's Roblox account as the roblox module knows it (roblox.md 8.5). `rank` 0: not in the server's group. */
export interface RobloxAccount {
  id: number; name: string; displayName: string; via: string; inGroup: boolean; rank: number; rankName: string; checkedAt: number;
}

/** The bus's events and their data (seams.md, section 3). */
export interface Events {
  // core (core.raid): raid mode started or ended in a server. `by` is a module's id or a person's.
  "raid:started": { guild: string; since: number; until: number; by: string; reason: string };
  "raid:ended": { guild: string; since: number; endedAt: number; by: string; /** It ended by itself, after quiet. */ quiet: boolean };

  // moderation (moderation.md 5.2)
  "moderation:case": { guild: string; user: string; case: number; rule: string; kind: string };

  // verification (verification.md 12). `newHere`: false for members from before setup and people coming back.
  "verification:verified": { guild: string; user: Person; via: string; newHere: boolean };
  /** Let someone in as verification would (an accepted application whose position gives the Verified role). */
  "verification:grant": { guild: string; user: string; by: string };

  // welcome (welcome.md, seams): after a welcome card or a group card, never a wave card.
  "welcome:welcomed": { guild: string; channel: string; people: Array<{ id: string; name: string }> };

  // leveling: when chat takes someone to a higher level (staff XP changes emit nothing). `from`: the level before.
  "leveling:level-up": { guild: string; user: string; name: string; level: number; from: number };

  // economy (economy.md 8): other modules pay and charge here. `from` is the asking module's id.
  "economy:reward": { guild: string; user: string; name: string; amount: number; from: string; note?: string };
  "economy:charge": { guild: string; user: string; name: string; amount: number; from: string; note?: string };

  // tickets (tickets.md 5.9): four in, three out. `side`: counted as that side writing now ("member": it waits on staff).
  "tickets:open": TicketOpen;
  "tickets:update": { guild: string; number: number; heading?: string; lines?: string[]; rows?: Row[]; side?: "staff" | "member" };
  "tickets:close": { guild: string; number: number; by: string; reason: string; outcome: string };
  "tickets:ping": { guild: string; number: number; text: string };
  "tickets:opened": { guild: string; ticket: TicketInfo };
  "tickets:closed": { guild: string; ticket: TicketInfo; by: string; reason: string };
  "tickets:rated": { guild: string; ticket: TicketInfo; stars: number; comment: string };

  // applications (applications.md 8)
  "applications:sent": { guild: string; number: number; user: string; name: string; position: { id: string; name: string } };
  "applications:decided": {
    guild: string; number: number; user: string; name: string; position: { id: string; name: string };
    outcome: "accepted" | "denied"; by: string; gaveRoles: string[]; tookRoles: string[];
  };
  "applications:reopened": { guild: string; number: number; user: string; name: string; position: { id: string; name: string }; by: string; was: "accepted" | "denied" };

  // games (games.md 8.9, 8.10)
  "trivia:points": { guild: string; user: string; name: string; points: number; reason: "round" | "daily"; players: number; rank: number };
  /** Something said in a voice call while a typed round runs in its channel. */
  "trivia:guess": { guild: string; channel: string; user: string; name: string; text: string; at: number; via: "voice" };

  // collecting (collecting.md 8)
  "collecting:found": { guild: string; user: string; name: string; item: string; rarity: string; how: string; first: boolean };
  "collecting:completed": { guild: string; user: string; name: string; set: string };
  "collecting:won": { guild: string; user: string; name: string; wild: string };
  /** Give someone an item (no `item`: one rolled as a pull). */
  "collecting:give": { guild: string; user: string; name: string; item?: string; count?: number; from: string };

  // events (events.md 8.7). `event`: its number; `going`: user ids.
  "events:going": { guild: string; event: number; title: string; user: string; name: string };
  "events:started": { guild: string; event: number; title: string; going: string[] };

  // character (ai-character.md 12): notes another module (voice) saves and forgets about the person who asked.
  "character:remember": { guild: string; user: string; name: string; text: string; from: string };
  "character:forget": { guild: string; user: string; contains?: string; from: string };

  // roblox (roblox.md 8.5). `account.id` and `group.id` are Roblox's (numbers). `user` null: someone not in Discord.
  "roblox:linked": { guild: string; user: Person; account: { id: number; name: string; displayName: string }; /** Never linked here before. */ first: boolean };
  "roblox:rank-changed": {
    guild: string; user: string | null; account: { id: number; name: string }; group: { id: number; name: string };
    from: { rank: number; name: string }; to: { rank: number; name: string };
    /** A staff member's id, `applications:<n>`, a module's id, or "" when a check saw it on Roblox. */
    by: string; reason: string;
  };
  /** Set someone's group rank (the bot's `custom`): `rank` a number or a rank's name; `from` the asking module's id. */
  "roblox:set-rank": { guild: string; user: string; rank: number | string; by: string; reason: string; from: string };
  /** Check someone's Roblox roles now. */
  "roblox:sync": { guild: string; user: string };

  // rp-community (rp-community.md 8)
  "roster:changed": { guild: string; user: string; dept: string; kind: string };
  "roster:left": { guild: string; user: string; at: number };
  /** Drawing a member's card: each listener adds a line. */
  "roster:profile": { guild: string; user: string; viewer: string };
  /** `dept` null: every department. */
  "roster:suspend": { guild: string; user: string; dept: string | null; until: number | null; case: number };
  "roster:restore": { guild: string; user: string; case: number };
  /** Forget this member in every RP module (a Delete records button). */
  "roster:forget": { guild: string; user: string; by: string };
  "shifts:may-clock-in": { guild: string; user: string; dept: string };
  "shifts:ended": { guild: string; user: string; name: string; dept: string; ms: number; endedBy: string };
  "discipline:suspended": { guild: string; user: string; dept: string | null };
  "sessions:started": { guild: string; n: number; host: string };
  "sessions:ended": { guild: string; n: number };
  "erlc:status": { guild: string };
}

/** What a listener may answer, for the events that ask (`emit` gives the answers back, in compose order). */
export interface Answers {
  /** Whether it let them in. */
  "verification:grant": boolean;
  "economy:reward": { balance: number };
  /** Refused, with the sentence to show, when they're short or frozen. */
  "economy:charge": { ok: true; balance: number } | { ok: false; text: string };
  "tickets:open": { opened: { number: number; channel: string } } | { refused: string };
  /** Whether it counted the guess. */
  "trivia:guess": boolean;
  "collecting:give": { given: Array<{ item: string; first: boolean }> } | { refused: string };
  "character:remember": { saved: true } | { saved: false; why: string };
  /** How many notes it forgot. */
  "character:forget": number;
  "roblox:set-rank": { ok: true; from: { rank: number; name: string }; to: { rank: number; name: string } } | { ok: false; text: string };
  /** What the check changed, in words. */
  "roblox:sync": { text: string };
  /** A line for the member's service record, or null. */
  "roster:profile": string | null;
  "roster:suspend": { taken: boolean; text: string };
  "roster:restore": { given: boolean; text: string };
  /** A refusal sentence while suspended, or null. */
  "shifts:may-clock-in": string | null;
  "erlc:status": { players: number; queue: number; code: string } | null;
}

/** What a module lets others read (`core.module(id)`): its `api(ctx, core)` returns this. Reads only: writes are events. */
export interface Apis {
  moderation: {
    /** Which joins and leaves its server log shows: "off" with no log channel. */
    joinLog(guild: string): Promise<"all" | "new" | "off">;
  };
  verification: {
    /** The role that opens the server, or null before setup. */
    verifiedRole(guild: string): Promise<string | null>;
  };
  welcome: {
    /** The rules list, in order (empty when none are written). */
    rules(guild: string): Promise<string[]>;
  };
  leveling: {
    /** Their level and XP here, or null when they have none. */
    levelOf(guild: string, user: string): Promise<{ level: number; xp: number } | null>;
    /** The roles levels give (so other modules don't hand them out). */
    rewardRoles(guild: string): Promise<string[]>;
  };
  economy: {
    /** Their coins here (0 when none). */
    balanceOf(guild: string, user: string): Promise<number>;
  };
  tickets: {
    isTicketStaff(guild: string, user: string, type?: string): Promise<boolean>;
    ticketIn(guild: string, channel: string): Promise<TicketInfo | null>;
    getTicket(guild: string, number: number): Promise<TicketInfo | null>;
    faqText(guild: string): Promise<string>;
  };
  store: {
    /** Products, prices, stock, payment methods and terms, 6,000 characters at most. */
    catalogText(guild: string): Promise<string>;
  };
  trivia: {
    /** The round's question in that channel now, or null. */
    currentQuestion(guild: string, channel: string): Promise<{ number: number; of: number; text: string; choices: string[] | null; endsAt: number } | null>;
    roundScores(guild: string, channel: string): Promise<Array<{ name: string; points: number }>>;
  };
  helpdesk: {
    notesFor(guild: string, text: string, maxChars: number): Promise<string>;
    handoffFor(guild: string, user: string): Promise<{ question: string; answer: string; link: string } | null>;
    noteCount(guild: string): Promise<number>;
  };
  roblox: {
    /** Their linked account as this server knows it, or null (not linked). `live`: read camel's link and their groups now. */
    account(guild: string, user: string, options?: { live?: boolean }): Promise<RobloxAccount | null>;
    /** Roblox usernames of those of `users` linked here (one query): `{ [user]: name }`. */
    namesOf(guild: string, users: readonly string[]): Promise<Record<string, string>>;
    /** Whether their account passes this server's requirements (verification's gate). It refreshes roblox's row, nothing in Discord. */
    check(guild: string, user: string): Promise<{ ok: true; account: RobloxAccount } | { ok: false; why: "unlinked" | "young" | "group" | "banned" | "shared" | "busy"; text: string; staffText: string }>;
    /** The member linked to that Roblox account here, or null. */
    discordOf(guild: string, robloxId: number): Promise<string | null>;
    /** Every role it keeps in sync (binds and the Role for linked members), so others don't hand them out. */
    boundRoles(guild: string): Promise<string[]>;
    group(guild: string): Promise<{ id: number; name: string; url: string } | null>;
    /** True when Rank from accepted applications is on and a ranking key is saved. */
    ranksFromDiscord(guild: string): Promise<boolean>;
  };
  roster: {
    /** Every department's rank roles, with the department's name (roblox refuses them as binds). */
    rankRoles(guild: string): Promise<Array<{ role: string; dept: string }>>;
    /** Their callsign in their first department, or null (roblox's {callsign}). */
    callsignOf(guild: string, user: string): Promise<string | null>;
  };
  character: {
    /** Who the character is (ai-character.md 12). Voice reads the persona file at load; nothing reads this in v1. */
    persona: { name: string; names: readonly string[]; oneLine: string; spoken: string; language?: string };
    notesAbout(guild: string, user: string): Promise<string[]>;
    serverNotes(guild: string): Promise<string>;
    /** False when the server or the person turned memory off. */
    memoryOn(guild: string, user: string): Promise<boolean>;
  };
}

export type EventName = keyof Events;
/** What a listener of `K` answers: nothing, for most events. */
export type AnswerOf<K extends EventName> = K extends keyof Answers ? Answers[K] : never;
/** A module's `api`, by its id: one of Apis's, or anything for a module that has no entry there (the bot's own). */
export type ApiOf<I extends string> = I extends keyof Apis ? Apis[I] : object;
