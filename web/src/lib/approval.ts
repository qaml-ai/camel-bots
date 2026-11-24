import { translate as translateText } from "@/i18n";
import type { Bot, BotProfile, BotSecret } from "@/api/types";
import { ALL_CHANNELS, allChannelsWarning, otherServers, otherServersText, ownBindings, placeText } from "./binding";
import type { InputOutcome } from "./inputs";
import { templatePageList } from "@shared/card-answers";
import { pictureWords, toolName } from "./steps";
import { editorHostsWarning } from "./secrets";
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
  /** The editor invite's recipient and any warning that links to this bot's Secrets settings. */
  invite?: { who: string; hostsWarning?: string };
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
  /** false: its red button has no bin, as the page's own button for the same thing (turning a link off deletes nothing). */
  icon?: false;
  /** Pictures it would set, by the agent's path (set_bot_profile's picture and banner): the card shows them. */
  images?: Array<{ label: "Picture" | "Banner"; path: string }>;
}

/** What the card has read about the bot before the person approves the call. */
export interface ApprovalContext {
  secrets?: readonly Pick<BotSecret, "name" | "hosts">[];
  locale?: string;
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
    ...(displayName === undefined || (!displayName && !had("displayName")) ? [] : [displayName ? translateText("Name in Discord: “{value1}”", { value1: String(displayName) }) : translateText("Name in Discord: back to {value1}", { value1: String(name) })]),
    ...(bio === undefined || (!bio && !had("bio")) ? [] : [bio ? translateText("About me: “{value1}”", { value1: String(bio) }) : "About me: removed"]),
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

/**
 * Where a live bot answers: "mochi in #dice-tower", "and 2 more channels". Its own places only: in nothing but servers
 * other people added it to with its public link, "mochi in 2 other servers".
 */
function where(bot: CardBot, name: string): string | null {
  const [first, ...rest] = ownBindings(bot.bindings);
  if (!first) {
    const others = otherServers(bot.bindings);
    return others ? translateText("{value1} in {value2}{value3}", { value1: String(name), value2: otherServersText(others), value3: "" }) : null;
  }
  return translateText("{value1} in {value2}{value3}", { value1: String(name), value2: String(placeText(first)), value3: String((rest.length ? translateText(" and {value1} more {value2}", { value1: String(rest.length), value2: String((rest.length === 1 ? translateText("channel") : translateText("channels"))) }) : "")) });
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
          title: translateText("Put v{value1} of {value2} live again?", { value1: String(asked), value2: String(name) }),
          detail:
            bot?.status === "paused"
              ? translateText("v{value1} becomes its published version again. {value2} stays paused until you resume it.", { value1: String(asked), value2: String(name) })
              : live
                ? translateText("{value1} goes back to v{value2}.", { value1: String(live), value2: String(asked) })
                : translateText("v{value1} becomes its published version again.", { value1: String(asked) }),
          confirm: translateText("Publish v{value1}", { value1: String(asked) }),
          tone: "green",
          cancel: translateText("Not now"),
          busy: "Publishing…",
          done: translateText("You put v{value1} live again", { value1: String(asked) }),
          declined: translateText("Not published"),
          failed: translateText("Didn't publish"),
        };
      return {
        title: translateText("Publish {value1}'s changes?", { value1: String(name) }),
        detail:
          bot?.status === "paused"
            ? translateText("Makes its saved changes a new version. {value1} stays paused until you resume it.", { value1: String(name) })
            : live
              ? translateText("{value1} switches to its saved changes.", { value1: String(live) })
              : "Makes its saved changes a new version, ready to add to Discord.",
        confirm: "Publish",
        tone: "green",
        cancel: translateText("Not now"),
        busy: "Publishing…",
        done: made === null ? "You published it" : translateText("You published v{value1}", { value1: String(made) }),
        declined: translateText("Not published"),
        failed: translateText("Didn't publish"),
        note: unsaved,
      };
    }
    case "rollback_bot":
      return {
        title: asked === null ? translateText("Roll back {value1} to an earlier version?", { value1: String(name) }) : translateText("Roll back {value1} to v{value2}?", { value1: String(name), value2: String(asked) }),
        detail: translateText("{value1} uses {value2} in Discord right away. Saved data stays as it is; only the code goes back.", { value1: String(name), value2: String((asked === null ? translateText("it") : `v${asked}`)) }),
        confirm: translateText("Roll back"),
        tone: "blurple",
        cancel: translateText("Not now"),
        busy: translateText("Rolling back…"),
        done: asked === null ? "You rolled back" : made === null ? translateText("You rolled back to v{value1}", { value1: String(asked) }) : translateText("You rolled back to v{value1} (as v{value2})", { value1: String(asked), value2: String(made) }),
        declined: translateText("Kept the current version"),
        failed: translateText("Didn't roll back"),
      };
    case "uninstall": {
      // The channel by its name: from the bot while it's there, from the result once it's gone.
      const removed = result?.removed as { channelName?: unknown; guildName?: unknown } | undefined;
      if (args.channel === ALL_CHANNELS) {
        // Every channel of a server: it leaves the server.
        const server = bot?.bindings.find((binding) => binding.guildId === args.guild && binding.allChannels)?.guildName ?? (typeof removed?.guildName === "string" ? removed.guildName : null);
        const from = translateText("every channel of {value1}", { value1: String(server ?? translateText("that server")) });
        return {
          title: translateText("Remove {value1} from {value2}?", { value1: String(name), value2: String(from) }),
          detail: translateText("{value1} stops reading and answering in {value2}. Its code and data stay; you can add it back any time.", { value1: String(name), value2: String(server ?? translateText("that server")) }),
          confirm: translateText("Remove it"),
          tone: "danger",
          cancel: translateText("Keep it"),
          busy: "Removing…",
          done: translateText("You removed {value1} from {value2}", { value1: String(name), value2: String(from) }),
          declined: translateText("{value1} stays in {value2}", { value1: String(name), value2: String(from) }),
          failed: translateText("Didn't remove it"),
        };
      }
      const channel = typeof args.channel === "string" ? bot?.bindings.find((binding) => binding.channelId === args.channel) : undefined;
      const channelName = channel?.channelName ?? (typeof removed?.channelName === "string" ? removed.channelName : null);
      const guildName = channel?.guildName ?? (typeof removed?.guildName === "string" ? removed.guildName : null);
      const from = channelName ? `#${channelName}${guildName ? translateText(" on {value1}", { value1: String(guildName) }) : ""}` : "that channel";
      return {
        title: translateText("Remove {value1} from {value2}?", { value1: String(name), value2: String(from) }),
        detail: translateText("{value1} stops reading and answering in {value2}. Its other channels, code and data stay; you can add it back any time.", { value1: String(name), value2: String(from) }),
        confirm: translateText("Remove it"),
        tone: "danger",
        cancel: translateText("Keep it"),
        busy: "Removing…",
        done: translateText("You removed {value1} from {value2}", { value1: String(name), value2: String(from) }),
        declined: translateText("{value1} stays in {value2}", { value1: String(name), value2: String(from) }),
        failed: translateText("Didn't remove it"),
      };
    }
    case "add_all_channels": {
      // The server by its name: the result's, once it ran.
      const added = (result?.channels as Array<{ guildId?: unknown; guildName?: unknown; allChannels?: unknown }> | undefined)?.find((entry) => entry.guildId === args.guild && entry.allChannels);
      const server = typeof added?.guildName === "string" ? added.guildName : translateText("that server");
      return {
        title: translateText("Add {value1} to every channel of {value2}?", { value1: String(name), value2: String(server) }),
        detail: allChannelsWarning(name, bot?.app?.name ?? name, server),
        confirm: translateText("Add to every channel"),
        tone: "blurple",
        cancel: translateText("Not now"),
        busy: "Adding…",
        done: translateText("You added {value1} to every channel of {value2}", { value1: String(name), value2: String(server) }),
        declined: translateText("{value1} stays in its channels", { value1: String(name) }),
        failed: translateText("Didn't add it"),
      };
    }
    case "set_made_with": {
      const on = args.shown === true;
      return {
        title: on ? translateText("Put “Made with camelAI” back on {value1}?", { value1: name }) : translateText("Take “Made with camelAI” off {value1}?", { value1: name }),
        detail: on ? translateText("Its About me ends with “Made with camelAI · bots.camelai.com” again. Credits already spent on it aren't refunded.")
          : args.credits === 0 ? translateText("This is free right now, with camelBot Plus or time you already paid for.")
          : translateText("This takes 100 credits now, then 100 every 30 days while you have them. If they run out, the line comes back."),
        confirm: on ? translateText("Put it back") : translateText("Take it off"),
        tone: "blurple",
        cancel: translateText("Not now"),
        busy: on ? translateText("Putting it back…") : translateText("Taking it off…"),
        done: on ? translateText("You put “Made with camelAI” back on {value1}", { value1: name }) : translateText("You took “Made with camelAI” off {value1}", { value1: name }),
        declined: on ? translateText("Left {value1} without “Made with camelAI”", { value1: name }) : translateText("Kept “Made with camelAI” on {value1}", { value1: name }),
        failed: on ? translateText("Didn't put it back") : translateText("Didn't take it off"),
      };
    }
    case "enable_server_members": {
      // The app by its name: the result's, once it ran.
      const app = (result?.app as { name?: unknown } | undefined)?.name;
      const which = typeof app === "string" ? app : translateText("{value1}'s Discord app", { value1: String(name) });
      return {
        title: translateText("Let {value1} see members join and leave?", { value1: String(which) }),
        detail: translateText("Turns on Discord's Server Members intent for {value1}, so {value2} hears when people join and leave its servers (welcomes, auto-roles). It can then see who is in those servers.", { value1: String(which), value2: String(name) }),
        confirm: translateText("Turn it on"),
        tone: "blurple",
        cancel: translateText("Not now"),
        busy: translateText("Turning it on…"),
        done: translateText("You turned on Server Members for {value1}", { value1: String(which) }),
        declined: translateText("Left it off"),
        failed: translateText("Didn't turn it on"),
      };
    }
    case "remove_app": {
      // The app by its name: its bot's while it runs one, the result's once removed.
      const removed = (result?.removed as { name?: unknown } | undefined)?.name;
      const app = typeof removed === "string" ? removed : bot?.app?.name ?? "this Discord app";
      const deleted = bot?.app?.status === "deleted";
      return {
        title: translateText("Remove {value1} from Camel?", { value1: String(app) }),
        detail: bot
          ? translateText("{value1}{value2} moves to Camel's app, in no server: its code, versions and data stay, and you can add it to Discord again. {value3} stops counting toward your {value4} apps.", { value1: String((deleted ? translateText("{value1} was deleted on Discord. ", { value1: String(app) }) : "")), value2: String(name), value3: String(app), value4: String(MAX_APPS) })
          : translateText("{value1} stops counting toward your {value2} apps. Its commands are cleared; you can connect it again with its token if it still exists on Discord.", { value1: String(app), value2: String(MAX_APPS) }),
        confirm: translateText("Remove it"),
        tone: "danger",
        cancel: translateText("Keep it"),
        busy: "Removing…",
        done: translateText("You removed {value1}", { value1: String(app) }),
        declined: translateText("Kept {value1}", { value1: String(app) }),
        failed: translateText("Didn't remove it"),
      };
    }
    case "set_bot_profile": {
      // Its look in its servers on Camel's app: what changes, and where it shows.
      // The buttons every change card of camel-builder's has, here and in Discord DMs (src/app/builder-dm.ts, lookCard):
      // Change it / Not now, Remove it / Keep it.
      if (args.clear === true)
        return {
          title: translateText("Remove {value1}'s look in Discord?", { value1: String(name) }),
          // One result: camelBot, unless a server has another Camel bot, whose look may show there instead.
          detail: translateText("{value1} You can give it a look again any time.", { value1: String((context.shared === false ? translateText("Its servers show camelBot again.") : translateText("Its servers show camelBot again, unless another Camel bot there has a look."))) }),
          confirm: translateText("Remove it"),
          cancel: translateText("Keep it"),
          tone: "blurple",
          busy: "Removing…",
          done: translateText("You removed {value1}'s look", { value1: String(name) }),
          declined: translateText("Kept {value1}'s look", { value1: String(name) }),
          failed: translateText("Didn't remove its look"),
        };
      const { words, images } = lookChanges(args, name, context.current);
      const list = words.join(" · ");
      // Where it shows: only a server sure to show another bot's look is named, and only when there is one.
      const shows = context.elsewhere ? translateText("It shows in its servers, except in {value1}.", { value1: String(context.elsewhere) }) : "It shows in its servers.";
      return {
        title: translateText("Change {value1}'s look in Discord?", { value1: String(name) }),
        detail: translateText("{value1}{value2} DMs still show camelBot.", { value1: String((list ? `${list}${/[.!?]”?$/.test(list) ? "" : "."} ` : "")), value2: String(shows) }),
        confirm: translateText("Change it"),
        cancel: translateText("Not now"),
        tone: "blurple",
        busy: "Changing…",
        done: translateText("You changed {value1}'s look", { value1: String(name) }),
        declined: translateText("Look not changed"),
        failed: translateText("Didn't change its look"),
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
        title: translateText("{value1} {value2}'s {value3} in Discord?", { value1: String((removes ? translateText("Remove") : translateText("Change"))), value2: String(whose), value3: String(what) }),
        detail: translateText("Everyone sees the change on Discord, in every server {value1} is in.", { value1: String(whose) }),
        confirm: removes ? "Remove it" : "Change it",
        cancel: removes ? "Keep it" : "Not now",
        tone: "blurple",
        busy: removes ? "Removing…" : "Changing…",
        done: translateText("You {value1} {value2}'s {value3}", { value1: String((removes ? translateText("removed") : translateText("changed"))), value2: String(whose), value3: String(what) }),
        declined: translateText("Left {value1}'s {value2} as it was", { value1: String(whose), value2: String(what) }),
        failed: translateText("Didn't change {value1}'s {value2}", { value1: String(whose), value2: String(what) }),
        ...(images.length ? { images } : {}),
      };
    }
    case "delete_bot":
      return {
        title: translateText("Delete {value1}?", { value1: String(name) }),
        detail: translateText("This erases {value1} for good: its code, its versions and what it saved. It stops answering in Discord.", { value1: String(name) }),
        confirm: translateText("Delete {value1}", { value1: String(name) }),
        tone: "danger",
        cancel: translateText("Keep it"),
        busy: "Deleting…",
        done: translateText("You deleted {value1}", { value1: String(name) }),
        declined: translateText("Kept {value1}", { value1: String(name) }),
        failed: translateText("Didn't delete"),
      };
    case "update_templates": {
      const list = templatePageList(args.pages, context.locale ?? "en");
      return {
        title: translateText("Update {name}'s ready-made parts?", { name }),
        detail: [
          translateText("It gets the fixes its templates got since, and goes live in its servers. Your own changes stay. If its checks fail, {name} stays as it is.", { name }),
          ...(list ? [translateText("It also adds these dashboard pages: {list}.", { list })] : []),
        ].join(" "),
        confirm: translateText("Update it"), tone: "blurple", cancel: translateText("Not now"),
        busy: translateText("Updating…"), done: translateText("You updated {name}", { name }),
        declined: translateText("Not updated"), failed: translateText("Didn't update"),
      };
    }
    case "undo_template_update":
      return {
        title: translateText("Undo {name}'s last template update?", { name }),
        detail: translateText("{name} goes back to the code it had before, live in its servers as a new version.", { name }),
        confirm: translateText("Undo it"), tone: "blurple", cancel: translateText("Keep it"),
        busy: translateText("Undoing…"), done: translateText("You undid the update"),
        declined: translateText("Kept the update"), failed: translateText("Didn't undo it"),
      };
    case "invite_editor": {
      // A link for one Discord username, which works once, only for them (src/api/sharing.ts). The words are the Add an
      // editor dialog's (pages/discord/bot/sharing.tsx): what an editor can do, and who to add. Only a real username
      // shows; anything else the call holds is "them" (the server refuses it anyway).
      const given = String(result?.username ?? args.username ?? "").trim().replace(/^@/, "").toLowerCase();
      const who = /^(?!.*\.\.)[a-z0-9_.]{2,32}$/.test(given) ? `@${given}` : translateText("them");
      return {
        title: translateText("Let {who} edit {name}?", { who, name }),
        detail: [
          translateText("They can change anything in {name}, including its code, and publish it.", { name }),
          ...(context.secrets?.length ? [translateText("They can't see {name}'s secrets, like API keys, but code they add can use them.", { name })] : []),
          translateText("Only add someone you know."),
          translateText("The link works once, only for {who}, for 7 days.", { who }),
        ].join(" "),
        invite: { who, hostsWarning: editorHostsWarning(context.secrets ?? [], context.locale ?? "en") },
        confirm: translateText("Create link"),
        tone: "blurple",
        cancel: translateText("Not now"),
        busy: translateText("Creating link…"),
        done: translateText("You made a link for {who}", { who }),
        declined: translateText("No link made"),
        failed: translateText("Didn't make the link"),
      };
    }
    case "remove_bot_secret": {
      // A secret's name as the code reads it (ctx.secrets.NAME); anything else the call holds isn't shown.
      const secret = /^[A-Z][A-Z0-9_]{0,63}$/.test(String(args.name ?? "")) ? String(args.name) : translateText("this secret");
      return {
        title: translateText("Remove {secret} from {name}?", { secret, name }),
        detail: translateText("What {name} uses it for stops working now. This can't be undone. To use it again, add it again.", { name }),
        confirm: translateText("Remove it"),
        tone: "danger",
        cancel: translateText("Keep it"),
        busy: "Removing…",
        done: translateText("You removed {secret}", { secret }),
        declined: translateText("Kept {secret}", { secret }),
        failed: translateText("Didn't remove it"),
      };
    }
    case "turn_off_public_link": {
      // Share's "Anyone can add {name}" switch, off (src/api/public-links.ts). Turning it on stays on the Share tab,
      // whose window says what strangers' servers get first.
      // The words follow Share's own turn-off window's (pages/discord/bot/public-link.tsx), without its count: the card
      // knows only the servers that still have a channel of the bot's, and the removal acts on every server the link
      // added it to, so a count here could be wrong.
      const leave = args.leaveServers === true;
      return {
        title: translateText("Turn off {name}'s link?", { name }),
        detail: leave
          ? translateText("The link stops working now, and {name} is removed from every server that added it with the link.", { name })
          : translateText("The link stops working now. {name} stays in servers that already added it.", { name }),
        confirm: leave ? translateText("Turn off and remove") : translateText("Turn off"),
        tone: "danger",
        icon: false,
        cancel: translateText("Keep it on"),
        busy: translateText("Turning it off…"),
        done: translateText("You turned off {name}'s link", { name }),
        declined: translateText("Left the link on"),
        failed: translateText("Didn't turn it off"),
      };
    }
    default: {
      // Another tool that asks first: what it is, in words, and whom it's for.
      const what = toolName(tool).replace(/[_-]+/g, " ").trim();
      return {
        title: translateText("Allow “{value1}”?", { value1: String(what) }),
        detail: translateText("camel-builder wants to run this{value1}. It runs only if you allow it.", { value1: String((typeof args.bot === "string" ? translateText(" for {value1}", { value1: String(name) }) : "")) }),
        generic: true,
        confirm: "Allow",
        tone: "blurple",
        cancel: translateText("Not now"),
        busy: "Running…",
        done: translateText("You allowed it"),
        declined: translateText("Not allowed"),
        failed: translateText("It didn't work"),
      };
    }
  }
}


/** A card's call that closed without an answer, in plain words; null when it was answered (or still waits). */
export function closedWords(outcome: InputOutcome): string | null {
  if (outcome === "superseded") return translateText("Not answered: you sent a new message");
  if (outcome === "expired") return translateText("Not answered in time");
  if (outcome === "cancelled") return translateText("Stopped before you answered");
  return null;
}
