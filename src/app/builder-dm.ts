/**
 * camel-builder in Discord DMs: a person builds their bots by talking to the shared camel app, with the same agent, and
 * so the same conversation, as the web chat (src/api/builder.ts).
 *
 * - A DM for camel-builder (src/discord/messages.ts `dmRoute`: they talk to it, or reply to its message) is sent to the
 *   person's agent as them, within the same limits as the web (Builder.admit). Its files go along by URL (camelRun
 *   fetches them, and transcribes a voice message). A plain reply while camel-builder waits on its question answers the
 *   question instead.
 * - camel-builder shares the DM with every bot, and gets only what is sent to it: a `<dm>` block before the person's
 *   words says how this one came, who they talk to or just switched back from, and which bot wrote them last, each
 *   once, and whose (dmBlock, dmContext), when a bot is in the picture or it didn't come as typed or a reply.
 * - Someone who hasn't agreed to the Terms of Service and Privacy Policy as they are now (src/api/terms.ts) gets a card
 *   first, with their links and I agree (`cb:t:<version>`), for a DM or /camel create; nothing goes to camelRun
 *   before. What they send meanwhile waits in Postgres (builder_dm_waiting: 20 DMs, 23 hours at most), and goes to
 *   camel-builder as one message once they click, from whichever node takes the click (/camel create without an idea:
 *   its greeting). Cards they had before (approvals, questions, Publish) work as ever.
 * - Each turn started here is a row (builder_dm_turns), leased to the node that follows it, as bots' agent turns are
 *   (turns.ts): its answer streams into the DM (stream.ts), with what it is doing as a status line under it.
 * - A turn that asks the person something (publish, roll back or delete a bot; ask_user; a token's page) ends there
 *   (camelRun's runs can't wait on people): each input is posted as a card, with buttons or selects, and the row waits.
 *   A click answers it as that person, through camelRun, which checks they may, and the approved tools check it is
 *   their own approval. Once the last input is answered, the run that resumes the turn streams in turn; one closed
 *   by a new message (or expired) ends it. Answers given in the web chat update the cards here too.
 * - After a bot is published, its card offers to add it to a server, and one that chats in DMs gets **Try it here**
 *   (`cb:try:<bot>`: they talk to it in this DM); after a save that leaves a bot's code ahead of what's live, a card
 *   offers to publish it (its button, `cb:p:<bot>`, is the owner's approval).
 *
 * - A turn that hands bots to their workers (work_on_bot) follows each on: a status line per worker ("Working on
 *   @mochi in the background…", then how it ended), and camel-builder's answer to its notification streams in turn.
 *
 * Only turns started here (and their workers') stream here: the web chat shows them all.
 */
import { AppDmsStopped } from "../discord/dm-stops.ts";
import { dmDeliveryRefused, finalDmRefusal } from "../discord/rest.ts";
import { REFERRAL_COPY } from "../shared/referral-copy.ts";
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { endUserCredit, type AgentInput } from "@camelai/run";
import type { Snowflake } from "../types.ts";
import { BUILDER, ButtonStyle, ComponentType, DiscordApiError, MAX_IMAGE_BYTES, MADE_WITH_LINE, PROFILE_LIMITS, checkFiles, checkYourDms, containsToken, dmReplyTo, dmsClosed, escapeMarkdown, imageType, isDmsClosed, MessageFlags, openDm, ResponseType, snowflakeTime, type BotDirectory, type BuilderVia, type DiscordRest, type DmChat, type RawAttachment, type RawInteraction, type RawMessage, type RawUser, type BotProfileView, type ServerStatus } from "../discord/index.ts";
import { MAX_MESSAGE, TURN_LIMIT_REPLY, builderDayUsed, choiceForm, dailyBuilderLimit, helloForm, isAccountBanned, led, type Builder } from "../api/builder.ts";
import { ACCOUNT_BANNED, accountBanned } from "./bans.ts";
import { MADE_WITH_OFF_CREDITS, MADE_WITH_OFF_DAYS, ownerBuyRow, premiumRefused, withStoreLink, type PaidCredits } from "./credit-skus.ts";
import { unboundSecret } from "../shared/secret-hosts.ts";
import { botPagePath, chatSiteLink } from "../shared/bot-page-places.ts";
import { templatePageList, typedApproval } from "../shared/card-answers.ts";
import { maskSecrets, secretsHiddenNotice } from "../shared/secrets.ts";
import { attachedBlock } from "../shared/attached.ts";
import { ownWords, releaseTeamMessages, teamMessageDm } from "../api/team-messages.ts";
import type { Bots } from "../api/bots.ts";
import { changesVia } from "../api/bot-changes.ts";
import { CamelRunError, type CamelRun, type RequestRecord } from "./camelrun.ts";
import { TurnStream, type StreamState } from "./stream.ts";
import { TurnText, toolStatus } from "./turns.ts";
import { NO_ANSWER_MESSAGE, REFUSAL_MESSAGE, providerRefusal } from "./refusal.ts";
import { creditRefused, creditStopped, refusedAtStart } from "./credits.ts";
import { shownReply } from "./reply-text.ts";
import { busyAgentLimit, clip, opsEvent } from "../ops/events.ts";
import { transaction } from "../db.ts";
import { agreeToTerms, termsAgreed, termsChanged } from "../api/terms.ts";
import { recordCreateRun } from "../discord/bio-test.ts";
import { PRIVACY_URL, TERMS_CHANGES, TERMS_URL, TERMS_VERSION } from "../shared/legal.ts";
import { versionName } from "../shared/version-label.ts";
import { creditsPageUrl } from "./credit-ledger.ts";
import { workedBy } from "../api/sharing.ts";

export const BUILDER_DM_LIMITS = Object.freeze({
  /** How long a node holds a turn it follows before another may take it. */
  leaseMs: 60_000,
  /** Files a DM sends along at most (Discord allows 10), and the largest (camelRun fetches up to 64 MiB). */
  files: 10,
  fileBytes: 25 * 1024 * 1024,
  /**
   * How long a turn waits on its cards (camel-builder's questions expire after a day), and how long a running turn may
   * go untouched before it is ended unposted (its node died; no run lasts a day).
   */
  waitMs: 26 * 3600_000,
  /** How long an answered input's resuming run may take to appear before the turn is taken as closed. */
  resumeGraceMs: 30_000,
  /** How long camel-builder's run for a worker's notification may take to appear once the worker ended. */
  noticeGraceMs: 10 * 60_000,
  /** How often a queued worker turn looks at its worker while it hasn't started. */
  workerPollMs: 5_000,
  /** Questions a card shows (one select each, and a submit button: Discord allows 5 rows), and options per select. */
  questions: 4,
  options: 25,
  /**
   * Messages one answer takes at most: past them it is cut, pointing to the web chat (it is asked for 1,500 characters,
   * and wrote 25-item lists).
   */
  answerMessages: 3,
  /**
   * Messages a person sends close together are one turn (Discord splits a long paste into several; people send the
   * text, then its screenshots): each waits this long for the next, the first at most `gatherMaxMs`, and one this long
   * (near Discord's 2,000 characters, so likely cut) `longWaitMs`.
   */
  gatherMs: 2_000,
  longWaitMs: 4_000,
  gatherMaxMs: 10_000,
  longMessage: 1_800,
  /** A text file sent along (Discord makes a long paste message.txt) up to this size is read into the message. */
  textFileBytes: 64 * 1024,
  /** After this long without an answer, its status line says it's still working, and for how long. */
  progressMs: 45_000,
  /**
   * What waits for its person to agree to the Terms (builder_dm_waiting): DMs per person at most (past it, a reminder
   * only), how often the reminder is said at most, and how long they wait (Discord's file links expire after a day).
   */
  waitingMax: 20,
  remindMs: 60_000,
  waitingHours: 23,
  /** A bot the person switched back from, or that wrote them, this recently is in a DM's `<dm>` block (dmBlock). */
  dmContextMs: 3600_000,
});

/** What a DM holding a bot token gets back (it never reaches camel-builder). */
export const DM_TOKEN_REFUSED = (publicUrl: string) =>
  "That looks like a Discord bot token, so I didn't pass it on. It's in a Discord message now, so treat it as leaked: reset it " +
  `on your app's **Bot** page in the Developer Portal, delete your message, and paste the new token only on ${publicUrl} ` +
  "(the token card camel-builder shows, or your app's settings). Never send a token in a message.";

/** What camel-builder says first after /camel create without an idea. */
export const GREETING = "What do you want your bot to do? Describe it in a sentence or two, and I'll build it, try it, and put it in your server.";

/**
 * The card a DM for camel-builder (or /camel create) gets from someone who hasn't agreed to the Terms and Privacy
 * Policy as they are now (src/shared/legal.ts): their links, what happens once they agree, and I agree, whose custom id
 * carries the version it showed (`cb:t:<version>`). Links without previews (SUPPRESS_EMBEDS). `kind`: what waits, which
 * its second line says: their DM (`message`), /camel create's idea (`idea`), or nothing of theirs (`greet`, /camel
 * create without an idea: `cb:t:<version>:g`, its greeting follows the click). `changed`: they agreed to an earlier
 * version (src/api/terms.ts termsChanged), so a line under the links says what changed (TERMS_CHANGES).
 */
export function termsCard(kind: "message" | "idea" | "greet", changed = false): { content: string; flags: number; components: Component[] } {
  const next = { message: "camel-builder answers your message once you agree.", idea: "camel-builder starts on your idea once you agree.", greet: "Then tell camel-builder what your bot should do." }[kind];
  return {
    content: `Before we start, please read our [Terms of Service](<${TERMS_URL}>) and [Privacy Policy](<${PRIVACY_URL}>).\n${changed ? `-# ${TERMS_CHANGES}\n` : ""}-# ${next}`,
    flags: MessageFlags.SUPPRESS_EMBEDS,
    components: [row([button("I agree", ButtonStyle.success, { customId: `cb:t:${TERMS_VERSION}${kind === "greet" ? ":g" : ""}` })])],
  };
}
/** The card once its I agree was clicked (or they had agreed elsewhere): what they agreed to, without the button. */
export const TERMS_AGREED = `-# You agreed to our [Terms of Service](<${TERMS_URL}>) and [Privacy Policy](<${PRIVACY_URL}>).`;
/** A card whose Terms are no longer the current ones (a new card follows it). */
export const TERMS_CHANGED = "-# The Terms changed.";
/** A DM sent while the card waits: it waits too. Said once a minute at most. */
export const TERMS_FIRST = "-# Click **I agree** above first.";
/** I agree clicked, but what it waited for is gone (a day old, or never kept), or couldn't be passed on. */
export const SEND_AGAIN = "-# Please send your message again.";
/** /camel create's answer, in the DM itself, beside the card (above or below it, as Discord shows the answer). */
export const CREATE_CARD_ABOVE = "Check the card in this DM to get started.";
/** Where an account /camel create makes came from (users.signup_ref): the ops dashboard says "/camel create". */
export const CAMEL_CREATE_REF = "camel-create";

/**
 * The approved tools, as their cards ask. Their buttons are the web chat card's (web/src/lib/approval.ts): `yes` takes
 * the bot's name and the version the call asks for.
 */
interface PageCardArgs { pages?: unknown; username?: unknown; name?: unknown; leaveServers?: unknown }
type EditorSecrets = { secrets: { name: string; hosts: string[] | null }[]; href: string };
interface DmApproval {
  verb: string;
  yes: string | ((name: string, version?: number) => string);
  no: string;
  danger?: boolean;
  words?: (name: string, args: PageCardArgs, editorSecrets?: EditorSecrets) => { title: string; detail: string; yes?: string };
  outcome?: { busy: string; done: (name: string) => string; declined: string; failed: string };
}

export const APPROVALS: Record<string, DmApproval> = {
  publish_bot: { verb: "Publish", yes: (_, version) => version ? `Publish v${version}` : "Publish", no: "Not now" },
  rollback_bot: { verb: "Roll back", yes: "Roll back", no: "Not now" },
  delete_bot: { verb: "Delete", yes: name => `Delete ${name}`, no: "Keep it", danger: true },
  uninstall: { verb: "Remove", yes: "Remove it", no: "Keep it", danger: true },
  add_all_channels: { verb: "Add", yes: "Add to every channel", no: "Not now" },
  set_made_with: { verb: "Take “Made with camelAI” off", yes: "Take it off", no: "Not now" },
  enable_server_members: { verb: "Turn on Server Members for", yes: "Turn it on", no: "Not now" },
  remove_app: { verb: "Remove the Discord app", yes: "Remove it", no: "Keep it", danger: true },
  invite_editor: {
    outcome: { busy: "Creating link…", done: () => "You made an editor link", declined: "No link made", failed: "Didn't make the link" },
    verb: "Invite an editor to", yes: "Create link", no: "Not now",
    words: (name, args, editorSecrets) => {
      const username = String(args.username ?? "").trim().replace(/^@/, "").toLowerCase();
      const who = /^(?!.*\.\.)[a-z0-9_.]{2,32}$/.test(username) ? `@${escapeMarkdown(username)}` : "them";
      const lines = [`They can change anything in ${name}, including its code, and publish it.`];
      if (editorSecrets?.secrets.length) {
        lines.push(`They can't see ${name}'s secrets, like API keys, but code they add can use them.`);
        const unbound = editorSecrets.secrets.filter(unboundSecret).map(secret => "`" + secret.name + "`");
        const link = `[Secrets ↗](<${editorSecrets.href}>)`;
        if (unbound.length === 1) lines.push(`${unbound[0]} stops working once an editor joins. Set its hosts in ${link} first.`);
        else if (unbound.length) lines.push(`${new Intl.ListFormat("en").format(unbound)} stop working once an editor joins. Set their hosts in ${link} first.`);
      }
      lines.push(`Only add someone you know. The link works once, only for ${who}, for 7 days.`);
      return { title: `Let ${who} edit ${name}?`, detail: lines.join(" ") };
    },
  },
  remove_bot_secret: {
    verb: "Remove a secret from", yes: "Remove it", no: "Keep it", danger: true,
    words: (name, args) => {
      const key = typeof args.name === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(args.name) ? escapeMarkdown(args.name) : "this secret";
      return { title: `Remove ${key} from ${name}?`, detail: `What ${name} uses it for stops working now. This can't be undone. To use it again, add it again.` };
    },
  },
  turn_off_public_link: {
    verb: "Turn off the public link for", yes: "Turn off", no: "Keep it on", danger: true,
    words: (name, args) => {
      const title = `Turn off ${name}'s link?`;
      return args.leaveServers === true
        ? { title, detail: `The link stops working now, and ${name} is removed from every server that added it with the link.`, yes: "Turn off and remove" }
        : { title, detail: `The link stops working now. ${name} stays in servers that already added it.` };
    },
  },
  update_templates: {
    verb: "Update", yes: "Update it", no: "Not now",
    words: (name, args) => {
      const list = templatePageList(args.pages, "en");
      return { title: `Update ${name}'s ready-made parts?`,
        detail: `It gets the fixes its templates got since, and goes live in its servers. Your own changes stay. If its checks fail, ${name} stays as it is.` +
          (list ? ` It also adds these dashboard pages: ${list}.` : "") };
    },
    outcome: { busy: "Updating…", done: name => `You updated ${name}`, declined: "Not updated", failed: "Didn't update" },
  },
  undo_template_update: {
    verb: "Undo", yes: "Undo it", no: "Keep it",
    words: name => ({ title: `Undo ${name}'s last template update?`, detail: `${name} goes back to the code it had before, live in its servers as a new version.` }),
    outcome: { busy: "Undoing…", done: () => "You undid the update", declined: "Kept the update", failed: "Didn't undo it" },
  },
  // Its card's words are lookCard's.
  set_bot_profile: { verb: "Change the look of", yes: "Change it", no: "Not now" },
  set_app_pictures: { verb: "Change", yes: "Change it", no: "Not now" },
};
/** set_made_with's card, from its arguments: which way the line goes, and the charge the person approves (`credits`). */
export function madeWithCard(args: { shown?: unknown; credits?: unknown }, name?: string) {
  const on = args.shown === true;
  const whose = name ? `@${name}` : "this bot";
  return {
    title: on ? `**Put “Made with camelAI” back on ${whose}?**` : `**Take “Made with camelAI” off ${whose}?**`,
    detail: on ? `Its About me ends with “${MADE_WITH_LINE}” again. Credits already spent on it aren't refunded.`
      : args.credits === 0 ? "This is free. Your plan or time you already paid for covers it."
      : `This takes ${MADE_WITH_OFF_CREDITS} credits now, then ${MADE_WITH_OFF_CREDITS} every ${MADE_WITH_OFF_DAYS} days while you have them. If they run out, the line comes back.`,
    yes: on ? "Put it back" : "Take it off",
  };
}

/** The most a look's picture or banner can be (PROFILE_LIMITS.imageBytes, MAX_IMAGE_BYTES). */
const LOOK_BYTES = Math.max(PROFILE_LIMITS.imageBytes, MAX_IMAGE_BYTES);

/**
 * What a set_app_pictures call changes, in words: "picture", "banner" or "picture and banner", and whether it only
 * removes them (each "none").
 */
export function pictureWords(args: { avatar?: unknown; banner?: unknown }): { what: string; removes: boolean } {
  const given = [["picture", args.avatar], ["banner", args.banner]].filter(([, value]) => typeof value === "string") as Array<[string, string]>;
  return { what: given.map(([word]) => word).join(" and ") || "picture", removes: given.length > 0 && given.every(([, value]) => value === "none") };
}

/**
 * The names camelRun gives a message's files in the agent's workspace (uploads/<request>/<name>: its safeName, the
 * last part of the name without control characters or leading dots; a second one of a name gets -2, and so on).
 */
export function uploadNames(names: string[]): string[] {
  const taken = new Set<string>();
  return names.map((given, index) => {
    const base = (given.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/^\.+/, "") || `attachment-${index + 1}`;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = base.replace(/(\.[^.]*)?$/, extension => `-${n}${extension}`);
    taken.add(name);
    return name;
  });
}

/** Mark site links in Markdown and filter the bare addresses Discord also makes clickable. */
export function dmReply(text: string, publicUrl: string, publishCard = false): string {
  const reply = shownReply(text, { publishCard });
  if (!/https?:\/\//i.test(reply)) return reply;
  const origin = new URL(publicUrl).origin;
  const inline = /(`+)[\s\S]*?\1(?!`)|(?<![!\\])\[((?:\\.|[^\]\\\n])+)\]\((?:<(https?:\/\/[^\s<>]*)>|(https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))*))\)|https?:\/\/[^\s<>`]+/gi;
  return reply.replace(inline, (match, code, words, wrapped, address) => {
    if (code) return match;
    if (words) {
      const site = chatSiteLink(wrapped ?? address, origin);
      return site ? `[${words.endsWith(" ↗") ? words : words + " ↗"}](<${site.href}>)` : match;
    }
    // Sentence punctuation or a closing Markdown delimiter belongs to the surrounding text.
    const bare = match.replace(/[.,!?;:)\]]+$/, "");
    const site = chatSiteLink(bare, origin);
    return site ? site.href + match.slice(bare.length) : match;
  });
}

const toolName = (name: string) => name.replace(/^bot__/, "");
const shortPath = (path: unknown) => typeof path === "string" ? path.replace(/^\/bot\//, "").replace(/^\/workspace\//, "") : "";
const clipText = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;
/** A /camel create idea said back as it goes to camel-builder. */
const onIt = (idea: string) => `On it: “${clipText(idea, 300)}”`;

/** Items as a sentence lists them: "a", "a and b", "a, b and c"; past 4, the first 4 "and 3 more". */
const listed = (items: string[]) => {
  const shown = items.length > 4 ? [...items.slice(0, 4), `${items.length - 4} more`] : items;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0] ?? "";
};

/**
 * What publishing changes for the people using a bot, as the web chat's card says it (web/src/lib/release-cards.ts):
 * the version that's live, then what the next one does: the commands it adds and removes (as people type them:
 * `/mochi roll` on Camel's app, `/roll` on its own), else that it updates its code. Never live yet, what it takes for
 * people to use them: publishing, and adding it to a server unless it's in a channel already.
 */
export function publishSummary(bot: { name: string; app: unknown; releasedVersion: number | null; bindings: readonly unknown[] }, changes: { nextVersion: number; liveLabel?: string | null; files: unknown[]; commands: { added: string[]; removed: string[] } }): string {
  const command = (name: string) => bot.app ? `/${name.trim().toLowerCase()}` : `/${bot.name.toLowerCase()} ${name.trim().toLowerCase()}`;
  const [added, removed] = [changes.commands.added.map(command), changes.commands.removed.map(command)];
  if (bot.releasedVersion === null) {
    return `It isn't live yet.${added.length ? ` People will be able to use ${listed(added)} once you publish it${bot.bindings.length ? "" : " and add it to a server"}.` : ""}`;
  }
  const does = [...added.length ? [`adds ${listed(added)}`] : [], ...removed.length ? [`removes ${listed(removed)}`] : []];
  const what = does.length ? does.join(" and ") : changes.files.length ? "updates its code" : "";
  return `${versionName(bot.releasedVersion, changes.liveLabel, { capital: true })} is live right now.${what ? ` Version ${changes.nextVersion} ${what}.` : ""}`;
}

/**
 * What set_bot_profile's card needs to know about `bot`'s look, as the web card does (web/src/lib/approval.ts):
 * - `elsewhere`: where another Camel bot's look shows instead (each server shows the first bot added there with a
 *   look), said only where it applies (as web/src/lib/look-shown.ts): for a bot with a look already, the servers that
 *   keep showing the other one; for one without, those where another bot with a look counts as added first
 *   (`withLook`, server-profiles.ts's lookAhead).
 * - `shared`: whether it's in a server with another Camel bot, whose look may show there once its own is removed.
 * - `current`: its look now, so the card leaves out removing what it doesn't have (no banner, no "Banner: removed").
 */
export function lookContext(servers: Array<Pick<ServerStatus, "guildName" | "identity" | "others"> & { withLook?: ServerStatus["withLook"] }>, bot: string, current: LookNow | null): LookContext {
  const shared = servers.some(server => server.others.length + (server.identity ? 1 : 0) > 1);
  // With a look, the servers that show another one now; without, those that will once it has one (withLook).
  const elsewhere = servers.flatMap(server => {
    const other = current ? (server.identity && server.identity.id !== bot ? server.identity : null) : server.withLook ?? null;
    return other ? [{ guildName: server.guildName, name: other.name }] : [];
  });
  if (!elsewhere.length) return { shared, current };
  const names = listed([...new Set(elsewhere.map(server => server.guildName ?? "a server"))]);
  const shown = [...new Set(elsewhere.map(server => server.name))];
  return { elsewhere: `${names}, where ${shown.length === 1 ? `${shown[0]}'s look shows` : "other bots' looks show"}`, shared, current };
}
type LookNow = Pick<BotProfileView, "displayName" | "bio" | "avatarUrl" | "bannerUrl">;
/** Unknown (left out, as when its servers couldn't be read): the card says everything, and the "unless" too. */
type LookContext = { elsewhere?: string; shared?: boolean; current?: LookNow | null };

/**
 * set_bot_profile's card: a camel-app bot's look in its servers, what changes (a name or bio of "" goes, an image of
 * "none" too; an image is otherwise a file's path) and where it shows. Removing what it doesn't have isn't a change,
 * so it's left out. The person's own words shown as they are, on one line, without Discord formatting them. Its
 * buttons are the web card's (web/src/lib/approval.ts): Change it / Not now, or Remove it / Keep it, as every change
 * card of camel-builder's says them.
 */
export function lookCard(args: Record<string, unknown>, name: string | undefined, where: LookContext = {}): { title: string; lines: string[]; yes: string; no: string } {
  const whose = name ? `@${name}'s` : "this bot's";
  if (args.clear === true) {
    // One result: camelBot, unless a server has another Camel bot, whose look may show there instead.
    const shows = where.shared === false ? "Its servers show camelBot again." : "Its servers show camelBot again, unless another Camel bot there has a look.";
    return { title: `**Remove ${whose} look in Discord?**`, lines: [`-# ${shows}`], yes: "Remove it", no: "Keep it" };
  }
  const text = (value: unknown) => typeof value === "string" ? clipText(value.replace(/\s+/g, " ").trim(), 200).replace(/[\\*_~`|<>[\]#]/g, "\\$&") : undefined;
  // Something removed that it doesn't have: no line. Its look unknown: every line.
  const had = (field: keyof LookNow) => where.current === undefined || !!where.current?.[field];
  const displayName = text(args.displayName);
  const bio = text(args.bio);
  const image = (value: unknown, field: "avatarUrl" | "bannerUrl", gone: string) => typeof value !== "string" ? null : value === "none" ? (had(field) ? gone : null) : "a new one";
  const avatar = image(args.avatar, "avatarUrl", "removed, so camelBot's picture shows");
  const banner = image(args.banner, "bannerUrl", "removed");
  const changes = [
    ...(displayName === undefined || (!displayName && !had("displayName")) ? [] : [displayName ? `Name in Discord: “${displayName}”` : `Name in Discord: back to ${name ?? "its own"}`]),
    ...(bio === undefined || (!bio && !had("bio")) ? [] : [bio ? `About me: “${bio}”` : "About me: removed"]),
    ...(avatar ? [`Picture: ${avatar}`] : []),
    ...(banner ? [`Banner: ${banner}`] : []),
  ];
  const shows = where.elsewhere ? `It shows in its servers, except in ${where.elsewhere}.` : "It shows in its servers.";
  return { title: `**Change ${whose} look in Discord?**`, lines: [...(changes.length ? [`-# ${changes.join(" · ")}`] : []), `-# ${shows} DMs still show camelBot.`], yes: "Change it", no: "Not now" };
}

/**
 * A builder tool call as the stream's status line. `botName`: the bot it's about, when its arguments name it by id only
 * (an approved call's card knows its name).
 */
export function builderToolStatus(name: string, args: unknown, botName?: string): string {
  const given = (args ?? {}) as Record<string, unknown>;
  const bot = typeof given.bot === "string" && !/^b[0-9a-f]{16}$/.test(given.bot) ? ` ${given.bot.replace(/^@?/, "@")}` : botName ? ` @${botName}` : "";
  switch (toolName(name)) {
    case "search_voices": return "🎙️ looking for a voice";
    case "list_bots": return "📋 looking at your bots";
    case "open_bot": return `📂 opening${bot || " a bot"}`;
    case "create_bot": return `✨ creating${typeof given.name === "string" ? ` @${given.name}` : " a bot"}`;
    case "use_template": {
      const ids = Array.isArray(given.templates) ? given.templates.filter(id => typeof id === "string" && /^[a-z0-9-]{1,16}$/.test(id)).slice(0, 4) : [];
      return `🧩 adding ${ids.length ? ids.join(", ") : "templates"}`;
    }
    case "read_sdk_reference": return "📖 reading the bot SDK";
    case "read": case "ls": case "glob": case "grep": return "📄 reading the code";
    case "write": case "edit": return `✏️ editing ${shortPath(given.path) || "the code"}`;
    case "check": return "🔍 checking the code";
    case "save": return "💾 saving";
    case "preview": return "▶️ trying it out";
    case "preview_transcript": return "📋 reading the test channel";
    case "preview_data": return "🗃 looking at its test data";
    case "read_test_server": return "🗺 reading the test server";
    case "pick_test_server": return "🗺 asking which server it's for";
    case "logs": return `📜 reading${bot}'s logs`.replace("reading's", "reading its");
    case "versions": case "read_version_file": return "🗂 looking at versions";
    case "label_version": return "🏷 labelling a version";
    case "update_bot": case "switch_app": case "enable_message_content": case "enable_server_members": case "update_app_profile": return "⚙️ changing settings";
    case "set_made_with": return given.shown === true ? `🏷 putting “Made with camelAI” back${bot ? ` on${bot}` : ""}` : `🏷 taking “Made with camelAI” off${bot}`;
    case "set_bot_profile": return `🖼 ${given.clear === true ? "removing" : "changing"}${bot ? `${bot}'s` : " its"} look`;
    case "set_app_pictures": {
      const { what, removes } = pictureWords(given);
      return `🖼 ${removes ? "removing" : "changing"}${bot ? `${bot}'s` : " its"} ${what}`;
    }
    case "draw_picture": return "🎨 drawing an image";
    case "save_file": return "📥 saving a file";
    case "publish_bot": return "🚀 publishing";
    case "post_hello": return `👋 posting${bot ? `${bot}'s` : " its"} hello`;
    case "update_templates": case "undo_template_update": return APPROVALS[toolName(name)].outcome!.busy;
    case "rollback_bot": return "⏪ rolling back";
    case "delete_bot": return "🗑 deleting";
    case "remove_app": return "🗑 removing a Discord app";
    case "report_issue": return "📨 sending a report";
    case "work_on_bot": return `🧑‍🔧 handing${bot || " a bot"} to its worker`;
    default: return toolStatus(name, args);
  }
}

/**
 * A card's state, as builder_dm_turns.inputs keeps it, by input id. An approval's card keeps its tool and the bot it
 * names, for the status line once it's approved, and the bot's id (`target`), for a Publish card once it closes unanswered.
 */
interface CardRow { callId?: string; message: Snowflake; content: string; picks?: Record<string, string[]>; state?: string; answering?: string; tool?: string; bot?: string; target?: string }

/**
 * A tool call's status line in the DM, as it starts. A call that asks first (an approval: publishing, deleting, a
 * look…) says what it does only once its card was answered yes, so it never looks as if it acts before the person
 * said so; until then, none.
 */
export function callStatus(name: string, args: unknown, cards: Iterable<Pick<CardRow, "tool" | "bot" | "state">>): string {
  const tool = toolName(name);
  // post_hello asks first too (its card's Post it).
  if (!(tool in APPROVALS) && tool !== "post_hello") return builderToolStatus(name, args);
  const approved = [...cards].find(card => card.tool === tool && card.state === "answered");
  return approved ? builderToolStatus(name, args, approved.bot) : "";
}

/**
 * A bot's hello card (post_hello's form, src/api/builder.ts HELLO_FORM): the offer, then the words it would post,
 * quoted, with Post it, Copy it and Not now (`cb:f:<input>:<post|copy|no>`). A reply closes it and goes to camel-builder.
 */
export function helloCard(input: string, message: string): { content: string; components: Component[] } {
  const [intro = "", ...words] = message.split("\n\n");
  const quoted = words.join("\n\n").split("\n").map(line => `> ${line}`).join("\n");
  return {
    // Its first paragraph names the server: as words, never markdown (a server named "[Claim Nitro](…)" no link).
    content: clipText(`**${escapeMarkdown(clipText(intro, 400))}**\n${quoted}`, 2_000),
    components: [row([
      button("Post it", ButtonStyle.success, { customId: `cb:f:${input}:post` }),
      button("Copy it", ButtonStyle.secondary, { customId: `cb:f:${input}:copy` }),
      button("Not now", ButtonStyle.secondary, { customId: `cb:f:${input}:no` }),
    ])],
  };
}

/** A server choice: its name on each button, in rows of at most five. */
export function choicesCard(input: string, message: string, options: ReadonlyArray<{ value: string; title: string }>): { content: string; components: Component[] } {
  const [title = "", ...words] = message.split("\n\n");
  const buttons = options.map((option, index) => button(clipText(option.title, 80), ButtonStyle.secondary, { customId: `cb:o:${input}:${index}` }));
  buttons.push(button("Not now", ButtonStyle.secondary, { customId: `cb:o:${input}:no` }));
  const components: Component[] = [];
  for (let index = 0; index < buttons.length; index += 5) components.push(row(buttons.slice(index, index + 5)));
  return { content: `**${escapeMarkdown(clipText(title, 300))}**\n${words.join("\n\n")}`, components };
}

/**
 * What a DM's `<dm>` block says (dmBlock), each bot by its name and whether it is the person's own (names are unique only
 * among one person's bots): how it came (`via`); the bot they talk to, when it came just once (a reply, a pick); the bot
 * they switched back to camel-builder from (`left`); and the bot that wrote them last there (`wrote`). Those two only
 * when it happened in the last hour, and since camel-builder last wrote there or was last sent a message there. For
 * each, whether it reads what they send (it chats in DMs), and whether one of its DM messages has its Talk to button.
 */
export interface DmFacts {
  via: { via: "typed" | "reply" } | { via: "pick"; offered: DmNamed[]; switched: boolean } | { via: "fallback"; from: DmNamed | null }
    | { via: "cant_read"; bot: DmNamed | null; moved?: DmNamed | null };
  talking: DmNamed | null;
  left: DmBot & { ago: number } | null;
  wrote: DmBot & { ago: number } | null;
}
/** A bot as the `<dm>` block names it: its id (never shown), its name, and whether it is the person's own. */
export interface DmNamed { id: string; name: string; mine: boolean }
interface DmBot extends DmNamed { reads: boolean; button: boolean }

/** A bot's name as the `<dm>` block writes it: its characters only (names are `[a-z0-9_-]`), so nothing in it can shape the block. */
export const dmName = (name: string | null | undefined) => (name ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || null;

/** A bot in the `<dm>` block: "@aria (yours)", or "@aria (someone else's)", so camel-builder never takes one for the other. */
const named = (bot: DmNamed) => `@${bot.name} (${bot.mine ? "yours" : "someone else's"})`;

/** How long ago, in words. */
const agoText = (ms: number) => ms < 60_000 ? "just now" : `${Math.round(ms / 60_000)} min ago`;

/**
 * camel-builder's `<dm>` block for a DM, last of the blocks that lead it (Builder.lead's; hidden in the web chat,
 * web/src/lib/preview-news.ts): facts in short lines, and, when they typed it while a bot that reads them wrote last or
 * was just left, a line to point them to that bot's Talk to (or a reply) if it plainly continues that chat. Null when
 * there's nothing to say: typed or a reply, with no bot in the picture. Nothing from any message's text is in it.
 */
export function dmBlock(facts: DmFacts): string | null {
  const { via, talking } = facts;
  // Who they switched back from is what a pick or a move to camel-builder says already; a bot that can't read, what its
  // line says.
  const left = via.via === "pick" || via.via === "fallback" || (via.via === "cant_read" && via.moved) ? null : facts.left;
  const wrote = via.via === "cant_read" && facts.wrote?.id === via.bot?.id ? null : facts.wrote;
  if ((via.via === "typed" || via.via === "reply") && !talking && !left && !wrote) return null;
  const lines = viaLines(via);
  if (talking) lines.push(`They're talking to ${named(talking)}: what they type next goes to it. This came to you just once.`);
  if (left) lines.push(`They switched back to you from ${named(left)} ${agoText(left.ago)}.`);
  if (wrote) lines.push(`${named(wrote)} wrote them last, ${agoText(wrote.ago)} (you never see bots' messages). It ${wrote.reads ? "reads" : "can't read"} replies.`);
  // Typed to camel-builder: the bot that wrote last, else the one just left, when it reads what they send and has a
  // message to point to (its Talk to button; else, one that wrote, a reply to that message).
  const other = via.via === "typed" && !talking ? [wrote, left?.button ? left : null].find(bot => bot?.reads) : null;
  const hint = other ? `If this plainly continues their chat with ${named(other)}, say so in a sentence and point them to ${other.button ? `**Talk to ${other.name}** on its message` : "a reply to its message"}.` : null;
  return ["<dm>", ...lines.map(line => `- ${line}`), ...(hint ? [hint] : []), "</dm>"].join("\n");
}

/** How a DM came, as the `<dm>` block says it. */
function viaLines(via: DmFacts["via"]): string[] {
  switch (via.via) {
    case "typed": return ["They typed this while talking to you."];
    case "reply": return ["This is a reply to your message."];
    case "pick": return [`camelBot asked them "Who's this for?" and they picked you${via.offered.length ? ` over ${listed(via.offered.map(named))}` : ""}${via.switched ? ", so they talk to you now" : ""}.`];
    case "fallback": return [movedLine(via.from)];
    case "cant_read": return [
      `${via.bot ? named(via.bot) : "A bot"} just messaged them but can't read messages, so this came to you (camelBot told them).`,
      ...(via.moved !== undefined ? [movedLine(via.moved)] : []),
    ];
  }
}

/** The bot they talked to stopped chatting in DMs, so they were moved to camel-builder (not their switch). */
const movedLine = (from: DmNamed | null) => `${from ? named(from) : "The bot they talked to"} stopped chatting in DMs, so they were moved to you, and this came to you.`;

/** A DM that waited for the Terms, which kept only when it was written: as typed (/camel create's have none). */
const viaOf = (entry: Waiting): Waiting => entry.via || entry.kind ? entry : { ...entry, via: { via: "typed" } };

/** A long answer's status line: how long it has been working, and what it does now ("⏳ still working (2 min): ✏️ editing bot.ts"). */
export function progressLine(ms: number, status: string): string {
  const took = ms >= 60_000 ? `${Math.floor(ms / 60_000)} min` : `${Math.floor(ms / 1000)} s`;
  return `⏳ still working (${took})${status ? `: ${status}` : ""}`;
}

/**
 * A worker a DM turn handed a bot to (builder_dm_turns.worker): its agent and run, its bot, its status line. `manager`:
 * a shared bot's manager agent's brief (src/api/bot-managers.ts), whose answer camel-builder gets in its own run (the
 * turn's request, the brief's notice), not a notification.
 */
interface WorkerFollow { agent: string; request: string; bot: string; message: Snowflake | null; endedAt?: number; manager?: true }

interface TurnRow {
  id: string; owner: string; agent: string; channel: Snowflake; request: string; state: "running" | "waiting" | "queued" | "ended";
  stream: StreamState | null; inputs: Record<string, CardRow>; created_at: Date; worker?: WorkerFollow | null;
}

/**
 * A DM (or /camel create) as it waits for its person to agree to the Terms (builder_dm_waiting): its words, text files
 * read in, and its other files, as sending needs them. `kind`: `idea`, /camel create's (said back once it goes);
 * `greet`, /camel create without one; else a DM.
 */
/**
 * A DM for camel-builder; `replyTo`: the message it replies to, when it does (a hello DM card's, say); `via`: how it
 * came, and `at`, when they wrote it (epoch ms), for its `<dm>` block (a DM that waited for the Terms keeps only when;
 * /camel create has neither).
 */
interface Waiting { channel: Snowflake; text: string; attached: RawAttachment[]; kind?: "idea" | "greet"; replyTo?: Snowflake; via?: BuilderVia; at?: number }

export interface BuilderDmOptions {
  db: pg.Pool;
  node: string;
  builder: Builder;
  camelRun: CamelRun;
  /** The shared app's REST client and its application id. */
  rest: DiscordRest;
  applicationId: Snowflake;
  directory: BotDirectory;
  publicUrl: string;
  /**
   * Publishing from a DM card (cb:p:<bot>), and what it would release; without them, no Publish card. `profiles`: where
   * a bot's look shows, for set_bot_profile's card.
   */
  bots?: Pick<Bots, "owned" | "get" | "changes" | "release"> & Partial<Pick<Bots, "profiles" | "secrets">>;
  /**
   * People's DMs with the app (src/discord/dm-chat.ts): /camel create switches them to camel-builder with its box, and
   * Try it here to the bot just published. Without it, no Try it here card.
   */
  dmChat?: Pick<DmChat, "switchTo">;
  /** Where "Add to a server" goes for a bot just published; by default its page in the web app. */
  addUrl?: (bot: { id: string; name: string }) => string;
  /** A bot's hello (src/api/first-users.ts): a DM replying to its DM card goes to camel-builder with a note saying which. */
  firstUsers?: { cardNote(owner: string, message: Snowflake): Promise<string | null> };
  tickMs?: number;
  /** How long a DM waits for the person's next one before it goes (BUILDER_DM_LIMITS.gatherMs; 0: at once), at most. */
  gatherMs?: number;
  gatherMaxMs?: number;
  /** How text files sent along are read (Discord's attachment links). */
  fetch?: typeof fetch;
  /**
   * Paid credits (docs/paid-credits.md), there only when CREDIT_SKUS is set: a used-up camel-builder day says so in
   * the free AI's words, with Discord's buy buttons (buyRow). Absent, as before.
   */
  paidCredits?: PaidCredits;
  referrals?: boolean;
}

const NONE = { parse: [] as string[] };
type Component = Record<string, unknown>;
const row = (components: Component[]): Component => ({ type: ComponentType.ACTION_ROW, components });
const button = (label: string, style: number, target: { customId: string } | { url: string }): Component =>
  ({ type: ComponentType.BUTTON, label: clipText(label, 80), style, ...("url" in target ? { url: target.url } : { custom_id: target.customId }) });
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** camelRun has no such agent or run (deleted, or lost in a move). */
const runGone = (error: unknown) => error instanceof CamelRunError && error.status === 404;

/** What a question input's card asks: each question with its options, up to the card's limits. */
type Question = { question: string; header?: string; options: { label: string; description?: string }[]; multiSelect: boolean; allowOther: boolean };

/** How often a banned account's DMs are answered (BuilderDm.accountFor): a flood of DMs gets one answer. */
const BANNED_TOLD_MS = 10 * 60_000;
/** ops_state key throttling the hourly builder_dm_waiting prune across Worker invocations. */
export const BUILDER_DM_PRUNED_WAITING_AT_KEY = "builder_dm_pruned_waiting_at";
const WAITING_PRUNE_MS = 3_600_000;

async function claimWaitingPrune(db: pg.Pool, now: Date): Promise<{ claimed: boolean; updatedAt: number | null }> {
  const secs = Math.max(1, Math.floor(WAITING_PRUNE_MS / 1000));
  try {
    const { rows: [row] } = await db.query<{ claimed: boolean; updated_at: Date | string }>(
      `with claimed as (
         insert into ops_state (key, value, updated_at) values ($1, $2, $3::timestamptz)
         on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at
         where ops_state.updated_at <= $3::timestamptz - make_interval(secs => $4)
         returning updated_at
       )
       select true as claimed, updated_at from claimed
       union all
       select false as claimed, updated_at from ops_state where key = $1 and not exists (select 1 from claimed)`,
      [BUILDER_DM_PRUNED_WAITING_AT_KEY, now.toISOString(), now, secs],
    );
    if (!row) return { claimed: false, updatedAt: null };
    const updatedAt = row.updated_at instanceof Date ? row.updated_at.getTime() : Date.parse(String(row.updated_at));
    return { claimed: row.claimed === true, updatedAt: Number.isNaN(updatedAt) ? null : updatedAt };
  } catch (error) {
    if ((error as { code?: string })?.code === "42P01") return { claimed: true, updatedAt: now.getTime() };
    throw error;
  }
}

export class BuilderDm {
  private readonly options: BuilderDmOptions;
  private readonly following = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private loggedDmStopUntil = 0;
  /** When each banned account was last told so in its DMs (accountFor). */
  private readonly bannedTold = new Map<string, number>();
  /** DMs held for the person's next one (receive), by channel and author, and how the first came. */
  private readonly gathering = new Map<string, { messages: RawMessage[]; first: number; timer: ReturnType<typeof setTimeout> | undefined; via?: BuilderVia }>();
  private timer?: ReturnType<typeof setTimeout>;
  /** The tick under way, if any: stop and crash wait for it, so none of its lease writes lands after theirs. */
  private ticking: Promise<void> = Promise.resolve();
  private stopped = true;
  /** When builder_dm_waiting was last pruned (tick): hourly. */
  private prunedWaitingAt = 0;

  constructor(options: BuilderDmOptions) { this.options = options; }

  /** camel-builder's day used up: its words (`words`, or the free AI's), and with paid credits on Discord's buy buttons and the invite. */
  private async dayUsed(owner: string, words?: string): Promise<{ text: string; components?: Component[] }> {
    const { paidCredits, builder, referrals } = this.options;
    const text = words ?? builderDayUsed(paidCredits, builder.limits.dailyUsd);
    if (!paidCredits) return { text };
    // Where they see their credits and what used them (the web app's Credits page), under the referral line.
    const ledger = `Your credits and what used them: <${creditsPageUrl(this.options.publicUrl)}>`;
    return { text: `${text}${referrals ? `\n\n${REFERRAL_COPY.dayUsed}` : ""}\n\n${ledger}`, components: [await ownerBuyRow(this.options.db, owner, paidCredits.skus)] };
  }

  /** dayUsed for `person`, in words that say when their AI comes back (Builder.dayUsedFor: the day's, the month's or their plan's). */
  private async dayUsedFor(person: string): Promise<{ text: string; components?: Component[] }> {
    return this.dayUsed(person, await this.options.builder.dayUsedFor?.(person).catch(() => undefined));
  }

  /**
   * camel-builder's day used up, said in a DM: its words, under them Discord's buy buttons when there are any. Discord
   * refuses a message whose premium buttons it won't show (a 4xx: a SKU not yet published, say): then it goes once more
   * without them, with the store's link in the words, so the person is never left with nothing.
   */
  private async sayUsed(person: string, channel: Snowflake, used: { text: string; components?: Component[] }) {
    try {
      return await this.say(person, channel, used.text, used.components);
    } catch (error) {
      const { paidCredits } = this.options;
      if (dmDeliveryRefused(error) || !used.components || !paidCredits || !premiumRefused(error)) throw error;
      console.error(JSON.stringify({ type: "buy_buttons_refused", channel, error: (error as Error).message.slice(0, 300) }));
      return await this.say(person, channel, withStoreLink(used.text, paidCredits.applicationId));
    }
  }

  // --- Messages ---

  private async canReceiveDm() {
    try {
      await this.options.rest.checkDm();
      this.loggedDmStopUntil = 0;
      return true;
    } catch (error) {
      if (!(error instanceof AppDmsStopped)) throw error;
      const until = error.until?.getTime() ?? Infinity;
      if (this.loggedDmStopUntil !== until) {
        this.loggedDmStopUntil = until;
        console.log(JSON.stringify({ type: "builder_dm_skipped", code: error.code, until: error.until }));
      }
      return false;
    }
  }

  /**
   * A DM as the gateway hands it over: held a moment for the person's next one (BUILDER_DM_LIMITS.gatherMs), so what
   * they send close together (a long paste Discord split, a text and then its screenshots) is one message to
   * camel-builder. Without a wait (`gatherMs` 0), at once. `via`: how it came (the gateway's, dm-asks.ts's), for its
   * `<dm>` block; gathered, the first's.
   */
  async receive(message: RawMessage, via?: BuilderVia): Promise<void> {
    const wait = this.options.gatherMs ?? BUILDER_DM_LIMITS.gatherMs;
    if (wait <= 0) return this.message(message, via);
    if (!await this.canReceiveDm()) return;
    const key = `${message.channel_id}:${message.author.id}`;
    const now = Date.now();
    const held = this.gathering.get(key) ?? { messages: [], first: now, timer: undefined as ReturnType<typeof setTimeout> | undefined };
    held.messages.push(message);
    held.via ??= via;
    this.gathering.set(key, held);
    clearTimeout(held.timer);
    const long = message.content.length >= BUILDER_DM_LIMITS.longMessage;
    const left = held.first + (this.options.gatherMaxMs ?? BUILDER_DM_LIMITS.gatherMaxMs) - now;
    held.timer = setTimeout(() => void this.release(key), Math.max(0, Math.min(long ? Math.max(wait, BUILDER_DM_LIMITS.longWaitMs) : wait, left)));
  }

  /** The DMs held for `key`, as one message. */
  private async release(key: string) {
    const held = this.gathering.get(key);
    if (!held) return;
    this.gathering.delete(key);
    clearTimeout(held.timer);
    const last = held.messages.at(-1)!;
    // Pieces of one long text join as they were cut (Discord cuts anywhere); separate messages go on new lines.
    const content = held.messages.reduce((text, next, index) => !index ? next.content
      : `${text}${held.messages[index - 1]!.content.length >= BUILDER_DM_LIMITS.longMessage || !text ? "" : "\n"}${next.content}`, "");
    // What one of them replied to (a hello DM card, say) goes along.
    const reference = held.messages.find(entry => dmReplyTo(entry))?.message_reference;
    const combined: RawMessage = { ...last, content, attachments: held.messages.flatMap(entry => entry.attachments ?? []), ...(reference ? { message_reference: reference } : {}) };
    if (held.messages.length > 1) console.log(JSON.stringify({ type: "builder_dm_gathered", owner: last.author.id, messages: held.messages.length }));
    await this.message(combined, held.via, held.messages[0]!.id).catch(error => console.error(JSON.stringify({ type: "builder_dm_message_failed", owner: last.author.id, error: (error as Error).message })));
  }

  /**
   * Text files sent along that fit in the message (a long paste Discord made message.txt): read into its text, so
   * camel-builder reads them as the person's words. The rest stay files. What it reads, and the files left.
   */
  private async readTextFiles(text: string, attached: NonNullable<RawMessage["attachments"]>): Promise<{ text: string; rest: NonNullable<RawMessage["attachments"]> }> {
    const rest: NonNullable<RawMessage["attachments"]> = [];
    let read = text;
    for (const file of attached) {
      const plain = /^text\/(plain|markdown)\b/.test(file.content_type ?? "") || (!file.content_type && /\.(txt|md)$/i.test(file.filename));
      if (!plain || file.size > BUILDER_DM_LIMITS.textFileBytes || read.length + file.size + 2 > MAX_MESSAGE) { rest.push(file); continue; }
      try {
        const response = await (this.options.fetch ?? fetch)(file.url, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = (await response.text()).trim();
        if (read.length + body.length + 2 > MAX_MESSAGE) { rest.push(file); continue; }
        // Discord's own name for a long paste says nothing: only another file's name goes with its text.
        read = [read, file.filename === "message.txt" ? body : `${file.filename}:\n${body}`].filter(Boolean).join("\n\n");
      } catch (error) {
        console.error(JSON.stringify({ type: "builder_dm_text_file_failed", error: (error as Error).message }));
        rest.push(file);
      }
    }
    return { text: read, rest };
  }

  /**
   * A DM's files that go along (at most BUILDER_DM_LIMITS.files, none over fileBytes), and how many don't: too big, or
   * past the count.
   */
  private static filesOf(attached: RawAttachment[]) {
    const fitting = attached.filter(file => file.size <= BUILDER_DM_LIMITS.fileBytes);
    const kept = fitting.slice(0, BUILDER_DM_LIMITS.files);
    const files = kept.map(file => ({ url: file.url, name: file.filename, ...(file.content_type ? { contentType: file.content_type } : {}) }));
    return { kept, files, tooBig: attached.length - fitting.length, tooMany: fitting.length - kept.length };
  }

  /**
   * A DM for camel-builder: refused at once when it can't go (too big, too long, a bot token in it); held while its
   * person hasn't agreed to the Terms (`hold`: the card asks, and it goes once they click); else sent to the person's
   * agent (or answering its question), and its turn followed here. `via`: how it came, for its `<dm>` block, which is
   * as of when they wrote it (`first`: the first of the messages it gathers; else its own).
   */
  async message(message: RawMessage, via?: BuilderVia, first: Snowflake = message.id): Promise<void> {
    if (!await this.canReceiveDm()) return;
    const author = message.author;
    const read = await this.readTextFiles(message.content.trim(), message.attachments ?? []);
    const replyTo = dmReplyTo(message);
    const at = Math.min(snowflakeTime(first), Date.now());
    const given: Waiting = { channel: message.channel_id, text: read.text, attached: read.rest, ...(replyTo ? { replyTo } : {}), ...(via ? { via } : {}), at };
    if (!await this.sendable(author, given)) return;
    // A banned account (src/app/bans.ts) is told so, once a message: nothing is kept, made or sent.
    if (!await this.accountFor(author, given.channel)) return;
    const going = await this.hold(author, given);
    if (going) await this.deliver(author, going);
  }

  /**
   * The person as a camel-bots user (Builder.discordUser), made on first use. False for a banned account: that is said
   * in `channel` (when there is one, at most once in BANNED_TOLD_MS), and nothing else is done.
   */
  private async accountFor(user: RawUser, channel: Snowflake | null, options: { ref?: string; locale?: string | undefined } = {}): Promise<{ created: boolean } | false> {
    try { return await this.options.builder.discordUser(user, options); }
    catch (error) {
      if (!isAccountBanned(error)) throw error;
      console.log(JSON.stringify({ type: "builder_dm_banned", user: user.id }));
      const now = Date.now();
      if (channel && now - (this.bannedTold.get(user.id) ?? 0) >= BANNED_TOLD_MS) {
        this.bannedTold.set(user.id, now);
        if (this.bannedTold.size > 1000) this.bannedTold.delete(this.bannedTold.keys().next().value!);
        try { await this.say(user.id, channel, ACCOUNT_BANNED); }
        catch (error) { if (!dmDeliveryRefused(error)) throw error; }
      }
      return false;
    }
  }

  /** Whether a DM can go to camel-builder at all: too big, too long or a bot token in it is said here, and goes nowhere. */
  private async sendable(author: RawUser, given: Waiting): Promise<boolean> {
    const { files, tooBig } = BuilderDm.filesOf(given.attached);
    if (!given.text && !files.length) {
      if (tooBig) await this.say(author.id, given.channel, `That file is too big for camel-builder (${BUILDER_DM_LIMITS.fileBytes / 1024 / 1024} MB at most).`);
      return false;
    }
    if (given.text.length > MAX_MESSAGE) {
      await this.say(author.id, given.channel, `That's too long for camel-builder: ${MAX_MESSAGE.toLocaleString("en-US")} characters at most. Send it as a .txt file.`);
      return false;
    }
    if (containsToken(given.text)) {
      // Never to the model; and a token posted in a Discord message is one to reset (scanners find them).
      console.error(JSON.stringify({ type: "builder_token_refused", owner: author.id, via: "discord" }));
      await this.say(author.id, given.channel, DM_TOKEN_REFUSED(this.options.publicUrl));
      return false;
    }
    return true;
  }

  /**
   * The Terms first. Someone who agreed to them as they are now: what goes to camel-builder, what waited from before
   * (they agreed elsewhere since) and `given`. Someone who hasn't: `given` waits (builder_dm_waiting, up to
   * BUILDER_DM_LIMITS.waitingMax), and nothing goes (null). A wait without a card gets one (termsCard: the first DM, or
   * the next after one couldn't be posted); with one, a line saying to click it, once a minute at most. Each person's
   * waits are taken under a lock, as I agree takes them (termsClick): a DM is held or sent, never left behind.
   */
  private async hold(author: RawUser, given: Waiting): Promise<Waiting[] | null> {
    const { db } = this.options;
    if (await termsAgreed(db, author.id)) return [...await BuilderDm.claim(db, author.id), given];
    type Held = { going: Waiting[] } | { id: string | null; card: boolean; remind: boolean };
    const held = await transaction<Held>(db, async sql => {
      await BuilderDm.lockWaiting(sql, author.id);
      if (await termsAgreed(sql, author.id)) return { going: [...await BuilderDm.claim(sql, author.id), given] };
      const { rows: [wait] } = await sql.query(`
        select count(*)::int as waiting, coalesce(bool_or(card is not null), false) as carded,
          coalesce(bool_or(reminded_at > now() - $2 * interval '1 millisecond'), false) as reminded
        from builder_dm_waiting where owner = $1`, [author.id, BUILDER_DM_LIMITS.remindMs]);
      const card = !wait.carded, remind = !card && !wait.reminded;
      // Past the most that waits, nothing more is kept: they're reminded to click.
      if (wait.waiting >= BUILDER_DM_LIMITS.waitingMax) {
        if (remind) await sql.query("update builder_dm_waiting set reminded_at = now() where id = (select max(id) from builder_dm_waiting where owner = $1)", [author.id]);
        return { id: null, card, remind };
      }
      const { rows: [{ id }] } = await sql.query(`
        insert into builder_dm_waiting (owner, channel, kind, text, attachments, reminded_at) values ($1, $2, $3, $4, $5, case when $6 then now() end) returning id`,
        [author.id, given.channel, given.kind ?? "message", given.text, JSON.stringify(given.attached.map(({ url, filename, content_type, size }) => ({ url, filename, content_type, size }))), remind]);
      return { id, card, remind };
    });
    if ("going" in held) return held.going;
    console.log(JSON.stringify({ type: "builder_dm_terms_held", owner: author.id, kept: held.id !== null, card: held.card, kind: given.kind ?? "message" }));
    if (held.remind) await this.say(author.id, given.channel, TERMS_FIRST);
    if (held.card) {
      // Its row keeps the card's id; one that couldn't be posted leaves none, so the next DM posts one.
      const card = await this.termsCard(given.channel, author.id, given.kind ?? "message");
      await db.query("update builder_dm_waiting set card = $2 where id = coalesce($3, (select max(id) from builder_dm_waiting where owner = $1))", [author.id, card, held.id]);
    }
    return null;
  }

  /** One person's waits are held and taken one at a time (hold, termsClick): until the transaction ends. */
  private static async lockWaiting(sql: Pick<pg.ClientBase, "query">, owner: string) {
    await sql.query("select pg_advisory_xact_lock(hashtext('builder_dm_waiting:' || $1))", [owner]);
  }

  /** What waited for `owner` to agree, taken (deleted) in order: whoever takes it sends it, once. */
  private static async claim(sql: Pick<pg.ClientBase, "query">, owner: string): Promise<Waiting[]> {
    const { rows } = await sql.query("delete from builder_dm_waiting where owner = $1 returning id, channel, kind, text, attachments, created_at", [owner]);
    return rows.sort((a, b) => Number(a.id) - Number(b.id))
      .map(row => ({ channel: row.channel, text: row.text, attached: row.attachments, ...(row.kind !== "message" ? { kind: row.kind } : { at: row.created_at.getTime() }) }));
  }

  /**
   * The Terms card in `channel` (termsCard) for `owner`, saying what changed when they agreed to an earlier version;
   * recorded as camel-builder's, as `say`'s messages are. Its message id.
   */
  private async termsCard(channel: Snowflake, owner: string, kind: "message" | "idea" | "greet"): Promise<Snowflake> {
    const changed = await termsChanged(this.options.db, owner);
    const sent = await this.options.rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { dm: true, dmSource: { kind: "camel-builder", person: owner }, body: { ...termsCard(kind, changed), allowed_mentions: NONE } });
    await this.options.directory.recordSent(BUILDER, channel, sent.id).catch(() => {});
    return sent.id;
  }

  /**
   * What goes to camel-builder once its person agreed (hold): their DMs, in order, as one message (their words joined by
   * blank lines, their files together), each /camel create idea said back first as it was before the Terms ("On it"),
   * or, when only /camel create waited, its greeting.
   */
  private async deliver(author: RawUser, going: Waiting[]) {
    const sent = going.filter(entry => entry.kind !== "greet");
    const channel = going.at(-1)!.channel;
    if (!sent.length) return void await this.say(author.id, channel, GREETING);
    for (const entry of sent) if (entry.kind === "idea") await this.say(author.id, channel, onIt(entry.text));
    if (sent.length === 1) return this.send(author, viaOf(sent[0]!));
    // Whole messages, from the first, as many as fit camel-builder's limit; any past it are said.
    const texts: string[] = [];
    let dropped = 0;
    for (const entry of sent) {
      if (!entry.text) continue;
      if ([...texts, entry.text].join("\n\n").length > MAX_MESSAGE) { dropped++; continue; }
      texts.push(entry.text);
    }
    if (dropped) await this.say(author.id, channel, `-# ${dropped === 1 ? "One of your messages was" : `${dropped} of your messages were`} too long to pass on with the rest. Send ${dropped === 1 ? "it" : "them"} again.`);
    console.log(JSON.stringify({ type: "builder_dm_waited_sent", owner: author.id, messages: sent.length }));
    // For the `<dm>` block: how the newest DM came, as of when the first was written.
    const via = sent.map(viaOf).findLast(entry => entry.via)?.via;
    const at = sent.find(entry => entry.at !== undefined)?.at;
    await this.send(author, { channel, text: texts.join("\n\n"), attached: sent.flatMap(entry => entry.attached), ...(via ? { via } : {}), ...(at !== undefined ? { at } : {}) });
  }

  /** A DM (or what waited, as one) to the person's agent, or answering its question; its turn followed here. */
  private async send(author: RawUser, given: Waiting): Promise<void> {
    const { builder } = this.options;
    const channel = given.channel;
    const { kept, files, tooBig, tooMany } = BuilderDm.filesOf(given.attached);
    // Other keys are hidden, and the message goes on without them; they're in a Discord message now, so to reset.
    const masked = maskSecrets(given.text, { discordTokens: false });
    const text = masked.text;
    let agent = await builder.ensureAgent(author.id);
    const refused = await builder.admit(author.id, agent, "dm");
    // The day used up: with paid credits on, the buy buttons go with it.
    if (refused) return void await this.sayUsed(author.id, channel, refused.credit ? await this.dayUsed(author.id, refused.text) : { text: refused.text });
    if (masked.hidden.length) {
      console.error(JSON.stringify({ type: "builder_secret_hidden", owner: author.id, via: "discord", kinds: masked.hidden }));
      await this.say(author.id, channel, `-# ${secretsHiddenNotice(masked.hidden, "your Discord message")}`);
    }
    if (text && !files.length && await this.answerWithWords(author, agent, channel, text)) return;
    // Pictures camel-builder's model can't see: described for it, by a model that can (Builder.describePicture), after
    // the person's words. They go along all the same (a picture can be a bot's look). One that can't be described is
    // said to the person, to describe in words.
    const id = `dm_${randomBytes(12).toString("hex")}`;
    let described = "";
    const names = uploadNames(kept.map(file => file.filename));
    const seen = kept.flatMap((file, index) => /^image\/(png|jpeg|gif|webp)$/.test(file.content_type?.split(";")[0] ?? "") ? [{ file, name: names[index]! }] : []);
    if (seen.length && !await builder.seesImages()) {
      const shown = await Promise.all(seen.map(({ file, name }) => builder.describePicture(author.id, { name, contentType: file.content_type!.split(";")[0]!, url: file.url, size: file.size })));
      described = attachedBlock(seen.map(({ file, name }, index) => ({
        path: `/workspace/uploads/${id}/${name}`, name, contentType: file.content_type!.split(";")[0]!, size: file.size, shows: shown[index] ?? "(couldn't be described: ask the person what it shows)",
      })), false);
      if (shown.some(text => text === null)) await this.say(author.id, channel, "-# camel-builder can't see pictures right now, and this one couldn't be described for it. Say in words what it should take from it.");
    }

    // A DM's `<dm>` block (dmBlock): how it came, and the bots in the picture, as of before this turn.
    const context = given.via ? await this.dmContext(author.id, channel, given.via, given.at ?? Date.now()) : null;
    const stream: StreamState = { target: { kind: "channel", channel }, messages: [] };
    await this.options.db.query(`
      insert into builder_dm_turns (id, owner, agent, channel, request, state, stream, lease_node, lease_until)
      values ($1, $2, $3, $4, $1, 'running', $5, $6, now() + $7 * interval '1 millisecond')`,
      [id, author.id, agent, channel, JSON.stringify(stream), this.options.node, BUILDER_DM_LIMITS.leaseMs]);
    // The camel team's messages waiting for them, and what they tried in their bots' test channels since, lead it, as
    // from the web (Builder.lead). The team's are posted here first, as camel's own: just before camel-builder's reply.
    const lead = await builder.lead(author.id, text);
    // A reply to a hello DM card: camel-builder is told which bot and channel, before the person's words.
    const card = given.replyTo && this.options.firstUsers ? await this.options.firstUsers.cardNote(author.id, given.replyTo).catch(() => null) : null;
    // The `<dm>` block last, before the person's words.
    for (const block of [card, context]) if (block) lead.text = lead.text ? `${lead.text}\n\n${block}` : block;
    for (const message of lead.team) {
      try { await this.say(author.id, channel, teamMessageDm(message)); }
      catch (error) { console.error(JSON.stringify({ type: "team_message_dm_failed", owner: author.id, message: message.id, error: (error as Error).message })); }
    }
    const own = [ownWords(text), described].filter(Boolean).join("\n\n");
    const left = [
      ...tooBig ? [`(${tooBig} more file${tooBig === 1 ? " was" : "s were"} too big to send along.)`] : [],
      ...tooMany ? [`(${tooMany} more file${tooMany === 1 ? "" : "s"} couldn't be sent along.)`] : [],
    ];
    const said = left.length ? `${own}\n\n${left.join(" ")}`.trim() : own;
    // Files alone go with a few neutral words: camelRun refuses files without text, unless it transcribed audio among
    // them. A stopgap until it takes image-only prompts (as agents' sends, src/app/agents.ts).
    const pictures = files.every(file => file.contentType?.startsWith("image/"));
    const alone = !led(lead, said).trim() && files.length && !files.some(file => /^(audio|video)\//.test(file.contentType ?? ""))
      ? `(sent ${files.length === 1 ? `a ${pictures ? "picture" : "file"}` : `${files.length} ${pictures ? "pictures" : "files"}`})` : "";
    let sending = files;
    const prompt = async (to: string) => {
      await builder.assertCurrentRuntime(author.id, to);
      return this.options.camelRun.prompt(to, {
        text: sending.length === files.length ? led(lead, said) || alone : led(lead, `${said}\n\n(The person sent ${files.length === 1 ? "a file" : `${files.length} files`} that couldn't be fetched: they know.)`.trim()),
        requestId: id, from: { id: author.id, name: author.global_name || author.username }, metadata: { via: "discord" },
        ...(sending.length ? { files: sending } : {}),
      });
    };
    try {
      try { await prompt(agent); }
      catch (error) {
        if (await builder.v2ForAgent(agent)) throw error;
        const status = (error as { status?: number }).status;
        // Files camelRun couldn't fetch (a link Discord no longer serves, one too big): the words go without them, and
        // the person hears so. Files alone have nothing left to send.
        if ((status === 400 || status === 413) && sending.length && said) {
          console.error(JSON.stringify({ type: "builder_dm_files_failed", owner: author.id, status, error: (error as Error).message }));
          sending = [];
          await this.say(author.id, channel, `-# ${files.length === 1 ? "Your file" : "Your files"} couldn't be passed on to camel-builder, only your words. Send ${files.length === 1 ? "it" : "them"} again, or describe in words what ${files.length === 1 ? "it shows" : "they show"}.`);
          await prompt(agent);
        } else {
          if (status !== 404) throw error;
          // camelRun no longer has the agent (deleted, say): made again, and sent once more.
          await builder.forgetAgent(author.id, agent);
          agent = await builder.ensureAgent(author.id);
          await this.options.db.query("update builder_dm_turns set agent = $2 where id = $1", [id, agent]);
          await prompt(agent);
        }
      }
    } catch (error) {
      await this.options.db.query("delete from builder_dm_turns where id = $1", [id]);
      // Not given to camel-builder after all: they go with the next message.
      await releaseTeamMessages(this.options.db, lead.team);
      const status = (error as { status?: number }).status;
      console.error(JSON.stringify({ type: "builder_dm_send_failed", owner: author.id, status, error: (error as Error).message }));
      if (busyAgentLimit(error)) await opsEvent(this.options.db, "busy_agent_limit", author.id, { where: "builder_dm" }, this.options.node).catch(() => undefined);
      // camelRun's end-user credit refused it (the day's read failed, so admit let it through): the day used up.
      if (creditRefused(error)) return void await this.sayUsed(author.id, channel, await this.dayUsedFor(author.id));
      const code = (error as { code?: string }).code;
      return void await this.say(author.id, channel, code === "builder_moved" ? (error as Error).message
        : status === 402 ? "camel-builder is unavailable right now: the AI service's spending limit has been reached."
        : status === 429 ? "camel-builder is busy; try again in a moment."
        : (status === 400 || status === 413) && files.length ? `${files.length === 1 ? "That file" : "Those files"} couldn't be passed on to camel-builder. Send ${files.length === 1 ? "it" : "them"} again, or describe in words what ${files.length === 1 ? "it shows" : "they show"}.`
        : "camel-builder couldn't be reached. Try again in a minute.");
    }
    await this.watch(id);
  }

  /**
   * A DM's `<dm>` block (dmBlock), as of `at` (epoch ms), when they wrote it: who the person talks to and talked to in
   * their DM `channel` (discord_dm), the bot that wrote them last there (the ledger), and whether each is theirs. A bot
   * they switched back from, or that wrote, only within BUILDER_DM_LIMITS.dmContextMs and since camel-builder last wrote
   * there (the ledger) or was last sent a message there (builder_dm_turns): once camel-builder has had its say, or a
   * pick sent it a message, it's old news. Null when there's nothing to say, or it can't be read (never stops the
   * message).
   */
  private async dmContext(user: Snowflake, channel: Snowflake, via: BuilderVia, at: number): Promise<string | null> {
    const { db, directory } = this.options;
    const within = BUILDER_DM_LIMITS.dmContextMs;
    try {
      const [talk, sent, { rows: [turn] }] = await Promise.all([
        directory.dmTalk(user),
        directory.dmLastSent(channel, within, at),
        db.query<{ at: Date | null }>("select max(created_at) as at from builder_dm_turns where owner = $1 and channel = $2 and created_at <= to_timestamp($3 / 1000.0)", [user, channel, at]),
      ]);
      const now = Date.now();
      // Since camel-builder last wrote there, or was last sent a message there.
      const after = Math.max(sent.builderAt ?? 0, turn?.at?.getTime() ?? 0);
      const to = talk?.to ?? BUILDER;
      const leftBot = (via.via === "typed" || via.via === "reply" || (via.via === "cant_read" && !via.moved)) && talk && to === BUILDER && talk.talkedTo !== BUILDER
        && now - talk.since < within && talk.since > after ? talk.talkedTo : null;
      const wroteBot = sent.bot && sent.bot.at > after ? sent.bot : null;
      const talkingBot = (via.via === "reply" || via.via === "pick") && to !== BUILDER ? to : null;
      const ids = [...new Set([leftBot, wroteBot?.bot, talkingBot, ...(via.via === "pick" ? via.offered : []),
        via.via === "fallback" ? via.from : null, via.via === "cant_read" ? via.bot : null, via.via === "cant_read" ? via.moved : null].filter((bot): bot is string => !!bot))];
      const { rows: owned } = ids.length ? await db.query<{ bot: string }>("select bot from app_bots where owner = $1 and bot = any($2)", [user, ids]) : { rows: [] };
      const mine = new Set(owned.map(row => row.bot));
      const name = async (bot: string | null | undefined): Promise<DmNamed | null> => {
        const shown = bot ? dmName((await directory.bot(bot))?.name) : null;
        return bot && shown ? { id: bot, name: shown, mine: mine.has(bot) } : null;
      };
      /** A bot as the block says it: its name, whether it reads what they send, whether its DM message has Talk to. */
      const about = async (bot: string, since: number) => {
        const shown = await name(bot);
        return shown ? { ...shown, reads: await directory.dmChats(bot), button: !!talk?.buttons[bot], ago: Math.max(0, now - since) } : null;
      };
      const facts: DmFacts = {
        via: via.via === "pick" ? { via: "pick", offered: (await Promise.all(via.offered.map(name))).filter((bot): bot is DmNamed => !!bot), switched: via.switched }
          : via.via === "fallback" ? { via: "fallback", from: await name(via.from) }
          : via.via === "cant_read" ? { via: "cant_read", bot: await name(via.bot), ...(via.moved ? { moved: await name(via.moved) } : {}) }
          : { via: via.via },
        talking: await name(talkingBot),
        left: leftBot && talk ? await about(leftBot, talk.since) : null,
        wrote: wroteBot ? await about(wroteBot.bot, wroteBot.at) : null,
      };
      return dmBlock(facts);
    } catch (error) {
      console.error(JSON.stringify({ type: "builder_dm_context_failed", owner: user, error: (error as Error).message }));
      return null;
    }
  }

  /**
   * A clear yes ("yes", "do it", "delete it") while an approval card waits: the person's approval of that card, the
   * newest still open, as if they had clicked it (src/shared/card-answers.ts). Never of a card for another action (its
   * words don't fit), nor of one past its expiry. Its card says so; with none posted here (it waits in the web chat, or
   * couldn't be posted), a line does. Whether it was approved.
   */
  private async approveWithWords(user: RawUser, agent: string, channel: Snowflake, text: string, pending: AgentInput[]): Promise<boolean> {
    // A bot's hello card (post_hello) takes a yes too: Post it.
    const approval = pending.filter(input => (input.kind === "approval" || helloForm(input)) && input.expiresAt > Date.now()).sort((a, b) => b.createdAt - a.createdAt)[0];
    const hello = !!approval && helloForm(approval);
    // One about a bot they don't have is declined instead (camel-builder looks again), and the words go to it.
    if (!approval || (!hello && await this.options.builder.declineUnknownBot(user.id, approval))) return false;
    const args = (approval.detail.arguments ?? {}) as { bot?: unknown; shown?: unknown };
    const name = typeof args.bot === "string"
      ? (await this.options.db.query("select d.name from app_bots b join discord_bots d using (bot) where b.bot = $1 and b.owner = $2", [args.bot, user.id])).rows[0]?.name as string | undefined
      : undefined;
    if (!typedApproval(text, hello ? "post_hello" : String(approval.detail.tool ?? ""), name ? [name] : [], args)) return false;
    const by = user.global_name || user.username;
    const outcome = hello ? "✅ Post it" : `✅ Approved by ${by}`;
    const card = await this.cardOf(user.id, approval.id);
    if (card) await this.answering(card.turn, approval.id, outcome);
    try { await this.options.builder.answerInput(agent, approval.id, hello ? { action: "accept", content: { hello: "post" } } : { action: "accept" }, { id: user.id, name: by }); }
    catch (error) {
      if (card) await this.answering(card.turn, approval.id, null);
      // Answered or closed just now: the words go to camel-builder as a message instead.
      if ((error as { status?: number }).status === 409) return false;
      throw error;
    }
    console.log(JSON.stringify({ type: "builder_dm_typed_approval", owner: user.id, input: approval.id, tool: approval.detail.tool }));
    if (card) await this.settleCard(card.turn, approval.id, "answered", outcome);
    else await this.say(user.id, channel, `-# ✅ Approved: ${(await this.card(user.id, approval)).content.split("\n")[0]!.replace(/\*\*/g, "")}`);
    return true;
  }

  /**
   * A plain reply to camel-builder's question (its latest pending one): its answer, when the reply fits every question
   * it asks (an option's label, or the person's own words where it takes them). Whether it was answered.
   */
  private async answerWithWords(user: RawUser, agent: string, channel: Snowflake, text: string): Promise<boolean> {
    const pending = await this.options.builder.pendingInputs(agent);
    if (await this.approveWithWords(user, agent, channel, text, pending)) return true;
    const asked = pending.find(input => input.kind === "question");
    const questions = (asked?.detail.questions ?? []) as Question[];
    if (!asked || !questions.length) return false;
    const answers: Record<string, string | string[]> = {};
    for (const question of questions) {
      const label = question.options.find(option => option.label.toLowerCase() === text.toLowerCase())?.label;
      if (!label && !question.allowOther) return false;
      const value = label ?? clipText(text, 2_000);
      answers[question.question] = question.multiSelect ? [value] : value;
    }
    const card = await this.cardOf(user.id, asked.id);
    const outcome = `✅ ${clipText(text, 200)}`;
    if (card) await this.answering(card.turn, asked.id, outcome);
    try { await this.options.builder.answerInput(agent, asked.id, { action: "accept", content: { answers } }, { id: user.id, name: user.global_name || user.username }); }
    catch (error) {
      if (card) await this.answering(card.turn, asked.id, null);
      // Answered or closed just now: the reply goes to camel-builder as a message instead.
      if ((error as { status?: number }).status === 409) return false;
      throw error;
    }
    if (card) await this.settleCard(card.turn, asked.id, "answered", outcome);
    else await this.say(user.id, channel, "-# Answered camel-builder's question.");
    return true;
  }

  /** A message of camel-builder's own in a DM (no mentions), recorded as its, so a reply to it comes back here. */
  private async say(person: string, channel: Snowflake, content: string, components?: Component[], files: Array<{ name: string; data: Uint8Array; contentType: string }> = []) {
    const checked = files.length ? checkFiles(files) : [];
    const sent = await this.options.rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { dm: true, dmSource: { kind: "camel-builder", person },
      body: { content, allowed_mentions: NONE, ...(components ? { components } : {}), ...(checked.length ? { attachments: checked.map((file, id) => ({ id, filename: file.name })) } : {}) },
      ...(checked.length ? { files: checked } : {}),
    });
    await this.options.directory.recordSent(BUILDER, channel, sent.id).catch(() => {});
    return sent;
  }

  // --- /camel create ---

  /**
   * `/camel create [idea]`: the person's DMs go to camel-builder from now on, and it greets them there (or, with an
   * idea, takes it as their first message). Someone who hasn't agreed to the Terms gets the card first (hold): the idea
   * waits as a DM does, and the greeting is posted once they agree. The private answer links to the DM on success.
   * If opening the DM fails, delivery is paused or Discord refuses the message, it points them to the website.
   * Someone whose DMs are closed also gets instructions to open them.
   *
   * An account it makes comes from /camel create (signup_ref `camel-create`), in the language of their Discord app
   * (`locale`, the interaction's), and each run is kept with the server it was run in (`guild`, null in DMs), for the
   * About me line test's readout (src/discord/bio-test.ts). `background`, when given, gets the idea's delivery to
   * camel-builder, which goes on after the answer.
   */
  async create(user: RawUser, channel: Snowflake | null, idea?: string, guild: Snowflake | null = null, locale?: string, background?: (delivery: Promise<void>) => void): Promise<string> {
    const account = await this.accountFor(user, null, { ref: CAMEL_CREATE_REF, locale });
    if (!account) return ACCOUNT_BANNED;
    const { created } = account;
    await recordCreateRun(this.options.db, { user: user.id, guild, newAccount: created })
      .catch(error => console.error(JSON.stringify({ type: "camel_create_run_failed", user: user.id, error: (error as Error).message })));
    let dm: Snowflake;
    try { dm = await openDm(this.options.rest, user.id, { kind: "camel-builder", person: user.id }); }
    catch (error) {
      if (!(error instanceof AppDmsStopped)) console.error(JSON.stringify({ type: "builder_dm_open_failed", user: user.id, error: (error as Error).message }));
      return isDmsClosed(error) ? this.unreachable() : this.dmFailed();
    }
    // They talk to camel-builder from now on (switched from a bot, the switch box says so).
    if (this.options.dmChat) await this.options.dmChat.switchTo(user.id, dm, BUILDER);
    else await this.options.directory.switchDm(user.id, BUILDER);
    const elsewhere = checkYourDms(dm);
    const given = idea?.trim();
    const waiting: Waiting = { channel: dm, text: given ?? "", attached: [], kind: given ? "idea" : "greet" };
    let going: Waiting[] | null;
    try {
      // A bot token in the idea is refused there, as in a DM.
      if (given && !await this.sendable(user, waiting)) return channel === dm ? "camel-builder is listening. Just write here." : elsewhere;
      going = await this.hold(user, waiting);
      // Agreed: the idea said back now (where a closed DM shows), or the greeting.
      if (going && given) {
        await this.say(user.id, dm, onIt(given));
        going = going.map(entry => entry === waiting ? { ...waiting, kind: undefined } : entry);
      } else if (going?.every(entry => entry.kind === "greet")) {
        await this.say(user.id, dm, GREETING);
        going = null;
      } else if (!going && channel === dm) return CREATE_CARD_ABOVE;
    } catch (error) {
      if (isDmsClosed(error)) return this.unreachable();
      if (error instanceof AppDmsStopped || finalDmRefusal(error)) return this.dmFailed();
      throw error;
    }
    // To camel-builder once the interaction is answered: the idea (and anything that waited) as the first message.
    if (going) {
      const sending = going;
      const delivery = this.deliver(user, sending).catch(error => console.error(JSON.stringify({ type: "builder_dm_idea_failed", user: user.id, error: (error as Error).message })));
      // A Cloudflare Worker closes its database when the request ends: it keeps the request open until this is sent.
      if (background) background(delivery);
      else void delivery;
    }
    return channel === dm ? "camel-builder is listening. Just write here." : elsewhere;
  }

  /**
   * A first-user notice's Something else (src/ops/first-user-notices.ts) in the DM `channel`: the person's DMs go to
   * camel-builder, which asks what to add next. Nothing is sent to it for them, and it isn't /camel create's path (no
   * create run is kept: those count for the bio test). `locale`: the button's interaction's, for an account made now.
   */
  async about(user: RawUser, channel: Snowflake, bot: string, locale?: string): Promise<void> {
    if (!await this.accountFor(user, channel, { locale })) return;
    // They talk to camel-builder from now on, as `/camel create` switches them (the switch box says so).
    if (this.options.dmChat) await this.options.dmChat.switchTo(user.id, channel, BUILDER);
    else await this.options.directory.switchDm(user.id, BUILDER);
    await this.say(user.id, channel, `What should @${bot} do next? Tell me here, and I'll build it.`);
  }

  /**
   * /camel create's private answer when their DMs are closed: how to open them, as Chat in DMs says it too
   * (src/discord/dm-chat.ts), or build on the website instead.
   */
  private unreachable() {
    return `${dmsClosed(this.options.applicationId)} Or build your bot on the website: <${this.options.publicUrl}>`;
  }

  private dmFailed() {
    return `I tried to DM you, but Discord didn't let the message through. Sign in on the website to build your bot: <${this.options.publicUrl}>`;
  }

  /**
   * set_app_pictures' status line, once the person said yes: whose look, by the bot's name as every status line names a
   * bot (@juniper), else its app's, and what of it ("🖼 changing @juniper's picture", "…banner", "…picture and banner").
   * Its plain line when the name can't be read.
   */
  private async picturesLine(owner: string, args: unknown): Promise<string> {
    const given = (args ?? {}) as { bot?: unknown; app?: unknown; avatar?: unknown; banner?: unknown };
    const { what, removes } = pictureWords(given);
    try {
      const { db } = this.options;
      const found = typeof given.bot === "string"
        ? (await db.query("select d.name as bot from app_bots b join discord_bots d using (bot) where b.bot = $1 and b.owner = $2", [given.bot, owner])).rows[0] as { bot?: string } | undefined
        : typeof given.app === "string"
          ? (await db.query("select d.name as bot, a.name as app from discord_apps a left join discord_bots d on d.app = a.application_id where a.application_id = $1 and a.owner = $2", [given.app, owner])).rows[0] as { bot?: string | null; app?: string } | undefined
          : undefined;
      const whose = found?.bot ? `@${found.bot}` : (found as { app?: string } | undefined)?.app;
      return `🖼 ${removes ? "removing" : "changing"} ${whose ? `${whose}'s` : "its"} ${what}`;
    } catch {
      return builderToolStatus("set_app_pictures", args);
    }
  }

  // --- Cards ---

  /** The card posted for an input: what it asks, with its buttons or selects (or a link where Discord can't ask it). */
  private async card(owner: string, input: AgentInput): Promise<{ content: string; components: Component[]; tool?: string; bot?: string; target?: string }> {
    const id = input.id;
    if (input.kind === "approval") {
      const tool = toolName(String(input.detail.tool ?? ""));
      const known = APPROVALS[tool];
      const args = (input.detail.arguments ?? {}) as { bot?: unknown; app?: unknown; version?: unknown; summary?: unknown; channel?: unknown; label?: unknown; shown?: unknown; credits?: unknown } & PageCardArgs;
      const name = typeof args.bot === "string"
        ? (await this.options.db.query("select d.name from app_bots b join discord_bots d using (bot) where b.bot = $1 and b.owner = $2", [args.bot, owner])).rows[0]?.name as string | undefined
        : undefined;
      // remove_app names an app (set_app_pictures may): its name, and the bot it runs.
      const app = (tool === "remove_app" || tool === "set_app_pictures") && typeof args.app === "string"
        ? (await this.options.db.query("select a.name, d.name as bot from discord_apps a left join discord_bots d on d.app = a.application_id where a.application_id = $1 and a.owner = $2", [args.app, owner])).rows[0] as { name: string; bot: string | null } | undefined
        : undefined;
      // set_bot_profile: what its look becomes, its look now, and where another bot's look shows (only the owner's bot).
      const profiles = tool === "set_bot_profile" && name && typeof args.bot === "string" ? this.options.bots?.profiles : undefined;
      const where = profiles && typeof args.bot === "string"
        ? await Promise.all([profiles.get(args.bot), profiles.servers(args.bot, owner)]).then(([profile, servers]) => lookContext(servers, args.bot as string, profile)).catch(() => ({}))
        : {};
      const look = tool === "set_bot_profile" ? lookCard(args as Record<string, unknown>, name, where) : null;
      // set_app_pictures: whose look (the bot's, else its app's), and what of it.
      const pictures = tool === "set_app_pictures" ? pictureWords(args as { avatar?: unknown; banner?: unknown }) : null;
      const whose = name ? `@${name}` : app ? (app.bot ? `@${app.bot}` : app.name) : "this bot";
      const madeWith = tool === "set_made_with" ? madeWithCard(args, name) : null;
      const botId = args.bot;
      const editorSecrets = tool === "invite_editor" && name && typeof botId === "string"
        ? await this.options.bots?.secrets?.(owner, botId).then(({ secrets }) => ({
          secrets, href: new URL(botPagePath(botId, "secrets"), this.options.publicUrl).href,
        })).catch(() => undefined)
        : undefined;
      const words = known?.words?.(escapeMarkdown(name ?? "this bot"), args, editorSecrets);
      const style = known?.danger ? ButtonStyle.danger : words ? ButtonStyle.primary : ButtonStyle.success;
      const lines = words ? [`**${words.title}**`, `-# ${words.detail}`] : [
        madeWith ? madeWith.title : look ? look.title
          : tool === "remove_app" ? `**${known!.verb} ${app ? app.name : "this app"} from camel bots?**`
          : tool === "add_all_channels" ? `**Add ${name ? `@${name}` : "this bot"} to every channel of a server?**`
          : pictures ? `**${pictures.removes ? "Remove" : "Change"} ${whose}'s ${pictures.what} in Discord?**`
          : known ? `**${known.verb} ${name ? `@${name}` : "this bot"}${tool === "rollback_bot" && args.version ? ` to version ${args.version}` : ""}?**` : `**Allow ${tool || "this"} to run?**`,
        ...(madeWith ? [`-# ${madeWith.detail}`] : []),
        ...(look?.lines ?? []),
        ...(pictures ? [`-# Everyone sees the change on Discord, in every server ${whose} is in.`] : []),
        ...(tool === "publish_bot" && typeof args.version === "number" ? [`-# Version ${args.version} again`] : []),
        ...(tool === "publish_bot" && typeof args.label === "string" && args.label ? [`-# Labelled ${clipText(args.label, 20)}`] : []),
        ...(typeof args.summary === "string" && args.summary.trim() ? [`> ${clipText(args.summary.trim(), 300)}`] : []),
        ...(tool === "delete_bot" ? ["-# Its code, versions and data go for good."] : []),
        ...(tool === "remove_app" ? [app?.bot ? `-# @${app.bot} moves to Camel's app, in no server: its code, versions and data stay.` : "-# It stops counting toward your apps."] : []),
        ...(tool === "uninstall" && typeof args.channel === "string" && /^\d{15,21}$/.test(args.channel) ? [`-# From <#${args.channel}>: it stops reading and answering there.`] : []),
        ...(tool === "uninstall" && args.channel === "all" ? ["-# From every channel of that server: it leaves the server."] : []),
        ...(tool === "add_all_channels" ? ["-# It reads every message in every channel it can view there, channels made later too, and its AI uses its owner’s shared free AI, then their credits."] : []),
      ];
      return {
        content: lines.join("\n"),
        components: [row([
          button(words?.yes ?? madeWith?.yes ?? look?.yes ?? (pictures?.removes ? "Remove it" : typeof known?.yes === "function" ? known.yes(name ?? "this bot", typeof args.version === "number" ? args.version : undefined) : known?.yes ?? "Allow"), style, { customId: `cb:a:${id}:y` }),
          button(look?.no ?? (pictures?.removes ? "Keep it" : known?.no ?? "Not now"), ButtonStyle.secondary, { customId: `cb:a:${id}:n` }),
        ])],
        // For its status line once it's approved (callStatus).
        ...(tool ? { tool } : {}),
        ...(name ? { bot: name, target: args.bot as string } : {}),
      };
    }
    if (helloForm(input)) return { ...helloCard(id, input.message), tool: "post_hello" };
    const choices = choiceForm(input);
    if (choices) return { ...choicesCard(id, input.message, choices.options), tool: "pick_test_server" };
    if (input.kind === "url") {
      const url = String(input.detail.url ?? "");
      // The app's own install page (request_install) is Discord's "add to a server" screen.
      const page = URL.canParse(url) ? new URL(url) : null;
      const path = page?.pathname ?? "";
      const copyServer = page?.searchParams.has("copyServer");
      // The setup window's own words only on our own site (request_activity_setup builds it from publicUrl).
      const setup = page?.origin === new URL(this.options.publicUrl).origin && /^\/bots\/[^/]+$/.test(path) && page.searchParams.get("setup") === "discord";
      const label = copyServer ? "Pick the server" : /^\/bots\/[^/]+\/add$/.test(path) ? "Add to Discord" : /^\/client-secret\/[^/]+$/.test(path) ? "Add the client secret" : /^\/connect\/[^/]+$/.test(path) ? "Add the bot token"
        : setup ? "Set it up"
        : /^\/bots\/[^/]+$/.test(path) && page?.searchParams.has("secret") ? "Add it on its page" : "Open";
      return { content: `**${clipText(input.message, 300)}**\n-# ${setup ? "You set it up on the web. 4 steps, about 5 minutes." : "It opens in your browser."}`, components: url.startsWith("https://") ? [row([
        button(label, ButtonStyle.link, { url }),
        ...(copyServer ? [button("I picked one", ButtonStyle.secondary, { customId: `cb:u:${id}:done` }), button("Not now", ButtonStyle.secondary, { customId: `cb:u:${id}:no` })] : []),
      ])] : [] };
    }
    const questions = (input.detail.questions ?? []) as Question[];
    // Questions answered in words only (no options): asked as they are, and a reply answers them (answerWithWords).
    if (input.kind === "question" && questions.length > 0 && questions.every(question => !question.options.length && question.allowOther)) {
      return { content: [...questions.map(question => `**${clipText(question.question, 300)}**`), "-# Reply here with your answer."].join("\n"), components: [] };
    }
    const fits = input.kind === "question" && questions.length > 0 && questions.length <= BUILDER_DM_LIMITS.questions && questions.every(question => question.options.length > 0 && question.options.length <= BUILDER_DM_LIMITS.options);
    if (!fits) {
      return { content: `**${clipText(input.message || "camel-builder has a question for you.", 300)}**\n-# Answer it in the web chat.`, components: [row([button("Open the chat", ButtonStyle.link, { url: this.options.publicUrl })])] };
    }
    const own = questions.every(question => question.allowOther);
    const lines = questions.map(question => `**${clipText(question.question, 300)}**`);
    if (own) lines.push("-# Or reply with your own words.");
    const content = lines.join("\n");
    if (questions.length === 1 && !questions[0].multiSelect && questions[0].options.length <= 5) {
      return { content, components: [row(questions[0].options.map((option, index) => button(option.label, ButtonStyle.secondary, { customId: `cb:q:${id}:0:${index}` })))] };
    }
    const selects = questions.map((question, q) => row([{
      type: ComponentType.STRING_SELECT, custom_id: `cb:s:${id}:${q}`, placeholder: clipText(question.header ?? question.question, 150),
      min_values: 1, max_values: question.multiSelect ? question.options.length : 1,
      options: question.options.map((option, index) => ({ label: clipText(option.label, 100), value: String(index), ...(option.description ? { description: clipText(option.description, 100) } : {}) })),
    }]));
    return { content, components: questions.length > 1 ? [...selects, row([button("Send", ButtonStyle.primary, { customId: `cb:sub:${id}` })])] : selects };
  }

  /**
   * Post the cards of the inputs the turn's run waits on that have none yet (after its run, and again while it waits:
   * one that couldn't be posted is tried again). An approval about a bot the person doesn't have gets no card: it's
   * declined, and camel-builder asks again (Builder.declineUnknownBot). A card Discord refuses is posted as words
   * pointing to the web chat, so the person always sees what is asked.
   */
  private async postCards(turn: TurnRow, shown = new Set<string>(), inputs?: AgentInput[]) {
    const pending = (inputs ?? await this.options.builder.pendingInputs(turn.agent)).filter(input => input.requestId === turn.request).reverse();
    for (const input of pending) {
      if (turn.inputs[input.id]) continue;
      if (await this.options.builder.declineUnknownBot(turn.owner, input)) continue;
      const { content, components, tool, bot, target } = await this.card(turn.owner, input);
      // With the pictures it sets; if Discord won't take them, the card all the same; if not that, in words.
      const pictures = await this.cardPictures(turn, input, shown);
      const sent = await this.say(turn.owner, turn.channel, content, components, pictures).catch(error => {
        if (dmDeliveryRefused(error) || !pictures.length) throw error;
        console.error(JSON.stringify({ type: "builder_dm_card_pictures_failed", turn: turn.id, error: (error as Error).message }));
        return this.say(turn.owner, turn.channel, content, components);
      }).catch(error => {
        if (dmDeliveryRefused(error) || (error instanceof DiscordApiError && error.status === 403)) throw error;
        console.error(JSON.stringify({ type: "builder_dm_card_post_failed", turn: turn.id, input: input.id, error: (error as Error).message }));
        const where = input.kind === "approval" && typedApproval("yes", tool ?? "", [], input.detail.arguments ?? {}) ? `Reply "yes" here, or answer it in the web chat: ${this.options.publicUrl}` : `Answer it in the web chat: ${this.options.publicUrl}`;
        return this.say(turn.owner, turn.channel, `${clipText(content, 1_500)}\n-# ${where}`);
      });
      turn.inputs[input.id] = { message: sent.id, content, ...(tool && APPROVALS[tool]?.outcome ? { callId: input.toolCallId } : {}), ...(tool ? { tool } : {}), ...(bot ? { bot } : {}), ...(target ? { target } : {}) };
      await this.options.db.query("update builder_dm_turns set inputs = jsonb_set(inputs, array[$2], $3::jsonb), updated_at = now() where id = $1", [turn.id, input.id, JSON.stringify(turn.inputs[input.id])]);
    }
    return pending.length;
  }

  /**
   * The pictures a look's card sets (set_app_pictures, set_bot_profile: its picture and banner, by the agent's path), to
   * go with the card, so the person sees what they approve: those the run that asks didn't show already (a drawing from
   * an earlier turn, a picture they sent). One that can't be read is left out (the card says what changes in words).
   */
  private async cardPictures(turn: TurnRow, input: AgentInput, shown: Set<string>): Promise<Array<{ name: string; data: Uint8Array; contentType: string }>> {
    if (input.kind !== "approval" || !["set_app_pictures", "set_bot_profile"].includes(toolName(String(input.detail.tool ?? "")))) return [];
    const args = (input.detail.arguments ?? {}) as { avatar?: unknown; banner?: unknown };
    const files = [];
    for (const [kind, path] of [["picture", args.avatar], ["banner", args.banner]] as const) {
      if (typeof path !== "string" || path === "none" || shown.has(path)) continue;
      try {
        // A look's picture is 700 KB at most (LOOK_BYTES): one larger is refused when the call runs, so isn't shown.
        const data = await this.options.camelRun.download(turn.agent, { path }, LOOK_BYTES);
        const type = imageType(data) ?? (data.length > 12 && Buffer.from(data.subarray(8, 12)).toString("latin1") === "WEBP" ? "image/webp" : null);
        if (!type) continue;
        files.push({ name: `new-${kind}.${type.split("/")[1]!.replace("jpeg", "jpg")}`, data, contentType: type });
      } catch (error) {
        console.error(JSON.stringify({ type: "builder_dm_card_picture_failed", turn: turn.id, error: (error as Error).message }));
      }
    }
    return files;
  }

  /** The turn row whose card an input of the owner's is. */
  private async cardOf(owner: string, input: string): Promise<{ turn: TurnRow; card: CardRow } | null> {
    const { rows } = await this.options.db.query("select * from builder_dm_turns where owner = $1 and inputs ? $2 order by created_at desc limit 1", [owner, input]);
    const turn = rows[0] as TurnRow | undefined;
    return turn ? { turn, card: turn.inputs[input] } : null;
  }

  /**
   * Close the card once. Editor invites and template cards also show the result of the call after approval.
   * An answer given here keeps its words in `answering` before it is sent.
   */
  private async settleCard(turn: TurnRow, input: string, state: string, outcome: string, closeAnswered = false) {
    const { rows } = await this.options.db.query(`
      update builder_dm_turns set inputs = jsonb_set(inputs, array[$2, 'state'], to_jsonb($3::text)), updated_at = now()
      where id = $1 and inputs ? $2 and (not (inputs -> $2 ? 'state') or (($3 in ('done', 'failed') or $4) and inputs -> $2 ->> 'state' = 'answered'))
      returning inputs -> $2 as card`, [turn.id, input, state, closeAnswered]);
    const card = rows[0]?.card as CardRow | undefined;
    if (turn.inputs[input]) turn.inputs[input].state = card?.state ?? turn.inputs[input].state ?? state;
    if (!card) return;
    const words = card.tool && APPROVALS[card.tool]?.outcome;
    const shown = words && state === "answered" ? words.busy : words && state === "declined" ? words.declined
      : state === "answered" || state === "declined" ? card.answering ?? outcome : outcome;
    await this.options.rest.patch(`/channels/${turn.channel}/messages/${card.message}`, { dm: true, dmSource: { kind: "camel-builder", person: turn.owner }, body: { content: `${card.content}\n${shown}`, components: [], allowed_mentions: NONE } })
      .catch(error => console.error(JSON.stringify({ type: "builder_dm_card_failed", turn: turn.id, error: clip(error) })));
  }

  /** Update the original approval card with its own call's result. */
  private async finishApprovalCard(turn: TurnRow, tool: string, callId: string, failed: boolean,
    result: { content?: Array<{ text?: string }> } | undefined, signal: AbortSignal) {
    const words = APPROVALS[tool]?.outcome;
    if (!words) return;
    const found = Object.entries(turn.inputs).find(([, card]) => card.tool === tool && card.callId === callId && card.state === "answered");
    if (!found) return;
    const [id, card] = found;
    let label = words.done(escapeMarkdown(card.bot ?? "this bot"));
    if (!failed && (tool === "update_templates" || tool === "invite_editor")) {
      // V2 persists the result in history before announcing the call ended.
      const text = result?.content?.[0]?.text ?? (await this.options.camelRun.history(turn.agent, 20, signal).catch(() => null))
        ?.entries.findLast(({ message }) => message.role === "toolResult" && message.toolCallId === callId)?.message.content?.[0]?.text;
      let data: { status?: string; card?: string } | undefined;
      try { data = JSON.parse(text); } catch { /* An old card may have no result. */ }
      if (tool === "invite_editor") {
        const invite = card.target && typeof data?.card === "string"
          ? await this.options.builder.editorInviteCard(turn.owner, card.target, data.card).catch(() => null) : null;
        if (invite) {
          const who = `@${escapeMarkdown(invite.username)}`;
          label = `Send it to ${who}. It works once, only for them, for 7 days.\n<${invite.url}>`;
        } else if (card.target) {
          label += `. [Editors](<${new URL(botPagePath(card.target, "editors"), this.options.publicUrl).href}>)`;
        }
      } else if (data?.status) failed = data.status !== "applied";
      else label = BuilderDm.outcome("answered");
    }
    await this.settleCard(turn, id, failed ? "failed" : "done", failed ? words.failed : label);
  }

  /** An approved call can be skipped by the resumed run. Its busy line ends with the turn too. */
  private async closeCards(turn: TurnRow) {
    for (const [id, card] of Object.entries(turn.inputs)) {
      const awaitingResult = !!(card.tool && APPROVALS[card.tool]?.outcome);
      if (!card.state || (awaitingResult && card.state === "answered")) {
        await this.settleCard(turn, id, "closed", BuilderDm.outcome("closed"), awaitingResult);
      }
    }
  }

  /** What an answer given here will say on its card (or nothing, `outcome` null: the answer didn't go through). */
  private async answering(turn: TurnRow, input: string, outcome: string | null) {
    await this.options.db.query(`
      update builder_dm_turns set inputs = case when $3::text is null then inputs #- array[$2, 'answering'] else jsonb_set(inputs, array[$2, 'answering'], to_jsonb($3::text)) end
      where id = $1 and inputs ? $2`, [turn.id, input, outcome]);
  }

  /** How a card reads once its input is settled elsewhere (the web chat, a new message, its expiry). */
  private static outcome(state: string) {
    return state === "answered" ? "✅ Answered" : state === "declined" ? "❌ Declined" : state === "expired" ? "-# Expired" : state === "superseded" ? "-# Closed: you sent a new message" : "-# Closed";
  }

  // --- Components ---

  /**
   * A click on a card (custom ids `cb:…`): acknowledged at once (Discord gives 3 s), then answered as the person who
   * clicked, who must be the person the card's agent is for; the card then says how it was answered. Problems are told
   * privately. `background`, when given, gets the click's work, which goes on after the acknowledgement.
   */
  component(interaction: RawInteraction, background?: (work: Promise<unknown>) => void): Response {
    const work = this.click(interaction).catch(error => {
      console.error(JSON.stringify({ type: "builder_dm_click_failed", error: (error as Error).message }));
      // Discord refused their DM (or camel's DMs are paused): nothing more is sent into it.
      if (dmDeliveryRefused(error)) return;
      return this.followUp(interaction, "Something went wrong. Try again in a moment.");
    });
    // A Cloudflare Worker closes its database when the request ends: it keeps the request open until the click is done.
    if (background) background(work);
    else void work;
    return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
  }

  private followUp(interaction: RawInteraction, content: string) {
    const person = (interaction.member?.user ?? interaction.user)?.id;
    return this.options.rest.post(`/webhooks/${this.options.applicationId}/${interaction.token}`, { dm: !interaction.guild_id, dmSource: person ? { kind: "camel-builder", person } : undefined, auth: false, body: { content, flags: MessageFlags.EPHEMERAL, allowed_mentions: NONE } })
      .catch(error => console.error(JSON.stringify({ type: "builder_dm_follow_up_failed", error: (error as Error).message })));
  }

  private async click(interaction: RawInteraction) {
    const user = interaction.member?.user ?? interaction.user;
    const [, kind, inputId, ...rest] = (interaction.data?.custom_id ?? "").split(":");
    if (!user || !inputId) return;
    // A banned account's clicks do nothing (src/app/bans.ts): no card answered, no publish, no Terms.
    if (await accountBanned(this.options.db, user.id)) return void await this.followUp(interaction, ACCOUNT_BANNED);
    if (kind === "p") return this.publishClick(interaction, user, inputId);
    if (kind === "try") return this.tryClick(interaction, user, inputId);
    if (kind === "t") return this.termsClick(interaction, user, inputId, rest[0] === "g");
    const { builder, db } = this.options;
    const agent = (await db.query("select agent from builder_agents where owner = $1", [user.id])).rows[0]?.agent as string | undefined;
    const input = agent ? (await builder.pendingInputs(agent)).find(entry => entry.id === inputId) : undefined;
    const found = await this.cardOf(user.id, inputId);
    if (!agent || !input) {
      if (!found) return void await this.followUp(interaction, "This isn't yours to answer.");
      await this.settleCard(found.turn, inputId, "closed", "-# Closed");
      return void await this.followUp(interaction, "camel-builder isn't waiting on this any more.");
    }
    const from = { id: user.id, name: user.global_name || user.username };
    const answer = async (body: { action: "accept" | "decline"; content?: unknown }, state: string, outcome: string) => {
      if (found) await this.answering(found.turn, inputId, outcome);
      try { await builder.answerInput(agent, inputId, body, from); }
      catch (error) {
        if (found) await this.answering(found.turn, inputId, null);
        if ((error as { status?: number }).status === 409) {
          if (found) await this.settleCard(found.turn, inputId, "closed", "-# Already answered");
          return void await this.followUp(interaction, "This was already answered.");
        }
        throw error;
      }
      if (found) await this.settleCard(found.turn, inputId, state, outcome);
    };
    if (kind === "a") {
      const yes = rest[0] === "y";
      return answer({ action: yes ? "accept" : "decline" }, yes ? "answered" : "declined", yes ? `✅ Approved by ${from.name}` : `❌ Declined by ${from.name}`);
    }
    // A bot's hello card (post_hello): Post it, Copy it (the words follow on their own, to copy), Not now.
    if (kind === "f" && helloForm(input)) {
      const choice = rest[0];
      if (choice === "no") return answer({ action: "decline" }, "declined", "-# Not now");
      if (choice !== "post" && choice !== "copy") return;
      await answer({ action: "accept", content: { hello: choice } }, choice === "post" ? "answered" : "copied", choice === "post" ? "✅ Post it" : "📋 Copied below.");
      const where = found?.turn.channel ?? interaction.channel_id;
      if (choice === "copy" && where) await this.say(user.id, where, input.message.split("\n\n").slice(1).join("\n\n"));
      return;
    }
    if (kind === "o") {
      const form = choiceForm(input);
      if (!form) return;
      if (rest[0] === "no") return answer({ action: "decline" }, "declined", "-# Not now");
      const option = /^\d+$/.test(rest[0] ?? "") ? form.options[Number(rest[0])] : undefined;
      if (!option) return;
      return answer({ action: "accept", content: { [form.field]: option.value } }, "answered", `✅ ${escapeMarkdown(option.title)}`);
    }
    if (kind === "u" && input.kind === "url") {
      if (rest[0] === "done") return answer({ action: "accept" }, "answered", "✅ Picked");
      if (rest[0] === "no") return answer({ action: "decline" }, "declined", "-# Not now");
      return;
    }
    const questions = (input.detail.questions ?? []) as Question[];
    const labels = (q: number, picked: string[]) => picked.map(index => questions[q]?.options[Number(index)]?.label).filter((label): label is string => !!label);
    const answers = (picks: Record<string, string[]>) => Object.fromEntries(questions.map((question, q) => [question.question, question.multiSelect ? picks[q] : picks[q]?.[0]]));
    const shown = (picks: Record<string, string[]>) => `✅ ${questions.map((_, q) => (picks[q] ?? []).join(", ")).join(" · ")}`;
    if (kind === "q") {
      const picks = { 0: labels(Number(rest[0]), [rest[1]]) };
      if (!picks[0].length) return;
      return answer({ action: "accept", content: { answers: answers(picks) } }, "answered", shown(picks));
    }
    if (kind === "s") {
      const q = Number(rest[0]);
      const picked = labels(q, interaction.data?.values ?? []);
      if (!picked.length) return;
      if (questions.length === 1) return answer({ action: "accept", content: { answers: answers({ 0: picked }) } }, "answered", shown({ 0: picked }));
      if (found) {
        await db.query(`
          update builder_dm_turns set inputs = jsonb_set(inputs, array[$2, 'picks'], coalesce(inputs -> $2 -> 'picks', '{}') || jsonb_build_object($3::text, $4::jsonb))
          where id = $1 and inputs ? $2`, [found.turn.id, inputId, String(q), JSON.stringify(picked)]);
      }
      return;
    }
    if (kind === "sub") {
      const picks = found ? ((await this.cardOf(user.id, inputId))?.card.picks ?? {}) : {};
      if (questions.some((_, q) => !picks[q]?.length)) return void await this.followUp(interaction, "Pick an answer for each question first.");
      return answer({ action: "accept", content: { answers: answers(picks) } }, "answered", shown(picks));
    }
  }

  // --- Following turns ---

  start() {
    this.stopped = false;
    this.schedule();
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => { this.ticking = this.tick().finally(() => this.schedule()); }, this.options.tickMs ?? 5_000);
    this.timer.unref();
  }

  /** Renew the turns this node follows and stop following any it lost. */
  private async renew(ms: number) {
    const { db, node } = this.options;
    const mine = [...this.following.keys()];
    if (!mine.length) return;
    const { rows } = await db.query(`
      update builder_dm_turns set lease_until = now() + $3 * interval '1 millisecond'
      where id = any($1) and lease_node = $2 and state <> 'ended' returning id`, [mine, node, ms]);
    const kept = new Set(rows.map(entry => entry.id));
    for (const id of mine) if (!kept.has(id)) this.following.get(id)?.controller.abort();
  }

  /** Renew this node's leases, end stale turns, and take over live turns whose lease ran out. */
  async tick() {
    const { db, node } = this.options;
    try {
      await this.renew(BUILDER_DM_LIMITS.leaseMs);
      await db.query(`
        update builder_dm_turns set state = 'ended', lease_node = null, lease_until = null, updated_at = now()
        where (state in ('waiting', 'queued') and created_at < now() - $1 * interval '1 millisecond')
           or (state = 'running' and updated_at < now() - $1 * interval '1 millisecond')`, [BUILDER_DM_LIMITS.waitMs]);
      // Stopped meanwhile: take over nothing it wouldn't follow.
      if (this.stopped) return;
      const { rows } = await db.query(`
        update builder_dm_turns set lease_node = $1, lease_until = now() + $2 * interval '1 millisecond'
        where id in (
          select id from builder_dm_turns where state <> 'ended' and lease_until < now()
          order by created_at limit 20 for update skip locked)
        returning *`, [node, BUILDER_DM_LIMITS.leaseMs]);
      for (const turn of rows as TurnRow[]) this.follow(turn);
      await db.query("delete from builder_dm_turns where state = 'ended' and updated_at < now() - interval '7 days'");
      // What waited for the Terms goes after 23 hours, hourly (persisted in ops_state across Worker invocations): Discord's links to its files expire after about a day.
      const nowMs = Date.now();
      if (nowMs - this.prunedWaitingAt >= WAITING_PRUNE_MS) {
        const gate = await claimWaitingPrune(db, new Date(nowMs));
        if (gate.claimed) {
          this.prunedWaitingAt = nowMs;
          await db.query("delete from builder_dm_waiting where created_at < now() - $1 * interval '1 hour'", [BUILDER_DM_LIMITS.waitingHours]);
        } else if (gate.updatedAt !== null) {
          this.prunedWaitingAt = gate.updatedAt > nowMs - WAITING_PRUNE_MS ? gate.updatedAt : nowMs;
        }
      }
    } catch (error) {
      console.error(JSON.stringify({ type: "builder_dm_tick_failed", error: (error as Error).message }));
    }
  }

  /** A turn this node just started: follow it now. */
  async watch(id: string) {
    const { rows } = await this.options.db.query("select * from builder_dm_turns where id = $1 and state <> 'ended' and lease_node = $2", [id, this.options.node]);
    if (rows[0]) this.follow(rows[0] as TurnRow);
  }

  private follow(turn: TurnRow) {
    if (this.stopped || this.following.has(turn.id)) return;
    const controller = new AbortController();
    const done = this.run(turn, controller.signal)
      .catch(async error => {
        if (controller.signal.aborted) return;
        const gone = runGone(error);
        if (dmDeliveryRefused(error) || gone) {
          await this.endQuietly(turn);
          if (gone) console.log(JSON.stringify({ type: "builder_dm_run_gone", turn: turn.id }));
          return;
        }
        console.error(JSON.stringify({ type: "builder_dm_follow_failed", turn: turn.id, error: (error as Error).message }));
      })
      .finally(() => this.following.delete(turn.id));
    this.following.set(turn.id, { controller, done });
  }

  private streamOf(turn: TurnRow): TurnStream {
    const state = turn.stream ?? { target: { kind: "channel" as const, channel: turn.channel }, messages: [] };
    turn.stream = state;
    return new TurnStream({
      bot: BUILDER, rest: this.options.rest.within({ dm: true, dmSource: { kind: "camel-builder", person: turn.owner } }), dm: true, directory: this.options.directory, state,
      // Only while this node holds the turn: a write still in flight as another took it over keeps nothing.
      save: async next => { await this.options.db.query("update builder_dm_turns set stream = $2, updated_at = now() where id = $1 and lease_node = $3", [turn.id, JSON.stringify(next), this.options.node]); },
      // The images camel-builder presents (one it drew, say): attached to its answer once the run ends, before its cards.
      download: (image, maxBytes) => this.options.camelRun.download(turn.agent, image, maxBytes),
      messages: BUILDER_DM_LIMITS.answerMessages,
      cut: `-# (cut short: the whole answer is in the web chat, ${this.options.publicUrl})`,
    });
  }

  /** End without posting anything more when the DM was refused or the run is gone. */
  private async endQuietly(turn: TurnRow) {
    turn.state = "ended";
    await this.options.db.query(`update builder_dm_turns set state = 'ended', lease_node = null, lease_until = null, updated_at = now()
      where id = $1 and lease_node = $2`, [turn.id, this.options.node]);
  }

  private async save(turn: TurnRow) {
    await this.options.db.query("update builder_dm_turns set state = $2, request = $3, stream = $4, updated_at = now() where id = $1 and lease_node = $5",
      [turn.id, turn.state, turn.request, turn.stream ? JSON.stringify(turn.stream) : null, this.options.node]);
  }

  /**
   * Follow a turn to its end: stream each run of it (the first, and each that resumes it once its cards are answered),
   * and post the cards it waits on in between.
   */
  private async run(turn: TurnRow, signal: AbortSignal) {
    const { camelRun } = this.options;
    let stream: TurnStream | undefined;
    let folded = new TurnText();
    /** Each tool call's name and arguments, by call id, and the bots published (for the add offer). */
    const calls = new Map<string, { name: string; args: unknown }>();
    const published: string[] = [];
    /** Whether the turn saved a bot's code (for the Publish card). */
    let saved = false;
    let cursor: string | null = null;
    let checked = 0;
    /** When the turn was last seen with none of its inputs pending (waiting): how long its resume may take. */
    let settledAt: number | null = null;
    /**
     * The run's record once it said the run ended before its stream did (a check made between frames): its last events
     * are read first (a few short polls at most), so the answer written is all of it.
     */
    let ending: { record: RequestRecord; polls: number } | null = null;
    /** When the run streaming now began (as far as this node saw), and its latest status line. */
    let begunAt = Date.now();
    let lastStatus = "";
    const begin = () => {
      stream = this.streamOf(turn);
      stream.start();
      folded = new TurnText();
      begunAt = Date.now();
      lastStatus = "";
    };
    // A worker's turn: its notification's run streams once the worker ended (or the turn ends there).
    if (turn.state === "queued" && !await this.workerEnded(turn, signal)) return;
    if (turn.state === "running") begin();
    try {
      while (!signal.aborted) {
        const polled = await camelRun.events(turn.agent, cursor, ending ? 1 : 20, AbortSignal.any([signal, AbortSignal.timeout(40_000)]), { subagents: true });
        cursor = polled.cursor;
        let settled = false, resolved = false;
        for (const { data } of polled.events) {
          if (data.type === "snapshot") { if (turn.state === "running" && data.requestId === turn.request) folded.snapshot(data.turn); resolved = true; continue; }
          if (data.type === "response" && data.id === turn.request) { settled = true; continue; }
          if (data.type !== "event") continue;
          const event = data.event ?? {};
          // Any input settled (one with no card here too: declined for naming a bot they don't have) is a look at the turn.
          if (event.type === "input_resolved" && !turn.inputs[event.id]) { resolved = true; continue; }
          if (event.type === "input_resolved") {
            await this.settleCard(turn, event.id, String(event.state), BuilderDm.outcome(String(event.state)));
            // A Publish card closed unanswered (a new message, its expiry) is offered again as the app's own, which
            // never expires: the changes stay unpublished until the person says.
            const card = turn.inputs[event.id]!;
            if (card.tool === "publish_bot" && card.target && ["expired", "superseded"].includes(String(event.state))) await this.offerPublish(turn, [card.target]);
            resolved = true;
            continue;
          }
          if (event.type === "subagent_start" && event.background && data.requestId === turn.request && typeof event.agentId === "string" && typeof event.requestId === "string") {
            const bot = (calls.get(event.toolCallId)?.args as { bot?: unknown } | undefined)?.bot;
            await this.followWorker(turn, { agent: event.agentId, request: event.requestId, bot: typeof bot === "string" ? bot : null })
              .catch(error => console.error(JSON.stringify({ type: "builder_dm_worker_follow_failed", turn: turn.id, error: (error as Error).message })));
            continue;
          }
          // A file it presented (an image it drew, say), as bots' turns take them (turns.ts).
          if (event.type === "file_presented" && turn.state === "running" && (data.requestId === turn.request || !data.requestId)) { await stream!.present(event.file, event.url); continue; }
          if (data.requestId !== turn.request || turn.state !== "running") continue;
          const shown = folded.status;
          folded.take(event);
          if (event.type === "tool_execution_start") {
            const name = toolName(String(event.toolName ?? ""));
            calls.set(event.toolCallId, { name, args: event.args });
            // A call that asks first: its line only once its card was answered yes (callStatus), never while its card
            // waits; set_app_pictures' then names whose look and what of it.
            const status = callStatus(String(event.toolName ?? ""), event.args, Object.values(turn.inputs));
            folded.status = status && name === "set_app_pictures" ? await this.picturesLine(turn.owner, event.args) : status;
          }
          if (event.type === "tool_execution_end") {
            await this.finishApprovalCard(turn, toolName(String(event.toolName ?? "")), event.toolCallId, event.isError, event.result, signal);
          }
          if (event.type === "tool_execution_end" && !event.isError && toolName(String(event.toolName ?? "")) === "save") saved = true;
          // A brief to a shared bot's manager agent (work_on_bot on a shared bot): followed as a worker is, to its answer.
          if (event.type === "tool_execution_end" && !event.isError && toolName(String(event.toolName ?? "")) === "work_on_bot") {
            await this.followBriefs(turn).catch(error => console.error(JSON.stringify({ type: "builder_dm_brief_follow_failed", turn: turn.id, error: (error as Error).message })));
          }
          if (event.type === "tool_execution_end" && !event.isError && toolName(String(event.toolName ?? "")) === "publish_bot") {
            const bot = (calls.get(event.toolCallId)?.args as { bot?: unknown } | undefined)?.bot;
            if (typeof bot === "string") published.push(bot);
          }
        }
        if (turn.state === "running") {
          // A long answer says it's still at it, and how long, with what it does now (or did last).
          if (folded.status) lastStatus = folded.status;
          const working = Date.now() - begunAt;
          stream!.show(dmReply(folded.text, this.options.publicUrl), working >= BUILDER_DM_LIMITS.progressMs ? progressLine(working, folded.status || lastStatus) : folded.status);
          // The outcome is the request's record: asked for when the stream says it settled, and now and then anyway.
          let record: RequestRecord | null = null;
          if (ending) {
            if (settled || ++ending.polls >= 3) record = ending.record;
          } else if (settled || Date.now() - checked > 120_000) {
            checked = Date.now();
            const found = await camelRun.request(turn.agent, turn.request, settled ? 10 : 0, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
            if (found.state !== "running") {
              if (settled) record = found;
              else ending = { record: found, polls: 0 };
            }
          }
          if (record) {
            ending = null;
            await this.ended(turn, record, stream!, folded.text, published, saved);
            stream = undefined;
            if ((turn.state as TurnRow["state"]) === "ended") return;
            settledAt = null;
          }
          continue;
        }
        // Waiting on its cards: once none is pending, the run that resumes it (if they were answered) goes on.
        if (!resolved && settledAt === null && Date.now() - checked < 60_000) continue;
        checked = Date.now();
        const pending = (await this.options.builder.pendingInputs(turn.agent)).filter(input => input.requestId === turn.request);
        if (pending.length) {
          // A card that couldn't be posted (or wasn't, on a node that stopped) is posted now.
          if (pending.some(input => !turn.inputs[input.id])) await this.postCards(turn, new Set(), pending);
          settledAt = null;
          continue;
        }
        // Every card closed unanswered (a new message superseded them): nothing resumes it.
        const cards = Object.values(turn.inputs);
        if (cards.length && cards.every(card => card.state && !["answered", "declined", "done", "failed"].includes(card.state))) {
          turn.state = "ended";
          await this.save(turn);
          return;
        }
        const resumed = await camelRun.requestOrNull(turn.agent, turn.request, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
        if (resumed && resumed.status !== "input_required") {
          turn.state = "running";
          turn.stream = null;
          begin();
          await this.save(turn);
          continue;
        }
        // Closed without an answer (a new message, an expiry), or answered a moment ago and not yet resumed.
        settledAt ??= Date.now();
        if (Date.now() - settledAt < BUILDER_DM_LIMITS.resumeGraceMs) continue;
        await this.closeCards(turn);
        turn.state = "ended";
        await this.save(turn);
        return;
      }
    } finally {
      // Stopped (the node is leaving, or the turn was taken): another node goes on from the row.
      stream?.close();
    }
  }

  /**
   * A worker the turn handed a bot to: its status line posted, and a turn of its own (queued) that follows it on, and
   * then camel-builder's answer to its notification. Once per worker run: seen again (another node took the turn over),
   * nothing more is posted.
   */
  private async followWorker(turn: TurnRow, worker: { agent: string; request: string; bot: string | null; notice?: string }) {
    const { db, node } = this.options;
    const { rows: [found] } = worker.bot === null ? { rows: [] } : await db.query(`
      select d.name from app_bots b join discord_bots d using (bot) where ${workedBy("b", "$1")} and (b.bot = $2 or d.name = lower($3)) limit 1`, [turn.owner, worker.bot, worker.bot.replace(/^@/, "")]);
    const bot = (found?.name as string | undefined) ?? worker.bot?.replace(/^@/, "") ?? "a bot";
    const id = `dmw_${createHash("sha256").update(worker.request).digest("hex").slice(0, 24)}`;
    const follow: WorkerFollow = { agent: worker.agent, request: worker.request, bot, message: null, ...(worker.notice ? { manager: true as const } : {}) };
    const { rowCount } = await db.query(`
      insert into builder_dm_turns (id, owner, agent, channel, request, state, worker, lease_node, lease_until)
      values ($1, $2, $3, $4, $5, 'queued', $6, $7, now() + $8 * interval '1 millisecond') on conflict (id) do nothing`,
      [id, turn.owner, turn.agent, turn.channel, worker.notice ?? `child_${worker.request}`, JSON.stringify(follow), node, BUILDER_DM_LIMITS.leaseMs]);
    if (!rowCount) return;
    const sent = await this.say(turn.owner, turn.channel, worker.notice ? `🧑‍🔧 Sent to **@${bot}**'s manager…` : `🧑‍🔧 Working on **@${bot}** in the background…`).catch(() => null);
    if (sent) await db.query("update builder_dm_turns set worker = jsonb_set(worker, '{message}', to_jsonb($2::text)) where id = $1", [id, sent.id]);
    await this.watch(id);
  }

  /**
   * The briefs this turn's run sent to shared bots' manager agents (work_on_bot on a shared bot), each followed as a
   * worker is: its status line, then camel-builder's run with its answer (the brief's notice) streams in turn.
   */
  private async followBriefs(turn: TurnRow) {
    for (const brief of await this.options.builder.managers.sentBy([turn.request], turn.agent)) {
      const { rows: [bot] } = await this.options.db.query<{ name: string }>("select name from discord_bots where bot = $1", [brief.bot]);
      await this.followWorker(turn, { agent: brief.agent, request: brief.request, bot: bot?.name ?? brief.bot, notice: brief.notice });
    }
  }

  /**
   * A worker's turn, while its worker works: when the worker's run ended, its status line says how (from its output),
   * and the turn becomes camel-builder's run for the notification, once that appears (true). False when the turn ended
   * here (the notification never came) or stopped following.
   */
  private async workerEnded(turn: TurnRow, signal: AbortSignal): Promise<boolean> {
    const { camelRun } = this.options;
    const worker = turn.worker!;
    const pause = () => new Promise(resolve => setTimeout(resolve, BUILDER_DM_LIMITS.workerPollMs)).then(() => !signal.aborted);
    while (!signal.aborted && worker.endedAt === undefined) {
      const record = await camelRun.requestOrNull(worker.agent, worker.request, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
      if (record && record.state !== "completed") {
        // Running: wait for it to settle (or come back in a while).
        if (record.state === "running") await camelRun.request(worker.agent, worker.request, 20, AbortSignal.any([signal, AbortSignal.timeout(40_000)])).catch(() => {});
        else if (!await pause()) return false;
        continue;
      }
      const failedAt = !record && worker.manager
        ? await this.options.builder.managers.undeliveredFailure(turn.owner, turn.agent, turn.request, worker.agent, worker.request)
        : undefined;
      if (signal.aborted) return false;
      if (!record && failedAt === undefined) {
        if (!await pause()) return false;
        continue;
      }
      worker.endedAt = failedAt ?? Date.now();
      // Only while this node holds the turn.
      await this.options.db.query("update builder_dm_turns set worker = $2, updated_at = now() where id = $1 and lease_node = $3", [turn.id, JSON.stringify(worker), this.options.node]);
      if (worker.message) {
        const settled = record ?? { id: worker.request, state: "completed", status: "failed" as const };
        await this.options.rest.patch(`/channels/${turn.channel}/messages/${worker.message}`, { dm: true, dmSource: { kind: "camel-builder", person: turn.owner }, body: { content: BuilderDm.workerStatus(worker.bot, settled, !!this.options.paidCredits), allowed_mentions: NONE } })
          .catch(error => console.error(JSON.stringify({ type: "builder_dm_worker_line_failed", turn: turn.id, error: (error as Error).message })));
      }
    }
    while (!signal.aborted) {
      if (await camelRun.requestOrNull(turn.agent, turn.request, AbortSignal.any([signal, AbortSignal.timeout(40_000)]))) {
        turn.state = "running";
        await this.save(turn);
        return true;
      }
      if (Date.now() - worker.endedAt! > BUILDER_DM_LIMITS.noticeGraceMs) {
        turn.state = "ended";
        await this.save(turn);
        return false;
      }
      if (!await pause()) return false;
    }
    return false;
  }

  /**
   * A worker's status line once its run ended: how, and what it did (its output, docs/bot-worker.md). `paid`: paid
   * credits are on, so a run camelRun stopped for the person's credit says camel-builder's AI is used up for now; any
   * other spend limit (the tenant's monthly cap) keeps the daily limit's words.
   */
  static workerStatus(bot: string, record: RequestRecord, paid = false): string {
    const result = record.outcome?.result;
    const output = (result?.output ?? {}) as { checks?: string; saved?: boolean };
    const stopped = result?.stopped ?? record.stopped;
    if (result?.code === "aborted" || result?.code === "cancelled" || stopped === "aborted") return `⏹ **@${bot}**: stopped`;
    if (paid && creditStopped(result)) return `⏹ **@${bot}**: stopped, camel-builder's AI is used up for now`;
    if (stopped === "spend_limit" || result?.code === "spend_limit") return `⏹ **@${bot}**: stopped, camel-builder's own daily limit is used up`;
    if (record.status === "failed" || record.outcome?.error || result?.error) return `❌ **@${bot}**: couldn't finish`;
    const done = [output.checks === "passed" ? "checks passed" : output.checks === "failed" ? "checks failed" : null, output.saved ? "saved" : null].filter(Boolean);
    return `${output.checks === "failed" ? "⚠️" : "✅"} **@${bot}** updated${done.length ? ` · ${done.join(" · ")}` : ""}`;
  }

  /** A run of the turn ended: its answer written, then its cards posted (it waits on them), or the turn ended. */
  private async ended(turn: TurnRow, record: RequestRecord, stream: TurnStream, streamed: string, published: string[], saved: boolean) {
    const result = record.outcome?.result;
    const stopped = result?.stopped ?? record.stopped;
    if (record.status === "input_required" || stopped === "input_required") {
      await stream.finish(dmReply(streamed, this.options.publicUrl));
      if (stream.dmFailed) return this.endQuietly(turn);
      const shown = new Set(stream.presented);
      turn.state = "waiting";
      turn.stream = null;
      await this.save(turn);
      await this.postCards(turn, shown);
      return;
    }
    await this.closeCards(turn);
    if (result?.code === "superseded") {
      const text = dmReply(streamed, this.options.publicUrl);
      if (text) await stream.finish(text);
      else stream.close();
      turn.state = "ended";
      await this.save(turn);
      return;
    }
    // As shown: no closing "publish it?" when the Publish card follows (a save), no tables.
    const text = dmReply(result?.reply || streamed, this.options.publicUrl, saved);
    const failed = record.outcome?.error || (result?.error && !["aborted", "cancelled"].includes(String(result.code)));
    const { paidCredits } = this.options;
    const limitStop = stopped === "spend_limit" || result?.code === "spend_limit";
    // With paid credits on, camelRun's end-user credit stopped it, however camelRun says so (stopped mid-way, or refused
    // as it started: camel-builder's agent has no spend limit of its own, so a budget refusal is the person's): the free
    // AI's words and Discord's buy buttons are a message of their own, after what it wrote, never "Something went
    // wrong". Any other spend limit (the tenant's monthly cap) isn't the person's day: the daily limit's words, nothing to buy.
    const credit = endUserCredit(result);
    const used = paidCredits && (credit || refusedAtStart(record.outcome?.error) === "budget") ? await this.dayUsedFor(turn.owner) : null;
    const shown = used ? { text, note: text || stream.messages.length ? "stopped before it finished" : "" }
      : limitStop
      ? { text: text ? text : dailyBuilderLimit(this.options.builder.limits.dailyUsd), note: text ? "stopped: camel-builder's own daily limit is used up" : "" }
      : stopped === "turn_limit" || result?.code === "turn_limit" ? (text ? { text, note: `stopped: this answer reached its time limit. Say "continue" to go on.` } : { text: TURN_LIMIT_REPLY, note: "" })
      : result?.code === "aborted" || result?.code === "cancelled" ? { text, note: "Stopped." }
      : failed && providerRefusal(result?.error) ? { text, note: REFUSAL_MESSAGE }
      : failed ? { text, note: "Something went wrong answering this; try again." }
      : { text, note: "" };
    // An answer may be the image it presented alone.
    const written = shown.text.trim() || (shown.note || stream.hasFiles || used ? "" : NO_ANSWER_MESSAGE);
    // Its free AI nearly used up: a footnote on an answer that finished, once a day. For the person, never the model.
    const note = shown.note || (used ? "" : await this.options.builder.freeLow(turn.owner) ?? "");
    await stream.finish(written, note);
    if (stream.dmFailed) return this.endQuietly(turn);
    // Discord took none of it (the stream's edits failed): the answer as a message of its own, so a turn never ends
    // without a word.
    if (!stream.messages.length && !stream.hasFiles && (written || note)) {
      await this.say(turn.owner, turn.channel, clipText([written, note ? `-# ${note}` : ""].filter(Boolean).join("\n\n"), 1_900))
        .catch(error => console.error(JSON.stringify({ type: "builder_dm_answer_failed", turn: turn.id, error: (error as Error).message })));
    }
    if (used) {
      await this.sayUsed(turn.owner, turn.channel, used)
        .catch(error => console.error(JSON.stringify({ type: "builder_dm_answer_failed", turn: turn.id, error: (error as Error).message })));
    }
    turn.state = "ended";
    await this.save(turn);
    await this.offerAdd(turn, published);
    if (saved) await this.offerPublish(turn);
    console.log(JSON.stringify({ type: "builder_dm_turn_ended", turn: turn.id, stopped: stopped ?? null, error: failed ? String(result?.code ?? "failed") : null }));
  }

  /**
   * After a bot is published (released since the turn began, by a publish_bot call of it): while it is in no channel, a
   * card to add it to a server (/bots/:id/add: Discord's install screen, through sign-in when the browser has none);
   * and when it chats in DMs, Try it here.
   */
  private async offerAdd(turn: TurnRow, published: string[]) {
    for (const id of new Set(published)) {
      const { rows } = await this.options.db.query(`
        select d.bot, d.name from app_bots b join discord_bots d using (bot) join bot_releases r using (bot)
        where b.bot = $1 and b.owner = $2 and r.released_at >= $3`, [id, turn.owner, turn.created_at]);
      if (!rows[0]) continue;
      const bot = { id: rows[0].bot as string, name: rows[0].name as string };
      await this.addCard(turn.owner, turn.channel, bot)
        .catch(error => console.error(JSON.stringify({ type: "builder_dm_offer_failed", turn: turn.id, error: (error as Error).message })));
      await this.tryCard(turn.owner, turn.channel, bot)
        .catch(error => console.error(JSON.stringify({ type: "builder_dm_try_offer_failed", turn: turn.id, error: (error as Error).message })));
    }
  }

  /**
   * Try it here, for a bot just published that chats in DMs (src/discord/dm-chat.ts): its click (`cb:try:<bot>`) has
   * them talk to it in this DM. None without DM chats (dmChat).
   */
  private async tryCard(person: string, channel: Snowflake, bot: { id: string; name: string }) {
    if (!(await this.chatsHere(bot.id))) return;
    await this.say(person, channel, `**@${bot.name}** chats in DMs. Try it here. To come back, press **Back to camel-builder** on its message.`,
      [row([button("Try it here", ButtonStyle.primary, { customId: `cb:try:${bot.id}` })])]);
  }

  /**
   * Try it here (cb:try:<bot>), in the person's DM with the app: only the bot's owner, and only while it chats in DMs;
   * else they're told why. They talk to it from then on, with the switch box (counted `try_here`); already talking to
   * it, they're told so. Its own checks, as it is camel-builder's card, not a bot's message (dm-chat.ts checks those).
   */
  private async tryClick(interaction: RawInteraction, user: RawUser, id: string) {
    const { db, directory, dmChat } = this.options;
    const channel = interaction.channel_id ?? interaction.channel?.id;
    if (!dmChat || !channel || interaction.guild_id) return void await this.followUp(interaction, "This button works only in your DMs with camelBot.");
    const { rows: [owned] } = await db.query("select d.name from app_bots b join discord_bots d using (bot) where b.bot = $1 and b.owner = $2", [id, user.id]);
    if (!owned) return void await this.followUp(interaction, "This isn't your bot.");
    const name = owned.name as string;
    if (!(await directory.dmChats(id))) return void await this.followUp(interaction, `@${name} doesn't chat in DMs now.`);
    const was = await dmChat.switchTo(user.id, channel, id, "try_here");
    if (was === id) await this.followUp(interaction, `You're talking to @${name} already.`);
  }

  /** Whether people can talk to `bot` in this DM now: DM chats are on, and it chats in DMs (BotDirectory.dmChats). */
  private async chatsHere(bot: string): Promise<boolean> {
    return !!this.options.dmChat && await this.options.directory.dmChats(bot);
  }

  /**
   * The card to add a published bot to a server, when it is in no channel (one somewhere is where its person put it).
   * One that chats in DMs answers there with no server (Try it here follows), so this says only what a channel adds:
   * people in a server.
   */
  private async addCard(person: string, channel: Snowflake, bot: { id: string; name: string }) {
    if ((await this.options.directory.botGuilds(bot.id)).length) return;
    const url = this.options.addUrl?.(bot) ?? new URL(`/bots/${bot.id}/add`, this.options.publicUrl).toString();
    const lead = (await this.chatsHere(bot.id).catch(() => false))
      ? `**@${bot.name}** is published. People in a server can use it once it's in a channel there.`
      : `**@${bot.name}** is live, but it only answers in the channels it's added to.`;
    await this.say(person, channel, `${lead} Add it to one, or run \`/camel add bot:${bot.name}\` in your server.`, [row([button("Add to a channel", ButtonStyle.link, { url })])]);
  }

  /**
   * After a turn that saved code (or for `only` these bots: camel-builder's own Publish card for them closed unanswered):
   * for each of the owner's bots saved since the turn began whose code is now ahead of what's live (or never released),
   * a card to publish it as its next version, saying what that changes for people
   * using it (publishSummary), with the files changed behind a spoiler.
   */
  private async offerPublish(turn: TurnRow, only?: string[]) {
    const { bots } = this.options;
    if (!bots) return;
    const { rows } = only
      ? await this.options.db.query("select bot from app_bots where owner = $1 and bot = any($2)", [turn.owner, only])
      : await this.options.db.query("select bot from app_bots where owner = $1 and saved_at >= $2", [turn.owner, turn.created_at]);
    for (const { bot: id } of rows as Array<{ bot: string }>) {
      try {
        const bot = await bots.get(turn.owner, id);
        if (bot.releasedVersion !== null && !bot.draftChanged) continue;
        const changes = await bots.changes(id);
        const { nextVersion, files } = changes;
        const changed = files.slice(0, 6).map(file => `\`${file.path}\` ${file.change}`).join(", ") + (files.length > 6 ? `, and ${files.length - 6} more` : "");
        await this.say(turn.owner, turn.channel, clipText(`**Publish @${bot.name} as version ${nextVersion}?**\n-# ${publishSummary(bot, changes)}${changed ? `\n-# Details: ||${changed}||` : ""}`, 1900),
          [row([button(`Publish v${nextVersion}`, ButtonStyle.success, { customId: `cb:p:${id}` })])]);
      } catch (error) {
        console.error(JSON.stringify({ type: "builder_dm_publish_offer_failed", turn: turn.id, bot: id, error: (error as Error).message }));
      }
    }
  }

  /**
   * A click on a Publish card (cb:p:<bot>): the owner's own approval, so the bot's saved code is released, the card says
   * so, and a bot in no channel gets the card to add it. Anyone else's click, or a card already published, is told so.
   */
  private async publishClick(interaction: RawInteraction, user: RawUser, id: string) {
    const { bots, rest, applicationId } = this.options;
    if (!bots) return;
    try { await bots.owned(user.id, id); }
    catch { return void await this.followUp(interaction, "This isn't yours to publish."); }
    const edit = (content: string) => rest.patch(`/webhooks/${applicationId}/${interaction.token}/messages/@original`, { dm: !interaction.guild_id, dmSource: { kind: "camel-builder", person: user.id }, auth: false, body: { content, components: [], allowed_mentions: NONE } });
    const card = interaction.message?.content ?? "";
    const bot = await bots.get(user.id, id);
    if (bot.releasedVersion !== null && !bot.draftChanged) return void await edit(`${card}\n-# Already published: version ${bot.releasedVersion} is live`);
    let version: string;
    try { const released = await changesVia("discord", () => bots.release(id, undefined, user.id)); version = versionName(released.version, released.label); }
    catch (error) {
      const status = (error as { status?: number }).status;
      if (typeof status === "number" && status < 500) return void await this.followUp(interaction, clipText((error as Error).message, 1900));
      throw error;
    }
    await edit(`${card}\n✅ Published ${version} by ${user.global_name || user.username}`);
    const channel = interaction.channel_id ?? interaction.channel?.id;
    if (channel) {
      // Published either way: a card that fails is logged, never said as the publish failing.
      await this.addCard(user.id, channel, { id, name: bot.name })
        .catch(error => console.error(JSON.stringify({ type: "builder_dm_offer_failed", bot: id, error: (error as Error).message })));
      await this.tryCard(user.id, channel, { id, name: bot.name })
        .catch(error => console.error(JSON.stringify({ type: "builder_dm_try_offer_failed", bot: id, error: (error as Error).message })));
    }
  }

  /**
   * I agree on the Terms card (cb:t:<version>, `:g` after /camel create without an idea), by the DM's own person. The
   * Terms it showed are the current ones: their agreement (via discord, unless they agreed already, elsewhere or with
   * another click) and what waited are taken together under the lock that holds it, so a second click, here or on
   * another node, sends nothing. The card then says they agreed, without its button, and what waited goes to
   * camel-builder as one message (or /camel create's greeting). This click's agreement with nothing left to send (a
   * day old, or a card whose DM was never kept): the greeting, or a line asking them to send it again. The Terms
   * changed since: a new card with the current version first, then the old one says so; what waited keeps waiting.
   */
  private async termsClick(interaction: RawInteraction, user: RawUser, version: string, greet: boolean) {
    const { db, rest, applicationId } = this.options;
    // The card in place, without its button. It keeps the flags it was posted with (SUPPRESS_EMBEDS), and its links
    // are in <>, so no previews either way. One that can't be edited doesn't stop the rest.
    const edit = (content: string) => rest.patch(`/webhooks/${applicationId}/${interaction.token}/messages/@original`,
      { dm: !interaction.guild_id, dmSource: { kind: "camel-builder", person: user.id }, auth: false, body: { content, components: [], allowed_mentions: NONE } })
      .catch(error => console.error(JSON.stringify({ type: "builder_dm_terms_edit_failed", owner: user.id, error: (error as Error).message })));
    const channel = interaction.channel_id ?? interaction.channel?.id;
    if (!channel) return;
    await this.options.builder.discordUser(user, { locale: interaction.locale });
    if (version !== TERMS_VERSION && !await termsAgreed(db, user.id)) {
      // The new card first: should it fail, the old one still has its button.
      const { rows: [waits] } = await db.query("select count(*) filter (where kind = 'message')::int as messages, count(*) filter (where kind = 'idea')::int as ideas from builder_dm_waiting where owner = $1", [user.id]);
      const card = await this.termsCard(channel, user.id, waits?.messages ? "message" : waits?.ideas ? "idea" : "greet");
      await db.query("update builder_dm_waiting set card = $2 where owner = $1", [user.id, card]);
      await edit(TERMS_CHANGED);
      console.log(JSON.stringify({ type: "builder_dm_terms_changed", owner: user.id, version }));
      return;
    }
    const { recorded, going } = await transaction(db, async sql => {
      await BuilderDm.lockWaiting(sql, user.id);
      return { recorded: await agreeToTerms(db, user.id, "discord", sql), going: await BuilderDm.claim(sql, user.id) };
    });
    await edit(TERMS_AGREED);
    console.log(JSON.stringify({ type: "builder_dm_terms_agreed", owner: user.id, recorded, waited: going.length }));
    if (!going.length) {
      if (recorded) await this.say(user.id, channel, greet ? GREETING : SEND_AGAIN);
      return;
    }
    try { await this.deliver(user, going); }
    catch (error) {
      // Taken from the wait, but not passed on: theirs to send again.
      console.error(JSON.stringify({ type: "builder_dm_waited_failed", owner: user.id, error: (error as Error).message }));
      if (!dmDeliveryRefused(error)) await this.say(user.id, channel, SEND_AGAIN);
    }
  }

  /** Stop following and hand this node's turns to the others at once (a drain): they go on from their rows. */
  async stop() {
    // DMs held for the person's next one go now, before this node stops following turns.
    await Promise.all([...this.gathering.keys()].map(key => this.release(key)));
    this.stopped = true;
    clearTimeout(this.timer);
    for (const { controller } of this.following.values()) controller.abort();
    await Promise.allSettled([this.ticking, ...[...this.following.values()].map(entry => entry.done)]);
    await this.options.db.query("update builder_dm_turns set lease_until = now() where lease_node = $1 and state <> 'ended'", [this.options.node])
      .catch(error => console.error(JSON.stringify({ type: "builder_dm_release_failed", error: (error as Error).message })));
  }

  /**
   * Wait up to `maxMs` for turns currently followed on this node to settle, then release any unfinished leases cleanly.
   * Designed for stateless Cloudflare Workers Queue invocations.
   */
  async drainFor(maxMs: number): Promise<{ active: number }> {
    // Held for the whole wait, as Turns.runOne holds its turn: in a Worker job no tick renews them (send took part of the
    // lease before watch), and a lease that ran out while it waits is taken over, the turn then followed twice.
    await this.renew(Math.max(BUILDER_DM_LIMITS.leaseMs, maxMs + 15_000))
      .catch(error => console.error(JSON.stringify({ type: "builder_dm_renew_failed", error: (error as Error).message })));
    const pending = [...this.following.values()].map(entry => entry.done);
    if (pending.length) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>(resolve => setTimeout(resolve, maxMs)),
      ]);
    }
    const active = this.following.size;
    await this.stop();
    return { active };
  }

  /** As if the process died: stop everything at once, releasing nothing (tests of takeover). */
  /** Stop following, as a dead node would, without releasing leases; resolves once the tick under way is done. */
  crash(): Promise<void> {
    this.stopped = true;
    for (const held of this.gathering.values()) clearTimeout(held.timer);
    this.gathering.clear();
    clearTimeout(this.timer);
    for (const { controller } of this.following.values()) controller.abort();
    return this.ticking.catch(() => {});
  }
}
