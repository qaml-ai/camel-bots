// The builder (`apply positions`, Manage Server, private): positions and their questions, made and changed in Discord.
// Pages edit one private message in place: the list, a position, who can apply, a question, and the asking steps.
// Forms can't start filled in, so each page shows the current words above the button that opens a form, and an empty
// box keeps what was there. Editing what a position that came with the bot says gives this server its own copy.
import type { CommandEvent, Ctx, GuildRole, InteractionEvent, LayoutMessage } from "camel-bots";
import { COLORS, channelMention, fitText, roleMention } from "../core/index.ts";
import { MAX_POSITIONS, MAX_QUESTIONS } from "./config.ts";
import { COPY, inWords } from "./copy.ts";
import { refreshPanels } from "./panel.ts";
import { KIND_NAMES, PRESETS, PRESET_NAMES, contentHash, type Kind, type Question } from "./positions.ts";
import { refuse, type Refused, type Result } from "./reviewers.ts";
import type { AppsCore } from "./settings.ts";
import { changedSince, codePosition, listPositions, savePosition, type Position, waitingApps } from "./store.ts";
import { orBusy, tell } from "./thread.ts";
import { box, button, inPlace, roleList, row, small, text, titleOf } from "./views.ts";

type RobloxReads = { boundRoles(guild: string): Promise<string[]>; ranksFromDiscord(guild: string): Promise<boolean> };
/** roblox's reads (roblox.md 8.5) when it is in the bot. Typed here until core's events.ts has roblox's lines. */
const robloxOf = (core: AppsCore) => (core as unknown as { module(id: string): RobloxReads | null }).module("roblox");

/** `rule`: a role to apply or review with (Needs, Reviewers instead), which the bot never gives. */
export type RoleProblem = { why: "everyone" | "managed" | "above" | "roblox"; role: string; rule?: boolean };

/**
 * Why these roles can't be a position's (to give, or take away), or null when they can: the position roles check
 * (thread A's rule, 2026-11-18; one for `core.checkIdsIn` once core has it). Gives and takes: never @everyone nor a
 * bot's or an integration's own role (Discord refuses to give or take them), nor one at or above the bot's, nor (to
 * give) one roblox keeps in step. With `rule`, roles to apply or review with (Needs, Reviewers instead): never @everyone
 * (everyone has it); a bot's or an integration's role is fine (Server Booster, Twitch Subscriber), and role order
 * doesn't matter. Callers check only the ids a save adds to Needs and Reviewers, so ids already kept stay as they were.
 */
export async function roleProblem(ctx: Ctx, core: AppsCore, guild: string, roles: readonly string[], giving: boolean, rule = false,
  list = () => ctx.discord.listRoles(guild)): Promise<RoleProblem | null> {
  if (roles.includes(guild)) return { why: "everyone", role: guild, ...(rule ? { rule } : {}) };
  if (rule || !roles.length) return null;
  const all = await list();
  const managed = roles.find(id => all.find(role => role.id === id)?.managed);
  if (managed) return { why: "managed", role: managed };
  // Discord gives and takes only roles below the bot's own: said when the role is picked, not at the first Accept.
  const mine = await ctx.discord.botRole(guild).catch(() => null);
  const above = mine ? roles.find(id => (all.find(role => role.id === id)?.position ?? -1) >= mine.position) : undefined;
  if (above) return { why: "above", role: above };
  // A role roblox keeps in step with group ranks is only given while ranking from applications is on.
  const roblox = giving ? robloxOf(core) : null;
  if (roblox && !(await roblox.ranksFromDiscord(guild))) {
    const bound = await roblox.boundRoles(guild);
    const found = roles.find(role => bound.includes(role));
    if (found) return { why: "roblox", role: found };
  }
  return null;
}

function roleWordsFor(problem: RoleProblem): string {
  switch (problem.why) {
    case "everyone": return problem.rule ? COPY.everyoneRule : COPY.everyoneRole;
    case "managed": return COPY.managedRole(roleMention(problem.role));
    case "above": return COPY.roleAboveBot(roleMention(problem.role));
    case "roblox": return COPY.robloxRole(roleMention(problem.role));
  }
}

export async function roleRefusal(ctx: Ctx, core: AppsCore, guild: string, roles: readonly string[], giving: boolean): Promise<string | null> {
  const problem = await roleProblem(ctx, core, guild, roles, giving);
  return problem && roleWordsFor(problem);
}

/** Show a page: the command's reply, or the builder message edited in place (after a change may have edited the panels). */
async function show(event: CommandEvent | InteractionEvent, ctx: Ctx, page: LayoutMessage): Promise<void> {
  await orBusy(event.kind === "interaction" && event.message ? ctx.discord.edit(event.message.id, inPlace(page)) : ctx.reply(page));
}

const roleWords = (roles: readonly string[], none: string) => (roles.length ? roleList(roles) : none);

/** Manage Server or Administrator, which the command required: a private page's buttons can be pressed later. */
export const canBuild = (event: InteractionEvent) => event.permissions?.some(permission => permission === "manageServer" || permission === "administrator") === true;

export async function listPage(ctx: Ctx, guild: string): Promise<LayoutMessage> {
  const positions = (await listPositions(ctx, guild)).filter(position => !position.removed);
  const waiting = new Map<string, number>();
  for (const app of await waitingApps(ctx, guild)) waiting.set(app.position_id, (waiting.get(app.position_id) ?? 0) + 1);
  const lines = positions.map(position => COPY.positionLine(titleOf(position), position.open, position.questions.length, roleWords(position.giveRoles, COPY.noRole), waiting.get(position.id) ?? 0));
  return box(COLORS.brand, [
    text(`## ${COPY.positionsTitle}`), text(COPY.positionsText), !!lines.length && text(lines.join("\n")),
    !!positions.length && row({ type: "select", customId: "applications:pos", placeholder: COPY.changePosition, options: positions.slice(0, 25).map(position => ({ label: fitText(titleOf(position), 100), value: position.id })) }),
    positions.length >= MAX_POSITIONS ? text(COPY.maxPositions)
      : row({ type: "select", customId: "applications:new", placeholder: COPY.newFrom, modal: "applications-position", options: Object.entries(PRESET_NAMES).map(([value, label]) => ({ label, value })) }),
  ], true);
}

function rulesLine(position: Position): string {
  const rules = [
    position.minAccountDays ? COPY.accountAtLeast(inWords(position.minAccountDays * 86_400_000)) : "",
    position.minMemberDays ? COPY.inServer(inWords(position.minMemberDays * 86_400_000)) : "",
    position.requiredRoles.length ? COPY.needs(roleList(position.requiredRoles)) : "",
  ].filter(Boolean);
  return COPY.whoLine(rules.join(" · ") || COPY.anyone);
}

export function positionPage(position: Position): LayoutMessage {
  const id = position.id;
  const own = position.origin === "own";
  const changed = changedSince(position);
  const origin = position.origin === "code" ? COPY.cameWithBot : own ? (changed ? COPY.botChanged : COPY.ownCopy) : "";
  return box(COLORS.brand, [
    text(`## ${COPY.positionTitle(titleOf(position), position.open)}`),
    !!position.description && text(position.description),
    text(COPY.givesLine(roleWords(position.giveRoles, COPY.nothing), roleWords(position.takeRoles, COPY.nothing))),
    text(COPY.reviewersLine(roleWords(position.reviewerRoles, COPY.usualRoles), position.reviewChannel ? channelMention(position.reviewChannel) : COPY.usualChannel)),
    text(rulesLine(position)),
    text(COPY.lookFor(position.criteria)),
    text(`### ${COPY.questionsTitle}\n${position.questions.map((question, i) => COPY.questionLine(i + 1, question.text, KIND_NAMES[question.kind], question.optional === true)).join("\n") || COPY.noQuestions}`),
    row(
      button(`applications:toggle:${id}`, position.open ? COPY.closeApps : COPY.openApps, position.open ? "secondary" : "success"),
      button(`applications:q-add:${id}`, COPY.addQuestion, "secondary", "applications-question"),
      button(`applications:pos-edit:${id}`, COPY.nameAndDescription, "secondary", "applications-position"),
      button(`applications:rules:${id}`, COPY.whoCanApply),
      button("applications:positions", COPY.back),
    ),
    row({ type: "roleSelect", customId: `applications:give:${id}`, placeholder: COPY.rolesItGives, min: 0, max: 3, defaults: position.giveRoles.slice(0, 3) }),
    !!position.questions.length && row({
      type: "select", customId: `applications:q:${id}`, placeholder: COPY.changeQuestion,
      options: position.questions.slice(0, 25).map((question, i) => ({ label: fitText(`${i + 1}. ${question.text}`, 100), value: String(i) })),
    }),
    !!origin && small(origin),
    row(
      button(`applications:remove:${id}`, COPY.removePosition, "danger"),
      ...(own ? [changed ? button(`applications:undo:${id}`, COPY.useNewVersion, "primary") : button(`applications:undo:${id}`, COPY.undoChanges)] : []),
    ),
  ], true);
}

function rulesPage(position: Position): LayoutMessage {
  const id = position.id;
  const choices = (names: Record<number, string>) => Object.entries(names).map(([value, label]) => ({ label, value }));
  return box(COLORS.brand, [
    text(`## ${titleOf(position)} · ${COPY.whoCanApply}`),
    text(rulesLine(position)),
    row({ type: "roleSelect", customId: `applications:need:${id}`, placeholder: COPY.needsTheseRoles, min: 0, max: 5, defaults: position.requiredRoles.slice(0, 5) }),
    row({ type: "select", customId: `applications:age:${id}`, placeholder: COPY.accountAge, options: choices(COPY.ageChoices) }),
    row({ type: "select", customId: `applications:joined:${id}`, placeholder: COPY.memberAge, options: choices(COPY.memberChoices) }),
    row({ type: "roleSelect", customId: `applications:revs:${id}`, placeholder: COPY.otherReviewers, min: 0, max: 5, defaults: position.reviewerRoles.slice(0, 5) }),
    row({ type: "channelSelect", customId: `applications:rchan:${id}`, placeholder: COPY.otherChannel, min: 0, max: 1, channelTypes: ["text"], defaults: position.reviewChannel ? [position.reviewChannel] : [] }),
    row({ type: "roleSelect", customId: `applications:take:${id}`, placeholder: COPY.takesAway, min: 0, max: 3, defaults: position.takeRoles.slice(0, 3) }),
    row(button(`applications:p:${id}`, COPY.back)),
  ], true);
}

function questionPage(position: Position, i: number): LayoutMessage {
  const question = position.questions[i]!;
  const id = `${position.id}:${i}`;
  return box(COLORS.brand, [
    text(`## ${COPY.questionPageTitle(i + 1, position.questions.length)}`),
    text(question.text),
    small(`${KIND_NAMES[question.kind]} · ${question.optional ? COPY.optional : COPY.required}`),
    !!question.help && text(question.help),
    !!question.choices?.length && text(COPY.choicesLine(question.choices)),
    !!question.good && text(COPY.goodLine(question.good)),
    row(
      button(`applications:q-up:${id}`, COPY.moveUp), button(`applications:q-down:${id}`, COPY.moveDown),
      button(`applications:q-edit:${id}`, COPY.changeIt, "secondary", "applications-question"),
      button(`applications:q-opt:${id}`, question.optional ? COPY.makeRequired : COPY.makeOptional),
      button(`applications:q-del:${id}`, COPY.remove, "danger"),
    ),
    row(button(`applications:p:${position.id}`, COPY.back)),
  ], true);
}

const confirmPage = (ask: string, yesId: string, yes: string, noId: string, no: string): LayoutMessage =>
  box(COLORS.bad, [text(ask), row(button(yesId, yes, "danger"), button(noId, no))], true);

/** Editing what a position says: one that came with the bot becomes this server's own copy. */
function ownWords(position: Position): Position {
  if (position.origin === "code") Object.assign(position, { origin: "own", basedOn: contentHash(codePosition(position.id)!) });
  position.questions = position.questions.map(question => ({ ...question, ...(question.choices ? { choices: [...question.choices] } : {}) }));
  return position;
}

type Words = { name?: string; emoji?: string; description?: string; criteria?: string };
type QuestionEdit = { kind: "q-add" | "q-edit"; index?: number; text?: string; qkind?: string; choices?: string[]; help?: string; good?: string };
export type PositionChange =
  | { kind: "open"; on: boolean }
  | ({ kind: "words" } & Words)
  | { kind: "rules"; gives?: string[]; takes?: string[]; needs?: string[]; reviewers?: string[]; reviewIn?: string | null; minAccount?: number; minMember?: number }
  | QuestionEdit
  | { kind: "q-up" | "q-down" | "q-required" | "q-remove"; index: number; on?: boolean }
  | { kind: "q-order"; ids: string[] }
  | { kind: "remove" | "undo" };

type PositionRefusal = Refused & { problem?: RoleProblem; question?: "needsWords" | "badChoices" };
export type PositionResult = { ok: true; text: string; position: Position; own: boolean } | PositionRefusal;

function questionFrom(fields: QuestionEdit, position: Position): PositionRefusal | null {
  const i = fields.kind === "q-edit" ? fields.index : undefined;
  const before = i === undefined ? undefined : position.questions[i];
  const words = fields.text?.trim();
  if (!before && !words) return { ...refuse("invalid", COPY.needsWords), question: "needsWords" };
  const kind = (Object.hasOwn(KIND_NAMES, fields.qkind ?? "") ? fields.qkind : before?.kind ?? "long") as Kind;
  const lines = fields.choices?.map(line => fitText(line.trim(), 100)).filter(Boolean);
  const picks = lines?.length ? [...new Set(lines)] : before?.choices;
  const choices = kind === "one" || kind === "many" ? picks : undefined;
  // New choices fit the card's box: 1,000 characters, one a line.
  if ((kind === "one" || kind === "many") && (!choices || choices.length < 2 || choices.length > 25 || (lines?.length && choices.join("\n").length > 1_000))) {
    return { ...refuse("invalid", COPY.badChoices), question: "badChoices" };
  }
  const ids = new Set(position.questions.map(question => question.id));
  let n = position.questions.length + 1;
  while (ids.has(`q${n}`)) n++;
  const question: Question = {
    id: before?.id ?? `q${n}`, kind, text: words || before!.text,
    ...(fields.help?.trim() || before?.help ? { help: fields.help?.trim() || before!.help } : {}),
    ...(choices ? { choices } : {}),
    ...(fields.good?.trim() || before?.good ? { good: fields.good?.trim() || before!.good } : {}),
    ...(before?.optional ? { optional: true } : {}),
  };
  ownWords(position);
  if (i === undefined) position.questions.push(question);
  else position.questions[i] = question;
  return null;
}

/** `apply positions`. */
export async function positionsCommand(event: CommandEvent, ctx: Ctx): Promise<void> {
  await show(event, ctx, await listPage(ctx, event.guild!));
}

export async function changePosition(ctx: Ctx, core: AppsCore, guild: string, positionId: string, change: PositionChange): Promise<PositionResult> {
  const positions = await listPositions(ctx, guild);
  const position = positions.find(p => p.id === positionId && !p.removed);
  if (!position) return refuse("gone", COPY.gone);
  const origin = position.origin;
  switch (change.kind) {
    case "open": position.open = change.on; break;
    case "words":
      ownWords(position);
      for (const key of ["name", "emoji", "description", "criteria"] as const) {
        if (change[key]?.trim()) position[key] = change[key]!.trim();
      }
      break;
    case "rules": {
      // One role list for every field of the save.
      let listed: Promise<GuildRole[]> | undefined;
      for (const key of ["gives", "takes", "needs", "reviewers"] as const) {
        if (!change[key]) continue;
        // The position roles check (roleProblem). Roles to apply or review with: only the ones added are checked, so ids
        // already kept stay as they were. Gives and takes: all of them, since each is given or taken at every Accept.
        const rule = key === "needs" || key === "reviewers", had = rule ? (key === "needs" ? position.requiredRoles : position.reviewerRoles) : [];
        const problem = await roleProblem(ctx, core, guild, change[key]!.filter(id => !had.includes(id)), key === "gives", rule, () => listed ??= ctx.discord.listRoles(guild));
        if (problem) return { ...refuse("invalid", roleWordsFor(problem)), problem };
      }
      if (change.gives) position.giveRoles = change.gives;
      if (change.takes) position.takeRoles = change.takes;
      if (change.needs) position.requiredRoles = change.needs;
      if (change.reviewers) position.reviewerRoles = change.reviewers;
      if (change.reviewIn !== undefined) position.reviewChannel = change.reviewIn;
      if (change.minAccount !== undefined) position.minAccountDays = change.minAccount;
      if (change.minMember !== undefined) position.minMemberDays = change.minMember;
      break;
    }
    case "q-add": case "q-edit": {
      if (change.kind === "q-add" && position.questions.length >= MAX_QUESTIONS) return refuse("full", COPY.tooManyQuestions(position.name));
      if (change.kind === "q-edit" && !position.questions[change.index ?? -1]) return refuse("gone", COPY.gone);
      const refusal = questionFrom(change, position);
      if (refusal) return refusal;
      break;
    }
    case "q-order": {
      const current = new Set(position.questions.map(q => q.id));
      if (change.ids.length !== position.questions.length || new Set(change.ids).size !== change.ids.length || change.ids.some(id => !current.has(id))) return refuse("invalid", "");
      const byId = new Map(ownWords(position).questions.map(q => [q.id, q]));
      position.questions = change.ids.map(id => byId.get(id)!);
      break;
    }
    case "q-up": case "q-down": case "q-required": case "q-remove": {
      const i = change.index;
      if (!position.questions[i]) return refuse("gone", COPY.gone);
      const questions = ownWords(position).questions;
      if (change.kind === "q-remove") questions.splice(i, 1);
      else if (change.kind === "q-required") {
        if (change.on ?? questions[i]!.optional) delete questions[i]!.optional;
        else questions[i]!.optional = true;
      } else {
        const to = i + (change.kind === "q-up" ? -1 : 1);
        if (!questions[to]) return refuse("nothing", "");
        [questions[i], questions[to]] = [questions[to]!, questions[i]!];
      }
      break;
    }
    case "remove": position.removed = true; break;
    case "undo": {
      const code = codePosition(positionId);
      if (position.origin !== "own" || !code) return refuse("nothing", "");
      Object.assign(position, { name: code.name, emoji: code.emoji, description: code.description, criteria: code.criteria, questions: code.questions, origin: "code", basedOn: null });
      break;
    }
  }
  await savePosition(ctx, guild, position);
  await refreshPanels(ctx, core, guild, positions);
  return { ok: true, text: "", position, own: origin === "code" && position.origin === "own" };
}

/** The builder keeps its private page open on the position, rules or question just changed. */
export async function builderClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, action: string, args: string[]): Promise<void> {
  const guild = event.guild!;
  if (action === "positions") return show(event, ctx, await listPage(ctx, guild));
  if (action === "new") return newPosition(event, ctx, core);
  const values = event.values ?? [], fields = event.fields ?? {};
  const id = action === "pos" ? values[0] ?? "" : args[0] ?? "";
  const position = (await listPositions(ctx, guild)).find(p => p.id === id && !p.removed);
  if (!position) return tell(ctx, COPY.gone);
  const i = Number(args[1] ?? values[0]);
  if (action.startsWith("q") && action !== "q-add" && !position.questions[i]) return show(event, ctx, positionPage(position));
  let change: PositionChange;
  let next = positionPage;
  switch (action) {
    case "pos": case "p": return show(event, ctx, positionPage(position));
    case "rules": return show(event, ctx, rulesPage(position));
    case "q": return show(event, ctx, questionPage(position, i));
    case "toggle": change = { kind: "open", on: !position.open }; break;
    case "give": change = { kind: "rules", gives: values }; break;
    case "take": change = { kind: "rules", takes: values }; next = rulesPage; break;
    case "need": change = { kind: "rules", needs: values }; next = rulesPage; break;
    case "revs": change = { kind: "rules", reviewers: values }; next = rulesPage; break;
    case "rchan": change = { kind: "rules", reviewIn: values[0] ?? null }; next = rulesPage; break;
    case "age": change = { kind: "rules", minAccount: Number(values[0] ?? 0) }; next = rulesPage; break;
    case "joined": change = { kind: "rules", minMember: Number(values[0] ?? 0) }; next = rulesPage; break;
    case "pos-edit": change = { ...fields, kind: "words" }; break;
    case "q-add": case "q-edit":
      change = { ...fields, kind: action, qkind: fields.kind, choices: fields.choices?.split("\n"), index: action === "q-edit" ? i : undefined };
      if (action === "q-edit") next = p => questionPage(p, i);
      break;
    case "q-up": case "q-down": {
      const to = i + (action === "q-up" ? -1 : 1);
      if (!position.questions[to]) return show(event, ctx, questionPage(position, i));
      change = { kind: action, index: i }; next = p => questionPage(p, to); break;
    }
    case "q-opt": change = { kind: "q-required", index: i, on: !!position.questions[i]!.optional }; next = p => questionPage(p, i); break;
    case "q-del": change = { kind: "q-remove", index: i }; break;
    case "remove": return show(event, ctx, confirmPage(COPY.removeAsk(position.name), `applications:remove-yes:${id}`, COPY.remove, `applications:p:${id}`, COPY.keep));
    case "remove-yes": change = { kind: "remove" }; break;
    case "undo": return show(event, ctx, confirmPage(COPY.useBotsAsk(position.name), `applications:undo-yes:${id}`, COPY.useBots, `applications:p:${id}`, COPY.keepMine));
    case "undo-yes": change = { kind: "undo" }; break;
    default: return;
  }
  const result = await changePosition(ctx, core, guild, id, change);
  if (!result.ok) { if (result.text) await tell(ctx, result.text); return; }
  await show(event, ctx, action === "remove-yes" ? await listPage(ctx, guild) : next(result.position));
}

export async function newPositionFrom(ctx: Ctx, core: AppsCore, guild: string, fields: Words & { preset: string }): Promise<Result<{ position: Position }>> {
  const positions = await listPositions(ctx, guild);
  const preset = Object.hasOwn(PRESETS, fields.preset) ? PRESETS[fields.preset]! : PRESETS.blank!;
  const name = fields.name?.trim() || preset.name;
  if (!name) return refuse("invalid", COPY.needsName);
  if (positions.filter(position => !position.removed).length >= MAX_POSITIONS) return refuse("full", COPY.maxPositions);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 16) || "position";
  let id = `p-${slug}`;
  for (let n = 2; positions.some(position => position.id === id); n++) id = `p-${slug}-${n}`;
  const position: Position = {
    id, name, emoji: fields.emoji?.trim() || preset.emoji, description: fields.description?.trim() || preset.description, criteria: fields.criteria?.trim() || preset.criteria,
    questions: preset.questions.map(question => ({ ...question })), open: true, giveRoles: [], takeRoles: [], requiredRoles: [], reviewerRoles: [], reviewChannel: null,
    minAccountDays: preset.minAccountDays, minMemberDays: 0, sort: Math.max(0, ...positions.map(found => found.sort)) + 1, removed: false, origin: "server", basedOn: null,
  };
  await savePosition(ctx, guild, position);
  await refreshPanels(ctx, core, guild, [...positions, position]);
  return { ok: true, text: "", position };
}

async function newPosition(event: InteractionEvent, ctx: Ctx, core: AppsCore): Promise<void> {
  const result = await newPositionFrom(ctx, core, event.guild!, { ...event.fields, preset: event.values?.[0] ?? "blank" });
  if (!result.ok) return tell(ctx, result.text);
  await show(event, ctx, positionPage(result.position));
}
