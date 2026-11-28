// Setup's pages: Roles (the binds, adding and removing one), Ranking (the key's steps, the rank log, ranks from
// applications) and Game (the status post). Each is a private layout setup.ts shows in place.
import type { Ctx, InteractionEvent, LayoutMessage, Row } from "camel-bots";
import { card, channelMention, escapeMarkdown, idParts, pager, privately, roleMention } from "../core/index.ts";
import { TEXT } from "./config.ts";
import type { RobloxCore } from "./settings.ts";
import { addBind, getServer, listBinds, removeBind } from "./store.ts";
import { bindText, givableRanks, refuseBind, unboundRanks } from "./binds.ts";
import { groupIdFrom, isRobloxBusy, mayConfigure, rankingAllowed, rankingKey, readGroup } from "./reads.ts";

export const SETUP = "roblox:setup";
/** A setup step's customId: `roblox:setup:<step>:<caller>`, and more parts after it when the step needs them. */
export const step = (name: string, caller: string, ...more: Array<string | number>) => [SETUP, name, caller, ...more].join(":");

/** Ranks shown on one page of the Roles page. */
const RANKS_A_PAGE = 30;
/** Add a role's steps: the role picked (`roblox:bind:role:<caller>`), then what gives it (`roblox:bk:<kind>:<role>:<caller>`). */
export const BIND_ROLE = "roblox:bind:role";
export const BIND_KIND = "roblox:bk";
export const BIND_DELETE = "roblox:bind:del";

export const button = (label: string, customId: string, style: "primary" | "secondary" = "secondary", emoji?: string) =>
  ({ type: "button" as const, label, customId, style, ...(emoji ? { emoji } : {}) });
const back = (caller: string) => button(TEXT.pages.back, step("card", caller));

/** The Roles page: each rank of the group with its role, the other binds, and the buttons that change them. */
export async function rolesPage(ctx: Ctx, core: RobloxCore, guild: string, caller: string, page: number): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const verification = core.module("verification") !== null;
  let group = null;
  let groupBusy = false;
  try {
    group = await readGroup(ctx, core, guild, settings.group);
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    groupBusy = true;
  }
  const binds = await listBinds(ctx, guild);
  const lines: string[] = [];
  if (groupBusy) lines.push(TEXT.rolesGroupBusy);
  if (!verification && settings.linkedRole) lines.push(TEXT.everyoneGets(roleMention(settings.linkedRole)));
  const exact = (rank: number) => binds.filter(bind => bind.kind === "rank" && bind.group_id === settings.group && bind.min_rank === rank && bind.max_rank === rank);
  const ranks = group ? [...givableRanks(group.roles)].reverse() : [];
  const pages = Math.max(1, Math.ceil(ranks.length / RANKS_A_PAGE));
  const at = Math.min(Math.max(0, page), pages - 1);
  if (group) {
    lines.push(`**${escapeMarkdown(group.name)}**`);
    for (const rank of ranks.slice(at * RANKS_A_PAGE, (at + 1) * RANKS_A_PAGE)) {
      lines.push(TEXT.rankRow(rank.rank, escapeMarkdown(rank.name), exact(rank.rank).map(bind => roleMention(bind.role_id)).join(", ")));
    }
    // A bound rank Roblox no longer has (renumbered ranks): staff change that bind.
    for (const bind of binds.filter(bind => bind.kind === "rank" && bind.group_id === group.id && bind.min_rank === bind.max_rank && !group.roles.some(role => role.rank === bind.min_rank))) {
      lines.push(`\`${bind.min_rank}\` ${TEXT.rankGone(bind.min_rank, escapeMarkdown(group.name))} → ${roleMention(bind.role_id)}`);
    }
  }
  const more = binds.filter(bind => !(bind.kind === "rank" && bind.group_id === settings.group && bind.min_rank === bind.max_rank));
  if (more.length) lines.push(TEXT.moreRoles(more.map(bind => `${bindText(bind, settings.group)} → ${roleMention(bind.role_id)}`).join(" · ")));
  if (!lines.length) lines.push(TEXT.noBinds);
  const missing = group ? unboundRanks(group.roles, binds, group.id).length : 0;
  const rows: Row[] = [{ type: "row", components: [
    ...(group ? [button(TEXT.matchAgain, step("match", caller))] : []),
    ...(missing ? [button(TEXT.makeMissing(missing), step("make", caller, "roles"))] : []),
    button(TEXT.addRole, `${BIND_ROLE}:${caller}`, "primary"),
    ...(binds.length ? [button(TEXT.removeRole, `${BIND_DELETE}:${caller}`)] : []),
    back(caller),
  ] }];
  const turn = pager(step("roles", caller), at, pages);
  if (turn) rows.push(turn);
  return card({ title: TEXT.rolesTitle, text: lines.join("\n"), footer: TEXT.rolesFooter, rows, ephemeral: true });
}

/**
 * Add a role and Remove a role: `roblox:bind:role:<caller>` (the picker, then the role), `roblox:bk:<r|g|n|l>:<role>:<caller>`
 * (what gives it: ranks, a form; any rank; not in the group; linked), `roblox:bind:del:<caller>[:<page>]`.
 */
export async function bindClick(event: InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  const parts = idParts(event.customId);
  const caller = event.customId.startsWith(BIND_KIND) ? parts[3] : parts[2];
  if (caller !== event.user.id) return void await ctx.reply(privately(TEXT.notYours));
  if (!mayConfigure(event)) return void await ctx.reply(privately(TEXT.needManageServer));
  if (event.customId.startsWith(BIND_KIND)) return addKind(event, ctx, core, parts[1] ?? "", parts[2] ?? "");
  if (parts[1] === "del") return deleteBind(event, ctx, core, caller);
  const role = event.values?.[0];
  if (!role) {
    return void await ctx.reply({ content: TEXT.pickRole, ephemeral: true, components: [{ type: "row", components: [{ type: "roleSelect", customId: `${BIND_ROLE}:${caller}`, placeholder: TEXT.pickRole }] }] });
  }
  const settings = await core.settings(guild);
  const refused = await refuseBind(ctx, core, guild, role, await ctx.discord.listRoles(guild), core.module("verification") ? null : settings.linkedRole, settings.group);
  if (refused) return void await ctx.reply(privately(refused));
  const group = settings.group > 0 ? escapeMarkdown((await getServer(ctx, guild)).group_name || `group ${settings.group}`) : "";
  const kind = (code: string, label: string) => ({ type: "button" as const, label, customId: `${BIND_KIND}:${code}:${role}:${caller}`, style: "secondary" as const });
  const choices = [{ ...kind("r", TEXT.kindRange), modal: "roblox-bind" }, ...(settings.group > 0 ? [kind("g", TEXT.kindGroup(group)), kind("n", TEXT.kindGuest(group))] : []), kind("l", TEXT.kindLinked)];
  await ctx.reply(card({ title: TEXT.whatGives(roleMention(role)), ephemeral: true, rows: [{ type: "row", components: choices }] }));
}

/** What gives the role: saved as a bind (a rank or range comes from the form, maybe for another group). */
async function addKind(event: InteractionEvent, ctx: Ctx, core: RobloxCore, code: string, role: string): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const kind = ({ r: "rank", g: "group", n: "guest", l: "linked" } as const)[code as "r" | "g" | "n" | "l"];
  if (!kind) return;
  let group = { id: settings.group, name: (await getServer(ctx, guild)).group_name }, min = 0, max = 0;
  if (kind === "rank") {
    const other = event.fields?.group?.trim();
    if (other) {
      const id = groupIdFrom(other);
      let found = null;
      try {
        found = id ? await ctx.roblox.group(id) : null;
      } catch (error) {
        if (isRobloxBusy(error)) return void await ctx.reply(privately(TEXT.busy));
        throw error;
      }
      if (!found) return void await ctx.reply(privately(TEXT.noSuchGroup));
      group = found;
    }
    const from = Number(event.fields?.from), to = event.fields?.to?.trim() ? Number(event.fields.to) : from;
    if (![from, to].every(n => Number.isInteger(n) && n >= 1 && n <= 254)) return void await ctx.reply(privately(TEXT.rankNumbers));
    [min, max] = [Math.min(from, to), Math.max(from, to)];
  }
  if (kind === "linked") group = { id: 0, name: "" };
  else if (group.id <= 0) return void await ctx.reply(privately(TEXT.noGroupForBind));
  const bind = { kind, group_id: group.id, group_name: group.name, min_rank: min, max_rank: max, role_id: role, made: 0 };
  const refused = await refuseBind(ctx, core, guild, role, await ctx.discord.listRoles(guild), core.module("verification") ? null : settings.linkedRole, bind.group_id);
  if (refused) return void await ctx.reply(privately(refused));
  await addBind(ctx, guild, bind, event.user.id);
  await ctx.reply(privately(TEXT.bound(roleMention(role), bindText({ ...bind, id: 0 }, settings.group))));
}

/** Remove a role: a select of the binds (25 each, two at most), then the one picked goes. Nobody loses the role. */
async function deleteBind(event: InteractionEvent, ctx: Ctx, core: RobloxCore, caller: string): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const picked = Number(event.values?.[0]);
  if (Number.isInteger(picked) && picked > 0) {
    const gone = await removeBind(ctx, guild, picked);
    return void await ctx.reply(privately(gone ? TEXT.removed(roleMention(gone.role_id)) : TEXT.noBinds));
  }
  const binds = await listBinds(ctx, guild);
  if (!binds.length) return void await ctx.reply(privately(TEXT.noBinds));
  const roles = await ctx.discord.listRoles(guild);
  const rows: Row[] = [];
  for (let at = 0; at < binds.length && rows.length < 2; at += 25) {
    rows.push({ type: "row", components: [{
      type: "select", customId: `${BIND_DELETE}:${caller}:${rows.length}`, placeholder: TEXT.removePick,
      options: binds.slice(at, at + 25).map(bind => ({ label: `@${roles.find(role => role.id === bind.role_id)?.name ?? bind.role_id} · ${bindText(bind, settings.group)}`.slice(0, 100), value: String(bind.id) })),
    }] });
  }
  await ctx.reply({ content: TEXT.removePick, ephemeral: true, components: rows });
}

/** The Ranking page: the key's state and steps for the bot's owner, the rank log, ranks from applications. */
export async function rankingPage(ctx: Ctx, core: RobloxCore, guild: string, caller: string): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const name = escapeMarkdown((await getServer(ctx, guild)).group_name || "your group");
  const key = rankingKey(ctx, settings);
  // A server ranking isn't allowed in is told so, and nothing about the owner's key.
  const keyLines = rankingAllowed(ctx, guild) ? [key ? TEXT.keySaved(key) : TEXT.keyMissing, TEXT.keySteps(settings.keyName)] : [TEXT.othersServerRank];
  return card({
    title: TEXT.rankingTitle, ephemeral: true,
    text: [TEXT.rankingAbout(name, core.command("rank")), ...keyLines, TEXT.rankWho, `-# ${TEXT.rankAppsHelp}`],
    rows: [
      { type: "row", components: [{ type: "channelSelect", customId: step("ranklog", caller), placeholder: TEXT.rankLogPick, channelTypes: ["text"], ...(settings.rankLog ? { defaults: [settings.rankLog] } : {}) }] },
      { type: "row", components: [button(TEXT.rankApps(settings.rankFromApplications), step("apps", caller)), back(caller)] },
    ],
  });
}

/** The Game page: the game, where its post is, Pick the game (a form) and the channel. */
export async function gamePage(ctx: Ctx, core: RobloxCore, guild: string, caller: string): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  const lines = [server.game_universe ? (server.game_message && settings.gameChannel ? TEXT.gamePosted(channelMention(settings.gameChannel)) : TEXT.gameSet(escapeMarkdown(server.game_name))) : TEXT.gameNone];
  const buttons = [
    { ...button(TEXT.gamePick, step("gpick", caller), "primary"), modal: "roblox-game" },
    ...(server.game_universe && settings.gameChannel && !server.game_message ? [button(TEXT.gameAgain, step("gagain", caller))] : []),
    back(caller),
  ];
  return card({
    title: TEXT.gameTitle, text: lines, ephemeral: true,
    rows: [
      { type: "row", components: buttons },
      ...(server.game_universe ? [{ type: "row" as const, components: [{ type: "channelSelect" as const, customId: step("gch", caller), placeholder: TEXT.gamePostIn, channelTypes: ["text" as const, "announcement" as const], ...(settings.gameChannel ? { defaults: [settings.gameChannel] } : {}) }] }] : []),
    ],
  });
}
