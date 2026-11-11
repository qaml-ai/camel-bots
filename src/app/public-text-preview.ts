import type { PublicLinks } from "../api/public-links.ts";
import { escapeHtml } from "../api/http.ts";
import { capPublicTextBreaks, legalText, publicTextTitle } from "../shared/bot-legal.ts";

/** The same plain text without JavaScript, for policy checkers and readers with JavaScript disabled. */
export function publicTextPreview(links: Pick<PublicLinks, "publicText">): (request: Request, path: string) => Promise<((html: string) => string) | null> {
  return async (_request, path) => {
    try {
      const match = /^\/b\/([^/]+)\/(terms|privacy)\/?$/.exec(path);
      if (!match) return null;
      const kind = match[2] as "terms" | "privacy", value = await links.publicText(match[1]!, kind);
      const title = escapeHtml(`${publicTextTitle(kind)} · ${value.bot.name}`);
      // The web page's break cap here too, so a text of one-letter lines can't push Report out of reach.
      const text = escapeHtml(capPublicTextBreaks(value.text ?? legalText(kind, value.bot.name, value.facts!)));
      const by = value.text === null ? "" : `<p>${escapeHtml(`Written by ${value.bot.name}'s maker, not camelAI.`)}</p>`;
      const fallback = `<noscript><article><h1>${title}</h1><p>Last updated: ${escapeHtml(value.updatedAt.slice(0, 10))}</p>${by}<pre style="white-space:pre-wrap;overflow-wrap:anywhere">${text}</pre>${by}<a href="/b/${escapeHtml(encodeURIComponent(value.code))}">Report this bot</a></article></noscript>`;
      return html => html
        // Titles and preview tags are ours alone. Owner text appears only as escaped text in noscript.
        .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, "")
        .replace(/<meta\b[^>]*(?:name|property)=["'](?:robots|description|og:[^"']+|twitter:[^"']+)["'][^>]*>/gi, "")
        // No phone, email or address links made from the owner's words (iPhone Safari would).
        .replace(/<\/head>/i, () => `<title>${title}</title><meta name="robots" content="noindex"><meta name="format-detection" content="telephone=no,email=no,address=no"><meta property="og:title" content="${title}"></head>`)
        .replace(/<\/body>/i, () => `${fallback}</body>`);
    } catch {
      // A dead link or a failed read still gets the app, which handles its own link-off state.
      return null;
    }
  };
}
