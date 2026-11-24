import { unboundSecret } from "@shared/secret-hosts";
import { translate as translateText } from "@/i18n";
import type { BotSecret } from "@/api/types";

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

/** The editor dialog and approval card both link {link} to this bot's Secrets settings. */
export function editorHostsWarning(secrets: readonly Pick<BotSecret, "name" | "hosts">[], locale: string) {
  const unbound = secrets.filter(unboundSecret).map(secret => secret.name);
  if (unbound.length === 1) return translateText("{secret} stops working once an editor joins. Set its hosts in {link} first.", { secret: unbound[0] });
  if (unbound.length) return translateText("{secrets} stop working once an editor joins. Set their hosts in {link} first.", {
    secrets: new Intl.ListFormat(locale, { type: "conjunction" }).format(unbound),
  });
}
