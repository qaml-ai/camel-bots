import type { Bot, BotProfile } from "@/api/types";
import { ALL_CHANNELS, allChannelsWarning, placeText } from "./binding";
import type { InputOutcome } from "./inputs";
import { pictureWords, toolName } from "./steps";
import { MAX_APPS } from "./app-setup";

export { pictureWords };

/**
 * An approval card's words (docs/discord-ui.md), written from the call itself, its tool and arguments (camelRun's
 * `detail.tool` and `detail.arguments`), never from the input's message ("Allow bot__publish_bot to run?") or the
 * model's: "Publish mochi's changes?", with what it does in plain words and the button that does it. The tools
 * (src/api/builder.ts): `publish_bot {bot, version?, summary?}`, `rollback_bot {bot, version}`, `delete_bot {bot}`
 * (which answers `{deleted: {id, name}}`), `remove_app {app}` (its bot, when it runs one, is the card's bot; it answers
 * `{removed: {id, name}, bot?}`), `set_bot_profile {bot, displayName?, bio?, avatar?, banner?, clear?}` (its look in
 * Discord: "" or "none" removes a field; the pictures it sets are shown, and `context` says where another bot's look
 * shows and what it has now); any other tool that asks gets a plain "Allow …?".
 */
export interface ApprovalWords {
  title: string;
  detail: string;
  /** Only a tool with no words of its own (the plain "Allow …?"): the card shows what it would run with, as it is. */
  generic?: true;
  /** The button that lets it run, and its colour. */
  confirm: string;
  tone: "green" | "blurple" | "danger";
  /** The button that says no: Not now, or Keep it for what takes something away. The Discord DM card's are the same. */
  cancel: string;
  /** While it runs. */
  busy: string;
  /** Once it ran. */
  done: string;
  /** Not now, or the person said no. */
  declined: string;
  /** It ran and failed. */
  failed: string;
  /** Once it ran, anything else worth knowing ("Changes since the last save aren't in it."). */
  note?: string;
  /** Pictures it would set, by the agent's path (set_bot_profile's picture and banner): the card shows them. */
  images?: Array<{ label: "Picture" | "Banner"; path: string }>;
}

/**
 * What the card knows besides the call (set_bot_profile; lib/look-shown.ts), as the Discord DM card does
 * (src/app/builder-dm.ts, lookContext). Each left out when it isn't known: the card then says everything.
 */
export interface ApprovalContext {
  /**
   * The servers that will still show another Camel bot's look: for a bot with a look already, those that show another
   * now (`otherLooks`); for its first look, those where another bot with a look counts as added first, an unknown
   * add time counting as first (`otherLooksOnceSet`, the server's `withLook`).
   */
  elsewhere?: string | null;
  /** Whether it's in a server with another Camel bot, whose look may show there once its own is removed. */
  shared?: boolean;
  /** Its look now (null: none), so removing what it doesn't have is left out: no "Banner: removed" without a banner. */
  current?: Pick<BotProfile, "displayName" | "bio" | "avatarUrl" | "bannerUrl"> | null;
}

type CardBot = Pick<Bot, "name" | "status" | "bindings" | "releasedVersion"> & Partial<Pick<Bot, "app">>;

/** The bot a result names: `bot: {name}` first in camel-builder's results, or `deleted: {name}` for a bot it deleted. */
function resultName(result: Record<string, unknown> | undefined): string | null {
  for (const key of ["bot", "deleted"]) {
    const name = (result?.[key] as { name?: unknown } | undefined)?.name;
    if (typeof name === "string") return name;
  }
  return null;
}

/**
 * What set_bot_profile changes, in words: `Name in Discord: “Mochi the Dice Goblin” · About me: removed`, and the
 * pictures it sets, which the card shows. A picture or banner is a file's path, or "none"; a name or About me of ""
 * goes back to none. Removing what it doesn't have (`current`) isn't a change, so it's left out.
 */
function lookChanges(args: Record<string, unknown>, name: string, current: ApprovalContext["current"]): { words: string[]; images: NonNullable<ApprovalWords["images"]> } {
  const text = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : undefined);
  // Its look unknown: every line.
  const had = (field: keyof NonNullable<ApprovalContext["current"]>) => current === undefined || !!current?.[field];
  const displayName = text(args.displayName);
  const bio = text(args.bio);
  const images: NonNullable<ApprovalWords["images"]> = [];
  const words = [
    ...(displayName === undefined || (!displayName && !had("displayName")) ? [] : [displayName ? `Name in Discord: “${displayName}”` : `Name in Discord: back to ${name}`]),
    ...(bio === undefined || (!bio && !had("bio")) ? [] : [bio ? `About me: “${bio}”` : "About me: removed"]),
  ];
  for (const [label, value, field, gone] of [
    ["Picture", args.avatar, "avatarUrl", "Picture: removed, so camelBot's picture shows"],
    ["Banner", args.banner, "bannerUrl", "Banner: removed"],
  ] as const) {
    if (value === "none") {
      if (had(field)) words.push(gone);
    } else if (typeof value === "string") images.push({ label, path: value });
  }
  return { words, images };
}

/** Where a live bot answers: "mochi in #dice-tower", "and 2 more channels". */
function where(bot: CardBot, name: string): string | null {
  const [first, ...rest] = bot.bindings;
  if (!first) return null;
  return `${name} in ${placeText(first)}${rest.length ? ` and ${rest.length} more ${rest.length === 1 ? "channel" : "channels"}` : ""}`;
}

export function approvalWords(tool: string, args: Record<string, unknown>, bot: CardBot | null, result?: Record<string, unknown>, context: ApprovalContext = {}): ApprovalWords {
  const name = bot?.name ?? resultName(result) ?? "this bot";
  const asked = typeof args.version === "number" ? args.version : null;
  // The version it made: the tools answer with the version itself ({version, …}); a number, as some did.
  const version = result?.version as { version?: unknown } | number | undefined;
  const made = typeof version === "number" ? version : typeof version?.version === "number" ? version.version : null;
  // A release is built from the saved code: a draft with changes since isn't in it.
  const unsaved = result?.unsavedDraft === true ? "Changes since the last save aren't in it." : undefined;
  const live = bot ? where(bot, name) : null;
  switch (toolName(tool)) {
    case "publish_bot": {
      // An earlier version, live again.
      if (asked !== null)
        return {
          title: `Put v${asked} of ${name} live again?`,
          detail:
            bot?.status === "paused"
              ? `v${asked} becomes its published version again. ${name} stays paused until you resume it.`
              : live
                ? `${live} goes back to v${asked}.`
                : `v${asked} becomes its published version again.`,
          confirm: `Publish v${asked}`,
          tone: "green",
          cancel: "Not now",
          busy: "Publishing…",
          done: `You put v${asked} live again`,
          declined: "Not published",
          failed: "Didn't publish",
        };
      return {
        title: `Publish ${name}'s changes?`,
        detail:
          bot?.status === "paused"
            ? `Makes its saved changes a new version. ${name} stays paused until you resume it.`
            : live
              ? `${live} switches to its saved changes.`
              : "Makes its saved changes a new version, ready to add to Discord.",
        confirm: "Publish",
        tone: "green",
        cancel: "Not now",
        busy: "Publishing…",
        done: made === null ? "You published it" : `You published v${made}`,
        declined: "Not published",
        failed: "Didn't publish",
        note: unsaved,
      };
    }
    case "rollback_bot":
      return {
        title: asked === null ? `Roll back ${name} to an earlier version?` : `Roll back ${name} to v${asked}?`,
        detail: `${name} uses ${asked === null ? "it" : `v${asked}`} in Discord right away. Saved data stays as it is; only the code goes back.`,
        confirm: "Roll back",
        tone: "blurple",
        cancel: "Not now",
        busy: "Rolling back…",
        done: asked === null ? "You rolled back" : made === null ? `You rolled back to v${asked}` : `You rolled back to v${asked} (as v${made})`,
        declined: "Kept the current version",
        failed: "Didn't roll back",
      };
    case "uninstall": {
      // The channel by its name: from the bot while it's there, from the result once it's gone.
      const removed = result?.removed as { channelName?: unknown; guildName?: unknown } | undefined;
      if (args.channel === ALL_CHANNELS) {
        // Every channel of a server: it leaves the server.
        const server = bot?.bindings.find((binding) => binding.guildId === args.guild && binding.allChannels)?.guildName ?? (typeof removed?.guildName === "string" ? removed.guildName : null);
        const from = `every channel of ${server ?? "that server"}`;
        return {
          title: `Remove ${name} from ${from}?`,
          detail: `${name} stops reading and answering in ${server ?? "that server"}. Its code and data stay; you can add it back any time.`,
          confirm: "Remove it",
          tone: "danger",
          cancel: "Keep it",
          busy: "Removing…",
          done: `You removed ${name} from ${from}`,
          declined: `${name} stays in ${from}`,
          failed: "Didn't remove it",
        };
      }
      const channel = typeof args.channel === "string" ? bot?.bindings.find((binding) => binding.channelId === args.channel) : undefined;
      const channelName = channel?.channelName ?? (typeof removed?.channelName === "string" ? removed.channelName : null);
      const guildName = channel?.guildName ?? (typeof removed?.guildName === "string" ? removed.guildName : null);
      const from = channelName ? `#${channelName}${guildName ? ` on ${guildName}` : ""}` : "that channel";
      return {
        title: `Remove ${name} from ${from}?`,
        detail: `${name} stops reading and answering in ${from}. Its other channels, code and data stay; you can add it back any time.`,
        confirm: "Remove it",
        tone: "danger",
        cancel: "Keep it",
        busy: "Removing…",
        done: `You removed ${name} from ${from}`,
        declined: `${name} stays in ${from}`,
        failed: "Didn't remove it",
      };
    }
    case "add_all_channels": {
      // The server by its name: the result's, once it ran.
      const added = (result?.channels as Array<{ guildId?: unknown; guildName?: unknown; allChannels?: unknown }> | undefined)?.find((entry) => entry.guildId === args.guild && entry.allChannels);
      const server = typeof added?.guildName === "string" ? added.guildName : "that server";
      return {
        title: `Add ${name} to every channel of ${server}?`,
        detail: allChannelsWarning(name, bot?.app?.name ?? name, server),
        confirm: "Add to every channel",
        tone: "blurple",
        cancel: "Not now",
        busy: "Adding…",
        done: `You added ${name} to every channel of ${server}`,
        declined: `${name} stays in its channels`,
        failed: "Didn't add it",
      };
    }
    case "enable_server_members": {
      // The app by its name: the result's, once it ran.
      const app = (result?.app as { name?: unknown } | undefined)?.name;
      const which = typeof app === "string" ? app : `${name}'s Discord app`;
      return {
        title: `Let ${which} see members join and leave?`,
        detail: `Turns on Discord's Server Members intent for ${which}, so ${name} hears when people join and leave its servers (welcomes, auto-roles). It can then see who is in those servers.`,
        confirm: "Turn it on",
        tone: "blurple",
        cancel: "Not now",
        busy: "Turning it on…",
        done: `You turned on Server Members for ${which}`,
        declined: "Left it off",
        failed: "Didn't turn it on",
      };
    }
    case "remove_app": {
      // The app by its name: its bot's while it runs one, the result's once removed.
      const removed = (result?.removed as { name?: unknown } | undefined)?.name;
      const app = typeof removed === "string" ? removed : bot?.app?.name ?? "this Discord app";
      const deleted = bot?.app?.status === "deleted";
      return {
        title: `Remove ${app} from Camel?`,
        detail: bot
          ? `${deleted ? `${app} was deleted on Discord. ` : ""}${name} moves to Camel's app, in no server: its code, versions and data stay, and you can add it to Discord again. ${app} stops counting toward your ${MAX_APPS} apps.`
          : `${app} stops counting toward your ${MAX_APPS} apps. Its commands are cleared; you can connect it again with its token if it still exists on Discord.`,
        confirm: "Remove it",
        tone: "danger",
        cancel: "Keep it",
        busy: "Removing…",
        done: `You removed ${app}`,
        declined: `Kept ${app}`,
        failed: "Didn't remove it",
      };
    }
    case "set_bot_profile": {
      // Its look in its servers on Camel's app: what changes, and where it shows.
      // The buttons every change card of camel-builder's has, here and in Discord DMs (src/app/builder-dm.ts, lookCard):
      // Change it / Not now, Remove it / Keep it.
      if (args.clear === true)
        return {
          title: `Remove ${name}'s look in Discord?`,
          // One result: camelBot, unless a server has another Camel bot, whose look may show there instead.
          detail: `${context.shared === false ? "Its servers show camelBot again." : "Its servers show camelBot again, unless another Camel bot there has a look."} You can give it a look again any time.`,
          confirm: "Remove it",
          cancel: "Keep it",
          tone: "blurple",
          busy: "Removing…",
          done: `You removed ${name}'s look`,
          declined: `Kept ${name}'s look`,
          failed: "Didn't remove its look",
        };
      const { words, images } = lookChanges(args, name, context.current);
      const list = words.join(" · ");
      // Where it shows: only a server sure to show another bot's look is named, and only when there is one.
      const shows = context.elsewhere ? `It shows in its servers, except in ${context.elsewhere}.` : "It shows in its servers.";
      return {
        title: `Change ${name}'s look in Discord?`,
        detail: `${list ? `${list}${/[.!?]”?$/.test(list) ? "" : "."} ` : ""}${shows} DMs still show camelBot.`,
        confirm: "Change it",
        cancel: "Not now",
        tone: "blurple",
        busy: "Changing…",
        done: `You changed ${name}'s look`,
        declined: "Look not changed",
        failed: "Didn't change its look",
        ...(images.length ? { images } : {}),
      };
    }
    case "set_app_pictures": {
      // Its own app's look, everywhere on Discord: the picture, the banner or both (each a file, or "none").
      const { what, removes } = pictureWords(args);
      const app = bot?.app?.name ?? (result?.app as { name?: unknown } | undefined)?.name;
      const whose = bot || resultName(result) ? name : typeof app === "string" ? app : name;
      // The pictures it sets, which the card shows (as set_bot_profile's card does); "none" is in the words.
      const images = ([["Picture", args.avatar], ["Banner", args.banner]] as const).flatMap(([label, path]) => (typeof path === "string" && path !== "none" ? [{ label, path }] : []));
      // The same buttons as the Discord DM card's (src/app/builder-dm.ts).
      return {
        title: `${removes ? "Remove" : "Change"} ${whose}'s ${what} in Discord?`,
        detail: `Everyone sees the change on Discord, in every server ${whose} is in.`,
        confirm: removes ? "Remove it" : "Change it",
        cancel: removes ? "Keep it" : "Not now",
        tone: "blurple",
        busy: removes ? "Removing…" : "Changing…",
        done: `You ${removes ? "removed" : "changed"} ${whose}'s ${what}`,
        declined: `Left ${whose}'s ${what} as it was`,
        failed: `Didn't change ${whose}'s ${what}`,
        ...(images.length ? { images } : {}),
      };
    }
    case "delete_bot":
      return {
        title: `Delete ${name}?`,
        detail: `This erases ${name} for good: its code, its versions and what it saved. It stops answering in Discord.`,
        confirm: `Delete ${name}`,
        tone: "danger",
        cancel: "Keep it",
        busy: "Deleting…",
        done: `You deleted ${name}`,
        declined: `Kept ${name}`,
        failed: "Didn't delete",
      };
    default: {
      // Another tool that asks first: what it is, in words, and whom it's for.
      const what = toolName(tool).replace(/[_-]+/g, " ").trim();
      return {
        title: `Allow “${what}”?`,
        detail: `camel-builder wants to run this${typeof args.bot === "string" ? ` for ${name}` : ""}. It runs only if you allow it.`,
        generic: true,
        confirm: "Allow",
        tone: "blurple",
        cancel: "Not now",
        busy: "Running…",
        done: "You allowed it",
        declined: "Not allowed",
        failed: "It didn't work",
      };
    }
  }
}


/** A card's call that closed without an answer, in plain words; null when it was answered (or still waits). */
export function closedWords(outcome: InputOutcome): string | null {
  if (outcome === "superseded") return "Not answered: you sent a new message";
  if (outcome === "expired") return "Not answered in time";
  if (outcome === "cancelled") return "Stopped before you answered";
  return null;
}
