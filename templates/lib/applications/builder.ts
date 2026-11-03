// The builder (`apply positions`, Manage Server, private): positions and their questions, made and changed in Discord.
// Pages edit one private message in place: the list, a position, who can apply, a question, and the asking steps.
// Forms can't start filled in, so each page shows the current words above the button that opens a form, and an empty
// box keeps what was there. Editing what a position that came with the bot says gives this server its own copy.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { COLORS, channelMention, fitText, roleMention } from "../core/index.ts";
import { MAX_POSITIONS, MAX_QUESTIONS } from "./config.ts";
import { COPY, inWords } from "./copy.ts";
import { refreshPanels } from "./panel.ts";
import { KIND_NAMES, PRESETS, PRESET_NAMES, contentHash, type Kind, type Question } from "./positions.ts";
import type { AppsCore } from "./settings.ts";
import { changedSince, codePosition, listPositions, savePosition, type Position, waitingApps } from "./store.ts";
import { tell } from "./thread.ts";
import { box, button, inPlace, roleList, row, small, text, titleOf } from "./views.ts";

type RobloxReads = { boundRoles(guild: string): Promise<string[]>; ranksFromDiscord(guild: string): Promise<boolean> };
/** roblox's reads (roblox.md 8.5) when it is in the bot. Typed here until core's events.ts has roblox's lines. */
const robloxOf = (core: AppsCore) => (core as unknown as { module(id: string): RobloxReads | null }).module("roblox");

/** Why these roles can't be a position's (to give, or take away), or null when they can. */
export async function roleRefusal(ctx: Ctx, core: AppsCore, guild: string, roles: readonly string[], giving: boolean): Promise<string | null> {
  if (roles.includes(guild)) return COPY.everyoneRole;
  if (!roles.length) return null;
  const all = await ctx.discord.listRoles(guild);
  const managed = roles.find(id => all.find(role => role.id === id)?.managed);
  if (managed) return COPY.managedRole(roleMention(managed));
  // Discord gives and takes only roles below the bot's own: said when the role is picked, not at the first Accept.
  const mine = await ctx.discord.botRole(guild).catch(() => null);
  const above = mine ? roles.find(id => (all.find(role => role.id === id)?.position ?? -1) >= mine.position) : undefined;
  if (above) return COPY.roleAboveBot(roleMention(above));
  // A role roblox keeps in step with group ranks is only given while ranking from applications is on.
  const roblox = giving ? robloxOf(core) : null;
  if (roblox && !(await roblox.ranksFromDiscord(guild))) {
    const bound = await roblox.boundRoles(guild);
    const found = roles.find(role => bound.includes(role));
    if (found) return COPY.robloxRole(roleMention(found));
  }
  return null;
}

/** Show a page: the command's reply, or the builder message edited in place. */
async function show(event: CommandEvent | InteractionEvent, ctx: Ctx, page: LayoutMessage): Promise<void> {
  if (event.kind === "interaction" && event.message) await ctx.discord.edit(event.message.id, inPlace(page));
  else await ctx.reply(page);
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

/** A question form's choices, one per line: null when a pick question doesn't get 2 to 25. */
function choicesFrom(typed: string | undefined, kind: Kind, before?: string[]): string[] | null | undefined {
  const lines = typed?.split("\n").map(line => fitText(line.trim(), 100)).filter(Boolean);
  const choices = lines?.length ? [...new Set(lines)] : before;
  if (kind !== "one" && kind !== "many") return undefined;
  return choices && choices.length >= 2 && choices.length <= 25 ? choices : null;
}

/** The question form submitted, for a new question (`i` undefined) or question `i`: the refusal, or null once saved. */
function questionFrom(event: InteractionEvent, position: Position, i?: number): string | null {
  const fields = event.fields ?? {};
  const before = i === undefined ? undefined : position.questions[i];
  const words = fields.text?.trim();
  if (!before && !words) return COPY.needsWords;
  const kind = (Object.hasOwn(KIND_NAMES, fields.kind ?? "") ? fields.kind : before?.kind ?? "long") as Kind;
  const choices = choicesFrom(fields.choices, kind, before?.choices);
  if (choices === null) return COPY.badChoices;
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

/** Every builder click and form (`applications:<action>[:<position>[:<question>]]`). */
export async function builderClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, action: string, args: string[]): Promise<void> {
  const guild = event.guild!;
  if (action === "positions") return show(event, ctx, await listPage(ctx, guild));
  const positions = await listPositions(ctx, guild);
  if (action === "new") return newPosition(event, ctx, core, positions);
  const id = action === "pos" ? event.values?.[0] ?? "" : args[0] ?? "";
  const position = positions.find(found => found.id === id && !found.removed);
  if (!position) return tell(ctx, COPY.gone);
  const save = async (page: LayoutMessage = positionPage(position)) => {
    await savePosition(ctx, guild, position);
    await refreshPanels(ctx, core, guild, positions);
    await show(event, ctx, page);
  };
  const values = event.values ?? [];
  const i = Number(args[1] ?? event.values?.[0]);
  if (action.startsWith("q") && action !== "q-add" && !position.questions[i]) return show(event, ctx, positionPage(position));
  switch (action) {
    case "pos": case "p": return show(event, ctx, positionPage(position));
    case "rules": return show(event, ctx, rulesPage(position));
    case "q": return show(event, ctx, questionPage(position, i));
    case "toggle": position.open = !position.open; return save();
    case "give": case "take": case "need": {
      const refusal = action === "need" ? null : await roleRefusal(ctx, core, guild, values, action === "give");
      if (refusal) return tell(ctx, refusal);
      if (action === "give") position.giveRoles = values;
      else if (action === "take") position.takeRoles = values;
      else position.requiredRoles = values;
      return save(action === "give" ? positionPage(position) : rulesPage(position));
    }
    case "revs": position.reviewerRoles = values; return save(rulesPage(position));
    case "rchan": position.reviewChannel = values[0] ?? null; return save(rulesPage(position));
    case "age": position.minAccountDays = Number(values[0] ?? 0); return save(rulesPage(position));
    case "joined": position.minMemberDays = Number(values[0] ?? 0); return save(rulesPage(position));
    case "pos-edit": {
      const fields = event.fields ?? {};
      ownWords(position);
      for (const key of ["name", "emoji", "description", "criteria"] as const) if (fields[key]?.trim()) position[key] = fields[key]!.trim();
      return save();
    }
    case "q-add": {
      if (position.questions.length >= MAX_QUESTIONS) return tell(ctx, COPY.tooManyQuestions(position.name));
      const refusal = questionFrom(event, position);
      return refusal ? tell(ctx, refusal) : save();
    }
    case "q-edit": {
      const refusal = questionFrom(event, position, i);
      return refusal ? tell(ctx, refusal) : save(questionPage(position, i));
    }
    case "q-up": case "q-down": {
      const to = action === "q-up" ? i - 1 : i + 1;
      if (to < 0 || to >= position.questions.length) return show(event, ctx, questionPage(position, i));
      ownWords(position);
      [position.questions[i], position.questions[to]] = [position.questions[to]!, position.questions[i]!];
      return save(questionPage(position, to));
    }
    case "q-opt": {
      const question = ownWords(position).questions[i]!;
      if (question.optional) delete question.optional;
      else question.optional = true;
      return save(questionPage(position, i));
    }
    case "q-del": ownWords(position); position.questions.splice(i, 1); return save();
    case "remove": return show(event, ctx, confirmPage(COPY.removeAsk(position.name), `applications:remove-yes:${id}`, COPY.remove, `applications:p:${id}`, COPY.keep));
    case "remove-yes":
      position.removed = true;
      await savePosition(ctx, guild, position);
      await refreshPanels(ctx, core, guild, positions);
      return show(event, ctx, await listPage(ctx, guild));
    case "undo": return show(event, ctx, confirmPage(COPY.useBotsAsk(position.name), `applications:undo-yes:${id}`, COPY.useBots, `applications:p:${id}`, COPY.keepMine));
    case "undo-yes": {
      const code = codePosition(id);
      if (!code) return;
      Object.assign(position, { name: code.name, emoji: code.emoji, description: code.description, criteria: code.criteria, questions: code.questions, origin: "code", basedOn: null });
      return save();
    }
  }
}

/** New position from… (the `applications-position` form a preset opened): an empty name takes the preset's. */
async function newPosition(event: InteractionEvent, ctx: Ctx, core: AppsCore, positions: Position[]): Promise<void> {
  const guild = event.guild!;
  const preset = PRESETS[event.values?.[0] ?? "blank"] ?? PRESETS.blank!;
  const fields = event.fields ?? {};
  const name = fields.name?.trim() || preset.name;
  if (!name) return tell(ctx, COPY.needsName);
  if (positions.filter(position => !position.removed).length >= MAX_POSITIONS) return tell(ctx, COPY.maxPositions);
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
  await show(event, ctx, positionPage(position));
}
