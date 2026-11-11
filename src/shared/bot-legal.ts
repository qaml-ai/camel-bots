import { PRIVACY_URL } from "./legal.ts";

export const PUBLIC_TEXT_KINDS = ["terms", "privacy"] as const;
export type PublicTextKind = typeof PUBLIC_TEXT_KINDS[number];
export const PUBLIC_TEXT_MAX = 20_000;
/** How many line breaks an owner's text shows (the web page and its no-JavaScript copy): the rest are spaces. */
export const PUBLIC_TEXT_BREAKS = 500;
export function capPublicTextBreaks(text: string): string {
  let breaks = 0;
  return text.replace(/\n/g, () => (++breaks > PUBLIC_TEXT_BREAKS ? " " : "\n"));
}
// The day these ready-made words ship. Bump this whenever their wording changes.
export const LEGAL_TEXT_DATE = "2026-11-10T00:00:00.000Z";
export const legalTextUpdatedAt = (releasedAt: string) => new Date(Math.max(Date.parse(releasedAt), Date.parse(LEGAL_TEXT_DATE))).toISOString().slice(0, 10);
let graphemes: Intl.Segmenter | undefined;
const capGrapheme = (text: string) => Array.from(text).slice(0, 16).join("").replace(/\u200d$/u, "");

/** Plain text in both the app and its noscript copy. Count code points, as Postgres length() does. */
export function normalizePublicText(text: string): string {
  const normalized = text.replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff]/gu, "")
    .replace(/[\p{Cf}\p{DI}]/gu, char => /[\u200d\ufe0e\ufe0f]/u.test(char) ? char : "")
    // A symbol that draws nothing in most fonts (MUSICAL SYMBOL NULL NOTEHEAD): no blank list knows it.
    .replace(/\u{1D159}/gu, "")
    .replace(/(?<!\p{Extended_Pictographic}[\ufe0e\ufe0f]?\p{Emoji_Modifier}?)\u200d|\u200d(?!\p{Extended_Pictographic})/gu, "")
    .replace(/^[\t\p{Zs}\p{M}\u2800]+$/gmu, "")
    // A run of blanks inside a line (NBSP, U+3000, U+2800, other spaces, tabs, with marks such as variation selectors
    // between them) can't push the page's end away.
    .replace(/(?:[\t\p{Zs}\u2800]\p{M}*){9,}/gu, " ")
    .replace(/\n{3,}/g, "\n\n").trim()
    // NFC reorders combining classes; cap runs first so hostile input cannot make it quadratic.
    .replace(/(\p{M}{3})\p{M}+/gu, "$1").normalize("NFC")
    .replace(/(\p{M}{3})\p{M}+/gu, "$1");
  // A grapheme cannot wrap, even with overflow-wrap:anywhere. Keep emoji sequences, not unbounded chains.
  const segmenter = graphemes ??= new Intl.Segmenter("en", { granularity: "grapheme" });
  let cleaned = "", tail = "";
  for (const { segment } of segmenter.segment(normalized)) {
    // A cut can leave a virama or Prepend letter that joins the next piece. Keep the last cluster back.
    let joined = tail + capGrapheme(segment);
    // At most 32 code points; every changed pass removes at least one, so this loop is bounded.
    for (let remaining = 32; remaining > 0; remaining--) {
      const pieces = Array.from(segmenter.segment(joined), ({ segment }) => capGrapheme(segment));
      const next = pieces.join("");
      if (next === joined) {
        tail = pieces.pop() ?? "";
        cleaned += pieces.join("");
        break;
      }
      joined = next;
    }
  }
  return cleaned + tail;
}
export const publicTextChars = (text: string) => Array.from(text).length;

export interface LegalFacts {
  storage: "bot" | "server";
  sharedData: boolean;
  messages: "none" | "all" | "addressed";
  dms: boolean;
  history: boolean;
  members: boolean;
  presence: boolean;
  listen: boolean;
  recordVoice: boolean;
  ownApp: boolean;
  reactions: boolean;
  edits: boolean;
  voice: boolean;
}

/** Structural subset of BotManifest: importing the server's types would pull server modules into web typechecking. */
export interface LegalManifest {
  storage?: "bot" | "server";
  sharedMigrations?: readonly string[];
  messageEvents?: "all" | "addressed";
  dmChat?: boolean;
  commands?: ReadonlyArray<{ name: string; description: string; group?: string; dms?: boolean; userInstall?: boolean }>;
  history?: boolean; members?: boolean; presence?: boolean; listen?: boolean; recordVoice?: boolean;
  reactions?: boolean; edits?: boolean; voice?: boolean;
}

/** Only the released manifest and handlers belong here; a draft cannot change a public policy. */
export function legalFacts(manifest: LegalManifest | null, handlers: readonly string[] | null, ownApp: boolean, carriedDmChat = false, sharedPresence = false): LegalFacts {
  // Older releases with no saved handler list still receive messages (hearsMessages).
  const m = manifest ?? {}, messages = handlers === null || handlers.includes("message");
  return {
    storage: m.storage === "server" ? "server" : "bot",
    sharedData: (m.sharedMigrations?.length ?? 0) > 0,
    messages: messages ? m.messageEvents === "addressed" ? "addressed" : "all" : "none",
    dms: messages && (ownApp || (m.dmChat ?? carriedDmChat)),
    history: m.history === true, members: m.members === true, presence: m.presence === true && (ownApp || sharedPresence),
    listen: m.listen === true, recordVoice: m.listen === true && m.recordVoice === true,
    ownApp, reactions: m.reactions === true, edits: m.edits === true, voice: m.voice === true,
  };
}

/** W1 can pass t(): every sentence is a literal catalogue key, with named placeholders. */
export type LegalSay = (sentence: string, values?: Record<string, string>) => string;
const english: LegalSay = (sentence, values = {}) => sentence.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
export const publicTextTitle = (kind: PublicTextKind, say: LegalSay = english) => kind === "terms" ? say("Terms of Service") : say("Privacy Policy");

export function legalText(kind: PublicTextKind, name: string, facts: LegalFacts, say: LegalSay = english): string {
  const s = (sentence: string) => say(sentence, { name });
  const section = (heading: string, sentences: string[]) => `${heading}\n\n${sentences.join(" ")}`;
  if (kind === "terms") return [
    section(s("Using {name}"), [
      s("{name} is a Discord bot made with camelAI."),
      s("By using it you agree to these terms."),
      s("Follow Discord's rules and your server's rules, and don't use {name} to spam, scam or bully anyone."),
    ]),
    section(s("Your content"), [s("What you send to {name} stays yours."), s("The Privacy Policy says what {name} sees and keeps.")]),
    section(s("When things break"), [
      s("{name} can be slow, get things wrong or go offline."),
      s("It can change or stop at any time."),
      s("It comes as it is."),
      s("Don't rely on it for anything important."),
    ]),
    section(s("Changes"), [s("These terms can change."), s("The date at the top says when.")]),
    section(s("Contact"), [s("The person who made {name} runs it."), s("If something looks wrong, use Report this bot below."),
      s("Reports go to the camelBots team.")]),
  ].join("\n\n");

  return [
    section(s("What {name} sees"), [
      s("When you use its commands, {name} receives what you send with them."),
      ...(facts.messages === "all" ? [s("It can read messages in the channels it works in, and messages anywhere in the server that mention it, use its name or reply to it.")] : facts.messages === "addressed"
        ? [s("It gets messages that mention it, use its name or command word, or reply to it.")] : []),
      ...(facts.dms ? [s("It can receive DMs you send it.")] : []),
      ...(facts.history ? [s("It can read past messages in the channels it works in.")] : []),
      ...(facts.members ? [s("It can read the server's member list.")] : []),
      ...(facts.presence ? [s("It can see who's online and their status.")] : []),
      ...(facts.reactions ? [s("It can see reactions in the channels it works in.")] : []),
      ...(facts.edits ? [s("It can see when messages are edited or deleted there.")] : []),
      ...(facts.voice ? [s("It can see who joins and leaves voice channels.")] : []),
      ...(facts.listen ? [s("It can hear what people say in voice channels it joins.")] : []),
      s("It can see your Discord name and picture."),
    ]),
    section(s("What {name} keeps"), [
      s("Its code can save data such as scores, settings or things you ask it to remember."),
      facts.storage === "server" ? s("Each server's data is kept apart.") : s("All its servers share the same data."),
      ...(facts.storage === "server" && facts.sharedData ? [s("Some data, like a leaderboard, is shared by all its servers.")] : []),
      s("Saved data stays until {name} or its maker deletes it, or {name} itself is deleted."),
      s("Taking {name} out of a server does not delete that data."),
    ]),
    ...(facts.recordVoice ? [section(s("Voice recordings"), [
      s("{name} can record voice calls."), s("It says so in the call's chat first."),
      s("Recordings are deleted 30 days after they end."), s("Copies {name} saves or posts can last longer."),
    ])] : []),
    section(s("What its maker sees"), [
      // Only the first sentence names who "they" are, and each "They" follows a sentence about them.
      s("Its maker, and people they let edit it, can see what {name} saves."),
      s("For 30 days they can also see who used it and when."),
      s("They can keep copies of what they see."),
      facts.ownApp ? s("They also see the names of the servers {name} is in.")
        : s("They also see the server's name and your Discord name if you add {name} to a server."),
      s("They can also see the notes its code writes, called logs."), s("Logs are deleted after 7 days."),
      // Its maker holds the app's token: outside camelAI they can read whatever Discord lets the app read.
      ...(facts.ownApp ? [s("{name} runs on its maker's own Discord app, so its maker can also read past and new messages in every channel it can see, outside camelAI.")] : []),
    ]),
    section(s("AI"), [s("{name} may use AI to answer."), s("If it does, it sends what that answer needs to an AI company."),
      s("{name} can also send data to other websites and services its maker connects it to.")]),
    section(s("Who hosts it"), [s("camelAI hosts {name}."), s("camelAI's Privacy Policy covers how camelAI handles this data."), PRIVACY_URL]),
    section(s("Removing your data"), [
      s("To ask for your data to be removed, use Report this bot below, pick Something else, and say which server it's about."),
      s("Reports go to the camelBots team."),
    ]),
  ].join("\n\n");
}
