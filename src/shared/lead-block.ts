/**
 * A block the server puts before a person's words, for camel-builder alone (src/api/builder.ts `lead`). The web chat
 * hides one by its shape, not a list of tags: a tab stays on the build it loaded, and a list would show it a block newer
 * than itself as the person's words. The server breaks this shape at the front of the person's own words (ownWords), so
 * theirs still show. `<attached>`, which follows their words, is splitAttached's.
 *
 * No imports: the web app imports this file too, as `@shared/lead-block`.
 */
export const LEAD_BLOCK = /^<(?!attached>)([a-z][a-z-]*)>\n[\s\S]*?\n<\/\1>(?:\n\n|$)/;
