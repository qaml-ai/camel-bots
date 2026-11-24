export function safeError(error: unknown): string {
  const name = error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[\w.-]{1,40}$/.test(code) ? `${name} ${code}` : name;
}

/**
 * Redact URLs' query params, credentials, and bearer/API tokens from a diagnostic string or Error
 * so voice worker failures log useful root causes without leaking signed URLs or secrets.
 */
export function sanitizeDiagnostic(value: unknown, maxLen = 240): string {
  const raw = value instanceof Error
    ? (() => {
        const code = (value as { code?: unknown }).code;
        const prefix = typeof code === "string" && /^[\w.-]{1,40}$/.test(code) ? `${value.name} (${code})` : value.name;
        return value.message ? `${prefix}: ${value.message}` : prefix;
      })()
    : String(value ?? "");
  const clean = raw
    .replace(/(\/\/)[^\s/:@]+:[^\s/@]+@/g, "$1[redacted]@")
    .replace(/\b(Bearer|Basic|Bot)\s+[\w.~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/g, "[token]")
    .replace(/(\b(?:https?|wss?):\/\/[^\s?#"'<>]+)\?[^\s#"'<>]+/gi, "$1?[redacted]")
    .replace(/\b(token|secret|key|signature|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&]{6,}/gi, "$1$2[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}
