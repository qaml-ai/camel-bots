/**
 * read_sdk_reference's answer: the bot SDK's types (src/runtime/bot-sdk.d.ts, what `check` typechecks against) in
 * parts. camelRun cuts a tool's result at 32,000 characters (its SANDBOX_LIMITS.outputCharacters, agent-host.ts
 * `capped`), and the .d.ts is about 60,000: answered whole, camel-builder saw only its first half, without ctx.voice
 * and most of the Manifest (listen, speak), and told people bots couldn't join voice (2026-10-18). Each part is the
 * .d.ts's own text, cut between its module's top-level declarations, with a header naming what every part holds.
 */

import { BOT_SDK } from "../runtime/typecheck.ts";

/** A part's text at most, its header included: under camelRun's 32,000-character cut, with room. */
export const SDK_PART_CHARACTERS = 28_000;
/** What a part's declarations are packed to, leaving the rest for its header. */
const BODY_CHARACTERS = 24_000;
/**
 * One top-level declaration at most: a part holds whole declarations, so one bigger than a part's room overflows it.
 * Ctx outgrew it on 2026-10-29 (27,000 with ctx.discord inside): ctx.discord is now the Discord interface, which
 * extends one interface per kind of method (DiscordMessages, DiscordChannels, …), and ctx.voice the Voice interface. A
 * declaration that grows past this splits the same way: a new interface its parent extends, or a member typed by one.
 */
export const SDK_DECLARATION_CHARACTERS = 16_000;

/** Where a top-level declaration of the module starts: at two spaces, not inside a doc comment (its own comment goes with it). */
function starts(lines: string[], i: number): boolean {
  return /^  (export |\/\*\*|interface |type |const |function )/.test(lines[i]!) && !/^\s*(\/\*\*|\*)/.test(lines[i - 1] ?? "");
}

/** The .d.ts's top-level declarations, each with its doc comment, as lines: joined with newlines they are it. */
function declarations(sdk: string): string[][] {
  const lines = sdk.split("\n");
  const blocks: string[][] = [];
  let block: string[] = [];
  lines.forEach((line, i) => {
    if (i > 0 && starts(lines, i)) { blocks.push(block); block = []; }
    block.push(line);
  });
  blocks.push(block);
  return blocks;
}
/** Each top-level declaration's text (the test holds each to SDK_DECLARATION_CHARACTERS). */
export const SDK_DECLARATIONS: readonly string[] = Object.freeze(declarations(BOT_SDK).map(lines => lines.join("\n")));

/** The .d.ts's lines cut into parts of whole declarations, each at most BODY_CHARACTERS when a declaration fits one. */
function split(sdk: string): string[] {
  const blocks = declarations(sdk);
  const parts: string[][] = [[]];
  let size = 0;
  for (const lines of blocks) {
    const length = lines.join("\n").length + 1;
    if (size && size + length > BODY_CHARACTERS) { parts.push([]); size = 0; }
    parts.at(-1)!.push(...lines);
    size += length;
  }
  return parts.map(part => part.join("\n"));
}

/** The names a part declares: its exported interfaces, types, consts and functions. */
const declared = (part: string) => [...part.matchAll(/^  export (?:declare )?(?:interface|type|const|function|class) (\w+)/gm)].map(match => match[1]!);

/** The parts, the .d.ts's text as it is: joined with newlines they are it. */
export const SDK_BODIES: readonly string[] = Object.freeze(split(BOT_SDK));
const BODIES = SDK_BODIES;
/** How many parts the SDK's types are in. */
export const SDK_PARTS = BODIES.length;
const CONTENTS = BODIES.map((body, i) => `//   part ${i + 1}: ${declared(body).join(", ")}`).join("\n");

/** Part `part` (1 to SDK_PARTS) of the SDK's types, under a header saying which part it is and what each holds. */
export function sdkReference(part = 1): string {
  if (!Number.isInteger(part) || part < 1 || part > SDK_PARTS) return `No part ${part}: the bot SDK's types are in parts 1 to ${SDK_PARTS}.`;
  const header = `// The "camel-bots" module's types, part ${part} of ${SDK_PARTS}. Read only the part(s) relevant to the APIs your bot uses` +
    ` (use part: 1 to ${SDK_PARTS} from the index below, or search: "keyword" to fetch only matching declarations; do not read every part unless needed): @camel/ui holds page props; the page compiler checks ui/*.tsx. ctx, ctx.discord (the Discord interface and the four it extends: DiscordMessages, DiscordChannels, DiscordMembers, DiscordServers), ctx.voice (Voice) and the Manifest are in different parts.\n${CONTENTS}\n`;
  return `${header}\n${BODIES[part - 1]}\n`;
}

/**
 * Search top-level SDK declarations by case-insensitive keyword (or space-separated keywords if no exact substring
 * matches). Returns matching declarations cleanly under SDK_PART_CHARACTERS, with the part index when nothing matches
 * or when results exceed the cap.
 */
export function searchSdkReference(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return sdkReference(1);
  const needle = trimmed.toLowerCase();
  const terms = needle.split(/\s+/).filter(Boolean);
  const decls = SDK_DECLARATIONS.filter(block => !/^declare module /.test(block.trimStart()));
  const exact = decls.filter(block => block.toLowerCase().includes(needle));
  const rawMatches = exact.length > 0 || terms.length <= 1
    ? exact
    : decls.filter(block => {
        const lower = block.toLowerCase();
        return terms.every(term => lower.includes(term));
      });
  if (!rawMatches.length) {
    return `// No SDK declarations matched ${JSON.stringify(trimmed)}. Try another keyword or read a specific part (1 to ${SDK_PARTS}):\n${CONTENTS}\n`;
  }
  // Rank declarations whose exported symbol name matches ahead of body-only matches.
  const nameMatches = (block: string) => declared(block).some(name => name.toLowerCase().includes(needle));
  const matches = [...rawMatches.filter(nameMatches), ...rawMatches.filter(block => !nameMatches(block))];

  const headerFor = (shown: number) =>
    `// SDK declarations matching ${JSON.stringify(trimmed)} (${shown} of ${matches.length}):\n\n`;
  const footerFor = (omitted: number) =>
    omitted > 0
      ? `\n// …and ${omitted} more matching declarations omitted to stay under ${SDK_PART_CHARACTERS} chars. Narrow your search or read a specific part (1 to ${SDK_PARTS}):\n${CONTENTS}\n`
      : "\n";

  const selected: string[] = [];
  let bodyLength = 0;
  for (let i = 0; i < matches.length; i++) {
    const block = matches[i]!;
    const sep = selected.length > 0 ? 2 : 0;
    const nextLength = bodyLength + sep + block.length;
    const remaining = matches.length - (selected.length + 1);
    const total = headerFor(selected.length + 1).length + nextLength + footerFor(remaining).length;
    if (selected.length > 0 && total > SDK_PART_CHARACTERS) break;
    if (selected.length === 0 && total > SDK_PART_CHARACTERS) {
      const reserve = headerFor(1).length + footerFor(remaining).length + 32;
      selected.push(block.slice(0, Math.max(0, SDK_PART_CHARACTERS - reserve)));
      bodyLength = selected[0]!.length;
      break;
    }
    selected.push(block);
    bodyLength = nextLength;
  }
  const omitted = matches.length - selected.length;
  return `${headerFor(selected.length)}${selected.join("\n\n")}${footerFor(omitted)}`;
}
