// Members' own Twitch channels (with Members link their own, off by default): from the panel a member links one
// channel, proved theirs by a code in their Twitch bio, and their go-lives post in the members' channel, pinging
// nobody, after a few checks (still a member, the role, 18+, and a cheap AI look at the title and channel name). A
// channel staff remove stays blocked for that member and that channel. Codes live in ctx.shared.kv for 30 minutes.
import type { Ctx, InteractionEvent, Questions } from "camel-bots";
import { errorText, isBusy, isDayBudget, privately } from "../core/index.ts";
import { CODE_MS, CODES_PER_HOUR, COOLDOWN, LIMITS, TITLE_CHECK, TWITCH } from "./config.ts";
import type { StreamsCore, StreamsSettings } from "./settings.ts";
import { CAMEL_FULL_OTHERS } from "./setup.ts";
import { counts, deleteRow, getRow, memberRow, newRow, OVER_SHARE, overShare, saveRow, spendLookup, type Channel } from "./store.ts";
import { stopHearing, twitchTrouble, type LiveStream } from "./deliver.ts";
import { namesOf, readRoles } from "./pings.ts";
import { twitchLogin } from "./links.ts";
import { memberCard, proofCard, roleText, where } from "./views.ts";

const UNSAFE = "This live stream's title or channel name is sexual, hateful, harassing, or promotes self-harm or violence.";
/** Older platforms' words for the day's AI being gone: the current one carries `error.limit` "day" instead. */
const DAY_BUDGET = /today's AI budget|own daily limit[^.]*is used up/i;

/**
 * Whether a member's go-live posts: null (it does), "untitled" (it does, without its title: the AI didn't answer),
 * why it's held back (saved on the row, shown on their card), "off" (members' channels are off) or "gone" (they left
 * the server: their row is deleted).
 */
export async function holdBack(ctx: Ctx, core: StreamsCore, row: Channel, stream: LiveStream, settings: StreamsSettings): Promise<"off" | "gone" | "untitled" | NonNullable<Channel["skipped"]> | null> {
  if (!TWITCH || !settings.memberAdds) return "off";
  const member = await core.member(row.guild_id, row.member_id ?? "");
  if (!member) {
    await deleteRow(ctx, row.guild_id, "twitch", row.key);
    await stopHearing(ctx, row.key);
    return "gone";
  }
  if (settings.memberRole && !member.roles.includes(settings.memberRole)) return "role";
  // Unknown (Twitch's read failed) is held too while 18+ streams are off: it fails closed.
  if (stream.mature !== false && !settings.memberMature) return stream.mature ? "mature" : "unchecked";
  return TITLE_CHECK ? aiCheck(ctx, core, row, stream, settings.memberTopic.trim()) : null;
}

/** One ctx.decide call (about $0.00001): a hostile title or name, and (with a topic) whether it fits. Lenient on topic. */
async function aiCheck(ctx: Ctx, core: StreamsCore, row: Channel, stream: LiveStream, topic: string): Promise<"unsafe" | "topic" | "untitled" | null> {
  const state = { name: row.name, title: stream.title ?? "", game: stream.game ?? "", tags: stream.tags };
  const questions: Questions = { unsafe: { type: "noul", instructions: UNSAFE } };
  if (topic) questions.fits = { type: "noul", instructions: `This stream is about what the server wants: ${topic}.` };
  try {
    const { answers } = await ctx.decide({ state, questions });
    const yes = (id: string) => { const answer = answers[id]; return answer?.type === "noul" ? answer.noul : null; };
    const unsafe = yes("unsafe") ?? 0, fits = yes("fits") ?? 1;
    if (unsafe > 0.8 || fits < 0.4) core.log(`held back ${row.key}'s stream: unsafe ${unsafe.toFixed(2)}, fits ${fits.toFixed(2)}`);
    return unsafe > 0.8 ? "unsafe" : fits < 0.4 ? "topic" : null;
  } catch (error) {
    // Out of budget, busy, or no answer: the alert still posts, without the title. Alerts never stop for the AI.
    const why = isDayBudget(error, DAY_BUDGET) ? "today's AI budget is used up" : isBusy(error) ? "the decision service is busy" : "it didn't answer";
    core.log(`the AI check of ${row.key} didn't run (${why}), so its title is left out: ${errorText(error)}`);
    return "untitled";
  }
}

/** Where members' alerts go, in words. */
const destination = (settings: StreamsSettings) => where(settings.memberChannel ?? settings.channel, "the alerts channel");

const BLOCKED = "Staff removed your channel from this server's alerts. Ask them if you'd like it back.";

/** Why this member can't link a channel here (off, or not their role), or null; and their row (linked, or blocked). */
async function gate(ctx: Ctx, core: StreamsCore, guild: string, user: string, settings: StreamsSettings): Promise<{ refusal: string | null; mine: Channel | null }> {
  const mine = await memberRow(ctx, guild, user);
  if (!TWITCH || !settings.memberAdds) return { refusal: "Members can't link their own channels here. Ask the staff.", mine };
  const role = settings.memberRole;
  if (role && !(await core.member(guild, user))?.roles.includes(role)) {
    return { refusal: `Only members with ${roleText(role, namesOf(await readRoles(ctx, guild)).get(role))} can link a channel here.`, mine };
  }
  return { refusal: null, mine };
}

type Proof = { login: string; code: string; at: number };
const proofKey = (guild: string, user: string) => `streams:proof:${guild}:${user}`;

async function openProof(ctx: Ctx, guild: string, user: string): Promise<Proof | null> {
  const proof = await ctx.shared.kv.get<Proof>(proofKey(guild, user));
  return proof && Date.now() - proof.at <= CODE_MS ? proof : null;
}

/** The panel's Link my channel (`streams:link`): their private card. */
export async function linkCard(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<void> {
  const settings = await core.settings(guild);
  const { refusal, mine } = await gate(ctx, core, guild, event.user.id, settings);
  if (refusal || mine?.state === "blocked") return void await ctx.reply(privately(refusal ?? BLOCKED));
  const proof = await openProof(ctx, guild, event.user.id);
  await ctx.reply(proof ? proofCard(proof.code) : memberCard(mine?.state === "on" ? mine : null, destination(settings), settings.memberTopic));
}

/** Why someone can't link a channel that has a row here already, or null when it is theirs. */
function takenText(row: Channel, user: string): string | null {
  if (row.state === "blocked") return "Staff removed that channel from this server's alerts. Ask them if you'd like it back.";
  if (row.source !== "member") return "That channel is already on the server's list.";
  return row.member_id === user ? null : "That channel is already linked to another member here. If it's yours, ask the staff.";
}

/** The link form (`streams-link`): a code for their bio. Nothing is read from Twitch yet (Check says why). */
export async function linkForm(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<void> {
  const user = event.user.id;
  const say = (text: string) => ctx.reply(privately(text));
  const login = twitchLogin(event.fields?.link ?? "");
  if (!login) return void await say("That doesn't look like a Twitch channel. Type it like twitch.tv/yourname.");
  const settings = await core.settings(guild);
  const { refusal, mine } = await gate(ctx, core, guild, user, settings);
  if (refusal) return void await say(refusal);
  const taken = await getRow(ctx, guild, "twitch", login);
  if (taken) {
    const text = takenText(taken, user);
    return void await (text ? say(text) : ctx.reply(memberCard(taken, destination(settings), settings.memberTopic)));
  }
  if (mine?.state === "blocked") return void await say(BLOCKED);
  if (mine?.state !== "on" && (await counts(ctx, guild)).members >= LIMITS.members) return void await say("The server's list of members' channels is full. Ask the staff.");
  // A new channel counts against others' half, a change of theirs too (their old one may still be another server's).
  if ((mine?.state !== "on" || mine.key !== login) && await overShare(ctx, guild, "twitch", login)) return void await say(OVER_SHARE);
  // 20 codes a server an hour: a raid can't flood Check's Twitch reads.
  const hour = Math.floor(Date.now() / 3_600_000);
  const started = (await ctx.shared.kv.get<{ hour: number; count: number }>(`streams:proofs:${guild}`)) ?? { hour, count: 0 };
  const count = started.hour === hour ? started.count : 0;
  if (count >= CODES_PER_HOUR) return void await say("Lots of people are linking channels right now. Try again in a few minutes.");
  await ctx.shared.kv.set(`streams:proofs:${guild}`, { hour, count: count + 1 });
  const code = `cb-${Array.from({ length: 5 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 32)]).join("")}`;
  await ctx.shared.kv.set(proofKey(guild, user), { login, code, at: Date.now() });
  await ctx.reply(proofCard(code));
}

/** Check (`streams:proof`): the code in their Twitch bio links the channel to them. */
export async function checkProof(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<void> {
  const user = event.user.id;
  const say = (text: string) => ctx.reply(privately(text));
  if (await core.cooldown(guild, user, "check", COOLDOWN.check)) return void await say("Give it a minute, then try again.");
  const proof = await openProof(ctx, guild, user);
  if (!proof) return void await say("That code ran out. Press Link my channel to start again.");
  const settings = await core.settings(guild);
  const { refusal, mine } = await gate(ctx, core, guild, user, settings);
  if (refusal || mine?.state === "blocked") return void await say(refusal ?? BLOCKED);
  // In a server the owner doesn't run, the Twitch read counts in others' shared lookups (store.ts spendLookup).
  if (ctx.othersServer === true && await spendLookup(ctx, guild)) return void await say("Lots of channels are being added right now. Try again in a minute.");
  let channel;
  try { channel = await ctx.twitch.channel(proof.login); } catch (error) { return void await say(twitchTrouble(error, false)); }
  if (!channel) return void await say(`Twitch has no channel called **${proof.login}**. Press Link my channel to try another name.`);
  if (!channel.description.toLowerCase().includes(proof.code.toLowerCase())) {
    return void await say(`I don't see **${proof.code}** in your bio yet. Twitch can take up to 10 minutes to show me a change, so try again in a few minutes.`);
  }
  // Taken while they were editing their bio?
  const taken = await getRow(ctx, guild, "twitch", proof.login);
  const conflict = taken && takenText(taken, user);
  if (conflict) return void await say(conflict);
  // The share may have filled while they were editing their bio.
  if ((mine?.state !== "on" || mine.key !== proof.login) && await overShare(ctx, guild, "twitch", proof.login)) return void await say(OVER_SHARE);
  try {
    await ctx.twitch.follow(proof.login);
  } catch (error) {
    if (/Twitch channels at most/.test(errorText(error))) {
      return void await say(ctx.othersServer === true ? CAMEL_FULL_OTHERS : "This bot can't follow more Twitch channels right now. Ask the server's staff to remove one.");
    }
    return void await say(twitchTrouble(error, false));
  }
  // One channel each: a new one replaces their old one.
  if (mine?.state === "on" && mine.key !== proof.login) {
    await deleteRow(ctx, guild, "twitch", mine.key);
    await stopHearing(ctx, mine.key);
  }
  await saveRow(ctx, newRow(guild, "twitch", proof.login, {
    source: "member", member_id: user, added_by: user, ext_id: channel.id, name: channel.name, url: channel.url, avatar: channel.avatar || null,
  }));
  await ctx.shared.kv.delete(proofKey(guild, user));
  await say(`Done. I'll post in ${destination(settings)} when **${proof.login}** goes live. You can take the code out of your bio now.`);
}

export async function cancelProof(event: InteractionEvent, ctx: Ctx, guild: string): Promise<void> {
  await ctx.shared.kv.delete(proofKey(guild, event.user.id));
  await ctx.reply(privately("Okay. Nothing changed."));
}

/** Remove it (`streams:unlink`): only ever the member's own row. */
export async function unlink(event: InteractionEvent, ctx: Ctx, guild: string): Promise<void> {
  const mine = await memberRow(ctx, guild, event.user.id);
  if (mine?.state === "on") {
    await deleteRow(ctx, guild, "twitch", mine.key);
    await stopHearing(ctx, mine.key);
  }
  await ctx.reply(privately("Removed. I won't post your streams any more."));
}
