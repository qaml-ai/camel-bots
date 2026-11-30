import { translate as translateText } from "@/i18n";
import type { ToolPart } from "@camelai/run/chat";

/**
 * camel-builder's tool calls in plain words, for people who make Discord bots, not code (docs/discord-ui.md): what it
 * is doing ("Testing your bot"), what it did ("Tested your bot"), never a tool's own name, a file name or JSON. Every
 * tool it can call has its words here (STEPS); one without them is "Working on it", not its name.
 */

export interface StepWords {
  /** A command as people type it for this bot (`/mochi roll`), for "Trying …"; else `/roll`. */
  command?: (name: string) => string;
}

/** camel-builder's own tools reach the chat as `bot__<tool>`; camelRun's file tools and ask_user are bare. */
export const toolName = (name: string) => name.replace(/^bot__/, "").toLowerCase();

type Args = Record<string, unknown>;
/** A tool's words: doing (live), done, and, when it has its own, failed and waiting (for the person). */
interface Words {
  doing: string;
  done: string;
  failed?: string;
  waiting?: string;
}
type Step = Words | ((args: Args, part: ToolPart, words: StepWords) => Words);

const same = (doing: string, done: string, failed?: string): Words => ({ doing, done, ...(failed ? { failed } : {}) });
/** A call the person approves (or answers) first: waiting on them, then done, or didn't happen (declined, closed). */
const asks = (waiting: string, doing: string, done: string, failed: string): Words => ({ waiting, doing, done, failed });

/** A bot named in a call's args (`mochi`, `@mochi`); not one by its id (b + 16 hex), which means nothing to people. */
const botOf = (args: Args) => (typeof args.bot === "string" && !/^b[0-9a-f]{16}$/.test(args.bot) ? args.bot.replace(/^@/, "") : null);
/** camelRun's file tools see the open bot's draft at /bot; the builder's own workspace (scratch, drawings) is /workspace. */
const scratch = (args: Args) => typeof args.path === "string" && /^\/workspace(\/|$)/.test(args.path);
const problems = (part: ToolPart) => {
  const data = (part.result?.data ?? safeJson(part.result?.text)) as { problems?: unknown } | undefined;
  return Array.isArray(data?.problems) ? data.problems.length : 0;
};
const toFix = (count: number) => translateText("Found {value1} {value2} to fix", { value1: String(count), value2: String((count === 1 ? translateText("thing") : translateText("things"))) });

/** What looks something up: camelRun's tool search, and the SDK's types. */
const LOOKUP = same("Looking up how to do this", "Looked up how to do this");

/** A code mode call, by the tools its code calls: finding tools (searchTools, or js_exec's tools.search), previews, checks. */
function codeStep(args: Record<string, unknown>) {
  const code = String(args.code ?? "");
  if (/\b(searchTools|describeTool|describeNamespace)\b|\btools\s*\.\s*(search|describe|namespaces)\b/.test(code)) return LOOKUP;
  if (/\bbot__preview\b/.test(code)) return same("Trying it in the test channel", "Tried it in the test channel");
  if (/\bbot__(check|save|preview_ui)\b/.test(code)) return same("Testing your bot", "Tested your bot");
  return same("Working something out", "Worked something out");
}

/**
 * Every tool camel-builder can call, with its words. camelRun's: its file tools on the draft (read, write, edit, ls,
 * glob, grep, present_file), js_exec (code mode, which calls the other tools as `tools.<name>`), its builtins
 * (ask_user, web_search, web_fetch; and the rest of camelRun's, which the builder doesn't have today). camel-bots' own:
 * src/api/builder.ts `toolset()`, as `bot__<tool>` (steps.test.ts keeps the two lists the same).
 */
export const STEPS: Record<string, Step> = {
  // camelRun's file tools, on the open bot's draft.
  read: (args) => (scratch(args) ? same("Reading its notes", "Read its notes") : same("Reading its code", "Read its code")),
  write: (args) => (scratch(args) ? same("Making notes", "Made notes") : same("Writing its code", "Wrote its code")),
  edit: (args) => (scratch(args) ? same("Updating its notes", "Updated its notes") : same("Changing its code", "Changed its code")),
  ls: same("Looking through its files", "Looked through its files"),
  glob: same("Looking through its files", "Looked through its files"),
  grep: same("Searching its code", "Searched its code"),
  present_file: (args) => {
    const what = translateText(/\.(png|jpe?g|gif|webp)$/i.test(String(args.path ?? "")) ? "the image" : "a file");
    return same(translateText("Showing you {value1}", { value1: String(what) }), translateText("Showed you {value1}", { value1: String(what) }), translateText("Didn't show you {value1}", { value1: String(what) }));
  },
  // Code mode: what it is for, from the tools its code calls. js_exec is its name in turns from before camelRun's codemode.
  codemode: codeStep,
  js_exec: codeStep,
  tool_search: LOOKUP,
  ask_user: asks("Asking you", "Asking you", "Asked you", "Didn't get an answer"),
  web_search: same("Searching the web", "Searched the web"),
  web_fetch: same("Reading a web page", "Read a web page"),
  generate_image: same("Drawing an image", "Drew an image", "Didn't draw an image"),
  schedule: same("Setting a reminder", "Set a reminder"),
  list_schedules: same("Checking its reminders", "Checked its reminders"),
  cancel_schedule: same("Cancelling a reminder", "Cancelled a reminder"),
  delegate: same("Handing off part of the work", "Handed off part of the work"),

  // camel-builder's own (src/api/builder.ts, docs/builder.md): one bot at a time, open at /bot.
  search_voices: same("Looking for a voice", "Found voice options", "Couldn’t look up voices"),
  list_bots: same("Looking at your bots", "Looked at your bots"),
  open_bot: (args) => same(translateText("Opening {value1}", { value1: String(botOf(args) ?? translateText("the bot")) }), translateText("Opened {value1}", { value1: String(botOf(args) ?? translateText("the bot")) })),
  work_on_bot: (args) => same(translateText("Updating {value1}", { value1: String(botOf(args) ?? translateText("the bot")) }), translateText("Updated {value1}", { value1: String(botOf(args) ?? translateText("the bot")) }), translateText("Couldn't update {value1}", { value1: String(botOf(args) ?? translateText("the bot")) })),
  read_sdk_reference: LOOKUP,
  read_guide: same("Reading up on how bots work", "Read up on how bots work"),
  check: (_args, part) => {
    const found = problems(part);
    return same("Testing your bot", found ? toFix(found) : "Tested your bot");
  },
  save: (_args, part) => {
    // Not saved: the problems follow its first line, one a line ("bot.ts:3: …").
    const found = (part.result?.text ?? "").split("\n").slice(1).filter(Boolean).length;
    return same("Saving your bot", "Saved your bot", found ? toFix(found) : "Didn't save");
  },
  preview: (args, _part, words) => {
    const command = typeof args.command === "string" ? args.command.replace(/^\//, "") : null;
    if (command) {
      const typed = words.command?.(command) ?? `/${command}`;
      return same(translateText("Trying {value1}", { value1: String(typed) }), translateText("Tried {value1}", { value1: String(typed) }));
    }
    const content = typeof args.content === "string" ? args.content.trim() : "";
    if (args.kind === "message" && content) {
      const said = content.length > 24 ? `${content.slice(0, 24)}…` : content;
      return same(translateText("Trying “{value1}”", { value1: String(said) }), translateText("Tried “{value1}”", { value1: String(said) }));
    }
    if (args.kind === "interaction" || typeof args.customId === "string") return same("Pressing a button in the test channel", "Pressed a button in the test channel");
    if (args.kind === "schedule") return same("Trying a scheduled post", "Tried a scheduled post");
    return same("Trying it in the test channel", "Tried it in the test channel");
  },
  preview_ui: same("Testing your bot", "Tested your bot"),
  preview_data: same("Looking at its test data", "Looked at its test data"),
  read_test_server: same("Looking at the test server", "Looked at the test server"),
  pick_test_server: asks("Waiting for you to pick a server", "Picking the test server", "Picked a server", "Didn't pick a server"),
  preview_call: same("Trying a test call", "Tried a test call"),
  preview_transcript: same("Reading the test channel", "Read the test channel"),
  reset_test_data: same("Clearing its test data", "Cleared its test data"),
  logs: same("Checking what it's been doing", "Checked what it's been doing"),
  failures: same("Looking at what has been failing", "Looked at what has been failing"),
  versions: same("Looking at its versions", "Looked at its versions"),
  read_version_file: same("Looking at an earlier version", "Looked at an earlier version"),
  label_version: same("Labelling a version", "Labelled a version"),
  diff_draft: same("Comparing its changes", "Compared its changes"),
  reset_draft: same("Resetting its draft", "Reset its draft", "Didn't reset its draft"),
  create_bot: (args) => {
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim().replace(/^@/, "") : translateText("a bot");
    return same(translateText("Making {value1}", { value1: String(name) }), translateText("Made {value1}", { value1: String(name) }), translateText("Couldn't make {value1}", { value1: String(name) }));
  },
  // Ready-made parts (templates: moderation, tickets…) written into the bot's code by camel-bots.
  use_template: (args) => same(translateText("Adding ready-made parts to {value1}", { value1: String(botOf(args) ?? translateText("the bot")) }), translateText("Added ready-made parts to {value1}", { value1: String(botOf(args) ?? translateText("the bot")) }), translateText("Couldn't add ready-made parts to {value1}", { value1: String(botOf(args) ?? translateText("the bot")) })),
  template_updates: (args) => same(translateText("Checking {value1} for fixes to its ready-made parts", { value1: String(botOf(args) ?? translateText("the bot")) }), translateText("Checked {value1} for fixes to its ready-made parts", { value1: String(botOf(args) ?? translateText("the bot")) }), translateText("Couldn't check {value1} for fixes", { value1: String(botOf(args) ?? translateText("the bot")) })),
  update_bot: same("Changing its settings", "Changed its settings"),
  save_file: same("Saving a file", "Saved a file", "Couldn't save a file"),
  // A picture a bot's cards draw on (a template, a badge), saved with the bot.
  save_image_asset: same("Saving a picture for its cards", "Saved a picture for its cards", "Couldn't save a picture for its cards"),
  list_image_assets: same("Looking at its saved pictures", "Looked at its saved pictures"),
  remove_image_asset: same("Removing a saved picture", "Removed a saved picture", "Couldn't remove a saved picture"),
  draw_picture: (args) => (args.kind === "banner" ? same("Drawing a banner", "Drew a banner", "Didn't draw a banner") : same("Drawing an image", "Drew an image", "Didn't draw an image")),
  set_bot_profile: (args) => {
    // Its look in Discord (Camel's app), changed or removed (`clear`), once the person approves it.
    const [verb, doing, did] = args.clear === true ? ["remove", "Removing", "Removed"] : ["change", "Changing", "Changed"];
    return asks(translateText("Waiting for you to {value1} its look", { value1: String(translateText(verb)) }), translateText("{value1} its look in Discord", { value1: String(translateText(doing)) }), translateText("{value1} its look in Discord", { value1: String(translateText(did)) }), translateText("Didn't {value1} its look", { value1: String(translateText(verb)) }));
  },
  list_apps: same("Looking at your Discord apps", "Looked at your Discord apps"),
  request_bot_token: asks("Asking for a bot token", "Asking for a bot token", "Asked for a bot token", "Didn't get a bot token"),
  list_installs: same("Checking which servers it's in", "Checked which servers it's in"),
  bot_page: same("Looking at its page", "Looked at its page"),
  list_channels: (args) => (typeof args.guild === "string" ? same("Looking at the server's channels", "Looked at the server's channels") : same("Looking at your servers", "Looked at your servers")),
  add_channel: (args) => {
    const many = Array.isArray(args.channels) && args.channels.length > 1;
    return same(translateText("Adding it to {value1}", { value1: String((many ? translateText("channels") : translateText("a channel"))) }), translateText("Added it to {value1}", { value1: String((many ? translateText("channels") : translateText("a channel"))) }), "Didn't add it to a channel");
  },
  add_all_channels: asks("Waiting for you to add it everywhere", "Adding it to every channel", "Added it to every channel", "Didn't add it to every channel"),
  request_install: asks("Waiting for you to add it to a server", "Adding it to a server", "Added it to a server", "Didn't add it to a server"),
  post_hello: asks("Waiting for you to post its hello", "Posting its hello", "Offered its hello", "Didn't post its hello"),
  request_bot_secret: (args) => {
    const name = typeof args.name === "string" && args.name ? args.name : translateText("a secret");
    return asks(translateText("Asking you to add {value1}", { value1: String(name) }), translateText("Asking you to add {value1}", { value1: String(name) }), translateText("Got {value1}", { value1: String(name) }), translateText("Didn't get {value1}", { value1: String(name) }));
  },
  request_client_secret: asks("Asking for a client secret", "Asking for a client secret", "Got the client secret", "Didn't get a client secret"),
  request_activity_setup: asks("Waiting for you to put its dashboard inside Discord", "Putting its dashboard inside Discord", "Put its dashboard inside Discord", "Didn't put its dashboard inside Discord"),
  switch_app: same("Switching its Discord app", "Switched its Discord app"),
  enable_message_content: same("Turning on Message Content", "Turned on Message Content"),
  set_made_with: (args, part) => {
    const result = (part.result?.data ?? safeJson(part.result?.text)) as { bot?: { name?: string } } | undefined;
    const name = result?.bot?.name ?? botOf(args) ?? translateText("the bot");
    return args.shown === true
      ? asks(translateText("Waiting for you to put “Made with camelAI” back"), translateText("Putting it back…"), translateText("Put “Made with camelAI” back on {value1}", { value1: name }), translateText("Didn't put it back"))
      : asks(translateText("Waiting for you to take “Made with camelAI” off"), translateText("Taking it off…"), translateText("Took “Made with camelAI” off {value1}", { value1: name }), translateText("Didn't take it off"));
  },
  enable_server_members: asks("Waiting for you to turn on Server Members", "Turning on Server Members", "Turned on Server Members", "Didn't turn on Server Members"),
  update_app_profile: same("Changing its profile", "Changed its profile"),
  set_app_pictures: (args) => {
    // Its own app's picture, banner or both, as its card says (approval.ts, pictureWords); "none" removes.
    const { what, removes } = pictureWords(args);
    const [verb, doing, did] = removes ? ["remove", "Removing", "Removed"] : ["change", "Changing", "Changed"];
    return asks(translateText("Waiting for you to {value1} its {value2}", { value1: String(translateText(verb)), value2: String(what) }), translateText("{value1} its {value2}", { value1: String(translateText(doing)), value2: String(what) }), translateText("{value1} its {value2}", { value1: String(translateText(did)), value2: String(what) }), translateText("Didn't {value1} its {value2}", { value1: String(translateText(verb)), value2: String(what) }));
  },
  report_issue: same("Telling the camel team", "Told the camel team"),
  // Closed without running (not now, a new message) or failed: it didn't happen.
  publish_bot: asks("Waiting for you to publish", "Publishing your bot", "Published your bot", "Didn't publish"),
  rollback_bot: asks("Waiting for you to roll back", "Rolling back", "Rolled back to an earlier version", "Didn't roll back"),
  update_templates: asks("Waiting for you to update", "Updating your bot's ready-made parts", "Updated your bot's ready-made parts", "Didn't update"),
  undo_template_update: asks("Waiting for you to undo the update", "Undoing the update", "Undid the update", "Didn't undo the update"),
  uninstall: asks("Waiting for you to remove it", "Removing it from a channel", "Removed it from a channel", "Didn't remove it"),
  remove_app: asks("Waiting for you to remove the app", "Removing the Discord app", "Removed the Discord app", "Didn't remove the app"),
  invite_editor: asks("Waiting for you to create the link", "Creating an editor link", "Created an editor link", "Didn't create the link"),
  remove_bot_secret: asks("Waiting for you to remove the secret", "Removing the secret", "Removed the secret", "Didn't remove the secret"),
  turn_off_public_link: asks("Waiting for you to turn off the link", "Turning off its link", "Turned off its link", "Didn't turn off the link"),
  delete_bot: asks("Waiting for you to delete", "Deleting the bot", "Deleted the bot", "Didn't delete"),
};

/** A tool these words don't know (a new one): what it does is unknown, so it says only that it's working. */
const UNKNOWN: Words = same("Working on it", "Did a step");

/** The words for one call. */
export function stepWords(part: ToolPart, words: StepWords = {}): Words {
  const name = toolName(part.name);
  const step = Object.hasOwn(STEPS, name) ? STEPS[name]! : UNKNOWN;
  return typeof step === "function" ? step(part.args ?? {}, part, words) : step;
}

/** What failed without words of its own ("Didn't publish" has them): gently, as it usually goes on. */
export const SNAG = "Hit a snag";

/** A builder tool call in plain words: "Changing its code", "Tested your bot", "Tried /mochi roll". */
export function stepLabel(part: ToolPart, words: StepWords = {}): string {
  const said = stepWords(part, words);
  if (part.state === "input_required") return said.waiting ?? said.doing;
  if (part.state === "error") return said.failed ?? SNAG;
  return part.state === "done" ? said.done : said.doing;
}

/**
 * A step among its row's: as stepLabel, and a failure without words of its own said by what came after it: "Hit a
 * snag, kept going" once more steps followed, "Hit a snag, fixing it" while it works on, plain "Hit a snag" when
 * nothing did.
 */
export function rowStepLabel(parts: readonly ToolPart[], index: number, live: boolean, words: StepWords = {}): string {
  const part = parts[index]!;
  const label = stepLabel(part, words);
  if (part.state !== "error" || label !== SNAG) return translateText(label);
  if (index < parts.length - 1) return translateText("{value1}, kept going", { value1: String(translateText(SNAG)) });
  return live ? translateText("{value1}, fixing it", { value1: String(translateText(SNAG)) }) : translateText(SNAG);
}

function safeJson(text?: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Steps that change the bot's code. */
const CHANGES = new Set(["write", "edit", "save", "create_bot", "use_template"]);
const writesCode = (part: ToolPart) => CHANGES.has(toolName(part.name)) && !scratch(part.args ?? {});

/**
 * What a run of steps came to, when it built or changed a bot (docs/discord-ui.md): "Built mochi · checks passed" when
 * it made the bot (or wrote its code anew), "Updated mochi · 2 things to fix" when it changed it. Null otherwise.
 * `bot`: the name of the bot they're about.
 */
export function workOutcome(parts: readonly ToolPart[], bot: string | null | undefined): string | null {
  const finished = parts.filter((part) => part.state === "done");
  if (!bot || !finished.some(writesCode)) return null;
  const built = finished.some((part) => toolName(part.name) === "create_bot" || (toolName(part.name) === "write" && /(^|\/)bot\.ts$/.test(String(part.args?.path ?? ""))));
  // The newest check (or save) says how it stands.
  const checked = [...finished].reverse().find((part) => /^(check|save)$/.test(toolName(part.name)) && (part.result?.data ?? safeJson(part.result?.text)));
  const found = checked ? problems(checked) : 0;
  const ran = finished.some((part) => toolName(part.name) === "check");
  const tail = found ? translateText("{value1} {value2} to fix", { value1: String(found), value2: String((found === 1 ? translateText("thing") : translateText("things"))) }) : ran ? translateText("checks passed") : null;
  return translateText(built ? "Built {name}" : "Updated {name}", { name: bot }) + (tail ? ` · ${tail}` : "");
}

/** Steps that only look around (open, list, read, search): left out when saying what a run of steps did. */
const LOOKS = new Set(["open_bot", "bot_page", "list_bots", "list_image_assets", "list_apps", "list_installs", "list_channels", "read", "ls", "glob", "grep", "tool_search", "read_sdk_reference", "read_guide", "preview_transcript", "preview_data", "read_test_server", "versions", "read_version_file", "logs", "failures", "web_search", "web_fetch", "present_file"]);

/** How long it worked, in words: "12s", "2m 5s"; null under a second (or not known). */
export function workTime(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 1000) return null;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
}

/**
 * A finished run of steps folded into one line: `lead`, what it came to ("Updated mochi · checks passed"), else
 * the one thing it did besides looking around ("Drew an image"), else "Worked for 12s" ("Worked", when how long isn't
 * known); `detail`, quieter, how long and how many steps. `ms`: how long it worked, when the chat saw it.
 */
export function workLine(parts: readonly ToolPart[], options: StepWords & { bot?: string | null; ms?: number | null } = {}): { lead: string; detail: string | null } {
  const outcome = workOutcome(parts, options.bot);
  const time = workTime(options.ms);
  const steps = translateText(parts.length === 1 ? "{count} step" : "{count} steps", { count: parts.length });
  if (outcome) return { lead: outcome, detail: [time, steps].filter(Boolean).join(" · ") };
  // One thing done besides looking around ("Drew an image" after opening the bot): that thing.
  const did = [...new Set(parts.map((part, index) => (LOOKS.has(toolName(part.name)) ? null : rowStepLabel(parts, index, false, options))).filter(Boolean))];
  const only = parts.length === 1 ? rowStepLabel(parts, 0, false, options) : did.length === 1 ? did[0]! : null;
  if (only) return { lead: only, detail: [time, parts.length > 1 ? steps : null].filter(Boolean).join(" · ") || null };
  return { lead: time ? translateText("Worked for {value1}", { value1: String(time) }) : translateText("Worked"), detail: steps };
}

/**
 * The line while it works: the step it's on ("Testing your bot…"), even between two steps (the last one's); "Hit a
 * snag, fixing it…" after one that failed.
 */
export function liveLine(parts: readonly ToolPart[], words: StepWords = {}): string {
  const running = [...parts].reverse().find((part) => part.state === "running" || part.state === "input_streaming");
  const part = running ?? parts.at(-1)!;
  if (!running && part.state === "error" && stepLabel(part, words) === SNAG) return translateText("{value1}, fixing it…", { value1: String(translateText(SNAG)) });
  return `${translateText(stepWords(part, words).doing)}…`;
}

/**
 * What a set_app_pictures call changes, in words: "picture", "banner" or "picture and banner", and whether it only
 * removes them (each "none"). As its cards (approval.ts) and the Discord DM's card say it (src/app/builder-dm.ts).
 */
export function pictureWords(args: { avatar?: unknown; banner?: unknown }): { what: string; removes: boolean } {
  const given = ([["picture", args.avatar], ["banner", args.banner]] as Array<[string, unknown]>).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return { what: given.map(([word]) => translateText(word)).join(translateText(" and ")) || translateText("picture"), removes: given.length > 0 && given.every(([, value]) => value === "none") };
}
