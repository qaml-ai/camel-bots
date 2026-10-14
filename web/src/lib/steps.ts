import type { ToolPart } from "@camelai/run/chat";

export interface StepWords {
  /** Plain words with no file names ("Changed its code"), for the Discord-style chat; else "Edited bot.ts". */
  plain?: boolean;
  /** A command as people type it for this bot (`/mochi roll`), for "Tried …"; else `/roll`. */
  command?: (name: string) => string;
}

/** camel-builder's own tools reach the chat as `bot__<tool>`; camelRun's file tools and ask_user are bare. */
export const toolName = (name: string) => name.replace(/^bot__/, "").toLowerCase();

/** A builder tool call in plain words: "Wrote bot.ts", "Ran 3 checks", "Tried /roll". */
export function stepLabel(part: ToolPart, words: StepWords = {}): string {
  const done = part.state === "done";
  const failed = part.state === "error";
  const args = part.args ?? {};
  const raw = typeof args.path === "string" ? args.path : typeof args.file === "string" ? args.file : null;
  // camelRun's file tools see the draft at /bot.
  const path = words.plain ? null : raw?.replace(/^\/bot(\/|$)/, "") || null;
  const name = toolName(part.name);
  const bot = typeof args.bot === "string" && !/^b[0-9a-f]{16}$/.test(args.bot) ? args.bot.replace(/^@/, "") : null;
  const data = (part.result?.data ?? safeJson(part.result?.text)) as Record<string, unknown> | undefined;
  const code = words.plain ? "its code" : (path ?? "your bot");
  // camel-builder's tools (docs/builder.md): one bot at a time, open at /bot.
  if (name === "open_bot") return `${done ? "Opened" : "Opening"} ${bot ?? "the bot"}`;
  if (name === "list_bots") return done || failed ? "Looked at your bots" : "Looking at your bots";
  if (name === "list_apps") return done || failed ? "Looked at your Discord apps" : "Looking at your Discord apps";
  if (name === "ask_user") return part.state === "input_required" ? "Asking you" : failed ? "Didn't get an answer" : "Asked you";
  if (name === "create_bot") return `${done ? "Made" : "Making"} ${typeof args.name === "string" ? args.name : "a bot"}`;
  if (name === "update_bot") return done ? "Changed its settings" : "Changing its settings";
  if (name === "switch_app") return done ? "Switched its Discord app" : "Switching its Discord app";
  if (name === "enable_message_content") return done ? "Turned on Message Content" : "Turning on Message Content";
  if (name === "enable_server_members") return part.state === "input_required" ? "Waiting for you to turn on Server Members" : failed ? "Didn't turn on Server Members" : done ? "Turned on Server Members" : "Turning on Server Members";
  if (name === "update_app_profile") return done ? "Changed its profile" : "Changing its profile";
  if (name === "set_bot_profile") {
    // Its look in Discord (Camel's app), changed or removed (`clear`), once the person approves it.
    const [verb, doing, did] = args.clear === true ? ["remove", "Removing", "Removed"] : ["change", "Changing", "Changed"];
    return part.state === "input_required" ? `Waiting for you to ${verb} its look` : failed ? `Didn't ${verb} its look` : done ? `${did} its look in Discord` : `${doing} its look in Discord`;
  }
  // Its drawing tool, and how it shows what it drew (the image then shows in its message).
  if (name === "draw_picture") return failed ? "Didn't draw an image" : done ? "Drew an image" : "Drawing an image";
  if (name === "save_file") return failed ? "Couldn't save a file" : done ? "Saved a file" : "Saving a file";
  if (name === "present_file") {
    const what = /\.(png|jpe?g|gif|webp)$/i.test(raw ?? "") ? "the image" : "a file";
    return failed ? `Didn't show you ${what}` : done ? `Showed you ${what}` : `Showing you ${what}`;
  }
  if (name === "set_app_pictures") {
    // Its own app's picture, banner or both, as its card says (approval.ts, pictureWords); "none" removes.
    const { what, removes } = pictureWords(args);
    const [verb, doing, did] = removes ? ["remove", "Removing", "Removed"] : ["change", "Changing", "Changed"];
    return part.state === "input_required" ? `Waiting for you to ${verb} its ${what}` : failed ? `Didn't ${verb} its ${what}` : done ? `${did} its ${what}` : `${doing} its ${what}`;
  }
  if (name === "reset_test_data") return done ? "Reset its test data" : "Resetting its test data";
  if (name === "preview_transcript") return done ? "Read the test channel" : "Reading the test channel";
  if (name === "preview_data") return done ? "Looked at its test data" : "Looking at its test data";
  if (name === "request_bot_token") return part.state === "input_required" ? "Asking for a bot token" : failed ? "Didn't get a bot token" : "Asked for a bot token";
  // Closed without running (not now, a new message) or failed: it didn't happen.
  if (name === "publish_bot") return part.state === "input_required" ? "Waiting for you to publish" : failed ? "Didn't publish" : done ? "Published" : "Publishing";
  if (name === "rollback_bot") return part.state === "input_required" ? "Waiting for you to roll back" : failed ? "Didn't roll back" : done ? "Rolled back" : "Rolling back";
  if (name === "remove_app") return part.state === "input_required" ? "Waiting for you to remove the app" : failed ? "Didn't remove the app" : done ? "Removed the Discord app" : "Removing the Discord app";
  if (name === "delete_bot") return part.state === "input_required" ? "Waiting for you to delete" : failed ? "Didn't delete" : done ? "Deleted" : "Deleting";
  if (name === "versions" || name === "read_version_file") return done ? "Looked at its versions" : "Looking at its versions";
  // The bot SDK's types, which it reads before writing code: not the bot's code.
  if (name === "read_sdk_reference") return done ? "Looked up how bots work" : "Looking up how bots work";
  // One of its guides (BUILDER_PROMPT lean): the same, a part at a time.
  if (name === "read_guide") return done ? "Read up on how bots work" : "Reading up on how bots work";
  if (name === "save") {
    if (done) return "Saved";
    if (!failed) return "Saving";
    // Not saved: the problems follow its first line, one a line ("bot.ts:3: …").
    const problems = (part.result?.text ?? "").split("\n").slice(1).filter(Boolean).length;
    return problems ? `Found ${problems} ${problems === 1 ? "problem" : "problems"}` : "Didn't save";
  }
  if (/delete|remove/.test(name)) return `${done ? "Removed" : "Removing"} ${words.plain ? "a file" : (path ?? "a file")}`;
  if (name === "edit") return words.plain ? `${done ? "Changed" : "Changing"} its code` : `${done ? "Edited" : "Editing"} ${code}`;
  if (/write|edit|create|patch/.test(name)) return words.plain ? `${done ? "Changed" : "Changing"} its code` : `${done ? "Wrote" : "Writing"} ${code}`;
  if (name === "grep") {
    if (words.plain) return done ? "Searched its code" : "Searching its code";
    const pattern = typeof args.pattern === "string" ? `“${args.pattern.slice(0, 24)}”` : "the code";
    return `${done ? "Searched for" : "Searching for"} ${pattern}`;
  }
  if (/(^|_)list(_|$)|^ls$|^glob$/.test(name)) return done ? (words.plain ? "Looked through its files" : "Looked through the files") : words.plain ? "Looking through its files" : "Looking through the files";
  if (/(^|_)(read|view|open|cat)(_|$)/.test(name)) return `${done ? "Read" : "Reading"} ${code}`;
  if (/check|test|lint|typecheck/.test(name)) {
    const count = typeof data?.checks === "number" ? data.checks : null;
    const problems = Array.isArray(data?.problems) ? data.problems.length : 0;
    if (!done) return "Running checks";
    if (problems) return `Found ${problems} ${problems === 1 ? "problem" : "problems"}`;
    return count ? `Ran ${count} checks` : "Checks passed";
  }
  if (/preview|try|simulate/.test(name)) {
    const command = typeof args.command === "string" ? args.command.replace(/^\//, "") : null;
    const what = command ? (words.command?.(command) ?? `/${command}`)
      : typeof args.content === "string" ? `“${args.content.slice(0, 24)}”`
      : typeof args.customId === "string" ? "a button" : "it out";
    return `${done ? "Tried" : "Trying"} ${what}`;
  }
  if (/log/.test(name)) return done ? "Read the live logs" : "Reading the live logs";
  const plain = name.replace(/[_-]+/g, " ").trim();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

function safeJson(text?: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Steps that only look (read, list, search, open): left out of a summary when there's anything else. */
const LOOKS = /(^|_)(read|list|view|open|cat|ls|glob|grep)(_|$)|^open_bot$|^list_bots$|^list_apps$|^present_file$/i;

/** The steps that changed or tried something, in a line: "Wrote bot.ts · Ran 3 checks · Tried /roll". */
export function stepsSummary(parts: ToolPart[], words: StepWords = {}): string {
  const labels = [...new Set(parts.filter((part) => !LOOKS.test(toolName(part.name))).map((part) => stepLabel(part, words)))];
  const shown = labels.length ? labels : [...new Set(parts.map((part) => stepLabel(part, words)))];
  return shown.length > 3 ? `${shown.slice(0, 3).join(" · ")} +${shown.length - 3}` : shown.join(" · ");
}

/** Steps that change the bot's code. */
const CHANGES = /^(write|edit|patch|create|save)$|(^|_)(write|edit|patch)(_|$)/;

/**
 * A run of steps folded into one line (docs/discord-ui.md): "Built mochi · checks passed" when it made the bot (or
 * wrote its code anew), "Updated mochi · 2 problems" when it changed it, else the steps that changed or tried something.
 * `bot`: the name of the bot they're about.
 */
export function workLine(parts: ToolPart[], words: StepWords & { bot?: string | null } = {}): string {
  const finished = parts.filter((part) => part.state === "done");
  const changed = finished.some((part) => CHANGES.test(toolName(part.name)) || toolName(part.name) === "create_bot");
  if (!changed || !words.bot) return stepsSummary(parts, words);
  const built = finished.some((part) => toolName(part.name) === "create_bot" || (toolName(part.name) === "write" && /(^|\/)bot\.ts$/.test(String(part.args?.path ?? ""))));
  // The newest check (or save) says how it stands.
  const checked = [...finished].reverse().find((part) => /check|test|lint|typecheck|^save$/.test(toolName(part.name)) && (part.result?.data ?? safeJson(part.result?.text)));
  const data = (checked?.result?.data ?? safeJson(checked?.result?.text)) as Record<string, unknown> | undefined;
  const problems = Array.isArray(data?.problems) ? data.problems.length : 0;
  const ran = finished.some((part) => /check|test|lint|typecheck/.test(toolName(part.name)));
  const tail = problems ? `${problems} ${problems === 1 ? "problem" : "problems"}` : ran ? "checks passed" : null;
  return `${built ? "Built" : "Updated"} ${words.bot}${tail ? ` · ${tail}` : ""}`;
}

/**
 * What a set_app_pictures call changes, in words: "picture", "banner" or "picture and banner", and whether it only
 * removes them (each "none"). As its cards (approval.ts) and the Discord DM's card say it (src/app/builder-dm.ts).
 */
export function pictureWords(args: { avatar?: unknown; banner?: unknown }): { what: string; removes: boolean } {
  const given = ([["picture", args.avatar], ["banner", args.banner]] as Array<[string, unknown]>).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return { what: given.map(([word]) => word).join(" and ") || "picture", removes: given.length > 0 && given.every(([, value]) => value === "none") };
}
