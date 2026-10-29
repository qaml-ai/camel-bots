// Letting people in, and holding them for staff. `grant` gives the Verified and Also give roles and takes the Unverified
// role (through the queue when Discord says slow down, or others wait), records the pass, logs it and tells the other
// modules (`verification:verified`). `toStaff` puts someone in the pending list with a review card. To DM people when
// they're let in, add `messages: true` to the manifest and a ctx.discord.dm in `grant` (servers are then asked for
// Manage Messages). To remove accounts too young to check (KICKS), add a kick in check.ts's `finish`, where they wait.
import type { Ctx, LayoutMessage, Row } from "camel-bots";
import { COLORS, channelMention, joinList, roleMention, userMention, type Job } from "../core/index.ts";
import { GAME, TEXT } from "./config.ts";
import { show, type Flow, type Plan } from "./check.ts";
import type { VerificationCore, VerificationSettings } from "./settings.ts";
import { addEvent, getLink, newAttempt, pending, saveLink, saveMember, signalsOf } from "./store.ts";
import { buttons, madeAt, privateCard, span } from "./views.ts";
import { linkUrl, robloxApi, robloxLine } from "./roblox.ts";
import { postReview } from "./review.ts";

export interface Person { id: string; name: string; avatar?: string }
export type Via = "emoji" | "button" | "question" | "roblox" | "minecraft" | "staff" | "application" | "before-setup" | "returning" | "manual";
/** How a grant went: in, roles on their way (queued), Discord refused a role, or they left the server. */
export type Granted = "ok" | "queued" | "refused" | "left";
/** What grant needs: staff approvals and applications have no check card. */
export type GrantFlow = Pick<Flow, "ctx" | "core" | "guild" | "settings" | "person" | "now">;

/** Discord or camel saying wait: the rest goes through the queue. */
export const BUSY = /rate.?limit|slow down|try it again later/i;

/** Let someone in: the pass is written first, then the roles, then the other modules and the log are told. */
export async function grant(flow: GrantFlow, via: Via, options: { by?: string; newHere: boolean; plan?: Plan }): Promise<Granted> {
  const { ctx, core, guild, settings, person, now } = flow;
  const by = options.by ?? "";
  const member = await core.member(guild, person.id);
  if (!member) {
    // They left: they get in with one tap when they come back.
    await saveMember(ctx, guild, person.id, { status: "approved", via, by, at: now });
    return "left";
  }
  const { plan } = options;
  await saveMember(ctx, guild, person.id, {
    status: "verified", via, by, at: now, name: member.name, break_until: 0, left_at: null, deny_reason: null,
    ...(plan?.agreedAt ? { rules_at: plan.agreedAt } : {}), ...(plan?.answer ? { answer: plan.answer } : {}),
  });
  await addEvent(ctx, guild, "pass", person.id);
  if (plan?.minecraft) await saveLink(ctx, guild, person.id, plan.minecraft);
  const add = [settings.verifiedRole, ...settings.alsoGive].filter((role): role is string => !!role && !member.roles.includes(role));
  const take = settings.unverifiedRole && member.roles.includes(settings.unverifiedRole) ? [settings.unverifiedRole] : [];
  const result = await changeRoles(ctx, core, guild, person.id, add, take);
  if (result === "refused") return result;
  await core.emit("verification:verified", { guild, user: { id: person.id, name: member.name, avatar: member.avatar }, via, newHere: options.newHere });
  await log(core, guild, settings, passLine(flow, via, by, plan), true);
  return result;
}

/** The log's line for a pass. */
function passLine(flow: GrantFlow, via: Via, by: string, plan: Plan | undefined): string {
  const who = userMention(flow.person.id);
  const made = span(flow.now - madeAt(flow.person.id));
  if (via === "roblox") return TEXT.log.roblox(who, plan?.roblox ?? "");
  if (via === "minecraft") return TEXT.log.minecraft(who, plan?.minecraft?.name ?? "");
  if (via === "question") return TEXT.log.question(who, plan?.answer ?? "");
  if (via === "button") return TEXT.log.button(who, made);
  if (via === "returning") return TEXT.log.returning(who);
  if (via === "before-setup") return TEXT.log.beforeSetup(who);
  if (via === "application") return TEXT.log.application(who);
  if (via === "staff" || via === "manual") return TEXT.log.letIn(userMention(by), who);
  return TEXT.log.emoji(who, made);
}

/**
 * Give and take roles: at once, or through the queue (lane moderation, 25 a minute) when others wait there already or
 * Discord says slow down. A refusal (the bot's role below it, no Manage Roles) shows on /settings with the fix.
 */
export async function changeRoles(ctx: Ctx, core: VerificationCore, guild: string, user: string, add: string[], take: string[]): Promise<"ok" | "queued" | "refused"> {
  if (!add.length && !take.length) return "ok";
  const queue = (rest: { add: string[]; take: string[] }) => core.queue.add(guild, "role", [{ user, ...rest }], "moderation");
  if (await core.queue.pending(guild, "role")) {
    await queue({ add, take });
    return "queued";
  }
  for (const [index, role] of [...add, ...take].entries()) {
    const done = await setRole(ctx, core, guild, user, role, index < add.length);
    if (done === "busy") {
      await queue({ add: add.slice(index), take: take.slice(Math.max(0, index - add.length)) });
      return "queued";
    }
    if (done === "refused") return "refused";
  }
  await core.problem(guild, "verified-role", null);
  return "ok";
}

/** One role given or taken: "ok", "busy" (wait and try again), or "refused" (shown on /settings). */
async function setRole(ctx: Ctx, core: VerificationCore, guild: string, user: string, role: string, give: boolean): Promise<"ok" | "busy" | "refused"> {
  try {
    if (give) await ctx.discord.addRole(guild, user, role, { reason: TEXT.auditPassed });
    else await ctx.discord.removeRole(guild, user, role, { reason: TEXT.auditPassed });
    return "ok";
  } catch (error) {
    if (BUSY.test(String(error))) return "busy";
    core.log(`couldn't change role ${role}:`, String(error));
    await core.problem(guild, "verified-role", TEXT.roleProblem(roleMention(role)));
    return "refused";
  }
}

/** The queue's role changes ("role": a pass; "give": Give everyone already here). Busy throws, so the queue waits. */
export async function roleJob(job: Job, ctx: Ctx, core: VerificationCore): Promise<void> {
  const { user, add = [], take = [] } = job.data as { user: string; add?: string[]; take?: string[] };
  for (const [index, role] of [...add, ...take].entries()) {
    const done = await setRole(ctx, core, job.guild, user, role, index < add.length);
    if (done === "busy") throw new Error("Discord said slow down");
    if (done === "refused") return;
  }
}

/** Hold someone for staff: the pending list, a review card (none of their own during a raid), the log, and their card. */
export async function toStaff(flow: Flow, plan: Plan): Promise<void> {
  const { ctx, core, guild, settings, person, now } = flow;
  const { today } = await signalsOf(ctx, guild, person.id, 0);
  const reason = joinList(plan.staff);
  const row = await saveMember(ctx, guild, person.id, {
    status: "pending", at: now, name: person.name, avatar: person.avatar ?? "", reason, answer: plan.answer ?? null, review_channel: null, review_message: null,
    signals: JSON.stringify([...(today ? [TEXT.signals.misses(today)] : []), ...plan.signals]),
  });
  await addEvent(ctx, guild, "staff", person.id);
  if (plan.minecraft) await saveLink(ctx, guild, person.id, plan.minecraft);
  // A raid of 300 is one alert that counts them, not 300 cards: staff use the pending list.
  if (settings.staffChannel && !(await core.raid.get(guild))) await postReview(ctx, core, guild, settings, row);
  if (!settings.staffChannel) await core.problem(guild, "no-staff", TEXT.noStaffChannel((await pending(ctx, guild)).total));
  await log(core, guild, settings, TEXT.log.waiting(userMention(person.id), reason), true);
  await show(flow, privateCard(TEXT.staffTitle, [TEXT.staffWait]));
}

/** The card after a pass: in (Say hi, and roblox's own Link Roblox when the link isn't required), queued or refused. */
export function passCard(flow: GrantFlow, result: Granted, title: string | null): LayoutMessage {
  if (result === "refused") return privateCard(null, [TEXT.roleRefused]);
  if (result === "queued") return privateCard(null, [TEXT.roleQueued]);
  const { sendTo, robloxRequired } = flow.settings;
  const offer = !!robloxApi(flow.core) && !robloxRequired;
  return privateCard(title ?? TEXT.passTitle, [sendTo && TEXT.sayHi(channelMention(sendTo)), offer && TEXT.robloxToo], [
    offer ? buttons({ type: "button", customId: "roblox:me", label: TEXT.linkRoblox, style: "primary" }) : null,
  ], COLORS.good);
}

/** "You're already verified", with their Roblox account (roblox's buttons) or Minecraft name (change it). */
export async function alreadyCard(flow: Flow): Promise<LayoutMessage> {
  const { ctx, core, guild, person } = flow;
  const lines = [TEXT.already];
  const rows: Array<Row | null> = [];
  const roblox = await robloxLine(core, guild, person.id, name => TEXT.alreadyRoblox(name));
  if (roblox) {
    const url = await linkUrl(ctx);
    lines.push(roblox);
    rows.push(buttons({ type: "button", customId: "roblox:me", label: TEXT.updateRoles, style: "secondary" }, url ? { type: "button", style: "link", url, label: TEXT.changeAccount } : null));
  }
  if (GAME === "minecraft") {
    const link = await getLink(ctx, guild, person.id);
    if (link) lines.push(TEXT.alreadyMinecraft(link.account_name));
    const plan: Plan = { steps: [], agree: false, question: null, staff: [], wait: null, signals: [], challenge: "emoji", gate: null, named: true, answerMisses: 0, relink: true };
    const id = await newAttempt(ctx, guild, person.id, "minecraft", plan);
    rows.push(buttons({ type: "button", customId: `verification:mc:name:${id}`, label: link ? TEXT.linkOther : TEXT.linkMinecraft, style: "secondary", modal: "verification-minecraft" }));
  }
  return privateCard(null, lines, rows, COLORS.good);
}

/**
 * A line in the log channel, as a small embed, so mentions in it ping nobody. `batch`: one of the lines raid mode
 * gathers into one a minute (raid.ts), left out while it is on.
 */
export async function log(core: VerificationCore, guild: string, settings: VerificationSettings, text: string, batch: boolean): Promise<void> {
  if (!settings.logChannel || (batch && (await core.raid.get(guild)))) return;
  await core.post({ guild, channel: settings.logChannel, purpose: "log" }, { embeds: [{ description: text, color: COLORS.muted }] });
}

/**
 * `verification:grant` (applications, at Accept, when the position gives the Verified role): let them in as a pass
 * would, recorded as `via: "application"`. True when they're in, or their roles are on their way.
 */
export async function grantFromApplication(data: { guild: string; user: string; by: string }, ctx: Ctx, core: VerificationCore): Promise<boolean> {
  const settings = await core.settings(data.guild);
  const member = await core.member(data.guild, data.user);
  if (!settings.verifiedRole || !member) return false;
  const result = await grant({ ctx, core, guild: data.guild, settings, person: { id: data.user, name: member.name }, now: Date.now() }, "application", { by: data.by, newHere: true });
  return result === "ok" || result === "queued";
}
