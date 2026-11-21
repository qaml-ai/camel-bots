// `/verify setup`: one private checklist that changes in place. 1. The button: the Verified role (made, or one the
// server has), a test that gives it to whoever runs setup (a role-order problem shows now, not on the first new
// member), and the panel. 2. Hide the rest: guided steps in Discord's own screens (with CHANNELS the bot does most of
// it, channels.ts), checked with the server's roles and channels when staff say it's done. 3. The staff channel.
// Setup's buttons carry the id of whoever ran it, and each press checks they still have Manage Server: staff roles may
// not exist yet on day one.
// Also the daily safety check, which notices a gate whose #verify new people can't see.
import type { CommandEvent, Ctx, InteractionEvent, LayoutComponent, LayoutMessage } from "camel-bots";
import { COLORS, channelMention, errorText, idParts, isBusy, privately, roleMention, type Timer } from "../core/index.ts";
import { CHANNELS, DAY, GAME, GIVE_ALL_MAX, ROLE_CHANGES_PER_MINUTE, SAFETY_DAYS, SAFETY_GROWTH, TEXT } from "./config.ts";
import type { VerificationCore, VerificationSettings } from "./settings.ts";
import { EMPTY_SERVER, countEvents, getServer, saveServer, type Server } from "./store.ts";
import { buttons, panelCard, type PanelMode } from "./views.ts";
import { robloxApi } from "./roblox.ts";
import { channelsCard, channelsClick, makeVerify, verifyChannelChanged, verifyChannelRights } from "./channels.ts";

type InContainer = Exclude<LayoutComponent, { type: "container" }>;

export async function setupCommand(event: CommandEvent, ctx: Ctx, core: VerificationCore): Promise<void> {
  if (event.guild) await ctx.reply(await checklist(ctx, core, event.guild, event.user.id, []));
}

/** Whether the app hears joins here (Discord's Server Members intent): listMembers throws without it. */
export async function seesJoins(ctx: Ctx, guild: string): Promise<boolean> {
  try { await ctx.discord.listMembers(guild, { limit: 1 }); return true; } catch { return false; }
}

const mark = (done: boolean) => (done ? "✅" : "⬜");
const setupId = (step: string, caller: string) => `verification:setup:${step}:${caller}`;

/** The checklist, each step ✅ or ⬜, with `notes` (what the last button did) at the top. */
export async function checklist(ctx: Ctx, core: VerificationCore, guild: string, caller: string, notes: readonly string[]): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  const one = !!(settings.verifiedRole && server?.panel_message && server.panel_channel);
  const id = (step: string) => setupId(step, caller);
  const parts: InContainer[] = [{ type: "text", content: `## ${TEXT.setupTitle}\n${TEXT.setupIntro}` }];
  if (notes.length) parts.push({ type: "text", content: notes.map(note => `> ${note}`).join("\n") });
  if (one) {
    parts.push({ type: "section", text: `✅ ${TEXT.step1Done(roleMention(settings.verifiedRole!), channelMention(server!.panel_channel!))}`, accessory: { type: "button", customId: id("post"), label: TEXT.postAgain, style: "secondary" } });
  } else {
    parts.push({ type: "section", text: `⬜ ${CHANNELS ? TEXT.step1Channels : TEXT.step1}`, accessory: { type: "button", customId: id(CHANNELS ? "make" : "here"), label: CHANNELS ? TEXT.makeVerify : TEXT.setUpHere, style: "primary" } });
    if (CHANNELS) parts.push(buttons({ type: "button", customId: id("use"), label: TEXT.useThis, style: "secondary" })!);
    parts.push({ type: "row", components: [{ type: "roleSelect", customId: id("role"), placeholder: TEXT.rolePicker }] });
  }
  parts.push({ type: "section", text: `${mark(!!server?.step2_at)} ${TEXT.step2}`, accessory: { type: "button", customId: id("how"), label: TEXT.showMe, style: one ? "primary" : "secondary" } });
  parts.push({ type: "text", content: `${mark(!!settings.staffChannel)} ${TEXT.step3}` });
  parts.push({ type: "row", components: [{ type: "channelSelect", customId: id("staff"), placeholder: TEXT.staffPicker, channelTypes: ["text"], ...(settings.staffChannel ? { defaults: [settings.staffChannel] } : {}) }] });
  const foot: string[] = [];
  if (!(await core.staffRoles(guild)).length) foot.push(TEXT.noStaffRoles);
  const welcome = core.module("welcome");
  if (settings.agreeRules && welcome && !(await welcome.rules(guild)).length) foot.push(TEXT.writeRules);
  foot.push(TEXT.setupFoot, (await seesJoins(ctx, guild)) ? TEXT.seesJoins : TEXT.noJoins);
  parts.push({ type: "text", content: foot.map(line => `-# ${line}`).join("\n") });
  return { layout: [{ type: "container", accentColor: COLORS.brand, components: parts }], ephemeral: true };
}

/**
 * Setup's buttons and pickers: only the person who ran it may press them, and only while they have Manage Server (the
 * click carries their permissions, free), so a manager demoted since can't use an old card.
 */
export async function setupClick(event: InteractionEvent, ctx: Ctx, core: VerificationCore): Promise<void> {
  const guild = event.guild;
  const [, step, caller] = idParts(event.customId);
  if (!guild || !step) return;
  if (caller !== event.user.id) {
    await ctx.reply(privately(TEXT.notYourSetup));
    return;
  }
  if (!event.permissions?.some(permission => permission === "manageServer" || permission === "administrator")) {
    await ctx.reply(privately(TEXT.setupNeedsManager));
    return;
  }
  // The checklist drawn and shown again after the step: a step may have changed Discord (a role made, a panel posted),
  // so any failure here is only logged and said, never the event's (a retry would make them twice).
  const edit = (draw: () => Promise<LayoutMessage>) => showAfterChange(ctx, core, async () => {
    const message = await draw();
    await (event.message ? ctx.discord.edit(event.message.id, message) : ctx.reply(message));
  });
  if (step === "here" || step === "make" || step === "use" || step === "role") {
    const notes = await stepOne(event, ctx, core, guild, step);
    return edit(() => checklist(ctx, core, guild, caller, notes));
  }
  if (step === "post") {
    const note = await postPanel(ctx, core, guild, event.channel);
    return edit(() => checklist(ctx, core, guild, caller, [note]));
  }
  if (step === "staff") {
    const channel = event.values?.[0];
    if (channel) await core.setSetting(guild, "staffChannel", channel);
    return edit(() => checklist(ctx, core, guild, caller, []));
  }
  if (step === "how") {
    await ctx.reply(await stepTwoCard(ctx, core, guild, caller, []));
    return;
  }
  if (step === "back") return edit(() => stepTwoCard(ctx, core, guild, caller, []));
  if (step === "heads") {
    await ctx.reply(privately(TEXT.headsUpText));
    return;
  }
  if (step === "done") {
    const now = Date.now();
    const before = await getServer(ctx, guild);
    // The warnings first, before anything is saved (ruling 62): Discord saying wait ticks nothing and says so, so the
    // @everyone warning is never lost behind a ✅. They read only what step 2 doesn't change (hidden, the panel's channel).
    let warnings: string[];
    try {
      warnings = await gateWarnings(ctx, guild, await core.settings(guild), { ...EMPTY_SERVER, ...before });
    } catch (error) {
      if (!isBusy(error)) throw error;
      // Nothing changed, and the card keeps its I've done it button.
      await ctx.reply(privately(TEXT.cantCheckNow)).catch(() => undefined);
      return;
    }
    // started_at is the gate's start, set the first time step 2 is done: pressing I've done it again must not make
    // people who joined since look like members from before setup.
    await saveServer(ctx, guild, { step2_at: now, ...((before?.step2_at ?? null) === null ? { started_at: now } : {}) });
    await armCleanup(core, guild);
    return edit(() => checklist(ctx, core, guild, caller, warnings));
  }
  if (step === "give") {
    const note = await giveEveryone(ctx, core, guild);
    return edit(() => stepTwoCard(ctx, core, guild, caller, [note]));
  }
  // With CHANNELS: Keep these open, Hide picked channels instead, its preview, Hide them, Undo.
  if (CHANNELS) {
    const done = await channelsClick(event, ctx, core, guild, step, caller);
    await edit(async () => done.card ?? (await stepTwoCard(ctx, core, guild, caller, done.notes)));
  }
}

/**
 * A setup card drawn and shown after a setup step (ruling 59): any failure there, busy or not, is logged and never
 * fails the event, so a retry makes nothing twice; they're told the step is kept instead.
 */
async function showAfterChange(ctx: Ctx, core: VerificationCore, show: () => Promise<unknown>): Promise<void> {
  try {
    await show();
  } catch (error) {
    core.log("the setup card wasn't shown again:", errorText(error));
    await ctx.reply(privately(TEXT.setupSaved)).catch(() => undefined);
  }
}

/** Powers a role verification gives must not carry: they make whoever has them staff here (staff.ts), or more. */
const STAFF_POWERS: readonly string[] = ["kick", "timeout", "manageMessages", "manageRoles", "manageChannels"];

/** Why a role can't be the Verified, an Also give or the Unverified role, in plain words: it would hand out staff
 * powers, or an integration manages it. Null when it's fine (or one the bot can't read, where the give test catches what
 * it can't do). */
export async function roleProblem(ctx: Ctx, core: VerificationCore, guild: string, role: string): Promise<{ why: "staff" | "managed" | "strong" | "powers"; name: string | null } | null> {
  const staff = (await core.staffRoles(guild)).includes(role);
  // A staff role is refused even when the roles can't be read (its name is then unknown).
  let roles: Awaited<ReturnType<Ctx["discord"]["listRoles"]>> = [];
  try { roles = await ctx.discord.listRoles(guild); } catch (error) { if (!staff || isBusy(error)) throw error; }
  const found = roles.find(entry => entry.id === role);
  const name = found?.name ?? null;
  if (staff) return { why: "staff", name };
  if (!found) return null;
  if (found.managed) return { why: "managed", name };
  if (found.permissions.some(permission => permission === "administrator" || permission === "ban" || permission === "manageServer")) return { why: "strong", name };
  if (found.permissions.some(permission => STAFF_POWERS.includes(permission))) return { why: "powers", name };
  return null;
}

export async function roleRefusal(ctx: Ctx, core: VerificationCore, guild: string, role: string): Promise<string | null> {
  const problem = await roleProblem(ctx, core, guild, role);
  if (!problem) return null;
  const mention = roleMention(role);
  return problem.why === "staff" ? TEXT.roleIsStaff(mention) : problem.why === "managed" ? TEXT.roleManaged(mention) : problem.why === "powers" ? TEXT.roleStaffPowers(mention) : TEXT.roleTooStrong(mention);
}

/**
 * What a settings change does, for /settings and the page's settings method alike: the panel follows its words and
 * kind, a Verified, Also give or Unverified role with staff powers (or that is a staff role) is undone, staff roles that
 * include one of those are a problem until they don't, and with CHANNELS the verify channel's hiding.
 */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: VerificationCore): Promise<void> {
  const panel = ["panelMessage", "robloxRequired", "minecraftRequired"] as const;
  if (changed.some(key => (panel as readonly string[]).includes(key))) await editPanel(ctx, core, guild);
  const given = changed.some(key => (GIVEN as readonly string[]).includes(key));
  if (given) await refuseStrongRoles(ctx, core, guild);
  // /settings' General page can save staff roles that include one of these, and core takes them: said, not undone.
  if (given || changed.includes("core.staffRoles")) await staffOverlap(core, guild);
  if (CHANNELS && changed.some(key => key === "hideVerify" || key === "core.staffRoles")) await verifyChannelChanged(ctx, core, guild);
}

/** The roles a pass (or, for the Unverified role, a join) hands out: none of them may be a staff role. */
const GIVEN = ["verifiedRole", "alsoGive", "unverifiedRole"] as const;

/** Which of the roles verification gives is one of `staff` (the Verified role first), or null. No Discord read. */
export function overlapOf(settings: VerificationSettings, staff: readonly string[]): (typeof GIVEN)[number] | null {
  if (settings.verifiedRole && staff.includes(settings.verifiedRole)) return "verifiedRole";
  if (settings.alsoGive.some(role => staff.includes(role))) return "alsoGive";
  if (settings.unverifiedRole && staff.includes(settings.unverifiedRole)) return "unverifiedRole";
  return null;
}

/**
 * General's staff roles against the roles verification gives: a problem (on /settings and the page) while they share
 * one, so everyone who verifies counts as staff, cleared once they don't. The words for it: TEXT.staffOverlap.
 */
export async function staffOverlap(core: VerificationCore, guild: string): Promise<string | null> {
  const which = overlapOf(await core.settings(guild), await core.staffRoles(guild));
  const text = which ? TEXT.staffOverlap(TEXT.overlap[which]) : null;
  await core.problem(guild, "staff-roles", text);
  return text;
}

/** /settings' Recheck on one of verification's problems: staff roles are checked again now; the rest, as core says. */
export async function recheck(guild: string, purpose: string, _ctx: Ctx, core: VerificationCore): Promise<string> {
  if (purpose !== "staff-roles") return TEXT.recheckLater;
  return (await staffOverlap(core, guild)) ?? TEXT.recheckFixed;
}

/**
 * /settings changed the Verified or Also give roles: undo a role that can manage the server or ban people (or one an
 * integration manages), and say why on the page. A pass gives these roles, so they must not hand out staff powers.
 */
export async function refuseStrongRoles(ctx: Ctx, core: VerificationCore, guild: string): Promise<void> {
  const settings = await core.settings(guild);
  let said: string | null = null;
  if (settings.verifiedRole) {
    said = await roleRefusal(ctx, core, guild, settings.verifiedRole);
    if (said) await core.setSetting(guild, "verifiedRole", null);
  }
  const keep: string[] = [];
  for (const role of settings.alsoGive) {
    const why = await roleRefusal(ctx, core, guild, role);
    if (why) said ??= why;
    else keep.push(role);
  }
  if (keep.length !== settings.alsoGive.length) await core.setSetting(guild, "alsoGive", keep);
  // The Unverified role goes to everyone who joins, raiders too.
  const unverified = settings.unverifiedRole ? await roleRefusal(ctx, core, guild, settings.unverifiedRole) : null;
  if (unverified) {
    said ??= unverified;
    await core.setSetting(guild, "unverifiedRole", null);
  }
  if (said) await core.problem(guild, "verified-role", said);
}

/**
 * Step 1: the role (picked, the setting, or a "Verified" made with View Channels on, just above @everyone and below the
 * bot's role), the test, then the panel (in this channel, or in a #verify the bot makes with CHANNELS). Each is said.
 */
async function stepOne(event: InteractionEvent, ctx: Ctx, core: VerificationCore, guild: string, step: string): Promise<string[]> {
  const notes: string[] = [];
  const settings = await core.settings(guild);
  const picked = step === "role" ? event.values?.find(role => role !== guild) : undefined;
  let role = picked ?? settings.verifiedRole;
  if (!role) {
    try {
      role = (await ctx.discord.createRole({ guild, name: "Verified", permissions: ["view"] })).id;
      notes.push(TEXT.roleMade(roleMention(role)));
    } catch (error) {
      if (isBusy(error)) throw error;
      core.log("couldn't make the Verified role:", String(error));
      return [TEXT.testRefused("@Verified")];
    }
    // Kept at once (View Channels only, so never refused below): the next press uses it, never a second one.
    await core.setSetting(guild, "verifiedRole", role);
  }
  // From here a step may have changed Discord (the role made or given, #verify made, the panel posted): a failure, a
  // busy Discord's too, stops here with what's done kept, and the next press goes on from there.
  try {
    return await stepOneRest(event, ctx, core, guild, step, role, picked, notes);
  } catch (error) {
    core.log("setup stopped partway:", errorText(error));
    return [...notes, TEXT.setupStopped];
  }
}

async function stepOneRest(event: InteractionEvent, ctx: Ctx, core: VerificationCore, guild: string, step: string, role: string, picked: string | undefined, notes: string[]): Promise<string[]> {
  // A role that can manage the server or ban people (or one an integration manages) would hand that to everyone who
  // passes: refuse it before anything is stored or given.
  const refusal = await roleRefusal(ctx, core, guild, role);
  if (refusal) return picked ? [refusal] : [...notes, refusal];
  if (picked) notes.push(TEXT.roleExisting(roleMention(picked)));
  await core.setSetting(guild, "verifiedRole", role);
  // The order first, without changing roles: Discord gives only roles below the bot's own. botRole is that highest role.
  const bot = await ctx.discord.botRole(guild).catch(() => null);
  if (bot) {
    const place = (await ctx.discord.listRoles(guild)).find(found => found.id === role)?.position ?? 0;
    if (place >= bot.position) return [...notes, TEXT.testRefused(roleMention(role))];
    notes.push(TEXT.roleOrder(roleMention(role)));
  }
  // Then give it to whoever ran setup (they keep it, so hiding the rest doesn't hide the server from them), which also
  // proves the give where roles can't be read.
  try {
    await ctx.discord.addRole(guild, event.user.id, role, { reason: TEXT.auditSetup });
    notes.push(TEXT.roleTest(roleMention(role)));
  } catch (error) {
    if (isBusy(error)) throw error;
    return [...notes, TEXT.testRefused(roleMention(role))];
  }
  await core.problem(guild, "verified-role", null);
  let channel: string | null = event.channel;
  if (CHANNELS && step === "make") {
    channel = await makeVerify(ctx, core, guild, await core.settings(guild));
    if (!channel) return [...notes, TEXT.needManageChannels(core.command("setup"))];
  } else if (CHANNELS) {
    // "Use this channel" (and setup's other steps with CHANNELS): the verify channel's permissions, stored with Undo.
    const done = await verifyChannelRights(ctx, core, guild, channel, await core.settings(guild));
    if (!done) return [...notes, TEXT.needManageChannels(core.command("setup"))];
  }
  // Pressed again (a card that wasn't redrawn, a retry): the panel already here isn't posted twice. Post again does that.
  const kept = await getServer(ctx, guild);
  notes.push(kept?.panel_message && kept.panel_channel === channel ? TEXT.panelAlready : await postPanel(ctx, core, guild, channel));
  await saveServer(ctx, guild, { setup_by: event.user.id, ...(CHANNELS && step === "make" ? { made_channel: 1 } : {}) });
  await armCleanup(core, guild);
  return notes;
}

/** Which panel this server gets: Roblox's or Minecraft's when the link is required. */
export function panelMode(core: VerificationCore, settings: VerificationSettings): PanelMode {
  if (settings.robloxRequired && robloxApi(core)) return "roblox";
  return GAME === "minecraft" && settings.minecraftRequired ? "minecraft" : "plain";
}

/** Post the panel in `channel` (the event's), and keep it: a gate's start too, when there was none. */
export async function postPanel(ctx: Ctx, core: VerificationCore, guild: string, channel: string): Promise<string> {
  const settings = await core.settings(guild);
  const info = await ctx.discord.getServer(guild);
  try {
    const sent = await ctx.discord.send(channel, panelCard(settings, info, panelMode(core, settings), !!core.module("tickets")));
    const server = await getServer(ctx, guild);
    await saveServer(ctx, guild, { panel_channel: channel, panel_message: sent.id, verify_channel: channel, started_at: server?.started_at ?? Date.now() });
    return TEXT.panelPosted;
  } catch (error) {
    // Discord or camel saying wait posts nothing: press again rather than being told the channel refused it.
    if (isBusy(error)) throw error;
    core.log("couldn't post the panel:", String(error));
    return TEXT.panelRefused;
  }
}

/** The panel as it is now, after its words or its kind changed (settingsChanged); a problem when it can't be. */
export async function editPanel(ctx: Ctx, core: VerificationCore, guild: string): Promise<void> {
  const server = await getServer(ctx, guild);
  if (!server?.panel_message || !server.panel_channel) return;
  const settings = await core.settings(guild);
  try {
    await ctx.discord.edit(server.panel_message, panelCard(settings, await ctx.discord.getServer(guild), panelMode(core, settings), !!core.module("tickets")), server.panel_channel);
    await core.problem(guild, "panel", null);
  } catch (error) {
    if (isBusy(error)) throw error;
    core.log("couldn't change the panel:", String(error));
    await core.problem(guild, "panel", TEXT.panelGone(core.command("setup")));
  }
}

/** Step 2's card: the steps by hand (or with CHANNELS, the one left), Give the role to everyone already here first. */
async function stepTwoCard(ctx: Ctx, core: VerificationCore, guild: string, caller: string, notes: string[]): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  const verify = server?.panel_channel ? channelMention(server.panel_channel) : "#verify";
  const role = settings.verifiedRole ? roleMention(settings.verifiedRole) : "@Verified";
  const id = (step: string) => setupId(step, caller);
  const parts: InContainer[] = [{ type: "text", content: `### ${TEXT.hideTitle}` }];
  if (notes.length) parts.push({ type: "text", content: notes.map(note => `> ${note}`).join("\n") });
  const give = await giveAllOffer(ctx, core, guild, settings, server);
  if (give) parts.push({ type: "section", text: TEXT.giveAllWhy, accessory: { type: "button", customId: id("give"), label: give, style: "secondary" } });
  const done = buttons({ type: "button", customId: id("done"), label: TEXT.doneIt, style: "success" }, { type: "button", customId: id("heads"), label: CHANNELS ? TEXT.headsUpShort : TEXT.headsUp, style: "secondary" });
  if (CHANNELS) parts.push(...channelsCard(verify, caller), done!);
  else parts.push({ type: "text", content: `${TEXT.hideSteps(verify)}\n${TEXT.hideNotes(role)}` }, done!);
  parts.push({ type: "text", content: TEXT.tellMembers });
  return { layout: [{ type: "container", accentColor: COLORS.brand, components: parts }], ephemeral: true };
}

/** Give everyone already here the role first: offered with joins under 1,500 members (its button's label, or null). */
async function giveAllOffer(ctx: Ctx, core: VerificationCore, guild: string, settings: VerificationSettings, server: Server | null): Promise<string | null> {
  if (!settings.verifiedRole || server?.step2_at || !(await seesJoins(ctx, guild))) return null;
  if ((await ctx.discord.getServer(guild)).members >= GIVE_ALL_MAX) return null;
  const name = (await ctx.discord.listRoles(guild)).find(role => role.id === settings.verifiedRole)?.name ?? "Verified";
  return TEXT.giveAll(`@${name}`).slice(0, 80);
}

/** Queue the Verified role for every member who hasn't it (people, not apps), 100 a minute; the progress so far. */
async function giveEveryone(ctx: Ctx, core: VerificationCore, guild: string): Promise<string> {
  const settings = await core.settings(guild);
  const role = settings.verifiedRole;
  const server = await getServer(ctx, guild);
  if (role && !server?.give_total) {
    const people: Array<{ user: string; add: string[] }> = [];
    let after: string | undefined;
    for (let page = 0; page < 2; page++) {
      const members = await ctx.discord.listMembers(guild, { limit: 1000, ...(after ? { after } : {}) });
      for (const member of members) if (!member.bot && !member.roles.includes(role)) people.push({ user: member.id, add: [role] });
      if (members.length < 1000) break;
      after = members[members.length - 1]!.id;
    }
    await core.queue.add(guild, "give", people, "moderation");
    await saveServer(ctx, guild, { give_total: people.length });
  }
  const total = (await getServer(ctx, guild))?.give_total ?? 0;
  const left = await core.queue.pending(guild, "give");
  return TEXT.giveProgress(total - left, total, Math.ceil(left / ROLE_CHANGES_PER_MINUTE));
}

/**
 * What the server's roles and channels say after "I've done it" (bots can read them, not change @everyone): @everyone
 * still sees everything, the Verified role can't see, or new people can't see #verify. Nothing when they can't be read.
 */
export async function gateWarnings(ctx: Ctx, guild: string, settings: VerificationSettings, server: Server, onlyVerify = false): Promise<string[]> {
  const notes: string[] = [];
  try {
    const roles = await ctx.discord.listRoles(guild);
    const everyone = roles.find(role => role.id === guild);
    const verified = roles.find(role => role.id === settings.verifiedRole);
    const sees = (permissions: readonly string[] | undefined) => !!permissions && (permissions.includes("view") || permissions.includes("administrator"));
    const keepsOpen = server.hidden === 1 || !!settings.unverifiedRole;
    if (!onlyVerify && !keepsOpen && sees(everyone?.permissions)) notes.push(TEXT.everyoneSees);
    if (!onlyVerify && !keepsOpen && verified && !sees(verified.permissions)) notes.push(TEXT.roleCantView(roleMention(verified.id)));
    const channel = server.panel_channel ? (await ctx.discord.listChannels(guild)).find(found => found.id === server.panel_channel) : undefined;
    if (channel) {
      const own = channel.overwrites.find(entry => "role" in entry && entry.role === guild);
      const open = own?.allow.includes("view") || (!own?.deny.includes("view") && sees(everyone?.permissions));
      if (!open) notes.push(TEXT.verifyHidden(channelMention(channel.id)));
    }
  } catch (error) {
    // Discord or camel saying wait isn't "can't read it": try again, rather than clearing a real warning.
    if (isBusy(error)) throw error;
    // A server the bot can't read: staff's own check (View Server As Role) and the daily one stand.
  }
  return notes;
}

/** The daily cleanup timer: armed at setup, then by itself. */
export async function armCleanup(core: VerificationCore, guild: string): Promise<void> {
  await core.timers.set({ guild, kind: "cleanup", key: guild, when: DAY, sooner: true });
}

/**
 * The safety check, once a day after step 2: a gate whose #verify new people can't see makes the server look empty.
 * It reads #verify's permissions, and compares the server's growth (joins, with the intent; else Discord's member count)
 * with presses of Verify: 3 or more in 2 days and nobody pressed is a problem on /settings and one post to staff.
 */
export async function cleanupTimer(timer: Timer, ctx: Ctx, core: VerificationCore): Promise<void> {
  const guild = timer.guild;
  await core.timers.set({ guild, kind: "cleanup", key: guild, when: DAY });
  try {
    await safetyCheck(ctx, core, guild);
  } catch (error) {
    // Tried again tomorrow (a throw would undo the timer set above).
    core.log("safety check skipped:", String(error));
  }
}

async function safetyCheck(ctx: Ctx, core: VerificationCore, guild: string): Promise<void> {
  const server = await getServer(ctx, guild);
  if (!server?.step2_at) return;
  const settings = await core.settings(guild);
  const hidden = await gateWarnings(ctx, guild, settings, server, true);
  await core.problem(guild, "gate", hidden[0] ?? null);
  const now = Date.now();
  const members = (await ctx.discord.getServer(guild)).members;
  if (server.members_at === null || server.members_seen === null) {
    await saveServer(ctx, guild, { members_seen: members, members_at: now });
    return;
  }
  // Counted over about 2 days (the daily timer runs a little late or early).
  if (now - server.members_at < SAFETY_DAYS * DAY - 3_600_000) return;
  const joins = (await countEvents(ctx, guild, "join", server.members_at)).people;
  const growth = Math.max(members - server.members_seen, joins);
  const pressed = (await countEvents(ctx, guild, "start", server.members_at)).people;
  await saveServer(ctx, guild, { members_seen: members, members_at: now });
  if (growth < SAFETY_GROWTH || pressed > 0 || server.warned_at) return;
  const text = TEXT.grew(growth, SAFETY_DAYS, server.panel_channel ? channelMention(server.panel_channel) : "#verify");
  await core.problem(guild, "safety", text);
  // The problem's own purpose: a post that succeeds clears the problem of its purpose, and this one must stay on
  // /settings until somebody presses Verify.
  await core.post({ guild, channel: settings.staffChannel, purpose: "safety-notice" }, text);
  await saveServer(ctx, guild, { warned_at: now });
}
