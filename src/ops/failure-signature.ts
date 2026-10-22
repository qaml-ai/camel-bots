/** Group the same failure without erasing missing table or column names. */
export function failureSignature(error: string | null): string {
  const line = (error ?? "").split("\n")[0].trim().toLowerCase();
  // Table/column names ARE the cause. Preserve only that part, not other quoted text on the same line.
  return line.split(/(\bno such (?:table|column):\s*(?:"[^"]+"|'[^']+'|`[^`]+`|[\w.]+))/g)
    .map((part, i) => i % 2 ? part : part.replace(/(["'`]).*?\1/g, "<name>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b\d+\b/g, "<n>")).join("").replace(/\s+/g, " ");
}
