/**
 * A secret's name as it's typed (Settings → Secrets): upper case, with spaces and dashes as `_` and anything else
 * dropped, so `stripe key` becomes `STRIPE_KEY`, the name its code reads (ctx.secrets.STRIPE_KEY). 40 characters.
 */
export function secretName(typed: string): string {
  return typed
    .toUpperCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^A-Z0-9_]/g, "")
    .slice(0, 40);
}
