/**
 * What the person tried in their bots' test channels since their last message: the server puts it before the
 * message's text for camel-builder (`<preview-news>…</preview-news>`, src/api/preview-runs.ts). The chat shows the
 * person's own words, with the news folded away under them.
 */
const NEWS = /^<preview-news>\n([\s\S]*?)\n<\/preview-news>(?:\n\n|$)/;

export function splitPreviewNews(text: string): { news: string | null; text: string } {
  const match = NEWS.exec(text);
  return match ? { news: match[1], text: text.slice(match[0].length) } : { news: null, text };
}
