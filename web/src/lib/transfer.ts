import { tierLimitCounts, tierLimitWords } from "@shared/tier-limit-words";
import { translate } from "@/i18n";
import type { Bot, BotTransfer, LastTransfer, TransferOutcome, TransferProblem, TransferProblemCode } from "@/api/types";

/**
 * A transfer of a bot's ownership in words (src/api/bot-transfers.ts, docs/discord-ui.md): what changes for its owner,
 * what the editor it's for takes on, and what stops it, each with its way out. Only the lines that apply, each a
 * sentence or two, naming the bot and the person; counts and dates in plain words.
 */

type Person = Pick<BotTransfer["from"], "name" | "username">;

/** Their display name, else their @username, else "Discord user", as the Editors tab says them. */
export const personName = (person: Person) => person.name ?? (person.username ? `@${person.username}` : translate("Discord user"));

/** The address that opens it for the editor it's for: their review, over the bot's page (`bot_page` open=transfer). */
export const transferLink = (botId: string, origin = window.location.origin) => `${origin}/bots/${encodeURIComponent(botId)}?open=transfer`;

/** A day as a countdown names it ("Dec 4"), in the viewer's language, on one line. */
export const shortDate = (iso: string, locale = "en") =>
  // Without an abbreviation's last dot ("dez."), which a sentence's own would double.
  new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(iso)).replace(/\.$/, "").replace(/ /g, "\u00a0");
/**
 * When a transfer ends (or it can move again), on this computer's clock: the day ("Dec 5"), and the time too when
 * that's before 6 in the morning ("Dec 5, 12:30 AM"), so "by Dec 5" never promises a day that is nearly all gone.
 */
export function endsOn(iso: string, locale = "en") {
  const at = new Date(iso);
  if (at.getHours() >= 6) return shortDate(iso, locale);
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at).replace(/ /g, "\u00a0");
}

/**
 * What the owner types to confirm: the new owner's Discord username (a skimmer gets the person wrong, not the bot), else
 * the bot's name. Matched trimmed, in any case, an @ before it dropped (as the server's `confirm`).
 */
export const confirmWord = (person: Pick<Person, "username">, botName: string) => person.username ?? botName;
const typedWord = (typed: string) => typed.trim().replace(/^@+/, "").toLowerCase();
export const confirmMatches = (typed: string, word: string) => typedWord(typed) === word.toLowerCase();
/** What's typed can't become the word any more: said at once, never while it's on its way there. */
export const confirmOffTrack = (typed: string, word: string) => !!typedWord(typed) && !word.toLowerCase().startsWith(typedWord(typed));

/** Names as the language lists them: "Mia and Max", or past two "Mia and 3 others". */
export function namesList(names: string[], locale = "en"): string {
  const shown = names.length <= 2 ? names : [names[0]!, translate("{count} others", { count: names.length - 1 })];
  return new Intl.ListFormat(locale, { type: "conjunction" }).format(shown);
}

/** A line of what changes, with the mark beside it (transfer.tsx draws each); `action`: a link after its words. */
export interface ChangeLine {
  icon: "owner" | "editor" | "ai" | "moves" | "secrets" | "app" | "links" | "madeWith" | "undo";
  text: string;
  action?: "secrets";
}

/** "You", then the other editors who stay, as the language lists them: "You and Mia", "You, Mia, and 2 others". */
function youAnd(others: string[], locale: string) {
  const shown = others.length <= 2 ? others : [others[0]!, translate("{count} others", { count: others.length - 1 })];
  return new Intl.ListFormat(locale, { type: "conjunction" }).format([translate("You"), ...shown]);
}

/**
 * What changes once `person` accepts, for the owner who sends it. `others`: the other editors' names, who stay;
 * `secrets`: how many of its secrets they added (their keys, unseen), `otherSecrets` how many others did (earlier owners,
 * editors); `links`: editor links nobody used, which stop working;
 * `madeWithHidden`: its "Made with camelAI" line is hidden now, so it may come back (their plan decides).
 */
export function ownerLines(bot: Pick<Bot, "name" | "app">, person: string, { others, secrets, otherSecrets = 0, links, madeWithHidden, locale = "en" }: {
  others: string[]; secrets: number; otherSecrets?: number; links: boolean; madeWithHidden: boolean; locale?: string;
}): ChangeLine[] {
  const name = bot.name;
  const lines: ChangeLine[] = [
    { icon: "owner", text: translate("{person} becomes the owner of {name}.", { person, name }) },
    {
      icon: "editor",
      text: others.length
        ? translate("{names} stay editors and can still build and publish it. Only {person} can delete it or change its editors and secrets, and they can remove any of you.", { names: youAnd(others, locale), person })
        : translate("You stay an editor and can still build and publish it. Only {person} can delete it or change its editors and secrets, and they can remove you.", { person }),
    },
    { icon: "ai", text: translate("Its AI uses {person}'s free AI and credits, not yours.", { person }) },
    { icon: "moves", text: translate("Its Discord servers, settings, data and code go with it.") },
  ];
  // What it costs them is the point: their keys go on being used (and paid for) after the accept. They stay theirs to
  // remove, as an editor too (whoever sets a secret can remove it while they can open the bot).
  const yours = secrets === 1 ? translate("Its secret (like an API key) is yours. {name} keeps using it after {person} accepts, so you pay for anything it costs until {person} replaces it. You can remove it any time in Settings, and it's removed if you stop being an editor. {person} can't see it.", { name, person })
    : secrets > 1 ? translate("Its {count} secrets (like API keys) are yours. {name} keeps using them after {person} accepts, so you pay for anything they cost until {person} replaces them. You can remove them any time in Settings, and they're removed if you stop being an editor. {person} can't see them.", { count: secrets, name, person })
    : null;
  const theirs = otherSecretsWords(otherSecrets, !yours, name);
  if (yours || theirs) lines.push({ icon: "secrets", action: "secrets", text: [yours, theirs].filter(Boolean).join(" ") });
  if (bot.app) lines.push({ icon: "app", text: translate("Its Discord app, {app}, becomes {person}'s here. Nothing changes in the Discord Developer Portal.", { app: bot.app.name, person }) });
  if (links) lines.push({ icon: "links", text: translate("Editor links you made that nobody used stop working.") });
  // Whether it does depends on their plan, which isn't the owner's to know.
  if (madeWithHidden) lines.push({ icon: "madeWith", text: translate("The “Made with camelAI” line may come back, depending on {person}'s plan.", { person }) });
  return lines;
}

/**
 * Secrets someone else added (earlier owners, editors): they stay with it. `alone`: the line says nothing else, so it
 * names what they are.
 */
function otherSecretsWords(count: number, alone: boolean, name: string): string | null {
  if (count <= 0) return null;
  if (alone) return count === 1
    ? translate("Its secret (like an API key) was added by someone else, and it stays with {name}.", { name })
    : translate("Its {count} secrets (like API keys) were added by someone else, and they stay with {name}.", { count, name });
  return count === 1 ? translate("1 more secret, added by someone else, also stays.") : translate("{count} more secrets, added by someone else, also stay.", { count });
}

/**
 * What the editor it's for takes on if they accept, from `owner`. `others`: the editors besides them and the owner, who
 * stay too. The transfer's `facts`: its secrets (the owner's keys), its own app, its AI's last 7 days, the "Made with
 * camelAI" line. `freeAi`: their bots' free AI in credits, when the page knows it (the usage card's), a day's or, with
 * `period` "month", a month's shared with camel-builder (none with a paid plan, which replaces it).
 */
export function recipientLines(bot: Pick<Bot, "name">, owner: string, facts: BotTransfer["facts"], { others, freeAi = null, locale = "en", period = "day" }: {
  others: string[]; freeAi?: number | null; locale?: string; period?: "day" | "month";
}): ChangeLine[] {
  const name = bot.name;
  const staying = [owner, ...others];
  const number = (value: number) => new Intl.NumberFormat(locale).format(Math.round(value));
  const used = facts.credits7d;
  const daily = used === null ? 0 : Math.round(used / 7);
  // Who pays first, then how it pays (their free AI, then credits), then what it has cost lately.
  const ai = [
    translate("You pay for its AI from now on."),
    period === "month"
      ? freeAi ? translate("It uses your free AI first ({credits} credits a month, shared by camel-builder and your bots), then your credits.", { credits: number(freeAi) })
        : freeAi === 0 ? translate("It uses your credits.") : translate("It uses your free AI first, then your credits.")
      : freeAi ? translate("It uses your free AI first ({credits} credits a day across your bots), then your credits.", { credits: number(freeAi) }) : translate("It uses your free AI first, then your credits."),
    ...(used === null ? []
      : used === 0 ? [translate("It hasn't used any AI in the last 7 days.")]
      : daily >= 1 ? [translate("In the last 7 days it used about {credits} credits (about {daily} a day).", { credits: number(used), daily: number(daily) })]
      : [translate("In the last 7 days it used about {credits} credits.", { credits: number(used) })]),
  ];
  const lines: ChangeLine[] = [
    { icon: "owner", text: translate("You own {name}. Only you can delete it or change its editors and secrets.", { name }) },
    // Right after who owns it: there's no going back for the one who sends it.
    { icon: "undo", text: translate("{owner} can't undo this. 7 days after you accept, you can transfer it to someone else, or back to {owner}.", { owner }) },
    {
      icon: "editor",
      text: staying.length > 1
        ? translate("{names} stay editors, so they can still change and publish {name}. You can remove them.", { names: namesList(staying, locale), name })
        : translate("{owner} stays an editor, so they can still change and publish {name}. You can remove them.", { owner, name }),
    },
    { icon: "ai", text: ai.join(" ") },
    { icon: "moves", text: translate("Its Discord servers, settings, data and code come with it.") },
  ];
  // The sender's keys, by name; any others (added by earlier owners or editors) stay too.
  const sent = facts.senderSecrets;
  const owners = sent === 1 ? translate("Its secret (like an API key) belongs to {owner}. {name} keeps using it, and nobody can see its value. {owner} can remove it, and it goes if {owner} stops being an editor. Replace it with your own soon.", { owner, name })
    : sent > 1 ? translate("Its {count} secrets (like API keys) belong to {owner}. {name} keeps using them, and nobody can see their values. {owner} can remove them, and they go if {owner} stops being an editor. Replace them with your own soon.", { count: sent, owner, name })
    : null;
  const rest = otherSecretsWords(Math.max(0, facts.secrets - sent), !owners, name);
  if (owners || rest) lines.push({ icon: "secrets", text: [owners, rest].filter(Boolean).join(" ") });
  if (facts.appName) lines.push({ icon: "app", text: translate("Its Discord app, {app}, becomes yours here. {owner} can still change it in the Developer Portal, including turning it off, since you're both on its team.", { app: facts.appName, owner }) });
  if (facts.madeWithReturns) lines.push({ icon: "madeWith", text: translate("“Made with camelAI” shows in its answers, unless you turn it off.") });
  return lines;
}

/**
 * The way out of a problem: rename (the bot, or the recipient's own bot of that name), the Developer Portal's Teams
 * page, or checking again once it's fixed elsewhere.
 */
export type ProblemFix = "rename" | "portal" | "retry";
/**
 * `short`: the one line under an editor's name in the owner's list, before sending; `wait`: it passes by itself (a
 * call, a payment), so it's a wait, not something to fix.
 */
export interface ProblemWords { title: string; text: string; short: string; fix?: ProblemFix; wait?: boolean }

/** The problems that pass by themselves (a call, a payment going through): a wait, never something to fix. */
export const acceptOnly = (code: TransferProblemCode) => code === "voice_live" || code === "made_with_renewing";

/**
 * A limit, said to the editor it's for with their own numbers: what this bot brings (`adds`), what their bots have
 * already, the cap, and how many to remove. Null without them (an older server), or when removing from their own
 * bots couldn't fix it.
 */
function limitWords(problem: TransferProblem, name: string): string | null {
  const { count, limit, adds } = problem;
  if (count === undefined || limit === undefined || adds === undefined || adds > limit || count <= limit) return null;
  const values = { name, adds, have: count - adds, limit, over: count - limit };
  // The cap for what bots do in other people's servers and DMs, a part of the whole.
  if (problem.scope === "others" && problem.code === "over_feeds") return adds === 1
    ? translate("{name} watches 1 feed for other people's servers and DMs. Your bots already watch {have} there, and one account can have {limit} in all for other people. Remove {over} from your bots, then check again.", values)
    : translate("{name} watches {adds} feeds for other people's servers and DMs. Your bots already watch {have} there, and one account can have {limit} in all for other people. Remove {over} from your bots, then check again.", values);
  if (problem.scope === "others" && problem.code === "over_twitch") return adds === 1
    ? translate("{name} follows 1 Twitch channel for other people's servers and DMs. Your bots already follow {have} there, and one account can follow {limit} in all for other people. Remove {over} from your bots, then check again.", values)
    : translate("{name} follows {adds} Twitch channels for other people's servers and DMs. Your bots already follow {have} there, and one account can follow {limit} in all for other people. Remove {over} from your bots, then check again.", values);
  switch (problem.code) {
    case "over_feeds":
      return adds === 1
        ? translate("{name} watches 1 feed (a site it checks for new posts). Your bots already watch {have}, and one account can have {limit} in all. Remove {over} from your bots, then check again.", values)
        : translate("{name} watches {adds} feeds (sites it checks for new posts). Your bots already watch {have}, and one account can have {limit} in all. Remove {over} from your bots, then check again.", values);
    case "over_twitch":
      return adds === 1
        ? translate("{name} follows 1 Twitch channel. Your bots already follow {have}, and one account can follow {limit} in all. Remove {over} from your bots, then check again.", values)
        : translate("{name} follows {adds} Twitch channels. Your bots already follow {have}, and one account can follow {limit} in all. Remove {over} from your bots, then check again.", values);
    case "over_webhooks":
      return adds === 1
        ? translate("{name} has 1 webhook (a link other services use to send it messages). Your bots already have {have}, and one account can have {limit} in all. Remove {over} in your bots' Settings, then check again.", values)
        : translate("{name} has {adds} webhooks (links other services use to send it messages). Your bots already have {have}, and one account can have {limit} in all. Remove {over} in your bots' Settings, then check again.", values);
    case "over_apps":
      return translate("{name} has its own Discord app. You already have {have} here, and one account can have {limit}. Remove one you don't use, then check again.", values);
    default:
      return null;
  }
}

/**
 * A problem, as `side` sees it: the editor it's for (who can fix most now) or its owner (before sending, or while it
 * waits: what the editor will need to do before they can accept, never a reason not to send). `person`: the other
 * side's name; `handle`: the editor's @username, for the Developer Portal; `app`: its own Discord app's name;
 * `command`: its slash command changes with its name (Camel's app); `date`: when `too_soon` ends.
 */
export function problemWords(problem: TransferProblem, side: "owner" | "recipient", { name, person, handle, app, command, date }: {
  name: string; person: string; handle: string; app: string | null; command: boolean; date: string | null;
}): ProblemWords {
  const appName = app ?? translate("its Discord app");
  if (side === "recipient") {
    // A limit's counts are the editor's own: said to them, never to the owner (who gets yes or no).
    const exact = limitWords(problem, name);
    const { count = null, limit = null } = problem;
    const counted = count !== null && limit !== null;
    switch (problem.code) {
      case "name_taken":
        return { title: translate("You already have a bot named {name}", { name }), text: translate("Each of your bots needs its own name. Rename your {name}, or ask {person} to rename this one, then check again.", { name, person }), short: "", fix: "rename" };
      case "over_feeds":
        return { title: translate("Your bots would have too many feeds"), short: "", fix: "retry", text: exact ?? (counted
          ? translate("With {name}, your bots would check {count} feeds (sites they watch for new posts). One account can have {limit}. Remove some, then check again.", { name, count, limit })
          : translate("With {name}, your bots would check more feeds (sites they watch for new posts) than one account can. Remove some, then check again.", { name })) };
      case "over_twitch":
        return { title: translate("Your bots would follow too many Twitch channels"), short: "", fix: "retry", text: exact ?? (counted
          ? translate("With {name}, your bots would follow {count} Twitch channels. One account can follow {limit}. Unfollow some, then check again.", { name, count, limit })
          : translate("With {name}, your bots would follow more Twitch channels than one account can. Unfollow some, then check again.", { name })) };
      case "over_webhooks":
        return { title: translate("Your bots would have too many webhooks"), short: "", fix: "retry", text: exact ?? (counted
          ? translate("With {name}, your bots would have {count} webhooks (links other services use to send them messages). One account can have {limit}. Remove some in their Settings, then check again.", { name, count, limit })
          : translate("With {name}, your bots would have more webhooks (links other services use to send them messages) than one account can. Remove some in their Settings, then check again.", { name })) };
      case "plan_live_bots":
      case "plan_apps": {
        const liveBot = problem.code === "plan_live_bots";
        const detail = counted && problem.tier ? tierLimitCounts(liveBot ? "bot" : "byob", problem.tier, count, problem.adds ?? 1) : null;
        return {
          title: liveBot ? translate("Your plan has no room for another live bot") : translate("Your plan has no room for another Discord app"),
          text: detail ? `${tierLimitWords(detail, translate)} ${translate("Then check again.")}`
            : liveBot ? translate("Pause a bot or upgrade your plan, then check again.")
              : translate("Remove a Discord app you don't use or upgrade your plan, then check again."),
          fix: "retry", short: "",
        };
      }
      case "over_apps":
        return { title: translate("You'd have too many Discord apps"), short: "", fix: "retry", text: exact ?? (counted
          ? translate("With {name}'s app, you'd have {count} Discord apps here. One account can have {limit}. Remove one you don't use, then check again.", { name, count, limit })
          : translate("With {name}'s app, you'd have more Discord apps here than one account can. Remove one you don't use, then check again.", { name })) };
      case "not_on_app_team":
        return { title: translate("You're not on {app}'s team in Discord", { app: appName }), short: "", fix: "retry", text: translate("Ask {person} to add {handle} to the team that owns it in the Discord Developer Portal, then check again.", { person, handle }) };
      case "too_soon":
        return { title: translate("{name} changed owner recently", { name }), short: "", fix: "retry", text: translate("A bot can change owner again 7 days after it last did. Check again later.") };
      case "voice_live":
        return { title: translate("{name} is in a voice call", { name }), text: translate("You can accept once the call ends."), short: "", fix: "retry", wait: true };
      case "made_with_renewing":
        return { title: translate("A payment for {name} is going through", { name }), text: translate("You can accept in a minute or two."), short: "", fix: "retry", wait: true };
    }
  }
  switch (problem.code) {
    case "name_taken":
      return {
        title: translate("{person} already has a bot named {name}", { person, name }),
        text: command ? translate("{person} will need to rename their bot named {name} before they can accept, or you can rename {name} (its /{name} command changes too).", { name, person })
          : translate("{person} will need to rename their bot named {name} before they can accept, or you can rename {name} (its name in Discord changes too).", { name, person }),
        short: translate("Already has a bot named {name}.", { name }),
        fix: "rename",
      };
    case "over_feeds":
      return {
        title: translate("{person}'s bots would have too many feeds", { person }),
        text: translate("With {name}, {person} would have too many feeds. They'll need to remove some before they can accept.", { name, person }),
        short: translate("Would have too many feeds with {name}.", { name }),
      };
    case "over_twitch":
      return {
        title: translate("{person}'s bots would follow too many Twitch channels", { person }),
        text: translate("With {name}, {person} would follow too many Twitch channels. They'll need to unfollow some before they can accept.", { name, person }),
        short: translate("Would follow too many Twitch channels with {name}.", { name }),
      };
    case "over_webhooks":
      return {
        title: translate("{person}'s bots would have too many webhooks", { person }),
        text: translate("With {name}, {person} would have too many webhooks. They'll need to remove some before they can accept.", { name, person }),
        short: translate("Would have too many webhooks with {name}.", { name }),
      };
    case "plan_live_bots":
      return {
        title: translate("{person}'s plan has no room for another live bot", { person }),
        text: translate("{name} is live, so it would count toward {person}'s live bots. They'll need to pause a bot or upgrade their plan before they can accept.", { name, person }),
        short: translate("No room for another live bot on their plan."),
      };
    case "plan_apps":
      return {
        title: translate("{person}'s plan has no room for another Discord app", { person }),
        text: translate("{name} has its own Discord app, which would count toward {person}'s plan. They'll need to remove an app or upgrade their plan before they can accept.", { name, person }),
        short: translate("No room for another Discord app on their plan."),
      };
    case "over_apps":
      return {
        title: translate("{person} would have too many Discord apps", { person }),
        text: translate("With {name}'s app, {person} would have too many Discord apps. They'll need to remove one before they can accept.", { name, person }),
        short: translate("Would have too many Discord apps."),
      };
    case "not_on_app_team":
      return {
        title: translate("{person} isn't on {app}'s team in Discord", { person, app: appName }),
        text: translate("{person} needs to be on {app}'s team in the Discord Developer Portal before they can accept. Add {handle} to it as an admin or developer.", { person, app: appName, handle }),
        short: translate("Not on {app}'s team in Discord.", { app: appName }),
        fix: "portal",
      };
    case "too_soon":
      return {
        title: translate("{name} changed owner recently", { name }),
        text: date ? translate("A bot can change owner again 7 days after it last did. You can transfer {name} again on {date}.", { name, date }) : translate("A bot can change owner again 7 days after it last did. Try again in a few days."),
        short: date ? translate("Can be transferred again on {date}.", { date }) : translate("Changed owner recently."),
      };
    case "voice_live":
      return { title: translate("{name} is in a voice call", { name }), text: translate("{name} is in a voice call. {person} can accept once it ends.", { name, person }), short: translate("{name} is in a voice call. They can accept once it ends.", { name }), wait: true };
    case "made_with_renewing":
      return { title: translate("A payment for {name} is going through", { name }), text: translate("A payment for {name} is going through. {person} can accept in a minute or two.", { name, person }), short: translate("A payment for {name} is going through. They can accept in a minute or two.", { name }), wait: true };
  }
}

/** What a send refused for a reason other than a problem says (src/api/bot-transfers.ts's other 409s, and its 503). */
export function refusalWords(code: string, { name, person }: { name: string; person: string }): Omit<ProblemWords, "short"> | null {
  switch (code) {
    case "not_editor":
      return { title: translate("{person} isn't an editor anymore", { person }), text: translate("Only an editor of {name} can become its owner.", { name }) };
    case "transfer_exists":
      return { title: translate("A transfer is already waiting"), text: translate("{name} has a transfer waiting, maybe from another tab. Cancel it first to send a new one.", { name }) };
    case "rate_limited":
      return { title: translate("Too many transfers today"), text: translate("You can send 5 transfers of {name} a day. Try again tomorrow.", { name }) };
    case "banned":
      return { title: translate("{name} can't be transferred", { name }), text: translate("A bot or account banned by the camelBots team can't take part in a transfer.") };
    case "transfers_unavailable":
      return { title: translate("Transfers aren't available right now"), text: translate("Nothing was sent. Try again later.") };
    default:
      return null;
  }
}

/**
 * How the last transfer ended, said once on its page. For its old owner (`side` owner): accepted, declined or ran out
 * (`date`: the day it ended), none for a cancel they did themselves. For the new owner (`side` recipient): that it's
 * theirs now, and (`secrets`) the old owner's secrets to replace (null: the list didn't load, so it may).
 */
export function outcomeWords(outcome: TransferOutcome, side: "owner" | "recipient", { name, person, date, secrets = 0 }: { name: string; person: string; date: string; secrets?: number | null }): string | null {
  if (side === "recipient") {
    if (outcome !== "accepted") return null;
    const owned = translate("You're the owner of {name} now.", { name });
    if (secrets === null) return `${owned} ${translate("It may still use {owner}'s secrets. Replace them with your own.", { owner: person })}`;
    return secrets === 1 ? `${owned} ${translate("It still uses {owner}'s secret. Replace it with your own.", { owner: person })}`
      : secrets > 1 ? `${owned} ${translate("It still uses {owner}'s {count} secrets. Replace them with your own.", { owner: person, count: secrets })}`
      : owned;
  }
  switch (outcome) {
    case "accepted":
      return translate("{person} accepted. {name} is {person}'s now, and you're an editor.", { person, name });
    case "declined":
      return translate("{person} declined. {name} stays yours.", { person, name });
    case "expired":
      return translate("Your transfer to {person} ended on {date}. {name} stays yours.", { person, name, date });
    case "cancelled":
      return null;
  }
}

/** Why the transfer the editor opens isn't open anymore, from how it ended (one it doesn't know: it just isn't). */
export function endedReason(outcome: TransferOutcome | null, { owner, date }: { owner: string; date: string }): string | null {
  switch (outcome) {
    case "cancelled":
      return translate("{owner} canceled this transfer.", { owner });
    case "expired":
      return translate("This transfer ran out on {date}.", { date });
    case "declined":
      return translate("You declined this transfer.");
    case "accepted":
      return translate("You accepted this transfer.");
    default:
      return null;
  }
}

/** The outcomes already said, a key each (`outcomeKey`), in this browser only: a cleared one says it again, harmlessly. */
const SEEN = "camel-transfer-outcomes";
export const outcomeKey = (botId: string, last: Pick<LastTransfer, "outcome" | "endedAt">) => `${botId}:${last.outcome}:${last.endedAt}`;
export function outcomeSeen(key: string): boolean {
  try {
    const list = JSON.parse(localStorage.getItem(SEEN) ?? "[]") as unknown;
    return Array.isArray(list) && list.includes(key);
  } catch {
    return false;
  }
}
export function markOutcomeSeen(key: string) {
  try {
    const list = JSON.parse(localStorage.getItem(SEEN) ?? "[]") as unknown;
    const kept = Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string" && entry !== key) : [];
    // The newest few are enough: the server stops sending one after 7 days.
    localStorage.setItem(SEEN, JSON.stringify([...kept, key].slice(-50)));
  } catch {
    // Storage off: gone for this page only.
  }
}

