export function safeError(error: unknown): string {
  const name = error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[\w.-]{1,40}$/.test(code) ? `${name} ${code}` : name;
}
