/**
 * A message for a bot's builder, handed over by the page that opens it ("Ask camel-builder to fix"), so its message box
 * starts with it. Kept in memory only, for one bot at a time: it's read when the box appears and dropped once used.
 */
let draft: { botId: string; text: string } | null = null;

export function handDraft(botId: string, text: string) {
  draft = { botId, text };
}

/** The draft waiting for this bot, if any; it stays until `dropDraft`. */
export function peekDraft(botId: string): string | undefined {
  return draft?.botId === botId ? draft.text : undefined;
}

export function dropDraft(botId: string) {
  if (draft?.botId === botId) draft = null;
}
