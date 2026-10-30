// Role menus as members use them: the posted menu (a button per role, or one Choose roles button), the private picker
// it opens (their roles green with ✓; every press edits it in place, so they see what they have), and the tour (Pick
// your roles, and the roles command: every menu they may use, a step each). A press is one fetchMember, the role
// change (two for a swap) and one edit; nothing is queued, so the picker always shows what they really have.
import type { Button, CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { errorText, escapeMarkdown, fillTemplate, fitMessage, fitText, formatNumber, isBusy, roleMention } from "../core/index.ts";
import { CLICKS_A_MINUTE, CLICK_GAP_MS, COPY, MAX_ROLE_BUTTONS } from "./config.ts";
import type { WelcomeCore } from "./settings.ts";
import { getMenu, getState, listMenus, pressAllowed, saveMenu, type Menu, type MenuRole } from "./store.ts";
import { answer, box, button, row, say, text } from "./cards.ts";
import { changeRole, gainedPowers, gates, type Outcome } from "./roles.ts";
import { refreshStart } from "./start.ts";
import { isWait, orLater } from "./later.ts";

/** "🔴 **Red**". */
export const roleText = (role: MenuRole) => `${role.emoji ? `${role.emoji} ` : ""}**${escapeMarkdown(role.name)}**`;

/** The menu's rule in plain words. `only`: how its Only for role is written (a name in posts, where a mention could ping it). */
export function ruleLine(menu: Menu, only = menu.only ? roleMention(menu.only) : ""): string {
  const rule = menu.mode === "one" ? COPY.ruleOne : menu.mode === "forever" ? COPY.ruleForever
    : menu.mode === "upto" ? fillTemplate(COPY.ruleUpTo, { n: formatNumber(menu.max) }) : COPY.ruleAny;
  return menu.only ? rule + fillTemplate(COPY.ruleOnlyFor, { role: only }) : rule;
}

/** Buttons in rows of 5. */
const rowsOf = (buttons: Button[]) => Array.from({ length: Math.ceil(buttons.length / 5) }, (_, at) => row(...buttons.slice(at * 5, at * 5 + 5)));
const heading = (menu: Menu, ...more: string[]) => text([`## ${menu.title}`, menu.text, ...more].filter(Boolean).join("\n"));

/** The menu as posted in a channel: the same for everyone, so its buttons open a private picker. */
export function postedMenu(menu: Menu): LayoutMessage {
  const notes = menu.roles.filter(role => role.note).map(role => `${roleText(role)} ${role.note}`);
  const buttons = menu.look === "buttons" && menu.roles.length <= MAX_ROLE_BUTTONS
    ? rowsOf(menu.roles.map(role => button(`welcome:r:${menu.id}:${role.id}`, fitText(role.name, 80), role.emoji ? { emoji: role.emoji } : {})))
    : [row(button(`welcome:open:${menu.id}`, COPY.chooseRoles, { emoji: "🎭", style: "primary" }))];
  return box([heading(menu), notes.length > 0 && text(notes.join("\n")), ...buttons, text(`-# ${ruleLine(menu, `@${escapeMarkdown(menu.onlyName)}`)}`)]);
}

/** The private picker: the roles they have green with ✓; `line` says what the last press did; `step` in the tour. */
export function picker(menu: Menu, held: readonly string[], line: string, step: { at: number; of: number } | null): LayoutMessage {
  const buttons = menu.roles.slice(0, 25).map(role => {
    const has = held.includes(role.id);
    return button(`welcome:p:${menu.id}:${role.id}:${step ? step.at : "s"}`, fitText(has ? `✓ ${role.name}` : role.name, 80), { style: has ? "success" : "secondary", ...(role.emoji ? { emoji: role.emoji } : {}) });
  });
  const nav = step && row(
    button(`welcome:tour:${step.at - 1}:e`, `◀ ${COPY.back}`, { disabled: step.at === 0 }),
    step.at + 1 < step.of ? button(`welcome:tour:${step.at + 1}:e`, `${COPY.next} ▶`, { style: "primary" }) : button("welcome:done", COPY.done, { emoji: "✅", style: "success" }),
  );
  return box([
    heading(menu, step ? `-# ${fillTemplate(COPY.step, { i: step.at + 1, n: step.of })}` : ""), line ? text(`> ${line}`) : null,
    ...rowsOf(buttons), text(`-# ${ruleLine(menu)}`), nav,
  ], true);
}

/** The menus in someone's tour: every menu with roles they may use, in order. */
async function tourMenus(ctx: Ctx, guild: string, held: readonly string[]): Promise<Menu[]> {
  return (await listMenus(ctx, guild)).filter(menu => menu.roles.length && (!menu.only || held.includes(menu.only)));
}

/** Pick your roles (`welcome:tour:<i>`, `:e` from inside the picker), and the roles command: step `at` of the tour. */
export async function tour(event: InteractionEvent | CommandEvent, ctx: Ctx, core: WelcomeCore, at: number, inPlace: boolean): Promise<void> {
  const held = (await core.member(event.guild!, event.user.id))?.roles ?? [];
  const menus = await tourMenus(ctx, event.guild!, held);
  const step = Math.min(Math.max(0, at), menus.length - 1);
  await answer(event, ctx, menus.length ? picker(menus[step]!, held, "", { at: step, of: menus.length }) : say(COPY.noMenus), inPlace);
}

/** A menu only for members with a role, opened by someone without it: what to show them (null: they may use it). */
async function onlyFor(ctx: Ctx, core: WelcomeCore, guild: string, menu: Menu, held: readonly string[]): Promise<LayoutMessage | null> {
  if (!menu.only || held.includes(menu.only)) return null;
  if (menu.only === (await core.settings(guild)).agreeRole && (await getState(ctx, guild)).rules.length) {
    return say(COPY.agreeFirst, row(button("welcome:rules", COPY.rules, { emoji: "📜", style: "primary" })));
  }
  return say(fillTemplate(COPY.onlyFor, { role: roleMention(menu.only) }));
}

/**
 * A press on a posted menu (`welcome:open:<menu>`, Choose roles, or `welcome:r:<menu>:<role>`: a new picker answers) or
 * in a picker (`welcome:p:…`: edited in place). `role` null: just open it. `at`: its tour step.
 */
export async function press(event: InteractionEvent, ctx: Ctx, core: WelcomeCore, menuId: number, roleId: string | null, inPlace: boolean, at: number | null): Promise<void> {
  const guild = event.guild!;
  const menu = await getMenu(ctx, guild, menuId);
  if (!menu) return answer(event, ctx, say(COPY.menuGone), inPlace);
  const held = (await core.member(guild, event.user.id))?.roles ?? [];
  const gate = await onlyFor(ctx, core, guild, menu, held);
  if (gate) return answer(event, ctx, gate, inPlace);
  const role = roleId ? menu.roles.find(found => found.id === roleId) : undefined;
  let done = { line: "", held: [...held] };
  if (roleId && !role) done.line = COPY.notInMenu;
  else if (role && !(await pressAllowed(ctx, guild, event.user.id, Date.now(), CLICK_GAP_MS, CLICKS_A_MINUTE))) done.line = COPY.tooFast;
  else if (role) done = await applyPress(ctx, core, guild, menu, role, held, event.user.id);
  const shown = (await getMenu(ctx, guild, menuId)) ?? menu;
  const step = at === null ? null : { at, of: Math.max(at + 1, (await tourMenus(ctx, guild, done.held)).length) };
  await answer(event, ctx, picker(shown, done.held, done.line, step), inPlace);
}

/** What a press does, by the menu's rule: a line saying so, and their roles after it. */
async function applyPress(ctx: Ctx, core: WelcomeCore, guild: string, menu: Menu, role: MenuRole, held: readonly string[], user: string): Promise<{ line: string; held: string[] }> {
  const mine = menu.roles.filter(found => held.includes(found.id));
  const unchanged = (line: string) => ({ line, held: [...held] });
  if (menu.mode === "forever" && mine.length) return unchanged(fillTemplate(COPY.forGood, { role: roleText(mine[0]!) }));
  if (held.includes(role.id)) {
    const outcome = await changeRole(ctx, guild, user, role.id, false, "Welcome: taken off in a role menu");
    if (outcome !== "done") return unchanged(await notDone(ctx, core, guild, menu, role, outcome, false));
    return { line: fillTemplate(COPY.tookOff, { role: roleText(role) }), held: held.filter(id => id !== role.id) };
  }
  if (menu.mode === "upto" && mine.length >= menu.max) return unchanged(fillTemplate(COPY.overLimit, { n: formatNumber(menu.max) }));
  // A role put in the menu may have become one it must not give since (the agreeing role, a staff role, a reward, or one
  // that has gained staff powers: that is the one check that asks Discord).
  let why = (await gates(core, guild, "menu"))(role.id);
  if (!why) {
    try { why = await gainedPowers(ctx, guild, role.id); } catch (error) {
      if (isBusy(error)) return unchanged(COPY.busy);
      throw error;
    }
  }
  if (why) {
    await takeOut(ctx, core, guild, menu, role, `I took ${roleMention(role.id)} out of the menu "${fitText(menu.title, 60)}". ${why}`);
    return unchanged(COPY.notInMenu);
  }
  // The new role first: in a swap, the old one goes only once it is given.
  const given = await changeRole(ctx, guild, user, role.id, true, "Welcome: picked in a role menu");
  if (given !== "done") return unchanged(await notDone(ctx, core, guild, menu, role, given, true));
  const after = [...held, role.id];
  if (menu.mode !== "one" || !mine.length) return { line: fillTemplate(COPY.added, { role: roleText(role) }), held: after };
  for (const old of mine) {
    const outcome = await changeRole(ctx, guild, user, old.id, false, "Welcome: swapped in a role menu");
    if (outcome !== "done") return { line: await notDone(ctx, core, guild, menu, old, outcome, false), held: after };
    after.splice(after.indexOf(old.id), 1);
  }
  return { line: fillTemplate(COPY.swapped, { old: roleText(mine[0]!), role: roleText(role) }), held: after };
}

/** A role that can't stay in a menu (deleted, or one a menu must not give now): out of it, its posted message and the Start here card brought up to date, and the staff told. */
async function takeOut(ctx: Ctx, core: WelcomeCore, guild: string, menu: Menu, role: MenuRole, problem: string): Promise<void> {
  await saveMenu(ctx, guild, menu.id, { ...menu, roles: menu.roles.filter(found => found.id !== role.id) });
  await refreshPosted(ctx, core, guild, menu.id);
  if (menu.roles.length === 1) await refreshStart(ctx, core, guild);
  await core.problem(guild, "role-menu", problem);
}

/** A role change that didn't happen, said to the member; staff see it in /settings, and a deleted role leaves the menu. */
async function notDone(ctx: Ctx, core: WelcomeCore, guild: string, menu: Menu, role: MenuRole, outcome: Outcome, giving: boolean): Promise<string> {
  if (outcome === "busy") return COPY.busy;
  if (outcome === "gone") {
    await takeOut(ctx, core, guild, menu, role, `@${escapeMarkdown(role.name)} was deleted, so I took it out of the menu "${fitText(menu.title, 60)}".`);
    return COPY.roleGone;
  }
  await core.problem(guild, "role-menu", `I couldn't ${giving ? "give" : "take off"} ${roleMention(role.id)} from a role menu. Make sure I have Manage Roles, and move my role above it in Server Settings > Roles.`);
  return fillTemplate(giving ? COPY.cantGive : COPY.cantTake, { role: roleText(role) });
}

/** A posted menu brought up to date (one edit); a message that's gone marks the menu "post it again". Throws when Discord says wait. */
export async function redrawPosted(ctx: Ctx, core: WelcomeCore, guild: string, id: number): Promise<void> {
  const menu = await getMenu(ctx, guild, id);
  if (!menu?.message || !menu.channel) return;
  try {
    const message = postedMenu(menu);
    await ctx.discord.edit(menu.message, fitMessage(message) ?? message, menu.channel);
    if (menu.stale) await saveMenu(ctx, guild, id, { ...menu, stale: false });
  } catch (error) {
    if (isWait(error)) throw error;
    core.log(`a posted role menu couldn't be edited: ${errorText(error)}`);
    await saveMenu(ctx, guild, id, { ...menu, stale: true });
  }
}

/** A posted menu brought up to date now, or in RETRY_MS when Discord or camel says wait (a `menu` timer). */
export async function refreshPosted(ctx: Ctx, core: WelcomeCore, guild: string, id: number): Promise<void> {
  await orLater(core, guild, "menu", String(id), () => redrawPosted(ctx, core, guild, id));
}
