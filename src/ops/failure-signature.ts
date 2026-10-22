/** Group the same failure without erasing missing table or column names. */
export function failureSignature(error: string | null): string {
  const line = (error ?? "").split("\n")[0].trim().toLowerCase();
  // Table/column names ARE the cause. Preserve only that part, not other quoted text on the same line.
  return line.split(/(\bno such (?:table|column):\s*(?:"[^"]+"|'[^']+'|`[^`]+`|[\w.]+))/g)
    // A quote opens only outside a word and closes only at a word's end: "isn't … event's" is prose, not a name.
    .map((part, i) => i % 2 ? part : part.replace(/(^|[^\w])(["'`])(?:(?!\2).)*\2(?!\w)/g, "$1<name>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b\d+\b/g, "<n>")).join("").replace(/\s+/g, " ");
}
