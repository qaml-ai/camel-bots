// Roles: role pickers (`welcome role-panel` posts one of config.ts's ROLE_PANELS; a click gives or takes a role, and
// says so privately) and giving one role, where Discord's refusals are explained (the bot's role below the one it
// gives, Manage Roles missing). Auto-roles on joining use the same changeRole (join.ts).
import type { CommandEvent, Ctx, InteractionEvent } from "camel-bots";
import { errorText, idParts, joinList, plural, privately, roleMention } from "../core/index.ts";
import { ROLE_PANELS, type RolePanel } from "./config.ts";
import type { WelcomeCore } from "./settings.ts";
import { getPanel, savePanel, type Panel } from "./store.ts";
import { rolePanelMessage, type PickerRole } from "./views.ts";

/** What giving or taking one role came to: done, `busy` (a rate cap: try later), or `refused` with Discord's reason. */
export type RoleChange = { outcome: "done" } | { outcome: "busy" } | { outcome: "refused"; said: string };

export async function changeRole(ctx: Ctx, guild: string, user: string, role: string, add: boolean, reason: string): Promise<RoleChange> {
  try {
    if (add) await ctx.discord.addRole(guild, user, role, { reason });
    else await ctx.discord.removeRole(guild, user, role, { reason });
    return { outcome: "done" };
  } catch (error) {
    const said = errorText(error);
    if (/slow down|rate.?limit/i.test(said)) return { outcome: "busy" };
    // Someone who left needs nothing.
    if (/isn't a member/i.test(said)) return { outcome: "done" };
    return { outcome: "refused", said };
  }
}

/** A refusal, said for people: what is wrong and how staff fix it. */
export function roleRefusal(role: string, said: string): string {
  if (/role isn't in this server/i.test(said)) return `${roleMention(role)} was deleted: the staff can post the picker again.`;
  if (/belongs to a bot|integration/i.test(said)) return `${roleMention(role)} belongs to a bot or an integration: nobody can give it.`;
  return `The bot can't give or take ${roleMention(role)}: it needs the Manage Roles permission, and its own role must be above ${roleMention(role)} (Server Settings > Roles: drag the bot's role up).`;
}

/** `welcome role-panel [panel]`: post a picker in this channel, its roles found by name (made when missing). */
export async function rolePanelCommand(event: CommandEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  const guild = event.guild;
  const panel = ROLE_PANELS.find(found => found.id === (typeof event.options.panel === "string" ? event.options.panel : ROLE_PANELS[0]?.id));
  if (!guild || !panel) {
    await ctx.reply(privately(guild ? "There is no such role picker." : "Role pickers are per server: use this in one."));
    return;
  }
  const { roles, made, skipped } = await serverRoles(ctx, guild, panel);
  if (!roles.length) {
    await ctx.reply(privately(`No roles to offer${skipped.length ? `: ${skipped.join("; ")}` : ""}.`));
    return;
  }
  const posted = await core.post({ guild, channel: event.channel, purpose: "role-picker" }, rolePanelMessage(panel, roles));
  if (!posted.ok) {
    await ctx.reply(privately(`I couldn't post it here: ${posted.text}`));
    return;
  }
  await savePanel(ctx, guild, event.channel, { message_id: posted.id, panel: panel.id, choice: panel.choice, roles: roles.map(role => role.id) });
  await ctx.reply(privately([
    `Posted **${panel.title}** with ${plural(roles.length, "role")}.`,
    made.length ? `I made ${joinList(made)}: rename or recolor them in Server Settings > Roles.` : "",
    skipped.length ? `Left out: ${skipped.join("; ")}.` : "",
  ].filter(Boolean).join(" ")));
}

/** A picker's roles in this server, by name (any case): found, made when missing, or skipped (a bot's, or not made). */
async function serverRoles(ctx: Ctx, guild: string, panel: RolePanel): Promise<{ roles: PickerRole[]; made: string[]; skipped: string[] }> {
  const existing = await ctx.discord.listRoles(guild);
  const roles: PickerRole[] = [], made: string[] = [], skipped: string[] = [];
  for (const want of panel.roles.slice(0, panel.style === "select" ? 25 : 20)) {
    const found = existing.find(role => role.id !== guild && role.name.toLowerCase() === want.name.toLowerCase());
    if (found?.managed) {
      skipped.push(`${want.name} (a bot's role)`);
      continue;
    }
    let id = found?.id;
    if (!id) {
      try {
        id = (await ctx.discord.createRole({ guild, name: want.name, ...(want.color !== undefined ? { color: want.color } : {}) })).id;
        made.push(want.name);
      } catch (error) {
        skipped.push(`${want.name} (I couldn't make it: ${errorText(error)})`);
        continue;
      }
    }
    roles.push({ id, name: want.name, ...(want.emoji ? { emoji: want.emoji } : {}), ...(want.description ? { description: want.description } : {}) });
  }
  return { roles, made, skipped };
}

/**
 * The roles a click gives and takes. A button toggles its role (single choice: picking one takes the others); a select
 * makes the picker's roles what was chosen. Only the picker's own roles are ever touched.
 */
export function planRoles(panel: Panel, memberRoles: readonly string[], picked: readonly string[], fromSelect: boolean): { give: string[]; take: string[] } {
  const has = memberRoles.filter(role => panel.roles.includes(role));
  const chosen = picked.filter(role => panel.roles.includes(role));
  if (fromSelect) {
    const want = panel.choice === "single" ? chosen.slice(0, 1) : chosen;
    return { give: want.filter(role => !has.includes(role)), take: has.filter(role => !want.includes(role)) };
  }
  const role = chosen[0];
  if (!role) return { give: [], take: [] };
  if (has.includes(role)) return { give: [], take: [role] };
  return { give: [role], take: panel.choice === "single" ? has : [] };
}

/** A click on a picker (`welcome:role:<role>`, or its select `welcome:roles`): change their roles, and say what changed. */
export async function pickRoles(event: InteractionEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  const guild = event.guild;
  const panel = guild && event.message ? await getPanel(ctx, guild, event.message.id) : null;
  if (!guild || !panel) {
    await ctx.reply(privately("This role picker isn't in use any more: ask the staff to post a new one."));
    return;
  }
  const member = await ctx.discord.fetchMember(guild, event.user.id);
  const { give, take } = planRoles(panel, member?.roles ?? [], event.values ?? [idParts(event.customId)[1] ?? ""], event.values !== undefined);
  const gave: string[] = [], took: string[] = [], refused: string[] = [];
  let busy = false;
  for (const role of give) {
    const result = await changeRole(ctx, guild, event.user.id, role, true, "Welcome: picked on a role picker");
    if (result.outcome === "done") gave.push(role);
    else if (result.outcome === "busy") busy = true;
    else refused.push(roleRefusal(role, result.said));
  }
  // One at a time: the old one goes only once the new one is given.
  const taking = panel.choice === "single" && gave.length < give.length ? [] : take;
  for (const role of taking) {
    const result = await changeRole(ctx, guild, event.user.id, role, false, "Welcome: unpicked on a role picker");
    if (result.outcome === "done") took.push(role);
    else if (result.outcome === "busy") busy = true;
    else refused.push(roleRefusal(role, result.said));
  }
  if (refused.length) await core.problem(guild, "role-picker", refused[0]!);
  await ctx.reply(privately([
    gave.length ? `Gave you ${joinList(gave.map(roleMention))}.` : "",
    took.length ? `Took away ${joinList(took.map(roleMention))}.` : "",
    !give.length && !take.length ? "Nothing to change." : "",
    busy ? "Discord is busy: try again in a minute." : "",
    refused.length ? `${refused[0]} Tell the staff (it shows in /settings).` : "",
  ].filter(Boolean).join(" ")));
}
