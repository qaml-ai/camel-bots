// What the bot does to channels itself, only with CHANNELS in config.ts (servers are then asked for Manage Channels):
// make #verify, give a channel #verify's permissions, keep picked channels open to everyone, hide picked channels from
// people who haven't verified, and undo all of it. Every overwrite it changes is kept as it was first
// (verification_locks), and setPermissions replaces a target's overwrite, so each change keeps the other allows and
// denies that were there. Changes go through the queue (lane moderation), under camel's 30 channel changes a minute.
import type { ChannelInfo, ChannelPermission, ChannelPermissions, Ctx, InteractionEvent, LayoutComponent, LayoutMessage } from "camel-bots";
import { channelMention, errorText, isBusy, joinList, type Job } from "../core/index.ts";
import { TEXT } from "./config.ts";
import type { VerificationCore, VerificationSettings } from "./settings.ts";
import { dropLock, getServer, keepLock, listLocks, saveServer } from "./store.ts";
import { buttons, privateCard } from "./views.ts";

type InContainer = Exclude<LayoutComponent, { type: "container" }>;
type Change = { allow?: readonly ChannelPermission[]; deny?: readonly ChannelPermission[] };

/** #verify for @everyone: see it, read it, write in threads (a help ticket there), but not post, react or make threads. */
const VERIFY_EVERYONE: Change = { allow: ["view", "history", "threads"], deny: ["send", "react", "createThreads"] };

/** An overwrite with `change` on top, keeping every other allow and deny it had. */
function merged(before: ChannelPermissions | undefined, change: Change): ChannelPermissions {
  const allow = new Set(before?.allow ?? []), deny = new Set(before?.deny ?? []);
  for (const permission of change.allow ?? []) { allow.add(permission); deny.delete(permission); }
  for (const permission of change.deny ?? []) { deny.add(permission); allow.delete(permission); }
  return { allow: [...allow], deny: [...deny] };
}

/** A role's overwrite in a channel, as it is (allow and deny), or undefined when it has none. */
function overwriteOf(channel: ChannelInfo | undefined, role: string): ChannelPermissions | undefined {
  const found = channel?.overwrites.find(entry => "role" in entry && entry.role === role);
  return found ? { allow: found.allow, deny: found.deny } : undefined;
}

/** Make #verify at the top of the server, with its permissions. Its id, or null when Discord refused (no Manage Channels). */
export async function makeVerify(ctx: Ctx, core: VerificationCore, guild: string, settings: VerificationSettings): Promise<string | null> {
  try {
    const { id } = await ctx.discord.createChannel({ guild, name: "verify", topic: TEXT.verifyTopic, private: false });
    await saveServer(ctx, guild, { verify_channel: id, made_channel: 1 });
    await ctx.discord.editChannel(id, { position: 0 }).catch(error => core.log("#verify stays where Discord put it:", errorText(error)));
    return (await verifyChannelRights(ctx, core, guild, id, settings)) ? id : null;
  } catch (error) {
    if (isBusy(error)) throw error;
    core.log("couldn't make #verify:", errorText(error));
    return null;
  }
}

/**
 * #verify's permissions on `channel`: @everyone's (above), staff roles may see it (to help, and see help tickets), and
 * with "Hide the verify channel after" the Verified role may not. What was there before is kept, for Undo.
 */
export async function verifyChannelRights(ctx: Ctx, core: VerificationCore, guild: string, channel: string, settings: VerificationSettings): Promise<boolean> {
  try {
    const info = await ctx.discord.getChannel(channel);
    const targets: Array<[string, Change]> = [[guild, VERIFY_EVERYONE], ...(await core.staffRoles(guild)).map((role): [string, Change] => [role, { allow: ["view"] }])];
    if (settings.verifiedRole && settings.hideVerify) targets.push([settings.verifiedRole, { deny: ["view"] }]);
    for (const [role, change] of targets) {
      const before = overwriteOf(info, role);
      await keepLock(ctx, guild, channel, role, before ?? null);
      await ctx.discord.setPermissions(channel, { role }, merged(before, change), { reason: TEXT.auditSetup });
    }
    await saveServer(ctx, guild, { verify_channel: channel });
    return true;
  } catch (error) {
    if (isBusy(error)) throw error;
    core.log("couldn't set the verify channel's permissions:", errorText(error));
    return false;
  }
}

/** After staff roles or "Hide the verify channel after" change in /settings: #verify follows. */
export async function verifyChannelChanged(ctx: Ctx, core: VerificationCore, guild: string): Promise<void> {
  const server = await getServer(ctx, guild);
  if (!server?.verify_channel || !server.panel_message) return;
  await verifyChannelRights(ctx, core, guild, server.verify_channel, await core.settings(guild));
}

const setupId = (step: string, caller: string) => `verification:setup:${step}:${caller}`;

/** Step 2's card, with CHANNELS: the one step left, Keep these open, and Hide picked channels instead. */
export function channelsCard(verify: string, caller: string): InContainer[] {
  return [
    { type: "text", content: `${TEXT.channelsReady(verify)}\n-# ${TEXT.onboarding}` },
    { type: "row", components: [{ type: "channelSelect", customId: setupId("open", caller), placeholder: TEXT.keepOpen, max: 25, channelTypes: ["text", "announcement", "voice", "forum"] }] },
    buttons({ type: "button", customId: setupId("hide", caller), label: TEXT.hideInstead, style: "secondary" }, { type: "button", customId: setupId("undo", caller), label: TEXT.undo, style: "secondary" })!,
  ];
}

/** Step 2's CHANNELS buttons and pickers: what to say on step 2's card, or a card of its own. */
export async function channelsClick(event: InteractionEvent, ctx: Ctx, core: VerificationCore, guild: string, step: string, caller: string): Promise<{ notes: string[]; card?: LayoutMessage }> {
  const picked = event.values ?? [];
  if (step === "open") {
    const channels = await ctx.discord.listChannels(guild);
    const jobs = [];
    for (const id of picked) {
      const before = overwriteOf(channels.find(channel => channel.id === id), guild);
      await keepLock(ctx, guild, id, guild, before ?? null);
      jobs.push({ channel: id, role: guild, permissions: merged(before, { allow: ["view"] }) });
    }
    await core.queue.add(guild, "perm", jobs, "moderation");
    return { notes: [TEXT.opening(jobs.length)] };
  }
  if (step === "hide") {
    return { notes: [], card: privateCard(TEXT.hidePickTitle, [TEXT.hidePickText], [{
      type: "row", components: [{ type: "channelSelect", customId: setupId("pickhide", caller), max: 25, channelTypes: ["text", "category", "announcement", "voice", "forum"] }],
    }]) };
  }
  if (step === "pickhide") return { notes: [], card: await hidePreview(ctx, guild, picked, caller) };
  if (step === "hideyes") return { notes: [], card: await hideThem(ctx, core, guild, caller) };
  if (step === "undo") return { notes: [await undoAll(ctx, core, guild)] };
  return { notes: [] };
}

/** What Hide them would do: the channels it hides, and those private already (left as they are). #verify is never one. */
async function hidePreview(ctx: Ctx, guild: string, picked: readonly string[], caller: string): Promise<LayoutMessage> {
  const verify = (await getServer(ctx, guild))?.verify_channel;
  const channels = (await ctx.discord.listChannels(guild)).filter(channel => picked.includes(channel.id) && channel.id !== verify);
  const isPrivate = (channel: ChannelInfo) => overwriteOf(channel, guild)?.deny?.includes("view") === true;
  const hide = channels.filter(channel => !isPrivate(channel));
  const left = channels.filter(isPrivate);
  await saveServer(ctx, guild, { plan: JSON.stringify(hide.map(channel => channel.id)) });
  const named = (list: ChannelInfo[]) => {
    const plain = list.filter(channel => channel.type !== "category").map(channel => channelMention(channel.id));
    const categories = list.filter(channel => channel.type === "category").map(channel => `the ${channel.name} category`);
    const shown = plain.length > 8 ? [...plain.slice(0, 8), "…"] : plain;
    return `${shown.join(", ")}${categories.length ? ` (and ${joinList(categories)})` : ""}`;
  };
  return privateCard(TEXT.hidePreviewTitle, [
    TEXT.hidePreview(hide.length, named(hide)), left.length ? TEXT.hidePrivate(named(left)) : null, TEXT.hideCategories,
  ], [buttons(
    { type: "button", customId: setupId("hideyes", caller), label: TEXT.hideThem, style: "danger" },
    { type: "button", customId: setupId("back", caller), label: TEXT.cancel, style: "secondary" },
  )]);
}

/** Hide them: @everyone may not see each, the Verified role may; two changes a channel, through the queue. */
async function hideThem(ctx: Ctx, core: VerificationCore, guild: string, caller: string): Promise<LayoutMessage> {
  const server = await getServer(ctx, guild);
  const settings = await core.settings(guild);
  const ids = (server?.plan ? (JSON.parse(server.plan) as string[]) : []).filter(id => id !== server?.verify_channel);
  const channels = (await ctx.discord.listChannels(guild)).filter(channel => ids.includes(channel.id));
  const jobs = [];
  for (const channel of channels) {
    const targets: Array<[string, Change]> = [[guild, { deny: ["view"] }], ...(settings.verifiedRole ? [[settings.verifiedRole, { allow: ["view"] }] as [string, Change]] : [])];
    for (const [role, change] of targets) {
      const before = overwriteOf(channel, role);
      await keepLock(ctx, guild, channel.id, role, before ?? null);
      jobs.push({ channel: channel.id, role, permissions: merged(before, change) });
    }
  }
  await core.queue.add(guild, "perm", jobs, "moderation");
  await saveServer(ctx, guild, { hidden: 1, plan: null });
  return privateCard(null, [TEXT.hiding(channels.length)], [buttons({ type: "button", customId: setupId("undo", caller), label: TEXT.undo, style: "secondary" })]);
}

/** Undo: every overwrite the bot changed goes back as it was (a channel deleted since is skipped), except that #verify
 * stays viewable by @everyone: new people need it to press Verify. */
async function undoAll(ctx: Ctx, core: VerificationCore, guild: string): Promise<string> {
  const locks = await listLocks(ctx, guild);
  if (!locks.length) return TEXT.nothingToUndo;
  const verify = (await getServer(ctx, guild))?.verify_channel;
  const jobs = locks.map(lock => {
    let permissions = lock.before ? JSON.parse(lock.before) as ChannelPermissions : null;
    // Restoring the overwrite #verify had before setup would take the view allow from @everyone and leave new people
    // unable to see the panel: put the allow back on top of what Undo restores.
    if (verify && lock.channel_id === verify && lock.target === guild) permissions = merged(permissions ?? undefined, { allow: ["view"] });
    return { channel: lock.channel_id, role: lock.target, permissions, unlock: true };
  });
  await core.queue.add(guild, "perm", jobs, "moderation");
  await saveServer(ctx, guild, { hidden: 0 });
  return TEXT.undoing(locks.length);
}

/** A queued channel change. Busy throws (the queue waits); a deleted channel is skipped. A refused change keeps its lock,
 * so Undo can try that change again (dropping it would lose the only copy of what was there before). */
export async function permJob(job: Job, ctx: Ctx, core: VerificationCore): Promise<void> {
  const data = job.data as { channel: string; role: string; permissions: ChannelPermissions | null; unlock?: boolean };
  try {
    await ctx.discord.setPermissions(data.channel, { role: data.role }, data.permissions, { reason: TEXT.auditSetup });
  } catch (error) {
    if (isBusy(error)) throw error;
    core.log(`channel ${data.channel} not changed:`, errorText(error));
    // The channel is gone: there is nothing left to restore, so the lock can go with it.
    if (data.unlock && /unknown channel|10003|\b404\b/i.test(errorText(error))) await dropLock(ctx, job.guild, data.channel, data.role);
    return;
  }
  if (data.unlock) await dropLock(ctx, job.guild, data.channel, data.role);
}
