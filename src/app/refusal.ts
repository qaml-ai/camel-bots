/**
 * The model provider's safety filter declining a request, not a failure of ours. pi reports it as an error (stopReason
 * "error") whose message is the provider's: Anthropic's refusal explanation ("This request triggered restrictions on
 * violative cyber content and was blocked ...") or pi's stand-ins for a refusal or a safety stop. The web chat has a twin
 * of this (web/src/lib/refusal.ts): keep the two alike.
 */
const REFUSAL = [
  /triggered restrictions on violative/i,
  /\bviolative\b.*\bcontent\b/i,
  /violates? (?:our|the|anthropic's) (?:usage|acceptable use) polic/i,
  /model refused to complete the request/i,
  /output blocked by content filtering/i,
  /provider stopped with: (?:sensitive|safety|prohibited_content|blocklist|spii|image_safety|image_prohibited_content)\b/i,
  /finish_reason: content_filter\b/i,
  // OpenAI's Responses API (direct or through OpenRouter) ending on its content filter, as pi words it.
  /\bincomplete: content_filter\b/i,
  // Azure OpenAI's content filter (camelRun's azure/ models): Azure's words ("... triggering Azure OpenAI's content
  // management policy"), or its codes, as an HTTP 400's body or a stream's error event carries them.
  /\bProvider content_filter\b/i,
  /content management policy/i,
  /\bResponsibleAIPolicyViolation\b/i,
  /(?:"code"\s*:\s*"|\bError Code )content_filter\b/i,
  /stop_reason"?\s*[:=]\s*"?refusal\b/i,
  // DeepSeek's own API (OpenRouter's deepseek/ models, when it routes to DeepSeek) declining a prompt its moderation
  // flags: an HTTP 400 whose message is "Content Exists Risk".
  /\bcontent exists risk\b/i,
];

/** Whether a failed turn's error (or its stop reason) is the provider refusing it. */
export function providerRefusal(error: unknown, stopReason?: unknown): boolean {
  if (stopReason === "refusal") return true;
  return typeof error === "string" && REFUSAL.some(pattern => pattern.test(error));
}

/**
 * What the person sees instead of the provider's words: whose filter it was, and what to do when it's wrong (the filter
 * judges the words, and a harmless bot idea worded like an attack can trip it).
 */
export const REFUSAL_MESSAGE = "camel-builder can't help with that request: the AI's safety filter blocked it. If that's a mistake, describe what the bot should do in other words.";

/**
 * What the person sees for a turn that ended with nothing to show (no text, no card, no image): a model declining in
 * silence looked like the app had broken (one person got 9 blank replies). docs/builder-lean.md asks for a one-line
 * refusal instead; this is for when it doesn't.
 */
export const NO_ANSWER_MESSAGE = "camel-builder didn't answer that. Try again, or say it another way.";
