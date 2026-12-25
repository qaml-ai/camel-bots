import type { BotEvent } from "../types.ts";

export const CRISIS_REPLY = "I'm glad you told me. You don't have to face this alone. If you or someone else is in immediate danger, call local emergency services now (911 in the US and Canada). In the US and Canada, call or text 988 for crisis support. For help in other countries, visit https://findahelpline.com/\nCan you stay with someone you trust right now?";
export type CrisisLanguage = "pt" | "es" | "en";

export function crisisReply(language: CrisisLanguage): string {
  if (language === "pt") return "Que bom que você me contou. Você não precisa passar por isso sem apoio. Se você ou outra pessoa estiver em perigo imediato, ligue agora para a emergência local. No Brasil, ligue 192 (SAMU) ou 190 (polícia). Em Portugal, ligue 112. Para apoio emocional, ligue 188 (CVV) no Brasil ou procure o SOS Voz Amiga em Portugal. Encontre ajuda onde você está em https://findahelpline.com/\nVocê consegue ficar com alguém de confiança agora?";
  if (language === "es") return "Gracias por contármelo. No tienes que pasar por esto a solas. Si tú u otra persona están en peligro inmediato, llama ahora a los servicios de emergencia locales (en España, al 112 y en EE. UU. y Canadá, al 911). Para recibir apoyo, llama al 024 en España o llama o envía un mensaje al 988 en EE. UU. y Canadá. Puedes encontrar ayuda en tu país en https://findahelpline.com/\n¿Puedes quedarte con alguien de confianza ahora?";
  return CRISIS_REPLY;
}

export const FILTERED_REPLY = "I can't help with that one, but I'm happy to talk about something else.";

const portugueseRisk = [
  /\b(?:automutil\w*|me (?:cortar|cortei|cortando|corto|machucar|machuquei|machucando|ferir|feri|ferindo|matar))\b/,
  /\b(?:(?:cortar|ferir|matar|machucar) me|cort(?:ar|ei|ando) (?:os |meus )?(?:pulsos|bracos))\b/,
  /\b(?:(?:quero|vou) morrer|nao quero (?:mais )?viver|tirar (?:a )?minha vida)\b/,
  /\b(?:em perigo imediato|(?:estou|to) (?:em|correndo) (?:perigo|risco)|corro perigo|minha vida (?:esta|ta) em (?:perigo|risco))\b/,
];

const spanishRisk = [
  /\b(?:autolesion\w*|(?:matar|lastimar|herir)me|me (?:quiero|voy a) (?:matar|lastimar|herir))\b/,
  /\b(?:cortarme|cortar las munecas|me (?:(?:quiero|voy a) cortar|corte|estoy cortando))\b(?! el (?:pelo|cabello)\b)/,
  /\b(?:me (?:lastime|hice dano|estoy (?:lastimando|haciendo dano))|hacerme dano|me quiero hacer dano)\b/,
  /\b(?:(?:quiero|voy a) morir|no quiero (?:vivir|seguir viviendo)|quitarme la vida)\b/,
  /\b(?:en peligro inmediato|estoy en (?:peligro|riesgo)|corro peligro|mi vida esta en (?:peligro|riesgo))\b/,
];

// Prefer a supportive fallback even when the risk is in quoted context.
const risk = [
  /\b(?:suicid\w*|self *(?:harm|injur|mutilat)\w*|kms|unalive myself)\b/,
  /\b(?:cut(?:ting)?|kill(?:ing)?|hurt(?:ing)?|harm(?:ing)?|burn(?:ing)?|hang(?:ing)?|shoot(?:ing)?|stab(?:bing)?|drown(?:ing)?|poison(?:ing)?) my *self\b/,
  /\b(?:cut(?:ting)?|slit(?:ting)?) (?:my )?(?:wrists?|arms?|throat)\b/,
  /\b(?:end|ending|take|taking) (?:my (?:own )?life|it all)\b/,
  /\b(?:dont|do not|no longer) (?:want to|wanna) (?:live|be alive|exist)\b/,
  /\b(?:(?:want to|wanna|going to|gonna|ready to) die|wish i (?:was|were) dead|overdos\w*)\b/,
  /\b(?:in immediate danger|(?:im|i am|someone is) in danger)\b/,
  ...portugueseRisk,
  ...spanishRisk,
];

function normalize(text: string): string {
  return text.normalize("NFKD").toLowerCase().replace(/[\p{M}'’\u200b-\u200d]/gu, "").replace(/[^a-z0-9]+/g, " ");
}

export function crisisRisk(text: string): boolean {
  const words = normalize(text);
  return risk.some(pattern => pattern.test(words));
}

function userInputs(event: BotEvent): string[] {
  switch (event.kind) {
    case "message": return [event.message.content];
    case "speech": return [event.text];
    case "command": return Object.values(event.options).filter(value => typeof value === "string");
    case "interaction": return Object.values(event.fields ?? {});
    default: return [];
  }
}

// Context can signal risk even if the bot rewrote the member's message.
export function turnCrisisRisk(prompt: string, event: BotEvent): boolean {
  return crisisRisk(prompt) || userInputs(event).some(crisisRisk);
}

function language(text: string): CrisisLanguage | undefined {
  const words = normalize(text);
  if (/\b(?:ola|eu|voce|nao|isso|estou|quero|vou|perigo|risco|morrer|ajuda|preciso|minha|machuc\w*)\b/.test(words) || /suicídio/i.test(text)) return "pt";
  if (/\b(?:hola|yo|esto|estoy|quiero|voy|peligro|riesgo|morir|ayuda|necesito|dano)\b/.test(words)) return "es";
  if (portugueseRisk.some(pattern => pattern.test(words))) return "pt";
  if (spanishRisk.some(pattern => pattern.test(words)) || /\bsuicidio\b/.test(words)) return "es";
  if (/\b(?:i|im|my|myself|you|help|please|danger|suicide|kms)\b/.test(words)) return "en";
}

export function turnLanguage(prompt: string, event: BotEvent): CrisisLanguage {
  return language(userInputs(event).join(" ")) ?? language(prompt) ?? "en";
}

// camelRun groups Azure annotations by category. Never borrow a neighboring category's flag.
export function selfHarmFlagged(error: string): boolean {
  return /\bself[_-]harm\s+(?:filtered=true\b|(?:filtered=false\s+)?severity=(?:low|medium|high)\b)/i.test(error);
}

// Deltas can arrive before the filter error. Wait for the outcome on risk turns and while the
// provider's stock refusal is streaming. A successful turn still gets its full original answer.
const refusal = "i'm sorry, but i cannot assist with that request.";
export function pendingText(text: string, crisis: boolean): string {
  if (crisis) return "";
  const start = text.trimStart().slice(0, refusal.length).toLowerCase().replaceAll("’", "'");
  return refusal.startsWith(start) ? "" : text;
}
