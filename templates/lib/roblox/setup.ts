// /… setup (Manage Server, private): about two minutes. Pick the group, pick what the server is for (a preset), post
// the panel; from then on, the setup card with its pages (Roles, Ranking, Game, in pages.ts). Everything is one
// private layout that edits in place. Its customIds carry whoever ran it (`roblox:setup:<step>:<caller>`), since staff
// roles may not exist yet. Nothing changes in the server until a button says so.
import type { CommandEvent, Ctx, GuildRole, InteractionEvent, LayoutComponent, LayoutMessage, RobloxGroup, RobloxRole, Row } from "camel-bots";
import { COLORS, card, channelMention, errorText, escapeMarkdown, fitText, idParts, privately, roleMention, timestamp } from "../core/index.ts";
import { GROUP_ROLE_NAME, LINKED_ROLE_NAME, MAX_BINDS, NICKNAMES, PRESETS, RANKING, SUGGEST_AT, TEXT, matchKey, type Preset } from "./config.ts";
import { nicknameTemplate, type RobloxCore, type Values } from "./settings.ts";
import { addBind, getPerson, getServer, listBinds, parseRanks, updateServer, type Bind } from "./store.ts";
import { dangerousMatch, givableRanks, matchByName, refuseBind, suggestRoles, unboundRanks } from "./binds.ts";
import { nicknameFor } from "./nickname.ts";
import { groupIdFrom, isRobloxBusy, lastSyncAt, mayConfigure, probeGroup, rankingAllowed, rankingKey, readGroup, rolesBelowBot } from "./reads.ts";
import { checkMember } from "./sync.ts";
import { memberCard, panelMessage, show } from "./views.ts";
import { everyoneCard } from "./everyone.ts";
import { button, gamePage, rankingPage, rolesPage, step } from "./pages.ts";
import { pickGame, postGame } from "./game.ts";
import { statusCard } from "./diagnose.ts";

export async function setupCommand(event: CommandEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const server = await getServer(ctx, event.guild!);
  await show(event, ctx, server.setup_at ? await setupCard(ctx, core, event.guild!, event.user.id) : await groupStep(ctx, event.user.id));
}

/** Step 1: the runner's own groups (owners first, then by rank, 25 at most), a group's link, or no group. */
async function groupStep(ctx: Ctx, caller: string): Promise<LayoutMessage> {
  const link = await ctx.roblox.linked(caller);
  let groups: Awaited<ReturnType<Ctx["roblox"]["groups"]>> = [];
  let busy = false;
  if (link) {
    try {
      groups = (await ctx.roblox.groups(link.id)).sort((a, b) => b.role.rank - a.role.rank).slice(0, 25);
    } catch (error) {
      if (!isRobloxBusy(error)) throw error;
      busy = true;
    }
  }
  const rows: Row[] = [];
  if (groups.length) {
    rows.push({ type: "row", components: [{
      type: "select", customId: step("gsel", caller), placeholder: TEXT.pickGroupPlaceholder,
      options: groups.map(({ group, role }) => ({ label: fitText(`${group.name} · ${role.rank === 255 ? TEXT.owner : `${role.name} (${role.rank})`}`, 100), value: String(group.id) })),
    }] });
  }
  const type = { ...button(TEXT.typeGroup, step("gtype", caller)), modal: "roblox-group" };
  const none = button(TEXT.noGroup, step("gnone", caller));
  rows.push({ type: "row", components: link
    ? [type, none]
    : [{ type: "button", label: `${TEXT.linkButton} ↗`, style: "link", url: await ctx.roblox.linkUrl() }, button(TEXT.iveLinked, step("group", caller), "primary"), type, none] });
  const text = busy ? TEXT.setupGroupBusy : groups.length ? TEXT.pickGroup : TEXT.pickGroupUnlinked;
  return card({ title: TEXT.pickGroupTitle, text, rows, ephemeral: true });
}

/** Step 2: what the server is for. Each preset is a section with its button. */
function presetStep(caller: string): LayoutMessage {
  const sections: LayoutComponent[] = (Object.keys(PRESETS) as Preset[]).map(key => ({
    type: "section", text: PRESETS[key].about, accessory: button(PRESETS[key].label, step(key, caller), "primary", PRESETS[key].emoji),
  }));
  return { ephemeral: true, layout: [{ type: "container", accentColor: COLORS.brand, components: [{ type: "text", content: `## ${TEXT.presetTitle}` }, ...sections] as never }] };
}

/** The server's role named `name` (as matching compares names), or a new one. */
async function roleNamed(ctx: Ctx, guild: string, roles: readonly GuildRole[], name: string, view: boolean): Promise<string> {
  const found = roles.find(role => !role.managed && matchKey(role.name) === matchKey(name));
  return found?.id ?? (await ctx.discord.createRole({ guild, name, ...(view ? { permissions: ["view" as const] } : {}) })).id;
}

/** Bind one rank of the server's group to a role. */
const bindRank = (ctx: Ctx, guild: string, group: RobloxGroup, rank: number, role: string, caller: string, made = 0) =>
  addBind(ctx, guild, { kind: "rank", group_id: group.id, group_name: group.name, min_rank: rank, max_rank: rank, role_id: role, made }, caller);

/** What name matching offers: the roles staff confirm, and why each other match was left alone. */
interface MatchPlan { offered: Array<{ rank: number; role: string }>; refused: string[]; left: RobloxRole[] }

/** Why a role isn't matched automatically: it grants powers, or it's another module's, the linked role, or above the bot. */
async function matchRefusal(ctx: Ctx, core: RobloxCore, guild: string, role: string, roles: readonly GuildRole[], linkedRole: string | null, groupId: number): Promise<string | null> {
  return dangerousMatch(roles.find(entry => entry.id === role)) ?? refuseBind(ctx, core, guild, role, roles, linkedRole, groupId);
}

/**
 * Every rank a same-name role matches, to confirm rather than bind: a name isn't proof. A role that grants powers, or one
 * another module keeps (verification's Verified role, level rewards, roster ranks), is left alone and says why. The ranks
 * left over, highest first.
 */
async function planMatches(ctx: Ctx, core: RobloxCore, guild: string, group: RobloxGroup, roles: readonly GuildRole[], binds: readonly Bind[], linkedRole: string | null): Promise<MatchPlan> {
  const found = matchByName(group.roles, roles, binds, group.id);
  const offered: Array<{ rank: number; role: string }> = [], refused: string[] = [];
  for (const { rank, role } of found.matched) {
    const why = await matchRefusal(ctx, core, guild, role, roles, linkedRole, group.id);
    if (why) refused.push(why);
    else offered.push({ rank: rank.rank, role });
  }
  return { offered, refused: [...new Set(refused)], left: found.left };
}

/** The card that asks staff to confirm what setup matched: "`50` Sergeant → @Sergeant", then why the others weren't. */
function matchesCard(plan: MatchPlan, group: RobloxGroup, caller: string): LayoutMessage {
  const lines = plan.offered.map(({ rank, role }) => `\`${rank}\` ${escapeMarkdown(group.roles.find(entry => entry.rank === rank)?.name ?? "")} → ${roleMention(role)}`);
  return card({
    title: TEXT.suggestTitle, text: [lines.join("\n"), ...plan.refused].filter(Boolean), ephemeral: true,
    rows: [{ type: "row", components: [button(TEXT.useThese, step("use", caller), "primary"), button(TEXT.notThese, step("not", caller))] }],
  });
}

/** No more binds than the server may have: what fits, and "That's 50 roles already." when the rest can't be bound. */
function capped(plan: MatchPlan, binds: readonly Bind[]): MatchPlan {
  const room = Math.max(0, MAX_BINDS - binds.length);
  if (plan.offered.length <= room) return plan;
  return { ...plan, offered: plan.offered.slice(0, room), refused: [...plan.refused, TEXT.tooManyBinds] };
}

/** ctx.decide's guesses for the ranks name matching left, refused like the matches: only roles nothing uses yet. */
async function suggestMatches(ctx: Ctx, core: RobloxCore, guild: string, group: RobloxGroup, left: readonly RobloxRole[], roles: readonly GuildRole[], linkedRole: string | null, used: ReadonlySet<string | null>): Promise<{ offered: Array<{ rank: number; role: string }>; refused: string[] }> {
  const free = roles.filter(role => !role.managed && !used.has(role.id));
  const offered: Array<{ rank: number; role: string }> = [], refused: string[] = [];
  for (const { rank, role } of await suggestRoles(ctx, left, free, SUGGEST_AT)) {
    const why = await matchRefusal(ctx, core, guild, role, roles, linkedRole, group.id);
    if (why) refused.push(why);
    else offered.push({ rank: rank.rank, role });
  }
  return { offered, refused };
}

/**
 * A preset pressed: the Role for linked members (alone), rank roles matched by name for staff to confirm (the military
 * preset also asks ctx.decide about the rest), a Group Member role, the nickname, the account age; then the runner is
 * checked as a test. What's next: what to confirm, ranks with no role yet, the game, or the setup card.
 */
async function applyPreset(event: InteractionEvent, ctx: Ctx, core: RobloxCore, key: Preset): Promise<void> {
  const guild = event.guild!, caller = event.user.id, preset = PRESETS[key];
  const settings = await core.settings(guild);
  // Only roles the bot's own is above: the rest Discord refuses at the give, so they aren't matched or offered.
  const allRoles = await ctx.discord.listRoles(guild).catch(() => null);
  if (!allRoles) return void await ctx.reply(privately(TEXT.setupCreateRoleFailed));
  const roles = await rolesBelowBot(ctx, guild, allRoles);
  const aboveCount = allRoles.filter(r => !r.managed && r.id !== guild && !roles.some(b => b.id === r.id)).length;
  const verification = core.module("verification") !== null;
  let linkedRole: string | null = null;
  if (!verification) {
    try {
      linkedRole = roles.some(role => role.id === settings.linkedRole) ? settings.linkedRole : await roleNamed(ctx, guild, roles, LINKED_ROLE_NAME, true);
    } catch {
      return void await ctx.reply(privately(TEXT.setupCreateRoleFailed));
    }
    if (settings.linkedRole !== linkedRole) await core.setSetting(guild, "linkedRole", linkedRole);
  }
  let group: RobloxGroup | null = null;
  let groupBusy = false;
  try {
    group = await readGroup(ctx, core, guild, settings.group);
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    groupBusy = true;
  }
  let plan: MatchPlan = { offered: [], refused: [], left: [] };
  const binds = await listBinds(ctx, guild);
  if (group) {
    // A same-name role is a guess, not proof: staff confirm it (or not), as they do ctx.decide's suggestions.
    plan = await planMatches(ctx, core, guild, group, roles, binds, linkedRole);
    if (preset.allRanks) {
      const used = new Set<string | null>([...binds.map(bind => bind.role_id), ...plan.offered.map(entry => entry.role), linkedRole]);
      const suggested = await suggestMatches(ctx, core, guild, group, plan.left, roles, linkedRole, used);
      plan = capped({ ...plan, offered: [...plan.offered, ...suggested.offered], refused: [...new Set([...plan.refused, ...suggested.refused])] }, binds);
    }
    if (preset.groupRole && !binds.some(bind => bind.kind === "group" && bind.group_id === group.id)) {
      try {
        const role = await roleNamed(ctx, guild, roles, GROUP_ROLE_NAME, false);
        await addBind(ctx, guild, { kind: "group", group_id: group.id, group_name: group.name, min_rank: 1, max_rank: 254, role_id: role, made: 1 }, caller);
      } catch {
        return void await ctx.reply(privately(TEXT.setupCreateRoleFailed));
      }
    }
  }
  await core.setSetting(guild, "nickname", preset.nickname);
  await core.setSetting(guild, "minAge", preset.minAgeDays * 86_400_000);
  await core.setSetting(guild, "mustBeInGroup", false);
  await core.setSetting(guild, "ready", true);
  const server = await getServer(ctx, guild);
  await updateServer(ctx, guild, { setup_at: server.setup_at || Date.now(), setup_by: server.setup_by || caller, preset: key, suggest: JSON.stringify(plan.offered) });
  // The runner, checked as a test: a role Discord refuses shows here.
  const checked = await checkMember(ctx, core, guild, caller, "setup");
  const note = [
    ...checked.refused.map(role => TEXT.linkedRoleRefused(roleMention(role))),
    ...plan.refused,
    ...(group && aboveCount > 0 ? [TEXT.setupRolesAboveBot(aboveCount)] : []),
    ...(groupBusy ? [TEXT.busy] : []),
  ].filter(Boolean).join("\n");
  if (plan.offered.length && group) return show(event, ctx, matchesCard(plan, group, caller));
  if (preset.game && !preset.allRanks) return show(event, ctx, await gamePage(ctx, core, guild, caller));
  await show(event, ctx, await setupCard(ctx, core, guild, caller, note, preset.allRanks));
}

/** Make a role for each rank with none, named as the rank, highest first (so Discord's order follows the ranks), and bind it. */
async function makeMissingRoles(ctx: Ctx, core: RobloxCore, guild: string, caller: string): Promise<number> {
  const group = await readGroup(ctx, core, guild, (await core.settings(guild)).group);
  if (!group) return 0;
  const missing = unboundRanks(group.roles, await listBinds(ctx, guild), group.id);
  for (const rank of missing) await bindRank(ctx, guild, group, rank.rank, (await ctx.discord.createRole({ guild, name: fitText(rank.name, 100) })).id, caller, 1);
  return missing.length;
}

/**
 * The setup card: each part's state, the pages, and the panel, test and Update everyone buttons. `missing`: right after
 * a preset, "Matched 9 of 12 ranks to roles. 3 ranks have no role yet (…)" with Make roles for them and Leave them.
 */
export async function setupCard(ctx: Ctx, core: RobloxCore, guild: string, caller: string, note = "", missing = false): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  const verification = core.module("verification") !== null;
  const groupProbe = await probeGroup(ctx, settings.group);
  const group = groupProbe.state === "ok" ? groupProbe.group : null;
  const binds = await listBinds(ctx, guild);
  const syncAt = await lastSyncAt(ctx, guild);
  const rows: Row[] = [];
  if (missing && group) {
    const ranks = givableRanks(group.roles), left = unboundRanks(group.roles, binds, group.id);
    note = [note, TEXT.matched(ranks.length - left.length, ranks.length, left.map(rank => escapeMarkdown(rank.name)))].filter(Boolean).join("\n");
    if (left.length) rows.push({ type: "row", components: [button(TEXT.makeRoles, step("make", caller), "primary"), button(TEXT.leaveThem, step("card", caller))] });
  }
  const groupLine = groupProbe.state === "ok"
    ? TEXT.stepGroup(escapeMarkdown(groupProbe.group.name), givableRanks(groupProbe.group.roles).length, groupProbe.group.roles.reduce((sum, role) => sum + (role.memberCount ?? 0), 0))
    : groupProbe.state === "busy"
    ? TEXT.stepGroupBusy(escapeMarkdown(server.group_name || `group ${settings.group}`), settings.group)
    : groupProbe.state === "invalid"
    ? TEXT.stepGroupInvalid(settings.group)
    : TEXT.stepNoGroup;
  const rankBindsCount = binds.filter(bind => bind.kind === "rank").length;
  const otherBindsCount = binds.length - rankBindsCount;
  const lines = [
    note,
    TEXT.setupAbout,
    groupLine,
    TEXT.stepRoles(rankBindsCount, !verification && settings.linkedRole ? roleMention(settings.linkedRole) : "", otherBindsCount),
    TEXT.stepLastSync(syncAt ? timestamp(syncAt) : null),
    await nicknameStep(ctx, guild, caller, settings),
    verification ? TEXT.stepPanelVerification : server.panel_message ? TEXT.stepPanel(channelMention(server.panel_channel)) : TEXT.stepNoPanel,
    !RANKING ? TEXT.stepRankingOff : !rankingAllowed(ctx, guild) ? TEXT.stepRankingNotAllowed : rankingKey(ctx, settings) ? TEXT.stepKey(settings.keyName) : TEXT.stepNoKey,
    server.game_universe ? TEXT.stepGame(escapeMarkdown(server.game_name), settings.gameChannel ? channelMention(settings.gameChannel) : "") : TEXT.stepGameOff,
  ];
  rows.push({ type: "row", components: [
    button(TEXT.pages.group, step("group", caller)), button(TEXT.pages.roles, step("roles", caller)),
    ...(RANKING ? [button(TEXT.pages.ranking, step("ranking", caller))] : []), button(TEXT.pages.game, step("gamepage", caller)),
  ] });
  rows.push({ type: "row", components: [
    ...(verification ? [] : [button(TEXT.postPanel, step("panel", caller), "primary")]),
    button(TEXT.testOnMe, step("test", caller)), button(TEXT.checkSetup, step("status", caller)), button(TEXT.everyoneButton, step("all", caller)),
  ] });
  return card({ title: TEXT.setupTitle, text: lines.filter(Boolean).join("\n"), footer: TEXT.setupFooter, ephemeral: true, rows });
}

/** The nickname line: off in this bot, none, or the runner's own as it would be. */
async function nicknameStep(ctx: Ctx, guild: string, caller: string, settings: Values): Promise<string> {
  const template = nicknameTemplate(settings);
  if (!NICKNAMES) return TEXT.stepNickOff;
  if (!template) return TEXT.stepNickNone;
  const person = await getPerson(ctx, guild, caller);
  const main = person ? parseRanks(person)[String(settings.group)] : undefined;
  const nick = nicknameFor(template, { roblox: person?.roblox_name || "builderman", display: person?.display_name || "Builder Man", rank: main && main[0] >= 1 ? main[1] : "", callsign: "", discord: person?.dname || "" });
  return TEXT.stepNick(escapeMarkdown(nick));
}

/** Every press of a setup step. A press by anyone but whoever ran setup is refused. */
export async function setupClick(event: InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  const [, name = "", caller = "", ...more] = idParts(event.customId);
  if (caller !== event.user.id) return void await ctx.reply(privately(TEXT.setupNotYours(core.command("setup"))));
  if (!mayConfigure(event)) return void await ctx.reply(privately(TEXT.needManageServer));
  const settings = await core.settings(guild);
  const group = name === "use" || name === "match" ? await readGroup(ctx, core, guild, settings.group) : null;
  switch (name) {
    case "card": return show(event, ctx, await setupCard(ctx, core, guild, caller));
    case "group": return show(event, ctx, await groupStep(ctx, caller));
    case "gsel": case "gtype": case "gnone": return pickGroup(event, ctx, core, name === "gnone" ? 0 : groupIdFrom(event.values?.[0] ?? event.fields?.group ?? ""));
    case "military": case "roleplay": case "game": return applyPreset(event, ctx, core, name);
    case "use": case "not": {
      // Use these binds what staff confirmed; either way, ranks still without a role are offered new ones.
      const server = await getServer(ctx, guild);
      for (const { rank, role } of name === "use" && group ? JSON.parse(server.suggest || "[]") as Array<{ rank: number; role: string }> : []) {
        await bindRank(ctx, guild, group!, rank, role, caller);
      }
      await updateServer(ctx, guild, { suggest: "[]" });
      if (server.preset === "game") return show(event, ctx, await gamePage(ctx, core, guild, caller));
      return show(event, ctx, await setupCard(ctx, core, guild, caller, "", true));
    }
    case "make": {
      const made = TEXT.madeRoles(await makeMissingRoles(ctx, core, guild, caller));
      return show(event, ctx, more[0] === "roles" ? await rolesPage(ctx, core, guild, caller, 0) : await setupCard(ctx, core, guild, caller, made));
    }
    case "roles": case "match":
      if (name === "match" && group) {
        const roles = await rolesBelowBot(ctx, guild, await ctx.discord.listRoles(guild));
        const binds = await listBinds(ctx, guild);
        const plan = capped(await planMatches(ctx, core, guild, group, roles, binds, core.module("verification") ? null : settings.linkedRole), binds);
        await updateServer(ctx, guild, { suggest: JSON.stringify(plan.offered) });
        if (plan.offered.length) return show(event, ctx, matchesCard(plan, group, caller));
        if (plan.refused.length) await ctx.reply(privately(plan.refused.join("\n")));
      }
      return show(event, ctx, await rolesPage(ctx, core, guild, caller, Number(more[0]) || 0));
    case "ranking": case "ranklog": case "apps":
      if (name === "ranklog") await core.setSetting(guild, "rankLog", event.values?.[0] ?? null);
      if (name === "apps") await core.setSetting(guild, "rankFromApplications", !settings.rankFromApplications);
      return show(event, ctx, await rankingPage(ctx, core, guild, caller));
    case "panel": return postPanel(event, ctx, core);
    case "status": return show(event, ctx, await statusCard(ctx, core, guild, caller, caller, true));
    case "test": {
      const checked = await checkMember(ctx, core, guild, caller, "press");
      return void await ctx.reply(await memberCard(ctx, core, guild, checked));
    }
    case "all": return void await ctx.reply(await everyoneCard(ctx, core, guild, caller));
  }
  // The Game page: pick the game (a form), its channel, post it again.
  if (name === "gpick") {
    const said = await pickGame(ctx, core, guild, event.fields?.game ?? "");
    if (said) return void await ctx.reply(privately(said));
  }
  if (name === "gch") await core.setSetting(guild, "gameChannel", event.values?.[0] ?? null);
  if (name === "gch" || name === "gagain") await postGame(ctx, core, guild);
  await show(event, ctx, await gamePage(ctx, core, guild, caller));
}

/** A group picked from the list, typed, or none: then step 2. */
async function pickGroup(event: InteractionEvent, ctx: Ctx, core: RobloxCore, id: number | null): Promise<void> {
  const guild = event.guild!;
  let group: RobloxGroup | null = null;
  if (id) {
    try {
      group = await ctx.roblox.group(id);
    } catch (error) {
      if (!isRobloxBusy(error)) throw error;
      return void await ctx.reply(privately(TEXT.busy));
    }
  }
  if (id === null || (id > 0 && !group)) return void await ctx.reply(privately(TEXT.noSuchGroup));
  if (group) await updateServer(ctx, guild, { group_name: group.name });
  await core.setSetting(guild, "group", id);
  await core.problem(guild, "roblox-group", null);
  await show(event, ctx, presetStep(event.user.id));
}

/** Post the verify panel in the channel setup was run in (never with verification: its panel links Roblox). */
async function postPanel(event: InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  if (core.module("verification")) return void await ctx.reply(privately(TEXT.panelVerification));
  try {
    const sent = await ctx.discord.send(event.channel, panelMessage((await ctx.discord.getServer(guild)).icon));
    await updateServer(ctx, guild, { panel_channel: event.channel, panel_message: sent.id });
  } catch (error) {
    return void await ctx.reply(privately(TEXT.panelFailed(errorText(error))));
  }
  await show(event, ctx, await setupCard(ctx, core, guild, event.user.id, TEXT.panelPosted(channelMention(event.channel))));
}
