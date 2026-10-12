import type { CommandSpec } from "@/api/types";

/** Slash commands typed in the preview, the way Discord takes them: `/roll sides:6 count:2`. */

export type Option = NonNullable<CommandSpec["options"]>[number];

export interface Parsed {
  command: CommandSpec | null;
  /** The name typed after "/", even when there is no such command. */
  name: string;
  options: Record<string, string | number | boolean>;
  problems: string[];
}

const OPTION = /(\w+):(?:"([^"]*)"|(\S+))/g;

function coerce(option: Option, raw: string): string | number | boolean | Error {
  switch (option.type) {
    case "integer": {
      const value = Number(raw);
      return Number.isInteger(value) ? value : new Error(`${option.name} needs a whole number`);
    }
    case "number": {
      const value = Number(raw);
      return Number.isFinite(value) ? value : new Error(`${option.name} needs a number`);
    }
    case "boolean":
      return /^(true|yes|1)$/i.test(raw) ? true : /^(false|no|0)$/i.test(raw) ? false : new Error(`${option.name} needs true or false`);
    case "user":
    case "channel":
    case "role":
    case "mentionable":
      return raw.replace(/^[@#]/, "");
    case "attachment":
      return new Error(`${option.name} is a file: attach it (📎) instead of typing it`);
    default:
      return raw;
  }
}

/** `/mochi roll …` (as typed in Discord) is the same as `/roll …` here. */
export function withoutBotName(input: string, botName?: string): string {
  if (!botName) return input;
  const prefix = `/${botName.toLowerCase()} `;
  return input.toLowerCase().startsWith(prefix) ? `/${input.slice(prefix.length)}` : input;
}

/** An option given as a file, from the files attached to the message rather than typed. */
export const isFile = (option: Option) => option.type === "attachment";

/** `attached`: how many files are attached, which fill its attachment options in order. */
export function parseSlash(input: string, commands: CommandSpec[], attached = 0): Parsed | null {
  const match = /^\/(\S*)\s*(.*)$/s.exec(input.trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  const command = commands.find((candidate) => candidate.name === name) ?? null;
  const options: Parsed["options"] = {};
  const problems: string[] = [];
  if (!command) return { command, name, options, problems: name ? [`There's no /${name} yet`] : [] };
  const specs = command.options ?? [];
  // One of its options named with nothing after it (`question:`, as picking it leaves it) isn't given: it's no value
  // either. Any other word with a colon ("Lunch options: pizza") is just words.
  const rest = match[2].replace(/(^|\s)(\w+):(?=\s|$)/g, (all, lead: string, word: string) => (specs.some((option) => option.name === word.toLowerCase()) ? lead : all));
  let consumed = "";
  for (const found of rest.matchAll(OPTION)) {
    consumed += found[0];
    const spec = specs.find((option) => option.name === found[1].toLowerCase());
    if (!spec) {
      problems.push(`/${command.name} has no ${found[1]} option`);
      continue;
    }
    const value = coerce(spec, found[2] ?? found[3]);
    if (value instanceof Error) problems.push(value.message);
    else options[spec.name] = value;
  }
  // A single bare value fills the first option (`/roll 6`, `/poll What for lunch?`).
  const bare = rest.replace(OPTION, "").trim();
  if (bare && consumed === "" && specs[0]) {
    const value = coerce(specs[0], bare);
    if (value instanceof Error) problems.push(value.message);
    else options[specs[0].name] = value;
  } else if (bare) {
    problems.push(`Use name:value for options, like ${specs[0]?.name ?? "option"}:something`);
  }
  for (const option of specs) if (option.required && !isFile(option) && !(option.name in options)) problems.push(`${option.name} is required`);
  const files = specs.filter(isFile);
  for (const option of files.slice(attached)) if (option.required) problems.push(`${option.name} needs a file: attach one (📎)`);
  if (attached > files.length && files.length) problems.push(`/${command.name} takes ${files.length} file${files.length === 1 ? "" : "s"}`);
  return { command, name, options, problems };
}

export type Suggestion = { kind: "command"; command: CommandSpec } | { kind: "option"; command: CommandSpec; option: Option };

/** What to offer under the input as it's typed. */
export function suggest(input: string, commands: CommandSpec[]): Suggestion[] {
  if (!input.startsWith("/")) return [];
  const space = input.indexOf(" ");
  if (space === -1) {
    const prefix = input.slice(1).toLowerCase();
    // The command typed in full first (`/roll` before `/rollall`), so Enter takes it rather than a longer one.
    const matches = commands.filter((command) => command.name.startsWith(prefix));
    const exact = matches.filter((command) => command.name === prefix);
    return [...exact, ...matches.filter((command) => command.name !== prefix)].map((command) => ({ kind: "command", command }));
  }
  const command = commands.find((candidate) => candidate.name === input.slice(1, space).toLowerCase());
  if (!command) return [];
  const used = new Set([...input.matchAll(OPTION)].map((found) => found[1].toLowerCase()));
  const tail = /(\w*)$/.exec(input)?.[1]?.toLowerCase() ?? "";
  const typingValue = /\w+:\S*$/.test(input);
  if (typingValue) return [];
  return (command.options ?? [])
    .filter((option) => !isFile(option) && !used.has(option.name) && option.name.startsWith(tail))
    .map((option) => ({ kind: "option", command, option }));
}

/**
 * The input after picking a suggestion. Typed in Discord's form for a bot on Camel's app (`/mochi ro`, with `botName`),
 * it stays in that form (`/mochi roll `).
 */
export function applySuggestion(input: string, suggestion: Suggestion, botName?: string): string {
  const bare = withoutBotName(input, botName);
  // What came before the command: "/mochi " as it was typed, or just "/".
  const lead = input.slice(0, input.length - bare.length + 1);
  if (suggestion.kind === "command") return `${lead}${suggestion.command.name} `;
  return input.replace(/(\w*)$/, `${suggestion.option.name}:`);
}

/**
 * Whether Enter picks the highlighted suggestion rather than sending: it completes a command's name or a required
 * option. A command typed in full, in either form (`/ping`, `/mochi ping`), with nothing required left, sends.
 */
export function enterPicks(input: string, suggestions: Suggestion[], current: number, botName?: string): boolean {
  if (!suggestions.length) return false;
  const highlighted = suggestions[current];
  const typed = withoutBotName(input, botName).trim().slice(1).toLowerCase();
  const complete = highlighted?.kind === "command" && typed === highlighted.command.name && !highlighted.command.options?.some((option) => option.required && !isFile(option));
  return !complete && suggestions.some((suggestion) => suggestion.kind === "command" || suggestion.option.required);
}
