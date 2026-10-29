// /… setup (Manage Server, private): about two minutes. Pick the group, pick what the server is for (a preset), post
// the panel; from then on, the setup card with its pages (Roles, Ranking, Game). Everything is one private layout that
// edits in place. Its customIds carry whoever ran it (`roblox:setup:<step>:<caller>`), since staff roles may not
// exist yet. Nothing changes in the server until a button says so.
import type { CommandEvent, Ctx, GuildRole, InteractionEvent, LayoutComponent, LayoutMessage, RobloxRole, Row } from "camel-bots";
import { COLORS, card, channelMention, escapeMarkdown, fitText, idParts, privately, roleMention } from "../core/index.ts";
import { GROUP_ROLE_NAME, LINKED_ROLE_NAME, NICKNAMES, PRESETS, RANKING, SUGGEST_AT, TEXT, matchKey, type Preset } from "./config.ts";
import { nicknameTemplate, type RobloxCore } from "./settings.ts";
import { addBind, getPerson, getServer, listBinds, parseRanks, updateServer, type Bind } from "./store.ts";
import { givableRanks, matchByName, suggestRoles, unboundRanks } from "./binds.ts";
import { nicknameFor } from "./nickname.ts";
import { groupIdFrom, rankingKey, readGroup } from "./reads.ts";
import { checkMember, finishLater } from "./sync.ts";
import { memberCard, panelMessage, show } from "./views.ts";
import { everyoneCard } from "./everyone.ts";
import { gamePage, rankingPage, rolesPage, step } from "./pages.ts";
import { pickGame, postGame } from "./game.ts";

const button = (label: string, customId: string, style: "primary" | "secondary" | "success" = "secondary", emoji?: string) =>
  ({ type: "button" as const, label, customId, style, ...(emoji ? { emoji } : {}) });

export async function setupCommand(event: CommandEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  const server = await getServer(ctx, guild);
  await show(event, ctx, server.setup_at ? await setupCard(ctx, core, guild, event.user.id) : await groupStep(ctx, event.user.id));
}

/** Step 1: the runner's own groups (owners first, then by rank), a group's link, or no group. */
async function groupStep(ctx: Ctx, caller: string): Promise<LayoutMessage> {
  const link = await ctx.roblox.linked(caller);
  const type = { ...button(TEXT.typeGroup, step("gtype", caller)), modal: "roblox-group" };
  if (!link) {
    const url = await ctx.roblox.linkUrl();
    return card({ title: TEXT.pickGroupTitle, text: TEXT.pickGroupUnlinked, ephemeral: true, rows: [{ type: "row", components: [{ type: "button", label: `${TEXT.linkButton} ↗`, style: "link", url }, type] }] });
  }
  const groups = (await ctx.roblox.groups(link.id)).sort((a, b) => b.role.rank - a.role.rank).slice(0, 25);
  const rows: Row[] = [];
  if (groups.length) {
    rows.push({ type: "row", components: [{
      type: "select", customId: step("gsel", caller), placeholder: TEXT.pickGroupPlaceholder,
      options: groups.map(entry => ({
        label: fitText(`${entry.group.name} · ${entry.role.rank === 255 ? TEXT.owner : `${entry.role.name} (${entry.role.rank})`}`, 100), value: String(entry.group.id),
      })),
    }] });
  }
  rows.push({ type: "row", components: [type, button(TEXT.noGroup, step("gnone", caller))] });
  return card({ title: TEXT.pickGroupTitle, text: groups.length ? TEXT.pickGroup : TEXT.pickGroupUnlinked, rows, ephemeral: true });
}

/** Step 2: what the server is for. Each preset is a section with its button. */
function presetStep(caller: string): LayoutMessage {
  const sections: LayoutComponent[] = (Object.keys(PRESETS) as Preset[]).map(key => ({
    type: "section", text: PRESETS[key].about, accessory: button(PRESETS[key].label, step(key, caller), "primary", PRESETS[key].emoji),
  }));
  return { ephemeral: true, layout: [{ type: "container", accentColor: COLORS.brand, components: [{ type: "text", content: `## ${TEXT.presetTitle}` }, ...sections] as never }] };
}

/** The roles setup may suggest for a rank: none another module keeps, a bot's, or one already bound. */
function freeRoles(roles: readonly GuildRole[], binds: readonly Bind[], taken: readonly string[], guild: string): GuildRole[] {
  const used = new Set([...binds.map(bind => bind.role_id), ...taken]);
  return roles.filter(role => !role.managed && role.id !== guild && !used.has(role.id));
}

/** The server's role named `name` (as matching compares names), or a new one: what setup gives everyone linked, say. */
async function roleNamed(ctx: Ctx, guild: string, roles: readonly GuildRole[], name: string, view: boolean): Promise<string> {
  const found = roles.find(role => !role.managed && matchKey(role.name) === matchKey(name));
  if (found) return found.id;
  return (await ctx.discord.createRole({ guild, name, ...(view ? { permissions: ["view" as const] } : {}) })).id;
}

/**
 * A preset pressed: the Role for linked members (alone), rank roles matched by name, a Group Member role, the
 * nickname, the account age; then the runner is checked as a test. What's next: suggestions to confirm, ranks with no
 * role yet, the game, or the setup card.
 */
async function applyPreset(event: InteractionEvent, ctx: Ctx, core: RobloxCore, key: Preset): Promise<void> {
  const guild = event.guild!, caller = event.user.id, preset = PRESETS[key];
  const settings = await core.settings(guild);
  const roles = await ctx.discord.listRoles(guild);
  const verification = core.module("verification");
  if (!verification) {
    const current = settings.linkedRole && roles.some(role => role.id === settings.linkedRole) ? settings.linkedRole : null;
    await core.setSetting(guild, "linkedRole", current ?? (await roleNamed(ctx, guild, roles, LINKED_ROLE_NAME, true)));
  }
  const group = await readGroup(ctx, core, guild, settings.group);
  let suggestions: Array<{ rank: number; role: string }> = [];
  if (group) {
    const binds = await listBinds(ctx, guild);
    const { matched, left } = matchByName(group.roles, roles, binds, group.id);
    for (const { rank, role } of matched) await addBind(ctx, guild, { kind: "rank", group_id: group.id, group_name: group.name, min_rank: rank.rank, max_rank: rank.rank, role_id: role, made: 0 }, caller);
    if (preset.allRanks) {
      const others = freeRoles(roles, binds, [...matched.map(entry => entry.role), settings.linkedRole ?? ""], guild);
      suggestions = (await suggestRoles(ctx, left, others, SUGGEST_AT)).map(({ rank, role }) => ({ rank: rank.rank, role }));
    }
    if (preset.groupRole && !binds.some(bind => bind.kind === "group" && bind.group_id === group.id)) {
      const role = await roleNamed(ctx, guild, roles, GROUP_ROLE_NAME, false);
      await addBind(ctx, guild, { kind: "group", group_id: group.id, group_name: group.name, min_rank: 1, max_rank: 254, role_id: role, made: 1 }, caller);
    }
  }
  await core.setSetting(guild, "nickname", preset.nickname);
  await core.setSetting(guild, "minAge", preset.minAgeDays * 86_400_000);
  await core.setSetting(guild, "mustBeInGroup", false);
  await core.setSetting(guild, "ready", true);
  const server = await getServer(ctx, guild);
  await updateServer(ctx, guild, { setup_at: server.setup_at || Date.now(), setup_by: server.setup_by || caller, preset: key, suggest: JSON.stringify(suggestions) });
  const note = await testRunner(ctx, core, guild, caller);
  if (suggestions.length && group) return show(event, ctx, suggestStep(group.roles, caller, suggestions));
  if (preset.allRanks && group) return show(event, ctx, await missingStep(ctx, core, guild, caller, note));
  if (preset.game) return show(event, ctx, await gamePage(ctx, core, guild, caller));
  return show(event, ctx, await setupCard(ctx, core, guild, caller, note));
}

/** The runner checked as a test: what Discord refused, in words, or "". */
async function testRunner(ctx: Ctx, core: RobloxCore, guild: string, caller: string): Promise<string> {
  const checked = await checkMember(ctx, core, guild, caller, "setup");
  await finishLater(core, guild, checked, caller);
  return checked.refused.map(role => TEXT.linkedRoleRefused(roleMention(role))).join("\n");
}

/** ctx.decide's guesses, for staff to confirm. */
function suggestStep(ranks: readonly RobloxRole[], caller: string, suggestions: ReadonlyArray<{ rank: number; role: string }>): LayoutMessage {
  const lines = suggestions.map(({ rank, role }) => `\`${rank}\` ${escapeMarkdown(ranks.find(entry => entry.rank === rank)?.name ?? String(rank))} → ${roleMention(role)}`);
  return card({ title: TEXT.suggestTitle, text: lines.join("\n"), ephemeral: true, rows: [{ type: "row", components: [button(TEXT.useThese, step("use", caller), "primary"), button(TEXT.notThese, step("not", caller))] }] });
}

/** "Matched 9 of 12 ranks to roles. 3 ranks have no role yet (…)", with Make roles for them and Leave them. */
async function missingStep(ctx: Ctx, core: RobloxCore, guild: string, caller: string, note = ""): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const group = await readGroup(ctx, core, guild, settings.group);
  if (!group) return setupCard(ctx, core, guild, caller, note);
  const binds = await listBinds(ctx, guild);
  const ranks = givableRanks(group.roles);
  const missing = unboundRanks(group.roles, binds, group.id);
  if (!missing.length) return setupCard(ctx, core, guild, caller, [note, TEXT.matched(ranks.length, ranks.length, [])].filter(Boolean).join("\n"));
  return card({
    title: TEXT.setupTitle, ephemeral: true, text: [note, TEXT.matched(ranks.length - missing.length, ranks.length, missing.map(rank => escapeMarkdown(rank.name)))].filter(Boolean),
    rows: [{ type: "row", components: [button(TEXT.makeRoles, step("make", caller), "primary"), button(TEXT.leaveThem, step("leave", caller))] }],
  });
}

/** Make a role for each rank with none, named as the rank, highest first (so Discord's order follows the ranks), and bind it. */
export async function makeMissingRoles(ctx: Ctx, core: RobloxCore, guild: string, caller: string): Promise<number> {
  const settings = await core.settings(guild);
  const group = await readGroup(ctx, core, guild, settings.group);
  if (!group) return 0;
  const missing = unboundRanks(group.roles, await listBinds(ctx, guild), group.id);
  for (const rank of missing) {
    const role = await ctx.discord.createRole({ guild, name: fitText(rank.name, 100) });
    await addBind(ctx, guild, { kind: "rank", group_id: group.id, group_name: group.name, min_rank: rank.rank, max_rank: rank.rank, role_id: role.id, made: 1 }, caller);
  }
  return missing.length;
}

/** The setup card: each part's state, the pages, and the panel, test and Update everyone buttons. */
export async function setupCard(ctx: Ctx, core: RobloxCore, guild: string, caller: string, note = ""): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  const verification = core.module("verification") !== null;
  const group = await readGroup(ctx, core, guild, settings.group).catch(() => null);
  const binds = await listBinds(ctx, guild);
  const rankBinds = binds.filter(bind => bind.kind === "rank").length;
  const lines = [
    note,
    TEXT.setupAbout,
    group ? TEXT.stepGroup(escapeMarkdown(group.name), givableRanks(group.roles).length, group.roles.reduce((sum, role) => sum + (role.memberCount ?? 0), 0)) : TEXT.stepNoGroup,
    TEXT.stepRoles(rankBinds, !verification && settings.linkedRole ? roleMention(settings.linkedRole) : ""),
    await nicknameStep(ctx, guild, caller, settings),
    verification ? TEXT.stepPanelVerification : server.panel_message ? TEXT.stepPanel(channelMention(server.panel_channel)) : TEXT.stepNoPanel,
    !RANKING ? TEXT.stepRankingOff : rankingKey(ctx, settings) ? TEXT.stepKey(settings.keyName) : TEXT.stepNoKey,
    server.game_universe ? TEXT.stepGame(escapeMarkdown(server.game_name), settings.gameChannel ? channelMention(settings.gameChannel) : "") : TEXT.stepGameOff,
  ].filter(Boolean);
  const pages = [
    button(TEXT.pages.group, step("group", caller)), button(TEXT.pages.roles, step("roles", caller)),
    ...(RANKING ? [button(TEXT.pages.ranking, step("ranking", caller))] : []), button(TEXT.pages.game, step("gamepage", caller)),
  ];
  const actions = [
    ...(verification ? [] : [button(TEXT.postPanel, step("panel", caller), "primary")]),
    button(TEXT.testOnMe, step("test", caller)), button(TEXT.everyoneButton, step("all", caller)),
  ];
  return card({ title: TEXT.setupTitle, text: lines.join("\n"), footer: TEXT.setupFooter, ephemeral: true, rows: [{ type: "row", components: pages }, { type: "row", components: actions }] });
}

/** The nickname line: off in this bot, none, or the runner's own as it would be. */
async function nicknameStep(ctx: Ctx, guild: string, caller: string, settings: Awaited<ReturnType<RobloxCore["settings"]>>): Promise<string> {
  if (!NICKNAMES) return TEXT.stepNickOff;
  const template = nicknameTemplate(settings);
  if (!template) return TEXT.stepNickNone;
  const person = await getPerson(ctx, guild, caller);
  const main = person ? parseRanks(person)[String(settings.group)] : undefined;
  const nick = nicknameFor(template, {
    roblox: person?.roblox_name || "builderman", display: person?.display_name || "Builder Man", rank: main && main[0] >= 1 ? main[1] : "", callsign: "", discord: person?.dname || "",
  });
  return TEXT.stepNick(escapeMarkdown(nick));
}

/** Every press of a setup step. A press by anyone but whoever ran setup is refused. */
export async function setupClick(event: InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  const [, name = "", caller = "", ...more] = idParts(event.customId);
  if (caller !== event.user.id) return void await ctx.reply(privately(TEXT.setupNotYours(core.command("setup"))));
  if (name === "card" || name === "leave") return show(event, ctx, await setupCard(ctx, core, guild, caller));
  if (name === "group") return show(event, ctx, await groupStep(ctx, caller));
  if (name === "gsel" || name === "gtype" || name === "gnone") return pickGroup(event, ctx, core, name === "gnone" ? 0 : groupIdFrom(name === "gsel" ? event.values?.[0] ?? "" : event.fields?.group ?? ""));
  if (Object.hasOwn(PRESETS, name)) return applyPreset(event, ctx, core, name as Preset);
  if (name === "use" || name === "not") return confirmSuggestions(event, ctx, core, name === "use");
  if (name === "make") {
    const made = await makeMissingRoles(ctx, core, guild, caller);
    return show(event, ctx, await setupCard(ctx, core, guild, caller, TEXT.madeRoles(made)));
  }
  if (name === "panel") return postPanel(event, ctx, core);
  if (name === "test") {
    const checked = await checkMember(ctx, core, guild, caller, "press");
    await finishLater(core, guild, checked, caller);
    return void await ctx.reply(await memberCard(ctx, core, guild, checked));
  }
  if (name === "all") return void await ctx.reply(await everyoneCard(ctx, core, guild, caller));
  if (name === "roles" || name === "match") {
    if (name === "match") await matchAgain(ctx, core, guild, caller);
    return show(event, ctx, await rolesPage(ctx, core, guild, caller, Number(more[0] ?? 0) || 0));
  }
  if (name === "makeroles") {
    await makeMissingRoles(ctx, core, guild, caller);
    return show(event, ctx, await rolesPage(ctx, core, guild, caller, 0));
  }
  if (name === "ranking" || name === "ranklog" || name === "apps") {
    if (name === "ranklog") await core.setSetting(guild, "rankLog", event.values?.[0] ?? null);
    if (name === "apps") await core.setSetting(guild, "rankFromApplications", !(await core.settings(guild)).rankFromApplications);
    return show(event, ctx, await rankingPage(ctx, core, guild, caller));
  }
  return gameStep(event, ctx, core, name);
}

/** A group picked from the list, typed, or none: then step 2. */
async function pickGroup(event: InteractionEvent, ctx: Ctx, core: RobloxCore, id: number | null): Promise<void> {
  const guild = event.guild!;
  if (id === null) return void await ctx.reply(privately(TEXT.noSuchGroup));
  if (id > 0) {
    const group = await ctx.roblox.group(id);
    if (!group) return void await ctx.reply(privately(TEXT.noSuchGroup));
    await updateServer(ctx, guild, { group_name: group.name });
  }
  await core.setSetting(guild, "group", id);
  await core.problem(guild, "roblox-group", null);
  await show(event, ctx, presetStep(event.user.id));
}

/** Use these binds the suggested roles; then ranks still without a role are offered new ones. */
async function confirmSuggestions(event: InteractionEvent, ctx: Ctx, core: RobloxCore, use: boolean): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  const group = await readGroup(ctx, core, guild, settings.group);
  if (use && group) {
    for (const { rank, role } of JSON.parse(server.suggest || "[]") as Array<{ rank: number; role: string }>) {
      await addBind(ctx, guild, { kind: "rank", group_id: group.id, group_name: group.name, min_rank: rank, max_rank: rank, role_id: role, made: 0 }, event.user.id);
    }
  }
  await updateServer(ctx, guild, { suggest: "[]" });
  await show(event, ctx, await missingStep(ctx, core, guild, event.user.id));
}

/** Match by name again: new same-name roles get bound (exact matches only, no AI). */
async function matchAgain(ctx: Ctx, core: RobloxCore, guild: string, caller: string): Promise<void> {
  const settings = await core.settings(guild);
  const group = await readGroup(ctx, core, guild, settings.group);
  if (!group) return;
  const { matched } = matchByName(group.roles, await ctx.discord.listRoles(guild), await listBinds(ctx, guild), group.id);
  for (const { rank, role } of matched) await addBind(ctx, guild, { kind: "rank", group_id: group.id, group_name: group.name, min_rank: rank.rank, max_rank: rank.rank, role_id: role, made: 0 }, caller);
}

/** Post the verify panel in the channel setup was run in (never with verification: its panel links Roblox). */
async function postPanel(event: InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  if (core.module("verification")) return void await ctx.reply(privately(TEXT.panelVerification));
  const icon = (await ctx.discord.getServer(guild)).icon;
  const sent = await ctx.discord.send(event.channel, panelMessage(icon));
  await updateServer(ctx, guild, { panel_channel: event.channel, panel_message: sent.id });
  await show(event, ctx, await setupCard(ctx, core, guild, event.user.id, TEXT.panelPosted(channelMention(event.channel))));
}

/** The Game page's steps: pick the game (a form), its channel, post it again. */
async function gameStep(event: InteractionEvent, ctx: Ctx, core: RobloxCore, name: string): Promise<void> {
  const guild = event.guild!, caller = event.user.id;
  if (name === "gpick") {
    const said = await pickGame(ctx, core, guild, event.fields?.game ?? "");
    if (said) return void await ctx.reply(privately(said));
  }
  if (name === "gch") await core.setSetting(guild, "gameChannel", event.values?.[0] ?? null);
  if (name === "gch" || name === "gagain") await postGame(ctx, core, guild);
  await show(event, ctx, await gamePage(ctx, core, guild, caller));
}
