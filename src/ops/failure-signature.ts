/** Group the same failure without erasing missing table or column names. */
export function failureSignature(error: string | null): string {
  const line = (error ?? "").split("\n")[0].trim().toLowerCase();
  // Table/column names ARE the cause; erasing them would group unrelated bots' schema bugs into an outage.
  if (/\bno such (table|column):/.test(line)) return line;
  return line.replace(/(["'`]).*?\1/g, "<name>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b\d+\b/g, "<n>").replace(/\s+/g, " ");
}
