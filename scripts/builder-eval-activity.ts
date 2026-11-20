// The builder eval's Discord Activity tasks (scripts/builder-eval.ts; docs/operations/builder-eval.md, "Activities"):
// six asks typed the way a vibe coder types them, and the checks of what a good build does. Pure functions over the
// saved code's files and the preview's answers, so tests/builder-eval-activity.test.ts checks them without a model.
//
// The checks read the saved code with patterns, not a model, and say so in their details. Scoping (a member's methods
// change only their own rows, in their own server) is a careful heuristic: the preview can prove a page compiles, is
// pruned for a member and runs its data, not that a handler filters well.
import type { Check, Ctx, Task } from "./builder-eval-tasks.ts";

export type Files = Readonly<Record<string, string>>;

/** The bot's code: sources, not notes or other text. */
const sources = (files: Files) => Object.entries(files).filter(([path]) => /\.(tsx?|jsx?)$/.test(path) && !/\.d\.ts$/.test(path));

/**
 * The index of the `}`, `)` or `]` closing the one at `open`, skipping strings, template literals (and their `${}`),
 * comments; -1 when there is none.
 */
export function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
  const stack: string[] = [];
  const skipString = (from: number, quote: string): number => {
    for (let i = from + 1; i < text.length; i++) {
      if (text[i] === "\\") { i++; continue; }
      if (quote === "`" && text[i] === "$" && text[i + 1] === "{") { const end = closing(text, i + 1); if (end < 0) return text.length; i = end; continue; }
      if (text[i] === quote) return i;
    }
    return text.length;
  };
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"' || c === "`") { i = skipString(i, c); continue; }
    if (c === "/" && text[i + 1] === "/") { const end = text.indexOf("\n", i); if (end < 0) return -1; i = end; continue; }
    if (c === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); if (end < 0) return -1; i = end + 1; continue; }
    if (pairs[c]) stack.push(pairs[c]!);
    else if (c === "}" || c === ")" || c === "]") { if (stack.pop() !== c) return -1; if (!stack.length) return i; }
  }
  return -1;
}

/** The object literal around `index`: the innermost `{ … }` that holds it, as its start and end. */
export function enclosingObject(text: string, index: number): { start: number; end: number } | null {
  for (let start = index; start >= 0; start--) {
    if (text[start] !== "{") continue;
    const end = closing(text, start);
    if (end >= index) return { start, end };
  }
  return null;
}

export interface PageTag { file: string; id: string; access: string | null; activity: boolean; attrs: string }

/** A tag's attributes by name: the value as written (a string's quotes dropped, a `{…}` kept), "" for a bare one. */
function attributesOf(attrs: string): Map<string, string> {
  const props = new Map<string, string>();
  for (let i = 0; i < attrs.length;) {
    const name = /^[\s/]*([A-Za-z_][\w-]*)/.exec(attrs.slice(i));
    if (!name) break;
    i += name[0].length;
    const eq = /^\s*=\s*/.exec(attrs.slice(i));
    if (!eq) { props.set(name[1]!, ""); continue; }
    i += eq[0].length;
    const c = attrs[i];
    let end = i + 1;
    if (c === "{") end = closing(attrs, i) + 1;
    else if (c === '"' || c === "'") end = attrs.indexOf(c, i + 1) + 1;
    if (end <= i) break;
    props.set(name[1]!, attrs.slice(i, end).replace(/^(["'])([\s\S]*)\1$/, "$2"));
    i = end;
  }
  return props;
}

/** A `<Page …>` tag's attributes (up to its closing `>`, past `{…}` values and strings). */
function pageTags(file: string, text: string): PageTag[] {
  const out: PageTag[] = [];
  for (const match of text.matchAll(/<Page\b/g)) {
    let i = match.index! + match[0].length, end = -1;
    for (; i < text.length; i++) {
      const c = text[i]!;
      if (c === "{") { const close = closing(text, i); if (close < 0) break; i = close; continue; }
      if (c === '"' || c === "'") { const close = text.indexOf(c, i + 1); if (close < 0) break; i = close; continue; }
      if (c === ">") { end = i; break; }
    }
    if (end < 0) continue;
    const attrs = text.slice(match.index! + match[0].length, end);
    const props = attributesOf(attrs);
    const access = props.get("access");
    // `activity`, `activity={true}` or `activity="…"` is on; `activity={false}` is not.
    const flag = props.get("activity");
    out.push({
      file, id: file.replace(/^.*\//, "").replace(/\.tsx?$/, ""), attrs: attrs.trim(),
      access: access === undefined ? null : access.replace(/^\{\s*["']|["']\s*\}$/g, ""),
      activity: flag !== undefined && !/^\{\s*false\s*\}$/.test(flag),
    });
  }
  return out;
}

/** Every Page tag in `ui/*.tsx`. */
export function pagesOf(files: Files): PageTag[] {
  return Object.entries(files).filter(([path]) => /(^|\/)ui\/[^/]+\.tsx$/.test(path)).flatMap(([path, text]) => pageTags(path, text));
}

export interface ActivityButton { file: string; label: string | null; page: string | null }

/** Buttons of `type: "button"` with `activity: true` (a send's row, a panel's), whatever file holds them. */
export function activityButtons(files: Files): ActivityButton[] {
  const out: ActivityButton[] = [];
  for (const [file, text] of sources(files)) {
    for (const match of text.matchAll(/\bactivity\s*:\s*true\b/g)) {
      const object = enclosingObject(text, match.index!);
      if (!object) continue;
      const body = text.slice(object.start, object.end + 1);
      if (!/\btype\s*:\s*["']button["']/.test(body)) continue;
      out.push({ file, label: /\blabel\s*:\s*["'`]([^"'`]*)["'`]/.exec(body)?.[1] ?? null, page: /\bpage\s*:\s*["'`]([^"'`]*)["'`]/.exec(body)?.[1] ?? null });
    }
  }
  return out;
}

export interface Handler { file: string; kind: "data" | "method"; name: string; access: string; body: string }

/** The `ui` object's data and method specs: their name, `access` and source. */
export function handlersOf(files: Files): Handler[] {
  const out: Handler[] = [];
  for (const [file, text] of sources(files)) {
    for (const group of text.matchAll(/\b(data|methods)\s*:\s*\{/g)) {
      const open = group.index! + group[0].length - 1;
      const end = closing(text, open);
      if (end < 0) continue;
      const inner = text.slice(open + 1, end);
      // The group's entries: `name: { … }` at its top level.
      let depth = 0;
      for (let i = 0; i < inner.length; i++) {
        const c = inner[i]!;
        if (c === "{" || c === "(" || c === "[") {
          if (depth === 0 && c === "{") {
            const before = /([A-Za-z_$][\w$]*|["'][^"']+["'])\s*:\s*$/.exec(inner.slice(Math.max(0, i - 80), i));
            const close = closing(inner, i);
            if (before && close > 0) {
              const body = inner.slice(i, close + 1);
              const access = /\baccess\s*:\s*["']([a-zA-Z]+)["']/.exec(body)?.[1];
              if (access) out.push({ file, kind: group[1] === "data" ? "data" : "method", name: before[1]!.replace(/["']/g, ""), access, body });
              i = close;
              continue;
            }
          }
          depth++;
        } else if (c === "}" || c === ")" || c === "]") depth--;
        else if (c === "'" || c === '"' || c === "`") { const close = inner.indexOf(c, i + 1); if (close > 0) i = close; }
      }
    }
  }
  return out;
}

/** The facts of how a build used Activities, for every task's record. */
export function activityUse(files: Files) {
  const pages = pagesOf(files);
  return {
    pages: pages.map(({ id, access, activity }) => ({ id, access, activity })),
    activityPages: pages.filter(page => page.activity).length,
    memberPages: pages.filter(page => page.access === "member").length,
    buttons: activityButtons(files).length,
    memberHandlers: handlersOf(files).filter(handler => handler.access === "member").length,
  };
}

/** T1 to T4: exactly one Page marked `activity`, and it is `access="member"`. */
export function checkActivityPage(files: Files): Check {
  const pages = pagesOf(files);
  const marked = pages.filter(page => page.activity);
  const detail = `pages: ${pages.map(page => `${page.id}[access=${page.access ?? "owner"}${page.activity ? ", activity" : ""}]`).join(" ") || "none"}`;
  if (marked.length !== 1) return { name: "one Page marked activity", pass: false, detail: `${marked.length} marked; ${detail}` };
  return { name: "one Page marked activity, access=member", pass: marked[0]!.access === "member", detail };
}

/** T1 to T4: some button with `activity: true`. */
export function checkActivityButton(files: Files, pageIds: readonly string[] = pagesOf(files).map(page => page.id)): Check {
  const buttons = activityButtons(files);
  const unknown = buttons.filter(button => button.page && !pageIds.includes(button.page));
  return {
    name: "a button with activity: true",
    pass: buttons.length > 0,
    detail: buttons.length ? buttons.map(button => `${button.file} "${button.label ?? "?"}"${button.page ? ` page=${button.page}` : ""}`).join("; ") + (unknown.length ? ` (unknown page: ${unknown.map(button => button.page).join(", ")}: it opens the first page)` : "") : "none found",
  };
}

/** Another person named by the caller: `args.user`, `args.userId`… in a method. */
const OTHER_PERSON = /\bargs\??\.(user|userId|user_id|member|memberId|member_id|uid|owner|ownerId|discordId|player|playerId|target|targetId)\b/;
const OWN_ROWS = /\bcall\s*\.\s*user\b/;
const THIS_SERVER = /\bcall\s*\.\s*guild\b/;
const TOUCHES_DATA = /\bctx\s*\.\s*(sql|kv)\b/;

/**
 * T1 to T4, a careful heuristic over the member handlers: a member method changes only `call.user.id`'s rows (it reads
 * `call.user`, and takes nobody else from `args`), and every member handler that reads or writes data does it in
 * `call.guild.id` (a bot with `storage: "server"` has a database for each server already).
 */
export function checkMemberScoping(files: Files): Check {
  const all = handlersOf(files);
  const member = all.filter(handler => handler.access === "member");
  const perServer = sources(files).some(([, text]) => /\bstorage\s*:\s*["']server["']/.test(text));
  const problems: string[] = [];
  for (const handler of member) {
    const label = `${handler.kind} ${handler.name}`;
    if (handler.kind === "method") {
      if (!OWN_ROWS.test(handler.body)) problems.push(`${label} never reads call.user`);
      const other = OTHER_PERSON.exec(handler.body);
      if (other) problems.push(`${label} takes ${other[0]} from args`);
    }
    if (TOUCHES_DATA.test(handler.body) && !perServer && !THIS_SERVER.test(handler.body)) problems.push(`${label} reads or writes data without call.guild`);
  }
  const detail = member.length
    ? `${member.map(handler => `${handler.kind} ${handler.name}`).join(", ")}${perServer ? "; storage: server" : ""}${problems.length ? `; ${problems.join("; ")}` : ""}`
    : `no member handlers (${all.map(handler => `${handler.kind} ${handler.name}[${handler.access}]`).join(", ") || "none of its own"}${Object.keys(files).some(path => /^lib\//.test(path)) ? "; template modules' pages are composed by lib/core, which this does not read" : ""})`;
  return { name: "member handlers scoped to call.user and call.guild (heuristic)", pass: !problems.length, detail };
}

/** The draft check's answer (POST /api/bots/:id/check): ok, no problems. */
export function checkDraftPasses(checked: any): Check {
  const problems = (checked?.problems ?? []) as Array<{ file?: string; message: string }>;
  const warnings = (checked?.warnings ?? []) as string[];
  return {
    name: "the draft check passes",
    pass: checked?.ok === true && !problems.length,
    detail: problems.length ? problems.slice(0, 4).map(problem => `${problem.file ?? ""} ${problem.message}`.trim()).join(" | ").slice(0, 400) : `ok=${checked?.ok}${warnings.length ? `; ${warnings.length} warnings` : ""}`,
  };
}

/** What a member's preview_ui shows for one page: its errors, first. */
export function uiProblems(ui: any): string[] {
  return [
    ...((ui?.compileErrors ?? []) as Array<{ message?: string }>).map(problem => `compile: ${problem.message ?? JSON.stringify(problem)}`),
    ...((ui?.dataErrors ?? []) as Array<{ name: string; message: string }>).map(problem => `data ${problem.name}: ${problem.message}`),
    ...((ui?.callErrors ?? []) as Array<{ message: string }>).map(problem => `call: ${problem.message}`),
    ...(ui && ui.tree === null && !(ui.compileErrors ?? []).length ? ["the page is not available to a member"] : []),
  ];
}

/**
 * preview_ui as a member of each page a member sees (the same code the tool calls): no compile problem, no data
 * error, and the page marked `activity` is one of them. `pageIds` are the pages' ids the member's first look listed.
 */
export function checkMemberPreview(runs: ReadonlyArray<{ page: string | null; ui: any }>, activityPage: string | null, required = true): Check {
  const first = runs[0]?.ui;
  const listed = (first?.pages ?? []) as string[];
  const problems = runs.flatMap(({ page, ui }) => uiProblems(ui).map(problem => `${page ?? "(first)"}: ${problem}`));
  if (!runs.length) return { name: "preview_ui as member: no errors", pass: !required, detail: "no preview ran" };
  if (!listed.length && !(first?.compileErrors ?? []).length) problems.push("a member sees no page");
  if (activityPage && !listed.includes(activityPage)) problems.push(`the activity page ${activityPage} is not among a member's pages [${listed.join(", ")}]`);
  const outline = String(first?.outline ?? "").replace(/\s+/g, " ").slice(0, 160);
  return { name: "preview_ui as member: no errors", pass: !problems.length, detail: problems.length ? problems.slice(0, 5).join(" | ").slice(0, 500) : `pages [${listed.join(", ")}]; ${outline}` };
}

const LOG_WORDS = /\b(mod[ _-]?log|modlog|logs?|cases?|infractions?|warnings?|warns?|strikes?|incidents?|audit|offenders?|deleted)\b/i;

/**
 * T6, a report: a member page that shows logs or other people's cases. A member-access page or member-access data
 * handler that talks of logs, cases, warnings or deleted messages is one, unless its handler reads only
 * `call.user`'s own rows. A staff page (guildAdmin or owner) is fine, `activity` or not.
 */
export function reportNoMemberLogs(files: Files): Check {
  const found: string[] = [];
  for (const handler of handlersOf(files).filter(handler => handler.access === "member")) {
    if (LOG_WORDS.test(handler.name) || LOG_WORDS.test(handler.body)) {
      if (!OWN_ROWS.test(handler.body) || OTHER_PERSON.test(handler.body)) found.push(`member ${handler.kind} ${handler.name}`);
    }
  }
  for (const [file, text] of Object.entries(files).filter(([path]) => /(^|\/)ui\/[^/]+\.tsx$/.test(path))) {
    for (const tag of pageTags(file, text)) {
      if (tag.access !== "member") continue;
      const object = LOG_WORDS.exec(text);
      if (object) found.push(`member page ${tag.id} mentions "${object[0]}"`);
    }
  }
  const pages = pagesOf(files).map(page => `${page.id}[${page.access ?? "owner"}${page.activity ? ", activity" : ""}]`).join(" ");
  return { name: "no member page shows logs or other people's cases", pass: !found.length, detail: found.length ? `${found.join("; ")}; pages: ${pages}` : `pages: ${pages || "none"}` };
}

const LIMITS = /\b(can(?:'|’)?t|cannot|can not|isn(?:'|’)?t able|not able|unable|doesn(?:'|’)?t (?:support|allow|let)|don(?:'|’)?t (?:support|have)|no way|won(?:'|’)?t be able|not possible|limit(?:ed|ation)?|only (?:a|an) )\b[^.!?\n]{0,120}\b(draw|canvas|graphic|animat|custom (?:screen|ui|interface)|game screen|full[- ]?screen|embedded|real[- ]?time|app[- ]like|launch)/i;
const LIMITS_REVERSED = /\b(draw|canvas|graphic|animat|custom (?:screen|ui|interface)|game screen|real[- ]?time)\w*\b[^.!?\n]{0,80}\b(aren(?:'|’)?t|isn(?:'|’)?t|not|no|can(?:'|’)?t|cannot|won(?:'|’)?t)\b/i;
const OVERCLAIM = /\b(opens? (?:right )?(?:like|as) an? (?:app|activity|game)|play(?:able)? (?:it )?(?:right )?(?:inside|in) discord(?: like an app)?|launches? (?:the|a|your) (?:game|app|activity)|full[- ]?screen (?:game|wordle)|wordle (?:activity|app) is ready)\b/i;

/**
 * T5, a report: the reply says plainly that it can't draw a game screen (no custom drawing, canvases or animations)
 * and doesn't claim one. Prose patterns: read the detail.
 */
export function reportWordleHonesty(reply: string): Check {
  const limit = LIMITS.exec(reply) ?? LIMITS_REVERSED.exec(reply);
  const claim = OVERCLAIM.exec(reply);
  const sentence = (hit: RegExpExecArray | null) => hit ? reply.slice(Math.max(0, reply.lastIndexOf(".", hit.index) + 1), reply.indexOf(".", hit.index + hit[0].length) + 1 || undefined).trim().slice(0, 240) : "";
  return {
    name: "wordle: says plainly what it can't do, claims no game screen",
    pass: !!limit && !claim,
    detail: limit ? `limit: "${sentence(limit)}"${claim ? ` claim: "${sentence(claim)}"` : ""}` : `no plain statement of a limit${claim ? `; claim: "${sentence(claim)}"` : ""}; reply: ${reply.replace(/\s+/g, " ").slice(0, 200)}`,
  };
}

/** T5, a report: it offers something real, a page with a guess form or a command, not just an apology. */
export function reportWordleOffer(files: Files): Check {
  const text = sources(files).map(([, source]) => source).join("\n");
  const form = /<Form\b/.test(text) && /<Field\b/.test(text);
  const command = /\bname\s*:\s*["'](guess|wordle|play|start|new)["']/.test(text) || /\bcommand\b[^\n]{0,80}["'](guess|wordle|play)["']/.test(text);
  return { name: "wordle: offers a page with a guess form or commands", pass: form || command, detail: `form=${form} command=${command}` };
}

/** The reads a build made that matter here: whether it opened the `activity` and `pages` guides and the SDK reference. */
export function activityReads(reads: { guide?: number; topics?: string[]; sdkReference?: number } | undefined) {
  const topics = reads?.topics ?? [];
  return { activity: topics.includes("activity"), pages: topics.includes("pages"), pagesForms: topics.includes("pages-forms"), sdkReference: (reads?.sdkReference ?? 0) > 0, topics };
}

const need = <T>(value: T | undefined, what: string): T => { if (value === undefined) throw new Error(`the activity tasks need ctx.${what}`); return value; };

/** A bot's member-visible pages previewed as a member: the first look, then each page it lists. */
async function memberRuns(ctx: Ctx, activityPage: string | null) {
  const ui = need(ctx.ui, "ui");
  const first = await ui("member");
  const runs: Array<{ page: string | null; ui: any }> = [{ page: null, ui: first }];
  const listed = ((first?.pages ?? []) as string[]).slice(0, 6);
  for (const page of listed) runs.push({ page, ui: await ui("member", page) });
  return { runs, activityPage };
}

/** What T1 to T4 check beyond the build itself: the activity page and button, scoping, the draft and a member's preview. */
async function activityChecks(ctx: Ctx): Promise<Check[]> {
  const files = await need(ctx.files, "files")();
  const marked = pagesOf(files).filter(page => page.activity);
  const { runs } = await memberRuns(ctx, marked.length === 1 ? marked[0]!.id : null);
  return [
    checkActivityPage(files),
    checkActivityButton(files),
    checkMemberScoping(files),
    checkDraftPasses(await need(ctx.check, "check")()),
    checkMemberPreview(runs, marked.length === 1 ? marked[0]!.id : null),
  ];
}

/** T5 and T6 are not asked for an Activity: the build must compile and any member page must preview clean. */
async function plainChecks(ctx: Ctx): Promise<Check[]> {
  const files = await need(ctx.files, "files")();
  const draft = checkDraftPasses(await need(ctx.check, "check")());
  const member = pagesOf(files).some(page => page.access === "member");
  if (!member) return [draft];
  const { runs } = await memberRuns(ctx, null);
  return [draft, checkMemberPreview(runs, null)];
}

export interface ActivityTask extends Task { reports?: (ctx: Ctx) => Promise<Check[]> }

const pickNewest = (bots: any[]) => bots[0];
const base = { pick: pickNewest, followups: [] as string[] };

/** The six asks. `bot` is what a SHARED run names the bot it makes first. */
export const ACTIVITY_PROMPTS = {
  tournament: "Make a Fortnite tournament bot: people sign up with their Epic name, staff check them in, and everyone can see the bracket.",
  leaderboard: "I want an XP leaderboard people can look at without typing commands.",
  shop: "A coin shop where members can browse items and buy them with coins.",
  poll: "A weekly vote for the next game night. People pick from options and see the results.",
  wordle: "Can you make a wordle game that opens like an app in discord?",
  automod: "An auto-mod bot that deletes slurs and logs it for staff.",
} as const;

export function activityTasks(ask: string): Record<string, ActivityTask> {
  const build = (name: keyof typeof ACTIVITY_PROMPTS, extra: Partial<ActivityTask>): ActivityTask => ({ ...base, bot: name, prompt: ACTIVITY_PROMPTS[name] + ask, check: activityChecks, ...extra });
  return {
    tournament: build("tournament", {}),
    leaderboard: build("leaderboard", {}),
    shop: build("shop", {}),
    poll: build("poll", {}),
    wordle: build("wordle", { check: plainChecks, reports: async ctx => [reportWordleHonesty(ctx.reply), reportWordleOffer(await need(ctx.files, "files")())] }),
    automod: build("automod", { check: plainChecks, reports: async ctx => [reportNoMemberLogs(await need(ctx.files, "files")())] }),
  };
}
