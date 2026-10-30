import { ClientLimit } from "../api/client-limit.ts";
import { escapeHtml } from "../api/http.ts";
import { clientIp } from "../api/oauth.ts";
import { clip } from "../ops/events.ts";
import { REFERRAL_COPY as copy } from "../shared/referral-copy.ts";
import type { Referrals } from "./referrals.ts";

/**
 * What a pasted /r/<code> link unfurls with: the web app's page with the invite's tags, only for an invite that would
 * pay (the rule of GET /api/referrals/invite/:code). Anything else, or past that route's limit (this is no way around
 * it), is the plain page, which promises nothing. og:url is the invite's: previews link to it, and the home page would
 * lose the invite.
 */
export function invitePreview(options: { referrals: Pick<Referrals, "lookup" | "covered">; publicUrl: string; limit?: ClientLimit }): (request: Request, path: string) => Promise<((html: string) => string) | null> {
  const { referrals, publicUrl } = options;
  const limit = options.limit ?? new ClientLimit(30);
  return async (request, path) => {
    const match = /^\/r\/([A-Za-z0-9]{1,32})\/?$/.exec(path);
    if (!match) return null;
    try {
      if (!limit.take(clientIp(request))) return null;
      const code = match[1];
      const invite = await referrals.lookup(code);
      if (!invite || !referrals.covered(invite.referrer.id)) return null;
      const url = escapeHtml(new URL(`/r/${code.toUpperCase()}`, publicUrl).toString());
      const title = escapeHtml(copy.heading(invite.referrer.name)), description = escapeHtml(copy.preview);
      return html => html
        .replace(/(<meta property="og:url" content=")[^"]*(")/, (_match, before, after) => `${before}${url}${after}`)
        .replace(/(<meta property="og:title" content=")[^"]*(")/, (_match, before, after) => `${before}${title}${after}`)
        .replace(/(<meta property="og:description" content=")[^"]*(")/, (_match, before, after) => `${before}${description}${after}`)
        .replace(/^([ \t]*)(<meta name="twitter:card"[^>]*>)/m, (_match, indent, card) => `${indent}${card}\n${indent}<meta name="twitter:title" content="${title}" />\n${indent}<meta name="twitter:description" content="${description}" />`);
    } catch (error) {
      console.error(JSON.stringify({ type: "invite_preview_failed", error: clip(error) }));
      return null;
    }
  };
}
