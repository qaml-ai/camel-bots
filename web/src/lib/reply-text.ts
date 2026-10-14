/**
 * camel-builder's answer as people see it, in Discord and in the web chat, which show little markdown (docs/builder-lean.md
 * asks for Discord markdown; models don't always write it): runs of blank lines closed up, a markdown table made lines,
 * and, where the app's Publish card follows, a closing "Want me to publish it?" left out (the card is the question; people
 * were asked both, up to 9 times while changes piled up). Only what is shown changes: the conversation keeps the model's
 * words. A twin of the server's (src/app/reply-text.ts), for the web chat: keep the two alike.
 */

const FENCE = /^\s*```/;
const ROW = /^\s*\|.*\|\s*$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
const bold = (text: string) => /^\*\*.*\*\*$/.test(text) || !text ? text : `**${text}**`;

/**
 * A markdown table as a list: a line per row, its first cell in bold, then the others (`- **roll**: Rolls a die`; with
 * 3 columns or more each says its header: `- **ban**: Who: mods · What: bans`). Text in code blocks is left alone.
 */
function tablesAsLists(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced || !ROW.test(line) || !DIVIDER.test(lines[i + 1] ?? "")) {
      out.push(line);
      continue;
    }
    const header = cells(line);
    i += 1;
    while (i + 1 < lines.length && ROW.test(lines[i + 1]!)) {
      const row = cells(lines[++i]!);
      const rest = row.slice(1).map((cell, at) => header.length > 2 && header[at + 1] ? `${header[at + 1]}: ${cell}` : cell).filter((_, at) => row[at + 1]);
      out.push(`- ${[bold(row[0] ?? ""), rest.join(" · ")].filter(Boolean).join(": ")}`);
    }
  }
  return out.join("\n");
}

/** A closing question asking whether to publish (or release, or make it live): what the Publish card asks. */
const PUBLISH_ASK = /^\W*(?:so,?\s+|and\s+)?(?:do you\s+)?(?:want|wanna|shall|should|would you like|ready|ok(?:ay)?|good|happy|can i|may i|let'?s|publish|release)\b[^?]*\b(?:publish(?:ing)?|releas(?:e|ing)|go(?:es)? live|live)\b[^?]*\?[\s\p{Extended_Pictographic}]*$/iu;

/** The text without its closing publish question (its last sentence, when that is one). */
function withoutPublishAsk(text: string): string {
  const trimmed = text.trimEnd();
  const paragraphStart = trimmed.lastIndexOf("\n") + 1;
  const paragraph = trimmed.slice(paragraphStart);
  // A sentence ends at . ! or ?, with any emoji after it.
  const sentences = paragraph.split(/(?<=[.!?])\s+(?=[^\s\p{Extended_Pictographic}])/u);
  const last = sentences.at(-1) ?? "";
  if (last.length > 200 || !PUBLISH_ASK.test(last)) return text;
  const kept = sentences.slice(0, -1).join(" ");
  return `${trimmed.slice(0, paragraphStart)}${kept}`.trimEnd();
}

/** What is shown of camel-builder's answer; `publishCard`: the app's Publish card follows it. */
export function shownReply(text: string, options: { publishCard?: boolean } = {}): string {
  let shown = tablesAsLists(text).replace(/\n[ \t]*(?:\n[ \t]*){2,}/g, "\n\n");
  if (options.publishCard) {
    const without = withoutPublishAsk(shown);
    // Never the whole answer: a reply that was only the question stays as it is.
    if (without.trim()) shown = without;
  }
  return shown;
}
