/**
 * Whether a link to one of camel-builder's files can't be had at all: the chat's route answered 403 (not a file it may
 * link) or 404 (it's gone). Anything else (a 5xx, the network) may work if asked again.
 */
export function linkGone(error: unknown): boolean {
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  return status === 403 || status === 404;
}
