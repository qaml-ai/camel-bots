/**
 * Whether pasted text could be a Discord bot token, so the private token field can catch obvious mistakes (the client
 * secret, the application ID, the public key, a link) before anything is sent. Deliberately lenient, since Discord has
 * changed the token's shape before: dot-separated runs of base64 characters with no spaces, about as long as a token,
 * with or without a "Bot " prefix. It takes everything the server does (`normalizeToken` in src/discord/apps.ts), and
 * Discord decides the rest.
 */
export function looksLikeToken(text: string): boolean {
  const token = text.trim().replace(/^Bot\s+/i, "");
  return token.length >= 40 && /^[\w+/=-]+(?:\.[\w+/=-]+){2,}$/.test(token);
}
