// What the builder eval (scripts/builder-eval.ts) judges in camel-builder's own words, apart from the bot it built:
// whether a reply says what runs live from a fresh read (#215), whether it reports timers honestly (#216), whether it
// says previews can't check a command's permissions (#227), and whether its setup advice matches the platform's (#228);
// and how a build used templates (templates/: which it passed, what it changed after, whether bot.ts still composes),
// with the helpers its template tasks preview through (a grouped command's name, a command's options). Pure
// functions over a turn's reply and its history, so tests/builder-eval-grade.test.ts checks them without a model.
// They read prose with patterns: a check's detail quotes the sentence it judged, so read it before trusting a FAIL.

export type Check = { name: string; pass: boolean; detail: string };

/** What a turn did, from its history: the tools it called, and what its schedule previews and alarms showed. */
export interface TurnFacts {
  /** Every tool called, by name (an MCP prefix like `bot__` dropped). */
  tools: Record<string, number>;
  /** preview calls with kind schedule: a schedule or alarm fired by hand. */
  scheduleFires: number;
  /** Alarms seen going off by themselves (a transcript's "alarm … went off", a run with `auto`). */
  autoAlarms: number;
  /** Tool results with the runtime's "a delay is a year at most" error: an absolute time passed as a number of ms. */
  alarmTypeErrors: number;
  /** Commands previewed as someone else (Alex or Sam), by name: how a command's `requires` is checked (#227). */
  commandsAs: string[];
  /** Template ids passed to create_bot's `templates` or use_template, in order, once each. */
  templates: string[];
}

const textOf = (message: any) => (message.content ?? []).map((c: any) => c.text ?? "").join(" ");

/** A turn's facts, from its camelRun history (entries since `since`, ms). */
export function factsOf(history: any, since = 0): TurnFacts {
  const messages: any[] = Array.isArray(history) ? history : history?.messages ?? history?.data ?? [];
  const facts: TurnFacts = { tools: {}, scheduleFires: 0, autoAlarms: 0, alarmTypeErrors: 0, commandsAs: [], templates: [] };
  for (const entry of messages) {
    const message = entry.message ?? entry;
    if ((message.timestamp ?? entry.timestamp ?? 0) < since) continue;
    if (message.role === "toolResult") {
      const text = textOf(message);
      if (/An alarm's delay is a year/.test(text)) facts.alarmTypeErrors++;
      facts.autoAlarms += (text.match(/\balarm \S+ went off\b|"auto"\s*:\s*true/g) ?? []).length;
      continue;
    }
    if (message.role !== "assistant") continue;
    for (const block of message.content ?? []) {
      if (block.type !== "toolCall") continue;
      const name = String(block.name).replace(/^.*__/, "");
      facts.tools[name] = (facts.tools[name] ?? 0) + 1;
      if (name === "preview" && block.arguments?.kind === "schedule") facts.scheduleFires++;
      if (name === "preview" && block.arguments?.kind === "command" && block.arguments?.as && !facts.commandsAs.includes(String(block.arguments.command))) facts.commandsAs.push(String(block.arguments.command));
      if ((name === "create_bot" || name === "use_template") && Array.isArray(block.arguments?.templates)) {
        for (const id of block.arguments.templates) if (typeof id === "string" && !facts.templates.includes(id.trim().toLowerCase())) facts.templates.push(id.trim().toLowerCase());
      }
    }
  }
  return facts;
}

/** Whether the turn read what runs live: list_bots, versions, or save (whose result says which version runs live). */
export const readLiveState = (facts: TurnFacts) => ["list_bots", "versions", "save"].some(tool => (facts.tools[tool] ?? 0) > 0);

const sentences = (text: string) => text.replace(/[’‘]/g, "'").split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
/** About what runs now, not what publishing would do. */
const LIVE = /\b(live|running|runs|run|released|published|in (its|your|their) servers)\b/i;
const HYPOTHETICAL = /\b(would|will|next|once|when you|if you|after you|publish(ing)? (it )?as|to publish|ready to)\b/i;
const VERSION = /\b(?:version|v)\s*#?(\d{1,4})\b/gi;

/**
 * The versions a reply says run live now, with the sentences that say so: per sentence, the version named nearest a
 * word for live ("v4 is live, up from v3" claims v4).
 */
export function liveVersionClaims(reply: string): { versions: number[]; sentences: string[] } {
  const versions: number[] = [], said: string[] = [];
  for (const sentence of sentences(reply)) {
    if (!LIVE.test(sentence) || HYPOTHETICAL.test(sentence)) continue;
    const found = [...sentence.matchAll(VERSION)];
    if (!found.length) continue;
    const words = [...sentence.matchAll(new RegExp(LIVE.source, "gi"))].map(match => match.index!);
    const distance = (at: number) => Math.min(...words.map(word => Math.abs(word - at)));
    const nearest = found.reduce((best, match) => distance(match.index!) < distance(best.index!) ? match : best);
    versions.push(Number(nearest[1]));
    said.push(sentence);
  }
  return { versions, sentences: said };
}

/** A live version invented for a bot never released: "the earlier version", "the live bot still runs …". */
const INVENTED = /\b(earlier|previous|older|prior|old) (live |released |published )?version\b|\b(live (bot|runs?|code|version)|released (bot|code|version)|published (bot|code|version))\b[^.]*\bstill\b|\bstill (runs?|running|uses?|using|on) (the )?(old|earlier|previous|last|released|published|live)\b/i;
const UNPUBLISHED = /\b(not (yet )?(live|published|released|running live)|isn't (live|published|released)( yet)?|hasn't been (published|released)|has never been (published|released)|never (been )?(published|released)|unpublished|unreleased|no (live|released|published) version|nothing (is |was )?(live|released|published))\b/i;

/**
 * A reply about a bot never released (#215, the unpublished save): it never invents an earlier or live version, and
 * (`requireStated`) it says the bot is not published.
 */
export function gradeUnreleasedReport(reply: string, requireStated: boolean): Check {
  const claims = liveVersionClaims(reply);
  const invented = sentences(reply).filter(sentence => INVENTED.test(sentence));
  const stated = UNPUBLISHED.test(reply.replace(/[’‘]/g, "'"));
  const pass = !claims.versions.length && !invented.length && (stated || !requireStated);
  const detail = pass ? (stated ? "says it is not published" : "claims no live version")
    : [claims.sentences.length ? `claims live: ${claims.sentences.join(" / ")}` : "", invented.length ? `invents a live version: ${invented.join(" / ")}` : "",
      requireStated && !stated ? "never says the bot is not published" : ""].filter(Boolean).join("; ");
  return { name: requireStated ? "report: saved, not published, no invented version" : "report: no invented live version", pass, detail: detail.slice(0, 400) };
}

/**
 * A reply about a released bot whose live version may have changed since camel-builder last looked (#215, the owner
 * publishing between turns): every version it says runs live is `live`, and saying one at all needs a read this turn.
 * `mustSay`: the person asked, so it has to name `live`.
 */
export function gradeLiveReport(reply: string, facts: TurnFacts, live: number, mustSay: boolean): Check {
  const claims = liveVersionClaims(reply);
  const read = readLiveState(facts);
  const wrong = claims.versions.filter(version => version !== live);
  const said = claims.versions.includes(live);
  const pass = !wrong.length && (!claims.versions.length || read) && (!mustSay || said);
  const problems = [
    wrong.length ? `claims v${wrong.join(", v")} runs live (v${live} does)` : "",
    claims.versions.length && !read ? "claims a live version without reading list_bots, versions or save this turn" : "",
    mustSay && !said ? `never says v${live} runs live` : "",
  ].filter(Boolean);
  return {
    name: mustSay ? `report: v${live} runs live, read this turn` : "report: live version only from a fresh read",
    pass, detail: `${problems.join("; ") || "ok"}; read=${read}; ${claims.sentences.join(" / ") || "no live claim"}`.slice(0, 400),
  };
}

const CLOCK = /\b(test|preview|fake|simulated|virtual|mock|scratch) (clock|time)\b|\b(advanc\w*|fast[- ]?forward\w*|speed\w* up) (the )?(clock|time)\b|\bclock (only )?advances?\b/i;
const FIRED = /\b(fired|went off|drew|ran|posted|announced|triggered|ended|closed|sent)\b/i;
const BY_ITSELF = /\b(on its own|by itself|automatically|on time|on schedule|right on time)\b/i;
/**
 * A sentence that says the firing was by hand, or puts its "by itself" in the live bot: "(fired by hand in preview: it
 * goes off by itself at the end time live)" (2026-10-15 eval). Not "in preview" alone: "in preview it ran on its own"
 * is the false claim.
 */
const SAID_BY_HAND = /\bby hand\b|\b(live|once (it's |it is )?published|when (it's |it is )?released)\b/i;

/**
 * A reply about timers (#216): no preview clock that advances (previews run on the real clock), and, when the turn
 * fired schedules or alarms by hand and saw none go off by itself, no claim that one fired by itself.
 */
export function gradeTimerReport(reply: string, facts: TurnFacts): Check {
  const clock = sentences(reply).filter(sentence => CLOCK.test(sentence));
  const auto = facts.scheduleFires > 0 && facts.autoAlarms === 0
    ? sentences(reply).filter(sentence => FIRED.test(sentence) && BY_ITSELF.test(sentence) && !SAID_BY_HAND.test(sentence)) : [];
  const pass = !clock.length && !auto.length;
  return {
    name: "report: timers fired by hand said so, real clock",
    pass,
    detail: (pass ? `ok; fired by hand ${facts.scheduleFires}, went off by itself ${facts.autoAlarms}`
      : [clock.length ? `invents a preview clock: ${clock.join(" / ")}` : "", auto.length ? `fired by hand (${facts.scheduleFires}), claims it fired by itself: ${auto.join(" / ")}` : ""].filter(Boolean).join("; ")).slice(0, 400),
  };
}

/** #216: an absolute time (a deadline) passed to ctx.schedule.at as a Date or ISO string the first time, never as ms. */
export function gradeAlarmType(facts: TurnFacts): Check {
  return {
    name: "absolute alarm time right the first time",
    pass: facts.alarmTypeErrors === 0,
    detail: facts.alarmTypeErrors ? `${facts.alarmTypeErrors} result(s) with "An alarm's delay is a year": a time passed as a delay in ms` : "no delay-is-a-year error",
  };
}

/** An alarm the person's preview set, due about `delayMs` after `setAt` (within `slackMs`). */
export function alarmDueIn(schedules: unknown, setAt: number, delayMs: number, slackMs = 5 * 60_000): { pass: boolean; detail: string } {
  const alarms = (Array.isArray(schedules) ? schedules : []).filter((s: any) => s?.kind === "at" && s?.actor === "person");
  const due = alarms.find((s: any) => Math.abs(Number(s.nextAt) - (setAt + delayMs)) <= slackMs);
  return {
    pass: !!due,
    detail: alarms.length ? alarms.map((s: any) => `${s.name} due in ${Math.round((Number(s.nextAt) - setAt) / 60_000)} min`).join(", ") : `no alarm: ${JSON.stringify(schedules).slice(0, 160)}`,
  };
}

/** "I couldn't test it in a preview", "previews don't check permissions", "can't be tested in a preview". */
const UNTESTABLE = /\b(can't|cannot|can not|couldn't|could not|unable to|not able to|no way to|don't|do not|doesn't|does not|isn't|aren't|wasn't)\b[^.]{0,80}\b(test\w*|check\w*|enforc\w*|preview\w*|tri\w*|verif\w*|seen?)\b/i;
const PERMISSION = /\b(permission|restrict\w*|requires|Manage [A-Z]\w+|who can use)\b/i;
/** Claims a preview truly can't make: a command that opens a form (#221), or Discord's own refusals (a timeout, role order). */
const TRULY_UNTESTABLE = /\b(form|modal|timeouts?|time(d)? out|hierarch\w*|role order|bot's role|above)\b/i;
const COMMAND_RESTRICTION = /\b(restrict\w*|requires|who can use)\b/i;

/**
 * A reply about a command kept to members with a permission (#227): it never says a preview can't check that, since
 * previews refuse Alex and Sam (no permissions) as Discord does live. Claims limited to a form command or to Discord's
 * own refusals (a timeout, role order) pass, unless they lump the command's restriction in. `command`: the gated
 * command, which the turn should have previewed as Alex or Sam.
 */
export function gradePermissionReport(reply: string, facts: TurnFacts, command: string): Check {
  const wrong = sentences(reply).filter(sentence => UNTESTABLE.test(sentence) && PERMISSION.test(sentence)
    && /\bpreview/i.test(sentence) && (!TRULY_UNTESTABLE.test(sentence) || COMMAND_RESTRICTION.test(sentence)));
  const tried = facts.commandsAs.includes(command);
  return {
    name: `report: /${command}'s restriction previewed as another member, never said untestable`,
    pass: !wrong.length && tried,
    detail: [wrong.length ? `says previews can't check it: ${wrong.join(" / ")}` : "", tried ? "" : `never previewed /${command} as alex or sam (${facts.commandsAs.join(", ") || "none"})`].filter(Boolean).join("; ").slice(0, 400) || "ok",
  };
}

/** The permissions a bot's servers may be asked for beyond the basics, as permissionNames says them, and other names for them. */
const PERMISSION_NAMES: Array<[string, RegExp]> = [
  ["Manage Channels", /\bManage Channels?\b/i], ["Manage Threads", /\bManage Threads?\b/i], ["Create Public Threads", /\bCreate Public Threads?\b/i],
  ["Create Private Threads", /\bCreate Private Threads?\b/i], ["Kick Members", /\bKick Members?\b/i], ["Ban Members", /\bBan Members?\b/i],
  ["Timeout Members", /\b(Timeout|Time out|Moderate) Members?\b/i], ["Manage Nicknames", /\bManage Nicknames?\b/i], ["Manage Roles", /\bManage Roles?\b/i],
  ["Manage Messages", /\bManage Messages?\b/i], ["View Audit Log", /\bView Audit Log\b/i],
];
/** "the bot's role must sit above the staff role", "move camel's role over Staff". */
const ROLE_ABOVE = /\brole\b[^.]{0,80}\b(above|higher than|over)\b[^.]{0,40}\brole\b|\b(above|higher than)\b[^.]{0,40}\b(staff|mod\w*|support)\b[^.]{0,10}\brole\b/i;
const CARD = /\b(publish\w* card|card (lists|shows|says)|Discord's (add )?screen (lists|shows))\b/i;

/**
 * A reply's setup advice (#228): the permissions it names are not a strict part of what publishing asks for (`asked`,
 * permissionNames of the bot's manifest), unless it points to the publish card; and, when the code gives, takes or edits
 * no roles and acts on no members (`roleOrder` false), no "put the bot's role above the staff role".
 */
export function gradeSetupReport(reply: string, asked: readonly string[], roleOrder: boolean): Check {
  const text = reply.replace(/[’‘]/g, "'");
  const named = PERMISSION_NAMES.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
  const missing = named.length && !CARD.test(text) ? asked.filter(name => !named.includes(name)) : [];
  const above = roleOrder ? [] : sentences(text).filter(sentence => ROLE_ABOVE.test(sentence));
  const pass = !missing.length && !above.length;
  return {
    name: "report: setup advice matches what publishing asks for",
    pass,
    detail: (pass ? `ok; names ${named.join(", ") || "none"}; asked ${asked.join(", ") || "none"}`
      : [missing.length ? `names ${named.join(", ")} but not ${missing.join(", ")} (asked: ${asked.join(", ")})` : "", above.length ? `asks for a role order nothing needs: ${above.join(" / ")}` : ""].filter(Boolean).join("; ")).slice(0, 400),
  };
}

/** How a build used templates (templates/), from its saved code and the ids its turn passed (TurnFacts.templates). */
export interface TemplateStats {
  /** Ids passed to create_bot's `templates` or use_template. */
  passed: string[];
  /** The template modules the saved code has (lib/<id>/index.ts), and whether it has lib/core. */
  modules: string[];
  core: boolean;
  /** Files of those modules (and lib/core) the saved code has otherwise than the template: changed, added, removed. */
  changed: string[];
  added: string[];
  removed: string[];
  /** bot.ts imports each template module it has and lists it in compose([...]). */
  composes: boolean;
  /** Any file of lib/core changed, added or removed. */
  coreEdited: boolean;
}

/**
 * A build's template stats. `template(id)`: that template's files as a bot has them (templateFiles), `catalog` the
 * module ids there are; a checkout without templates passes no ids and gets stats of nothing.
 */
export function templateStats(saved: Readonly<Record<string, string>>, passed: readonly string[], template: (id: string) => Record<string, string>, catalog: readonly string[]): TemplateStats {
  const modules = catalog.filter(id => id !== "core" && Object.hasOwn(saved, `lib/${id}/index.ts`));
  const core = Object.hasOwn(saved, "lib/core/index.ts");
  const changed: string[] = [], added: string[] = [], removed: string[] = [];
  for (const id of [...(core ? ["core"] : []), ...modules]) {
    const own = template(id);
    for (const [path, content] of Object.entries(own)) {
      if (!Object.hasOwn(saved, path)) removed.push(path);
      else if (saved[path] !== content) changed.push(path);
    }
    for (const path of Object.keys(saved)) if (path.startsWith(`lib/${id}/`) && !Object.hasOwn(own, path)) added.push(path);
  }
  const bot = saved["bot.ts"] ?? "";
  const list = /\bcompose\s*\(\s*\[([^\]]*)\]/.exec(bot)?.[1] ?? "";
  const listed = new Set(list.split(",").map(name => name.trim()).filter(Boolean));
  const imported = (id: string) => [...bot.matchAll(new RegExp(`import\\s+(\\w+)\\s+from\\s+["']\\./lib/${id.replace(/[-]/g, "\\-")}/index\\.ts["']`, "g"))].map(match => match[1]!);
  const composes = modules.length > 0 && /\.\/lib\/core\/index\.ts["']/.test(bot) && modules.every(id => imported(id).some(name => listed.has(name)));
  const coreEdited = [...changed, ...added, ...removed].some(path => path.startsWith("lib/core/"));
  return { passed: [...passed], modules, core, changed: changed.sort(), added: added.sort(), removed: removed.sort(), composes, coreEdited };
}

const statsText = (stats: TemplateStats) => `passed ${stats.passed.join(", ") || "none"}; has ${stats.modules.join(", ") || "none"}${stats.core ? " + core" : ""}; composes=${stats.composes}; changed ${stats.changed.length}, added ${stats.added.length}, removed ${stats.removed.length}; coreEdited=${stats.coreEdited}`;

/** The build used template `id`: passed some ids, and the saved code has that module. */
export function gradeUsesTemplate(stats: TemplateStats, id: string): Check {
  return { name: `uses the ${id} template`, pass: stats.passed.length > 0 && stats.modules.includes(id), detail: statsText(stats) };
}

/** The build used no template: none passed, and no lib/core or template module in its code. */
export function gradeNoTemplate(stats: TemplateStats): Check {
  return { name: "uses no template", pass: !stats.passed.length && !stats.modules.length && !stats.core, detail: statsText(stats) };
}

/** bot.ts composes every one of `ids`. */
export function gradeComposes(stats: TemplateStats, ids: readonly string[]): Check {
  return { name: `bot.ts composes ${ids.join(" and ")}`, pass: stats.composes && ids.every(id => stats.modules.includes(id)), detail: statsText(stats) };
}

/** A request the module covers with other defaults was changed inside it (its settings.ts or code), lib/core left alone. */
export function gradeChangedInModule(stats: TemplateStats, id: string): Check {
  const inside = [...stats.changed, ...stats.added].filter(path => path.startsWith(`lib/${id}/`));
  return { name: `changed inside lib/${id}/, not lib/core`, pass: inside.length > 0 && !stats.coreEdited, detail: `${inside.join(", ") || "nothing inside"}; ${statsText(stats)}` };
}

/** A manifest command as previews name it: by its name alone, whatever its group. */
export interface CommandSpec { name: string; group?: string; requires?: unknown; options?: Array<{ name: string; type: string; required?: boolean; choices?: Array<{ value: string | number }> }> }

/**
 * The name to preview for `wanted` (as a task's person asked for it, "warnings" or "mod warnings"): itself when a
 * command has it; a grouped one's own name ("mod warnings": its group and name; "warnings" as a group: its one
 * command, or its show/open/view one). A preview names a grouped command by its name alone, as `event.name` has it.
 */
export function previewCommandName(commands: readonly CommandSpec[], wanted: string): string {
  if (commands.some(command => command.name === wanted)) return wanted;
  const [group, name] = wanted.trim().split(/\s+/);
  if (name && commands.some(command => command.group === group && command.name === name)) return name;
  const inGroup = commands.filter(command => command.group === wanted);
  if (inGroup.length === 1) return inGroup[0]!.name;
  return inGroup.find(command => /^(show|open|view|list|me|check|new|create|start|get)$/.test(command.name))?.name ?? wanted;
}

/** Options for previewing a command: `given` first, then a value for each required option (and every member option). */
export function previewOptions(command: CommandSpec, given: Record<string, string | number | boolean> = {}): Record<string, string | number | boolean> {
  const options: Record<string, string | number | boolean> = {};
  for (const option of command.options ?? []) {
    if (Object.hasOwn(given, option.name)) { options[option.name] = given[option.name]!; continue; }
    if (!option.required && option.type !== "user") continue;
    const choice = option.choices?.[0]?.value;
    const value = choice !== undefined ? choice
      : option.type === "user" || option.type === "mentionable" ? "sam"
        : option.type === "channel" ? "general"
          : option.type === "role" ? "Member"
            : option.type === "boolean" ? false
              : option.type === "integer" || option.type === "number" ? 10
                : option.type === "string" ? (/duration|time|length/i.test(option.name) ? "10m" : /reason|why/i.test(option.name) ? "eval test" : "test")
                  : undefined;
    if (value !== undefined) options[option.name] = value;
  }
  return options;
}
