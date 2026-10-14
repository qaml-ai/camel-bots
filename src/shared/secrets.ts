/**
 * Secrets people paste where they don't belong (a message to camel-builder, a bot's test channel), hidden before the
 * text goes on: each one shaped like a known kind of key or token is replaced by `[hidden: <kind>]`, so the model
 * knows something was there and never sees it, and nothing stores it. The person is told which kinds were hidden, to
 * reset them.
 *
 * Shapes only: a key with a known prefix and enough randomness after it. A word that happens to start the same way
 * ("sk-learn-tutorial") isn't one: the generic prefixes need a digit and a letter in a long tail.
 *
 * No imports: the web app imports this file too, as `@shared/secrets` (it hides keys before a message leaves the
 * browser).
 */

interface Shape { kind: string; pattern: RegExp; random?: boolean }

/** A Discord bot token: the bot's id in base64, a timestamp, an HMAC; its first part decodes to a user id. */
const DISCORD_TOKEN = /(?<![\w-])([A-Za-z0-9_-]{18,40})\.[A-Za-z0-9_-]{4,12}\.[A-Za-z0-9_-]{20,64}(?![\w-])/g;

const SHAPES: readonly Shape[] = [
  { kind: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { kind: "Discord webhook URL", pattern: /https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d{15,21}\/[\w-]{40,100}/g },
  { kind: "Anthropic API key", pattern: /(?<![\w-])sk-ant-[A-Za-z0-9_-]{30,}/g, random: true },
  { kind: "OpenRouter API key", pattern: /(?<![\w-])sk-or-[A-Za-z0-9_-]{30,}/g, random: true },
  { kind: "API key", pattern: /(?<![\w-])sk-[A-Za-z0-9_-]{30,}/g, random: true },
  { kind: "Google API key", pattern: /(?<![\w-])AIza[0-9A-Za-z_-]{35}(?![\w-])/g },
  { kind: "GitHub token", pattern: /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g },
  { kind: "Slack token", pattern: /(?<![\w-])xox[abposr]-[A-Za-z0-9-]{10,}/g, random: true },
  { kind: "AWS access key", pattern: /(?<![\w-])(?:AKIA|ASIA)[0-9A-Z]{16}(?![\w-])/g },
  { kind: "Stripe key", pattern: /(?<![\w-])(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}/g },
  { kind: "Groq API key", pattern: /(?<![\w-])gsk_[A-Za-z0-9]{40,}/g },
  { kind: "xAI API key", pattern: /(?<![\w-])xai-[A-Za-z0-9]{40,}/g },
  { kind: "Hugging Face token", pattern: /(?<![\w-])hf_[A-Za-z0-9]{30,}/g, random: true },
  { kind: "Replicate token", pattern: /(?<![\w-])r8_[A-Za-z0-9]{30,}/g, random: true },
  { kind: "Telegram bot token", pattern: /(?<![\w:-])\d{8,10}:AA[A-Za-z0-9_-]{33}(?![\w-])/g },
];

/** The known prefixes of the shapes checked for randomness, taken off before the check. */
const PREFIX = /^(?:sk-ant-|sk-or-|sk-|xox[a-z]-|hf_|r8_)/;
/** A tail that looks random: a digit and a letter in it (a word, or words joined by dashes, has no digit). */
const looksRandom = (text: string) => /\d/.test(text) && /[A-Za-z]/.test(text);

/** Whether a token-shaped string's first part decodes to a user id (a JWT's or a random id's doesn't). */
function discordToken(id: string): boolean {
  try { return /^\d{17,20}$/.test(atob(id.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(id.length / 4) * 4, "="))); }
  catch { return false; }
}

export interface Masked {
  text: string;
  /** The kinds hidden, each once, in the order found ("Google API key"); none: the text is as it was. */
  hidden: string[];
}

/**
 * `text` with each secret in it replaced by `[hidden: <kind>]`. `discordTokens: false` leaves Discord bot tokens
 * alone, for a path that refuses them outright instead (with what to do: the token card).
 */
export function maskSecrets(text: string, options: { discordTokens?: boolean } = {}): Masked {
  const hidden: string[] = [];
  const hide = (kind: string) => {
    if (!hidden.includes(kind)) hidden.push(kind);
    return `[hidden: ${kind}]`;
  };
  let masked = text;
  for (const shape of SHAPES) masked = masked.replace(shape.pattern, found => shape.random && !looksRandom(found.replace(PREFIX, "")) ? found : hide(shape.kind));
  if (options.discordTokens !== false) masked = masked.replace(DISCORD_TOKEN, (found, id: string) => discordToken(id) ? hide("Discord bot token") : found);
  return { text: masked, hidden };
}

/** The kinds as a sentence names them: "a Google API key", "a GitHub token and an API key". */
export function secretKinds(hidden: readonly string[]): string {
  const named = hidden.map(kind => `${/^[AEIOU]/.test(kind) ? "an" : "a"} ${kind}`);
  return named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0] ?? "a secret";
}

/**
 * What the person is told once secrets were hidden from their message: which kinds, that camel-builder never saw them,
 * and to reset them. `where`: where the message itself still is (a Discord message, the ChatGPT conversation), which
 * makes the secret leaked; none for the web chat, which hid it before sending.
 */
export function secretsHiddenNotice(hidden: readonly string[], where?: string): string {
  const what = secretKinds(hidden);
  const it = hidden.length > 1 ? "them" : "it";
  return where
    ? `I hid ${what} in your message, so camel-builder never saw ${it}. It's still in ${where}, so treat ${it} as leaked: reset ${it} where ${it} was made, and don't paste keys in chats.`
    : `Hid ${what} from your message, so camel-builder never saw ${it}. Keys don't belong in chats: to be safe, reset ${it} where ${it} was made.`;
}
