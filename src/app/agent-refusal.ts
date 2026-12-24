import type { BotEvent } from "../types.ts";

export const CRISIS_REPLY = "I'm glad you told me. You don't have to face this alone. If you or someone else is in immediate danger, call local emergency services now (911 in the US). In the US, call or text 988 for the Suicide & Crisis Lifeline. Elsewhere, visit https://findahelpline.com. Can you stay with someone you trust right now?";
export const FILTERED_REPLY = "I can't help with that one, but I'm happy to talk about something else.";

// Prefer a supportive fallback even when the risk is in quoted context.
const risk = [
  /\b(?:suicid\w*|self *(?:harm|injur|mutilat)\w*|kms|unalive myself)\b/,
  /\b(?:cut(?:ting)?|kill(?:ing)?|hurt(?:ing)?|harm(?:ing)?|burn(?:ing)?|hang(?:ing)?|shoot(?:ing)?|stab(?:bing)?|drown(?:ing)?|poison(?:ing)?) my *self\b/,
  /\b(?:cut(?:ting)?|slit(?:ting)?) (?:my )?(?:wrists?|arms?|throat)\b/,
  /\b(?:end|ending|take|taking) (?:my (?:own )?life|it all)\b/,
  /\b(?:dont|do not|no longer) (?:want to|wanna) (?:live|be alive|exist)\b/,
  /\b(?:(?:want to|wanna|going to|gonna|ready to) die|wish i (?:was|were) dead|overdos\w*)\b/,
];

export function crisisRisk(text: string): boolean {
  const words = text.normalize("NFKC").toLowerCase().replace(/['’\u200b-\u200d]/g, "").replace(/[^a-z0-9]+/g, " ");
  return risk.some(pattern => pattern.test(words));
}

// The v2 run record has the reply but no prompt. Check the prompt (including transcripts and
// recent context) and the original input in case the bot rewrote it.
export function turnCrisisRisk(prompt: string, event: BotEvent): boolean {
  if (crisisRisk(prompt)) return true;
  switch (event.kind) {
    case "message": return crisisRisk(event.message.content);
    case "speech": return crisisRisk(event.text);
    case "command": return Object.values(event.options).some(value => typeof value === "string" && crisisRisk(value));
    case "interaction": return Object.values(event.fields ?? {}).some(crisisRisk);
    default: return false;
  }
}

// Deltas can arrive before the filter error. Wait for the outcome on risk turns and while the
// provider's stock refusal is streaming. A successful turn still gets its full original answer.
const refusal = "i'm sorry, but i cannot assist with that request.";
export function pendingText(text: string, crisis: boolean): string {
  if (crisis) return "";
  const start = text.trimStart().slice(0, refusal.length).toLowerCase().replaceAll("’", "'");
  return refusal.startsWith(start) ? "" : text;
}
