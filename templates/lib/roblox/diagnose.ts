// Read-only admin diagnostic (/… status [member] and Setup → Check setup): configured group and bindings, last
// successful sync ("never run" if none recorded), Discord permissions/hierarchy, invalid mappings, unlinked account,
// temporary Roblox rate limit/outage, optional rank-write credentials/permissions, and a clear next step. Never writes
// roles, ranks, settings, or DB rows.
import type { CommandEvent, Ctx, GuildRole, LayoutMessage, RobloxGroup, Row } from "camel-bots";
import { COLORS, card, escapeMarkdown, joinList, privately, roleMention, timestamp, userMention } from "../core/index.ts";
import { RANKING, TEXT } from "./config.ts";
import type { RobloxCore, Values } from "./settings.ts";
import { getPerson, getServer, listBinds, type Bind } from "./store.ts";
import { bindText, givableRanks, wantedFromBinds } from "./binds.ts";
import { groupName, isRobloxBusy, keyState, lastSyncAt, probeGroup, rankingAllowed, rankingKey, validKeyName } from "./reads.ts";
import { staffReason } from "./requirements.ts";
import { ranksIn } from "./sync.ts";
import { profileUrl } from "./views.ts";
import { button, step } from "./pages.ts";

export interface DiscordCheck {
  missingPerms: boolean;
  botRole: { id: string; name: string; position: number } | null;
  deletedRoles: string[];
  aboveBotRoles: string[];
  invalidRanks: number[];
}

export type MemberProbe =
  | { state: "unlinked" }
  | { state: "busy" }
  | { state: "linked"; robloxId: number; robloxName: string; inGroup: boolean; rank: number; rankName: string; matchedRoles: string[]; heldReason: string | null };

function isPermissionError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /hasn't allowed|missing permissions|missing access|manage roles|50013|50001/i.test(text);
}

/** Read-only check of Discord permissions, role hierarchy, deleted bound roles, and stale rank numbers. */
async function checkDiscordAndMappings(
  ctx: Ctx, core: RobloxCore, guild: string, settings: Values, binds: readonly Bind[], group: RobloxGroup | null,
): Promise<DiscordCheck> {
  const verification = core.module("verification") !== null;
  const managedIds = [...new Set([...binds.map(b => b.role_id), ...(!verification && settings.linkedRole ? [settings.linkedRole] : [])])];
  let missingPerms = (await core.problems(guild)).some(p => p.purpose === "roblox-perms");
  let botRole: { id: string; name: string; position: number } | null = null;
  let roles: GuildRole[] | null = null;

  try {
    botRole = await ctx.discord.botRole(guild);
  } catch (error) {
    if (isPermissionError(error)) missingPerms = true;
  }
  try {
    roles = await ctx.discord.listRoles(guild);
  } catch (error) {
    if (isPermissionError(error)) missingPerms = true;
  }

  const deletedRoles: string[] = [];
  const aboveBotRoles: string[] = [];
  if (roles) {
    const byId = new Map(roles.map(r => [r.id, r]));
    const everyone = byId.get(guild);
    const everyoneHasManage = Boolean(everyone?.permissions.includes("manageRoles") || everyone?.permissions.includes("administrator"));
    if (!botRole && !everyoneHasManage) missingPerms = true;
    const botEntry = botRole ? byId.get(botRole.id) : undefined;
    if (botEntry?.managed && !everyoneHasManage && !botEntry.permissions.includes("manageRoles") && !botEntry.permissions.includes("administrator")) {
      missingPerms = true;
    }
    for (const roleId of managedIds) {
      const found = byId.get(roleId);
      if (!found) deletedRoles.push(roleId);
      else if (botRole && found.position >= botRole.position) aboveBotRoles.push(roleId);
    }
  }

  const invalidRanks: number[] = [];
  if (group) {
    const validRankNums = new Set(group.roles.map(r => r.rank));
    for (const bind of binds) {
      if (bind.kind === "rank" && bind.group_id === group.id && bind.min_rank === bind.max_rank && !validRankNums.has(bind.min_rank)) {
        invalidRanks.push(bind.min_rank);
      }
    }
  }

  return { missingPerms, botRole, deletedRoles, aboveBotRoles, invalidRanks: [...new Set(invalidRanks)] };
}

/** Read-only check of a member's link and current Roblox group rank (never mutates Discord roles or DB rows). */
async function probeMember(
  ctx: Ctx, guild: string, userId: string, settings: Values, binds: readonly Bind[], groupLabel: string,
): Promise<MemberProbe> {
  const link = await ctx.roblox.linked(userId).catch(() => null);
  if (!link) return { state: "unlinked" };
  try {
    const memberships = await ctx.roblox.groups(link.id);
    const groupIds = [...new Set([settings.group, ...binds.map(b => b.group_id)].filter(id => id > 0))];
    const ranks = ranksIn(memberships, groupIds);
    const main = settings.group > 0 ? ranks[String(settings.group)] : undefined;
    const rank = main?.[0] ?? 0;
    const rankName = main?.[1] ?? "";
    const matchedRoles = wantedFromBinds(binds, ranks);
    const row = await getPerson(ctx, guild, userId);
    const heldReason = row?.flag && row.flag !== "unlinked" && !row.allowed_by
      ? await staffReason(ctx, guild, row.flag, row, settings, groupLabel, Date.now())
      : null;
    return { state: "linked", robloxId: link.id, robloxName: link.name, inGroup: settings.group > 0 && rank >= 1, rank, rankName, matchedRoles, heldReason };
  } catch (error) {
    if (isRobloxBusy(error)) return { state: "busy" };
    throw error;
  }
}

/** Read-only status line for the optional Open Cloud rank-write path (never invokes setRank or expands write access). */
async function rankingDiagnostic(ctx: Ctx, core: RobloxCore, guild: string, settings: Values): Promise<{ line: string; blocked: string | null }> {
  if (!RANKING) return { line: TEXT.diagRankingOff, blocked: null };
  if (!rankingAllowed(ctx, guild)) return { line: TEXT.diagRankingOthersServer, blocked: null };
  const name = settings.keyName.trim();
  if (!validKeyName(name)) return { line: TEXT.diagRankingBadName, blocked: TEXT.diagNextKeyName };
  const saved = rankingKey(ctx, settings);
  const state = await keyState(ctx, guild, settings, Date.now());
  if (!saved) return { line: TEXT.diagRankingMissing(name), blocked: null };
  if (state.state === "refused") return { line: TEXT.diagRankingRefused(name), blocked: TEXT.diagNextKeyRefused(name) };
  if (state.state === "paused") return { line: TEXT.diagRankingPaused, blocked: null };
  return { line: TEXT.diagRankingReady(name, core.command("rank")), blocked: null };
}

/** Build the complete read-only diagnostic card (used by both `/roblox status` and `/roblox setup → Check setup`). */
export async function statusCard(
  ctx: Ctx, core: RobloxCore, guild: string, caller: string, subjectUserId: string, showBack: boolean,
): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  const binds = await listBinds(ctx, guild);
  const verification = core.module("verification") !== null;
  const setupCmd = core.command("setup");
  const verifyCmd = core.command("verify");
  const syncAt = await lastSyncAt(ctx, guild);
  const groupProbe = await probeGroup(ctx, settings.group);
  const group = groupProbe.state === "ok" ? groupProbe.group : null;
  const savedGroupName = escapeMarkdown(server.group_name || (settings.group > 0 ? `group ${settings.group}` : TEXT.noGroup));
  const groupLabel = group ? escapeMarkdown(group.name) : savedGroupName;

  const discord = await checkDiscordAndMappings(ctx, core, guild, settings, binds, group);
  const memberProbe = await probeMember(ctx, guild, subjectUserId, settings, binds, groupLabel);
  const ranking = await rankingDiagnostic(ctx, core, guild, settings);

  // 1. Configured group
  const groupLine = groupProbe.state === "ok"
    ? TEXT.diagGroupOk(escapeMarkdown(groupProbe.group.name), groupProbe.group.id, givableRanks(groupProbe.group.roles).length)
    : groupProbe.state === "busy"
    ? TEXT.diagGroupBusy(savedGroupName, settings.group)
    : groupProbe.state === "invalid"
    ? TEXT.diagGroupInvalid(settings.group, setupCmd)
    : TEXT.diagGroupNone(setupCmd);

  // 2. Configured bindings
  const rankBinds = binds.filter(b => b.kind === "rank");
  const otherBinds = binds.filter(b => b.kind !== "rank");
  const linkedRoleMention = !verification && settings.linkedRole ? roleMention(settings.linkedRole) : "";
  const bindingsSummary = binds.length || linkedRoleMention
    ? TEXT.diagBindingsSummary(rankBinds.length, otherBinds.length, linkedRoleMention)
    : TEXT.diagBindingsNone(setupCmd);
  const mappingDetails: string[] = [];
  if (binds.length) {
    const preview = binds.slice(0, 6).map(b => `${bindText(b, settings.group)} → ${roleMention(b.role_id)}`);
    if (binds.length > 6) preview.push(`+${binds.length - 6} more`);
    mappingDetails.push(`-# ${preview.join(" · ")}`);
  }

  // 3. Last successful sync
  const syncLine = syncAt
    ? TEXT.diagLastSync(timestamp(syncAt), server.everyone_last)
    : TEXT.diagLastSyncNever;

  // 4. Discord permissions & mapping blockers
  const blockerLines: string[] = [];
  if (!server.setup_at && !settings.ready) blockerLines.push(TEXT.diagNotSetUp(setupCmd));
  if (discord.missingPerms) blockerLines.push(TEXT.diagMissingPerms);
  if (discord.aboveBotRoles.length) {
    blockerLines.push(TEXT.diagHierarchy(
      joinList(discord.aboveBotRoles.map(roleMention)),
      discord.botRole ? `**${escapeMarkdown(discord.botRole.name)}**` : "the bot's role",
    ));
  }
  if (discord.deletedRoles.length) blockerLines.push(TEXT.diagDeletedRoles(joinList(discord.deletedRoles.map(roleMention)), setupCmd));
  if (discord.invalidRanks.length) blockerLines.push(TEXT.diagInvalidRanks(discord.invalidRanks.map(r => `\`${r}\``).join(", "), groupLabel, setupCmd));

  // 5. Account / sync check (read-only)
  const isSelf = subjectUserId === caller;
  const whoLabel = isSelf ? "Your account" : userMention(subjectUserId);
  let accountLine: string;
  if (memberProbe.state === "unlinked") {
    accountLine = TEXT.diagUnlinked(whoLabel, verifyCmd);
  } else if (memberProbe.state === "busy") {
    accountLine = TEXT.diagMemberBusy(whoLabel);
  } else {
    const accountTag = `@${escapeMarkdown(memberProbe.robloxName)}`;
    if (memberProbe.heldReason) {
      accountLine = TEXT.diagMemberHeld(whoLabel, accountTag, memberProbe.heldReason);
    } else if (settings.group > 0 && !memberProbe.inGroup) {
      accountLine = TEXT.diagMemberNotInGroup(whoLabel, accountTag, groupLabel);
    } else if (settings.group > 0) {
      const rolesText = memberProbe.matchedRoles.length ? joinList(memberProbe.matchedRoles.map(roleMention)) : "";
      accountLine = TEXT.diagMemberInGroup(whoLabel, accountTag, escapeMarkdown(memberProbe.rankName), memberProbe.rank, groupLabel, rolesText);
    } else {
      accountLine = TEXT.diagMemberLinked(whoLabel, accountTag);
    }
  }

  // 6. Prioritized single next step
  const nextStep = !server.setup_at && !settings.ready
    ? TEXT.diagNextSetup(setupCmd)
    : groupProbe.state === "busy" || memberProbe.state === "busy"
    ? TEXT.diagNextBusy
    : groupProbe.state === "invalid"
    ? TEXT.diagNextInvalidGroup(setupCmd)
    : discord.missingPerms
    ? TEXT.diagNextPerms
    : discord.aboveBotRoles.length
    ? TEXT.diagNextHierarchy(discord.botRole ? escapeMarkdown(discord.botRole.name) : "the bot's role")
    : discord.deletedRoles.length || discord.invalidRanks.length
    ? TEXT.diagNextMappings(setupCmd)
    : !binds.length && !linkedRoleMention
    ? TEXT.diagNextAddBinds(setupCmd)
    : memberProbe.state === "unlinked"
    ? TEXT.diagNextLink(verifyCmd, isSelf)
    : ranking.blocked
    ? ranking.blocked
    : TEXT.diagNextHealthy(verifyCmd);

  const hasIssue = Boolean(
    (!server.setup_at && !settings.ready) || groupProbe.state === "invalid" || groupProbe.state === "busy"
    || discord.missingPerms || discord.aboveBotRoles.length || discord.deletedRoles.length || discord.invalidRanks.length
    || memberProbe.state === "busy" || ranking.blocked,
  );

  const lines = [
    groupLine,
    bindingsSummary,
    ...mappingDetails,
    syncLine,
    ...blockerLines,
    accountLine,
    ranking.line,
    TEXT.diagNextStep(nextStep),
  ].filter(Boolean);

  const actions: Row["components"] = [];
  if (showBack) {
    actions.push(button(TEXT.diagRefresh, step("status", caller)));
    actions.push(button(TEXT.pages.back, step("card", caller)));
  }
  if (memberProbe.state === "unlinked" && isSelf) {
    actions.push({ type: "button", label: `${TEXT.linkButton} ↗`, style: "link", url: await ctx.roblox.linkUrl() });
  } else if (memberProbe.state === "linked") {
    actions.push({ type: "button", label: `${TEXT.profile} ↗`, style: "link", url: profileUrl(memberProbe.robloxId) });
  }

  return card({
    title: TEXT.diagTitle,
    text: lines.join("\n"),
    footer: TEXT.diagFooter,
    color: hasIssue ? COLORS.warn : COLORS.good,
    ephemeral: true,
    ...(actions.length ? { rows: [{ type: "row", components: actions }] } : {}),
  });
}

/** `/roblox status [member]` (staff or Manage Server, ephemeral, strictly read-only). */
export async function statusCommand(event: CommandEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  if (!(await core.isStaff(guild, event.user.id))) {
    return void await ctx.reply(privately(TEXT.staffOnly));
  }
  const target = typeof event.options.member === "string" ? event.options.member : event.user.id;
  await ctx.reply(await statusCard(ctx, core, guild, event.user.id, target, false));
}
