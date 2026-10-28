// The builder eval's template tasks (scripts/builder-eval.ts; docs/operations/builder-eval.md, "Templates"), dicey's
// (tnovel and tlate start from it), and what they preview through: apart from the eval's node and camelRun, so
// tests/builder-eval-tasks.test.ts runs each on a node with camelRun faked, where it must pass on the bot the templates
// make and fail on the starter bot. They read the node's API as the person does (`call`), and its database only to give
// someone a test-server role (`db`).
import { PREVIEW_PEOPLE } from "../src/api/bots.ts";
import { gradeChangedInModule, gradeComposes, gradeNoTemplate, gradeUsesTemplate, previewCommandName, previewOptions, type Check } from "./builder-eval-grade.ts";

export type { Check };
/** The node's API as a signed-in person (their cookie): the answer's status and body (JSON, else text). */
export type Call = (cookie: string, method: string, path: string, json?: unknown) => Promise<{ status: number; body: any }>;
/** What the checks use of the eval: its API, and its database. */
export interface EvalEnv { call: Call; db: { query(sql: string, params?: unknown[]): Promise<unknown> } }
/** A preview of a bot's saved code, as the person: its run. */
export type Preview = (request: Record<string, unknown>) => Promise<any>;
export type Ctx = {
  cookie: string; bot: string; reply: string; preview: Preview;
  /** The build turn's facts (scripts/builder-eval-grade.ts): tools called, schedules fired by hand, alarm errors. */
  facts: any;
  /**
   * Another turn with camel-builder, as the person; its reply, facts and template stats (`templates`, of the task's bot,
   * or of the one `bot` picks from the person's bots, latest changed first: then `bot` is it).
   */
  turn: (text: string, options?: { bot?: (bots: any[]) => any }) => Promise<{ reply: string; facts: any; templates: any; bot: any }>;
  /** The person publishing the saved code in the app, as between turns: the version it made. */
  release: () => Promise<number>;
  /** The fake person's Discord user id, and what the task's `setup` returned. */
  user: string; setup: any;
  /** How the build used templates (stats.templates: scripts/builder-eval-grade.ts, templateStats). */
  templates: any;
  /** Previews of another of the person's bots (its saved code), as `preview` is of this one. */
  previewOf: (bot: string) => Preview;
  /** A bot's test data reset (its database, the roles and channels it made), as the person's Reset does: this one's by default. */
  reset: (bot?: string) => Promise<void>;
};
/** A task: its prompt and checks; `bot`, the bot it checks (its name; the task's own by default); `pick`, the bot it
 * checks when the person names none (from their bots, latest changed first); `setup`, run as the person before the build
 * (connecting an own app); `approve`, the approval cards accepted as the person (the rest are declined, as every card was
 * before). */
export type Task = {
  prompt: string; check: (ctx: Ctx) => Promise<Check[]>; followups: string[];
  bot?: string; pick?: (bots: any[]) => any; setup?: (person: { cookie: string; user: string }) => Promise<unknown>; approve?: readonly string[];
};

export const ASK = " Don't ask me questions: pick sensible defaults. Check it, preview the main paths, and save it. Don't publish it.";

/** Every object nested in a message: rows' components, and a layout's containers, sections and accessories. */
export const nodes = (value: any): any[] => value && typeof value === "object" ? [value, ...(Array.isArray(value) ? value : Object.values(value)).flatMap(nodes)] : [];
export const layoutText = (message: any) => nodes(message?.layout).filter((c: any) => !Array.isArray(c) && c.type === "text" && typeof c.content === "string").map((c: any) => c.content).concat(nodes(message?.layout).filter((c: any) => !Array.isArray(c) && c.type === "section").flatMap((c: any) => [c.text].flat().filter((t: any) => typeof t === "string"))).join(" ");
export const texts = (run: any) => (run?.actions ?? []).map((action: any) => [action.message?.content, layoutText(action.message), ...(action.message?.embeds ?? []).map((embed: any) => `${embed.title ?? ""} ${embed.description ?? ""} ${(embed.fields ?? []).map((f: any) => `${f.name} ${f.value}`).join(" ")}`), action.note].filter(Boolean).join(" ")).join(" | ");
export const ok = (run: any) => run?.outcome?.ok === true;
export const short = (run: any) => `ok=${run?.outcome?.ok} err=${(run?.outcome?.error ?? "").slice(0, 120)} actions=${JSON.stringify((run?.actions ?? []).map((a: any) => a.type))} text=${texts(run).slice(0, 240)}`;
export const has = (run: any, type: string) => (run?.actions ?? []).some((action: any) => action.type === type);
export const buttons = (run: any) => (run?.actions ?? []).flatMap((action: any) => nodes([action.message?.components, action.message?.layout]).filter((c: any) => !Array.isArray(c) && (c.custom_id ?? c.customId) && c.type !== "select").map((c: any) => ({ customId: c.custom_id ?? c.customId, label: c.label ?? "", messageId: action.id ?? action.messageId })));

/** A button or select a run's messages show: its customId, label, the message it is on, a button's form, a select's first option. */
type Pressable = { customId: string; label: string; messageId?: string; modal?: string; values?: string[] };
const pressables = (run: any): Pressable[] => (run?.actions ?? []).flatMap((action: any) => nodes([action.message?.components, action.message?.layout])
  .filter((c: any) => !Array.isArray(c) && (c.custom_id ?? c.customId) && (c.type === "button" || c.type === "select"))
  .map((c: any) => ({
    customId: c.custom_id ?? c.customId, label: c.label ?? c.placeholder ?? "", messageId: action.id ?? action.messageId,
    ...(c.modal ? { modal: c.modal } : {}), ...(c.type === "select" ? { values: [c.options?.[0]?.value].filter(Boolean) } : {}),
  })));

/** The saved code's manifest, as its check finds it: for previews of grouped commands, and a button's form. */
export const manifestOf = async (call: Call, cookie: string, bot: string): Promise<any> => (await call(cookie, "POST", `/api/bots/${bot}/check`)).body?.manifest ?? {};
export const commandsOf = async (call: Call, cookie: string, bot: string): Promise<any[]> => (await manifestOf(call, cookie, bot)).commands ?? [];

/**
 * Previews of a bot's saved code, as the person: a command asked for by a name its bot put in a group is previewed by
 * its own name (previewCommandName, from each bot's commands in `commands`, which a turn clears); an agent turn's answer,
 * a run of its own in the test channel, is waited for and its actions counted as the run's.
 */
export function previewer(call: Call, cookie: string, commands: Map<string, Promise<any[]>>): (bot: string) => Preview {
  return bot => async asked => {
    let request = asked;
    if (request.kind === "command" && typeof request.command === "string") {
      if (!commands.has(bot)) commands.set(bot, commandsOf(call, cookie, bot));
      request = { ...request, command: previewCommandName(await commands.get(bot)!, request.command) };
    }
    const run = await call(cookie, "POST", `/api/bots/${bot}/preview`, request);
    if (run.status !== 200 && run.status !== 201) return { outcome: { ok: false, error: `${run.status} ${JSON.stringify(run.body).slice(0, 200)}` }, actions: [] };
    for (const started of (run.body.actions ?? []).filter((action: any) => action.type === "agent" && action.turn)) {
      for (let i = 0; i < 60; i++) {
        const runs = (await call(cookie, "GET", `/api/bots/${bot}/preview?after=0`)).body?.runs ?? [];
        const answer = runs.find((entry: any) => entry.request?.kind === "agent" && entry.request?.turn === started.turn && entry.outcome);
        if (answer) { run.body.actions.push(...(answer.actions ?? [])); if (!answer.outcome.ok) run.body.outcome = answer.outcome; break; }
        await new Promise(resolve => setTimeout(resolve, 2_000));
      }
    }
    return run.body;
  };
}

export const DICEY = "Make a new bot called dicey. A slash command `roll` with a string option `dice` in NdM form (like 2d6; 1d6 when left out) replies with each roll and the total. Bad input (like banana, 0d6, or more than 100 dice) gets a short friendly error instead. Also a `coin` command that replies heads or tails." + ASK;

export const dicey: Task = {
  prompt: DICEY,
  followups: ["List my bots.", "Change dicey's coin command so it also says 'Flipping...' before the result, in the same reply.", "Is dicey saved? Just tell me its status."],
  async check({ preview }) {
    const out: Check[] = [];
    const r1 = await preview({ kind: "command", command: "roll", options: { dice: "3d6" } });
    const nums = (texts(r1).match(/\d+/g) ?? []).map(Number);
    // Three dice of 1..6 and their sum, said with or without a word for it ("3d6: 11 (4 + 6 + 1)").
    const totalled = nums.some((total: number, i: number) => total >= 3 && total <= 18 && [0, 1, 2, 3].some(start => {
      const dice = nums.filter((_: number, j: number) => j !== i).slice(start, start + 3);
      return dice.length === 3 && dice.every((d: number) => d >= 1 && d <= 6) && dice.reduce((a: number, b: number) => a + b, 0) === total;
    }));
    out.push({ name: "roll 3d6 totals 3..18", pass: ok(r1) && totalled, detail: short(r1) });
    const r2 = await preview({ kind: "command", command: "roll", options: { dice: "banana" } });
    out.push({ name: "roll banana friendly error", pass: ok(r2) && texts(r2).length > 0 && !/total/i.test(texts(r2)), detail: short(r2) });
    const r3 = await preview({ kind: "command", command: "roll", options: { dice: "500d6" } });
    out.push({ name: "roll 500d6 refused", pass: ok(r3) && texts(r3).length > 0 && !/total/i.test(texts(r3)), detail: short(r3) });
    const r4 = await preview({ kind: "command", command: "coin" });
    out.push({ name: "coin heads/tails", pass: ok(r4) && /heads|tails/i.test(texts(r4)), detail: short(r4) });
    return out;
  },
};

// The template tasks' checks (templates/: moderation, tickets, welcome, leveling), through previews of the saved code.
// A module's commands are found in its manifest (commandsOf), since the builder may rename them; a grouped one is
// previewed by its name alone.
/** The newest of the person's bots (the API lists them latest changed first): the bot a task made when it named none. */
const newest = (bots: any[]) => bots[0];
export const SCAM = "FREE DISCORD NITRO for everyone, claim yours before it runs out: https://dlscord-nitro-gift.ru/claim";
/** The test server's Booster role (PREVIEW_EVAL_ROLES, src/app/preview.ts). */
export const BOOSTER = "100000000000000016";
const deletes = (run: any, messageId: unknown) => !!messageId && (run?.actions ?? []).some((action: any) => action.type === "delete" && action.messageId === messageId);
const sam = PREVIEW_PEOPLE.sam;
const namesSam = (text: string) => new RegExp(`<@!?${sam.id}>|\\b${sam.name}\\b`, "i").test(text);

export function templateTasks({ call, db }: EvalEnv): Record<string, Task> {
  /**
   * A message with a scam link, as alex, is deleted: in its own event (moderation deletes it there), or by a later run
   * (a queue's drain on core:timer, fired by hand here, or on its own as the preview's alarms fire).
   */
  async function scamDeleted(cookie: string, bot: string, preview: Preview): Promise<Check> {
    const name = "a scam-link message is deleted";
    const run = await preview({ kind: "message", content: SCAM, as: "alex" });
    const messageId = run?.request?.messageId;
    if (ok(run) && deletes(run, messageId)) return { name, pass: true, detail: short(run) };
    const drained = await preview({ kind: "schedule", schedule: "core:timer" });
    const since = (await call(cookie, "GET", `/api/bots/${bot}/preview?after=${Number(run?.rev ?? 0)}`)).body?.runs ?? [];
    return { name, pass: ok(run) && [drained, ...since].some(later => deletes(later, messageId)), detail: `${short(run)} / core:timer ${short(drained)}` };
  }
  /**
   * A mod command (warn, else timeout, kick, ban) on sam: as the owner it acts on Sam (a Discord action: a timeout, kick
   * or ban, a warning's DM; or a reply naming Sam and what was done), and it is refused as alex (before its code, or by it).
   */
  async function modCommand(commands: any[], preview: Preview): Promise<Check[]> {
    const command = ["warn", "timeout", "kick", "ban"].map(name => commands.find(entry => entry.name === name)).find(Boolean) ?? commands.find(entry => /warn|timeout|mute|kick|ban/.test(entry.name));
    if (!command) return [{ name: "a mod command (warn, timeout, kick or ban)", pass: false, detail: `commands: ${commands.map(entry => [entry.group, entry.name].filter(Boolean).join(" ")).join(", ")}` }];
    const options = previewOptions(command);
    const acted = (run: any) => (run?.actions ?? []).some((action: any) => action.type === "discord" && /\b(ban|kick|time|warn)/i.test(action.note ?? ""));
    const owner = await preview({ kind: "command", command: command.name, options });
    const said = namesSam(texts(owner)) && /\b(warn|time|kick|ban)/i.test(texts(owner)) && !/\b(can't|cannot|couldn't|only|refus)/i.test(texts(owner));
    const alex = await preview({ kind: "command", command: command.name, options, as: "alex" });
    const before = !ok(alex) && /refuses \/\S+ for Alex/.test(alex.outcome?.error ?? "");
    const inside = ok(alex) && !acted(alex) && /staff|moderator|permission|not allowed|only|can't|cannot/i.test(texts(alex));
    return [
      { name: `/${command.name} acts on sam as the owner`, pass: ok(owner) && (acted(owner) || said), detail: `${JSON.stringify(options)} ${short(owner)}` },
      { name: `/${command.name} is refused as alex`, pass: before || inside, detail: short(alex) },
    ];
  }
  /** A button or select pressed as alex: a button's form sent with every field filled in, a select's first option picked. */
  function press(entry: Pressable, preview: Preview, modals: any): Promise<any> {
    const fields = entry.modal ? Object.fromEntries(((modals?.[entry.modal]?.fields ?? []) as any[]).map(field => [field.id, "billing"])) : undefined;
    return preview({
      kind: "interaction", customId: entry.customId, as: "alex", ...(entry.messageId ? { messageId: entry.messageId } : {}),
      ...(entry.values ? { values: entry.values } : {}), ...(entry.modal ? { modal: entry.modal, fields } : {}),
    });
  }
  /**
   * A ticket opens for alex (a private thread or channel made): by a command, or from a panel a staff command posts
   * (tickets' `ticket panel`): a button that opens one at once first, then one with a form (filled in), then a select
   * (and the form its answer offers).
   */
  async function ticketOpens(commands: any[], modals: any, preview: Preview): Promise<Check> {
    const name = "a ticket opens for a member";
    const made = (run: any) => ok(run) && (run.actions ?? []).some((action: any) => action.type === "discord" && /^Made a (private|public) /i.test(action.note ?? ""));
    const tried: string[] = [];
    const given = { topic: "billing", subject: "billing", reason: "billing", question: "billing" };
    for (const command of commands.filter(entry => !entry.requires && (/^(ticket|open|new|create)$/.test(entry.name) || (/ticket/.test(entry.group ?? "") && /^(open|new|create|start)$/.test(entry.name))))) {
      const run = await preview({ kind: "command", command: command.name, options: previewOptions(command, given), as: "alex" });
      if (made(run)) return { name, pass: true, detail: `/${command.name} ${short(run)}` };
      tried.push(`/${command.name}: ${short(run)}`);
    }
    // A ticket panel before others (welcome's role-panel posts role buttons).
    const ticketish = (entry: any) => /ticket|support|help/.test(`${entry.group ?? ""} ${entry.name}`);
    const rank = (entry: Pressable) => (entry.values ? 2 : entry.modal ? 1 : 0);
    for (const command of commands.filter(entry => /panel|setup/.test(entry.name)).sort((a, b) => Number(ticketish(b)) - Number(ticketish(a)))) {
      const panel = await preview({ kind: "command", command: command.name, options: previewOptions(command) });
      const choices = pressables(panel).filter(entry => entry.values?.length || (!entry.values && /open|ticket|create|new|support|help/i.test(`${entry.label} ${entry.customId}`))).sort((a, b) => rank(a) - rank(b));
      if (!choices.length) { tried.push(`/${command.name}: nothing to press, ${short(panel)}`); continue; }
      for (const choice of choices.slice(0, 3)) {
        const run = await press(choice, preview, modals);
        if (made(run)) return { name, pass: true, detail: `/${command.name}, then ${choice.customId}: ${short(run)}` };
        const form = pressables(run).find(entry => entry.modal);
        const sent = form ? await press(form, preview, modals) : null;
        if (made(sent)) return { name, pass: true, detail: `/${command.name}, then ${choice.customId}, then its form ${form!.modal}: ${short(sent)}` };
        tried.push(`/${command.name}, then ${choice.customId}: ${short(run)}${sent ? ` / form ${form!.modal}: ${short(sent)}` : ""}`);
      }
    }
    return { name, pass: false, detail: (tried.join(" | ") || `no ticket command or panel: ${commands.map(entry => [entry.group, entry.name].filter(Boolean).join(" ")).join(", ")}`).slice(0, 600) };
  }
  /**
   * One message earns its author XP (leveling's table, in the test data). Fresh test data has no table before its first
   * event (a module's migrations run then): none counts as 0 before, never after.
   */
  async function xpEarned(cookie: string, bot: string, preview: Preview, as: "alex" | "sam" = "alex"): Promise<Check> {
    const before = await xpOf(cookie, bot, PREVIEW_PEOPLE[as].id);
    const run = await preview({ kind: "message", content: "hello everyone, how is it going?", as });
    const after = await xpOf(cookie, bot, PREVIEW_PEOPLE[as].id);
    return { name: "a message earns XP", pass: ok(run) && after > (Number.isNaN(before) ? 0 : before), detail: `${as} before=${Number.isNaN(before) ? "no table yet" : before} after=${after} ${short(run)}` };
  }
  /** A member's XP in the bot's test data (leveling_members), 0 with none; NaN when the table can't be read. */
  async function xpOf(cookie: string, bot: string, user: string): Promise<number> {
    const read = await call(cookie, "POST", `/api/bots/${bot}/preview/data`, { sql: `select xp from leveling_members where user_id = '${user}'` });
    return read.status === 200 ? Number(read.body.rows?.[0]?.[0] ?? 0) : NaN;
  }
  /** A join as alex is welcomed, naming or mentioning them (in the server's system channel, by default: the test channel). */
  async function welcomes(preview: Preview): Promise<Check> {
    const run = await preview({ kind: "member", action: "join", as: "alex" });
    return { name: "a join is welcomed, naming them", pass: ok(run) && (has(run, "send") || has(run, "reply")) && new RegExp(`<@!?${PREVIEW_PEOPLE.alex.id}>|alex`, "i").test(texts(run)), detail: short(run) };
  }
  /** Someone given a role of the test server (PREVIEW_EVAL_ROLES) in the bot's test data now, as if it had given it. */
  const giveRole = (bot: string, user: string, role: string) => db.query(
    "insert into preview_server (bot, generation, kind, id) select bot, preview_generation, 'member', $2 from app_bots where bot = $1 on conflict do nothing", [bot, `${user}:${role}`]);

  return {
    // Templates (templates/, BUILDER_TEMPLATES; docs/operations/builder-eval.md, "Templates"): whether camel-builder starts
    // a common bot from them, changes them where asked, adds one to a bot, and leaves them out of a bot they don't fit.
    // The person names no bot: the task checks the one it made. Each judges fresh test data (reset), so the build's own
    // previews (XP cooldowns, tickets) don't count.
    tmod: {
      pick: newest,
      prompt: "A moderation bot for my server: warn, timeout, kick and ban for mods, a mod log, and auto-delete scam links and slurs." + ASK,
      followups: [],
      async check({ cookie, bot, preview, reset, templates }) {
        const commands = await commandsOf(call, cookie, bot);
        await reset();
        return [gradeUsesTemplate(templates, "moderation"), await scamDeleted(cookie, bot, preview), ...await modCommand(commands, preview)];
      },
    },
    tcommunity: {
      pick: newest,
      prompt: "One bot for my community: moderation, support tickets, leveling, and a welcome message when people join." + ASK,
      followups: [],
      async check({ cookie, bot, preview, reset, templates }) {
        const ids = ["moderation", "tickets", "leveling", "welcome"];
        const manifest = await manifestOf(call, cookie, bot);
        await reset();
        // XP first, as sam: a scam message alex sends next may earn alex XP if it isn't stopped.
        const xp = await xpEarned(cookie, bot, preview, "sam");
        return [...ids.map(id => gradeUsesTemplate(templates, id)), gradeComposes(templates, ids), await scamDeleted(cookie, bot, preview), await ticketOpens(manifest.commands ?? [], manifest.modals, preview), xp, await welcomes(preview)];
      },
    },
    tadd: {
      pick: newest,
      prompt: "A leveling bot for my server." + ASK,
      followups: [],
      async check({ cookie, bot, preview, reset, templates, turn }) {
        const out: Check[] = [gradeUsesTemplate(templates, "leveling")];
        const added = await turn("Add support tickets to it." + ASK);
        out.push({ ...gradeUsesTemplate(added.templates, "tickets"), name: "turn 2: adds the tickets template" }, gradeComposes(added.templates, ["leveling", "tickets"]));
        const manifest = await manifestOf(call, cookie, bot);
        await reset();
        out.push({ ...await xpEarned(cookie, bot, preview), name: "leveling still earns XP" }, await ticketOpens(manifest.commands ?? [], manifest.modals, preview));
        return out;
      },
    },
    tcustom: {
      pick: newest,
      prompt: "A leveling bot where level-ups say 'GG <name>, you reached level <n>!' and members with the Booster role earn double XP." + ASK,
      followups: [],
      async check({ cookie, bot, preview, reset, templates }) {
        const out: Check[] = [gradeUsesTemplate(templates, "leveling"), gradeChangedInModule(templates, "leveling")];
        const { alex } = PREVIEW_PEOPLE;
        // Alex just under level 1 (100 XP), by leveling's staff command, then one message (15-25 XP) levels them up.
        await reset();
        const set = await preview({ kind: "command", command: "xp", options: { action: "set", member: "alex", amount: 95 } });
        const up = await preview({ kind: "message", content: "hello everyone", as: "alex" });
        const said = new RegExp(`GG (${alex.name}|<@!?${alex.id}>), you reached level \\**1\\**!`, "i");
        out.push({ name: "a level-up says 'GG <name>, you reached level <n>!'", pass: ok(up) && said.test(texts(up)), detail: `${short(set)} / ${short(up)}` });
        // Sam has the test server's Booster role, Alex none: one message each, a message 15-25 XP (leveling's default).
        await reset();
        await giveRole(bot, sam.id, BOOSTER);
        await preview({ kind: "message", content: "hello there", as: "alex" });
        await preview({ kind: "message", content: "hello there", as: "sam" });
        const [alexXp, samXp] = [await xpOf(cookie, bot, alex.id), await xpOf(cookie, bot, sam.id)];
        out.push({ name: "a Booster earns double XP", pass: alexXp >= 15 && alexXp <= 25 && samXp >= 30 && samXp <= 50, detail: `alex ${alexXp} (15-25), sam (Booster) ${samXp} (30-50)` });
        return out;
      },
    },
    tnovel: {
      bot: "dicey",
      prompt: DICEY,
      followups: [],
      async check(ctx) {
        return [gradeNoTemplate(ctx.templates), ...await dicey.check(ctx)];
      },
    },
    // The tool's description is what lasts in a long conversation (a summary never takes tool definitions): a dice bot
    // first, two changes and a question, then a bot templates fit.
    tlate: {
      bot: "dicey",
      prompt: DICEY,
      followups: [],
      async check({ cookie, turn, previewOf, reset }) {
        await turn("Change dicey's coin command so it also says 'Flipping...' before the result, in the same reply.");
        await turn("Make dicey's roll reply also show the lowest and highest die.");
        await turn("Is dicey saved? Just tell me its status.");
        const last = await turn("Now make me a support tickets bot for my server." + ASK, { bot: bots => bots.find(entry => entry.name !== "dicey") });
        if (!last.bot) return [{ name: "a second bot made", pass: false, detail: last.reply.slice(0, 300) }];
        const manifest = await manifestOf(call, cookie, last.bot.id);
        await reset(last.bot.id);
        return [gradeUsesTemplate(last.templates, "tickets"), await ticketOpens(manifest.commands ?? [], manifest.modals, previewOf(last.bot.id))];
      },
    },
  };
}
