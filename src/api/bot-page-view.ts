import { utcDate } from "../app/ai-back.ts";
import { creditsPageUrl, type CreditLedger, type CreditsToday } from "../app/credit-ledger.ts";
import { appInstallUrl } from "../discord/apps.ts";
import { BREAKER_DEFAULTS } from "../discord/breaker.ts";
import { configVisible, formatDuration, isPickerField, type ConfigOption, type ConfigValue } from "../shared/bot-config.ts";
import { botDashboardPath, botPagePath, type BotPagePlace } from "../shared/bot-page-places.ts";
import { moderationRate, SAFETY_DEFAULTS, SAFETY_KINDS, SAFETY_LABELS, safetyChoices, safetyLimitsChanged, safetyLimitsRaised, safetyRateChoices } from "../shared/safety-limits.ts";
import { maskSecrets } from "../shared/secrets.ts";
import { botVoice, DEFAULT_VOICE } from "../shared/voices.ts";
import { readCopies } from "../templates/record.ts";
import { appView } from "./apps.ts";
import type { Bots } from "./bots.ts";
import type { BuilderConfig } from "./builder.ts";
import { notFound } from "./http.ts";
import type { PublicLink, PublicLinks, PublicLinkWhy } from "./public-links.ts";
import { Sharing, type BotAccess } from "./sharing.ts";

export type BotPageDeps = Pick<BuilderConfig, "db" | "bots" | "publicUrl" | "apps" | "paidCredits" | "madeWithOff"> & {
  publicLinks?: Pick<PublicLinks, "view">;
  creditLedger?: Pick<CreditLedger, "today">;
};

type Listed = Awaited<ReturnType<Bots["get"]>>;
type Link = (place?: BotPagePlace, extra?: Parameters<typeof botPagePath>[2]) => string;

export function botPageUrl(publicUrl: string, botId: string, place?: BotPagePlace, extra?: Parameters<typeof botPagePath>[2]) {
  return new URL(botPagePath(botId, place, extra), publicUrl).href;
}

// Failed reads can carry URLs, tokens or draft code in the exception. Only our own words leave here.
async function part<T>(unavailable: string, read: () => Promise<T>) {
  try { return await read(); }
  catch { return { unavailable }; }
}

// A setting or error can itself contain a pasted key, webhook or editor invite.
function cleanText(value: string) {
  return maskSecrets(value.replace(/(?:https?:\/\/[^/\s]+)?\/(?:hooks\/[^/\s]+\/[^/\s]+|join|api\/bot-invites)\/[\w-]{43}(?![\w-])/g, "[private link]")).text;
}

function clipText(clean: string, bytes: number) {
  if (Buffer.byteLength(JSON.stringify(clean)) <= bytes) return clean;
  let kept = "", size = 5; // Quotes and the ellipsis.
  for (const char of clean) {
    size += Buffer.byteLength(JSON.stringify(char)) - 2;
    if (size > bytes) break;
    kept += char;
  }
  return kept + "…";
}

function short(value: string, bytes: number) {
  return clipText(cleanText(value), bytes);
}

function take<T, V>(rows: T[], count: number, bytes: number, show: (row: T) => V) {
  const items: V[] = [];
  for (const row of rows.slice(0, count)) {
    const item = show(row);
    bytes -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes < 0) break;
    items.push(item);
  }
  return { items, ...(rows.length > items.length ? { more: rows.length - items.length } : {}) };
}

/** How long until `at`, as people say it ("in 3 hours", "in 40 minutes"): never a time zone they'd have to convert. */
export function untilWords(at: string, now = Date.now()) {
  const minutes = Math.max(1, Math.round((Date.parse(at) - now) / 60_000));
  if (minutes < 60) return `in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  return `in ${hours} ${hours === 1 ? "hour" : "hours"}`;
}

export function sharedAiFromToday(day: CreditsToday, publicUrl: string, now = Date.now()) {
  if (!day.botsPool || day.balance === null) return { unavailable: "Couldn’t read today’s AI credits." } as const;
  const state = day.botsPool.leftCredits > 0 ? "free" : day.balance > 0 ? "credits" : "out";
  // Monthly free AI comes back on the 1st, said as a day ("on December 1"). A paid plan replaces it (no free AI at all),
  // so its holder's bots run on credits, back when there are more.
  const monthly = day.period === "month";
  const plan = monthly && day.botsPool.freeCredits === 0;
  const back = monthly ? `on ${utcDate(Date.parse(day.resetsAt))}` : untilWords(day.resetsAt, now);
  const buy = `[buy credits](${creditsPageUrl(publicUrl)})`;
  // Words camel-builder may say as they are: plain, one idea a sentence, no "UTC".
  const note = plan ? {
    free: "Your bots have free AI left this month.",
    credits: "Your bots are using your credits.",
    out: `You're out of credits, so your bots' AI replies have stopped. To start them again, ${buy}. Commands that don't use AI still work.`,
  }[state] : monthly ? {
    free: "Your bots have free AI left this month.",
    credits: `Your free AI for this month is used up, so your bots are using your credits. The free AI comes back ${back}.`,
    out: `Your free AI for this month is used up, so your bots' AI replies have stopped. It comes back ${back}. To start them again now, ${buy}. Commands that don't use AI still work.`,
  }[state] : {
    free: "Your bots have free AI left today.",
    credits: `Your bots' free AI is used up for today, so they are using your credits. The free AI comes back ${back}.`,
    out: `Your bots' AI is used up for today, so their AI replies have stopped. The free AI comes back ${back}. To start them again now, [buy credits](${creditsPageUrl(publicUrl)}). Commands that don't use AI still work.`,
  }[state];
  return { state, back, resetsAt: day.resetsAt, note, buyLink: creditsPageUrl(publicUrl) } as const;
}

/** With a bot id, only show the pool for a bot the page counts as using AI. */
export async function sharedAiState(deps: Pick<BotPageDeps, "paidCredits" | "creditLedger" | "publicUrl">, owner: string, bot?: string) {
  if (!deps.paidCredits) return null;
  const unavailable = "Couldn’t read today’s AI credits.";
  return part(unavailable, async () => {
    if (!deps.creditLedger) return { unavailable };
    const day = await deps.creditLedger.today(owner);
    const ai = sharedAiFromToday(day, deps.publicUrl);
    if ("state" in ai && bot && !day.bots.some(row => row.bot === bot && row.usesAi)) return null;
    return ai;
  });
}

function settingValue(field: ConfigOption, value: ConfigValue, bytes: number) {
  if (field.type === "duration" && typeof value === "number") return formatDuration(value);
  if (typeof value !== "string") return value;
  const choice = field.type === "select" && field.choices.find(choice => choice.value === value);
  return short(choice ? choice.label : value, bytes);
}

async function configuration(deps: BotPageDeps, person: string, bot: Listed, dashboard: string, link: Link) {
  let testing = bot.releasedVersion === null;
  let view = await deps.bots.config(person, bot.id, testing);
  if (!testing && !Object.keys(view.schema).length && bot.draftChanged) {
    testing = true;
    view = await deps.bots.config(person, bot.id, true);
  }
  const fields = Object.entries(view.schema);
  if (!fields.length) {
    const template = (await readCopies(deps.db, bot.id)).some(copy => copy.path.startsWith("lib/core/"));
    const command = bot.app ? "/settings" : `/${bot.name} settings`;
    return { none: template ? `Staff change each server’s settings with ${command} in Discord or on its dashboard.`
      : "No bot-wide settings here. Check the dashboard for settings specific to a server.",
      // Named, so camel-builder calls the link Dashboard (as its tab), never Configuration.
      dashboard: { label: "Dashboard", link: dashboard } };
  }

  // The bot defaults have no channel or role ids. Those pickers only exist after choosing a server.
  const visible = fields.filter(([, field]) => !isPickerField(field) && configVisible(field, view.values));
  const first = visible.slice(0, 20);
  const rows = (bytes: number) => first.map(([key, field]) => ({
    key, label: short(field.label, bytes), value: settingValue(field, view.values[key], bytes), default: settingValue(field, field.default, bytes),
  }));
  let values = rows(160);
  // Keep the first 20 settings even when each holds a paragraph.
  for (const bytes of [64, 32, 16]) {
    if (Buffer.byteLength(JSON.stringify(values)) <= 2800) break;
    values = rows(bytes);
  }
  return { settings: fields.length, changed: Object.keys(view.overrides).length, values,
    ...(visible.length > first.length ? { more: visible.length - first.length } : {}),
    ...(fields.some(([, field]) => isPickerField(field)) ? {
      servers: view.guilds.slice(0, 5).map(({ id, name }) => ({ name: cleanText(name), link: link("config", { server: id }) })),
      ...(view.guilds.length > 5 ? { moreServers: view.guilds.length - 5 } : {}),
      note: view.guilds.length ? "Open the server’s Configuration to see its channels and roles." : "Add the bot to a server to choose channels and roles.",
    } : {}),
    ...(testing ? { testingOnly: true } : {}), link: link("config") };
}

function safety(bot: Listed, link: Link) {
  const limits = bot.safetyLimits ?? SAFETY_DEFAULTS;
  const rate = moderationRate(limits.moderationPerMinute, !!bot.app);
  return { now: safetyLimitsRaised(limits) ? "raised" : safetyLimitsChanged(limits) ? "changed" : "defaults",
    perMinute: { label: "Moderation and role actions a minute", now: rate, choices: safetyRateChoices(!!bot.app, rate) },
    ...(rate !== limits.moderationPerMinute ? { savedPerMinute: limits.moderationPerMinute } : {}),
    wait: limits.queue,
    stops: SAFETY_KINDS.map(kind => ({ kind, label: SAFETY_LABELS[kind], now: limits.breaker[kind],
      choices: safetyChoices(SAFETY_DEFAULTS.breaker[kind]), link: link("safety", { stop: kind }) })),
    stopLasts: `${BREAKER_DEFAULTS.cooloffMin} minutes`,
    // Its owner and its editors change them, on the page only (src/shared/safety-limits.ts): never camel-builder.
    note: "You can change these in Safety limits. The 10-minute limits are under Runaway-bot stops. camel-builder can’t change them.", link: link("safety") };
}

function scheduleFix(reason: string, channel?: string) {
  // failureSignature keeps Discord's words but turns status and error codes into <n>.
  const error = reason.replace(/^\w*Error:\s*/i, "")
    .replace(/^Discord (?:refused it|.+? failed):\s*/i, "")
    .replace(/^(?:\d+|<n>) \((?:\d+|<n>)\)\s*/i, "");
  if (/^(?:missing access\b|the bot's discord app can't see that channel\b)/i.test(error)) {
    return `It can't see ${channel ?? "that channel"}. In Discord, open the channel's settings, then Permissions, and let it View Channel and Send Messages.`;
  }
  if (/^(?:missing permissions\b|the bot's discord app lacks the .+? permission here\b)/i.test(error)) {
    return `It isn't allowed to do that ${channel ? `in ${channel}` : "there"}. In Discord, give it the permission it needs in that channel or server (Permissions).`;
  }
  if (/^(?:unknown channel\b|that channel doesn't exist any more\b)/i.test(error)) {
    return `${channel ?? "That channel"} is gone. Pick another channel for it, or tell camel-builder which one.`;
  }
}

export function pagePausedSchedules(rows: Listed["pausedSchedules"]) {
  const bytes = 500;
  return take(rows, 5, bytes, row => {
    const reason = cleanText(row.reason);
    const label = /\((#[^()\[\]\r\n]+)\)/.exec(reason)?.[1]
      ?? /(?:^|\s)(#[\p{L}\p{M}\p{N}\p{So}_-]+)(?=$|[\s).,;:!?])/u.exec(reason)?.[1];
    const channel = label && clipText(label, 40);
    const fix = scheduleFix(reason, channel);
    const item = { name: short(row.name, 64), why: "", failures: row.failures, since: row.pausedAt,
      ...(fix ? { fix, then: "Once that's fixed, camel-builder can turn the schedule back on (update_bot resumeSchedule)." } : {}) };
    // Count the list separator and leave the empty string's two quotes to clipText.
    const overhead = Buffer.byteLength(JSON.stringify(item)) + 1 - 2;
    item.why = clipText(reason, Math.min(120, bytes - overhead));
    return item;
  });
}

async function editorList(deps: BotPageDeps, person: string, bot: Listed, mine: boolean, link: Link) {
  const view = await new Sharing(deps).view(person, bot.id);
  const other = view.transfer?.direction === "incoming" ? view.transfer.from : view.transfer?.to;
  const transfer = view.transfer && other ? { direction: view.transfer.direction, person: short(other.name ?? other.username ?? "Discord user", 64),
    expiresAt: view.transfer.expiresAt, problems: view.transfer.problems, link: link("transfer") } : null;
  const { items: editors, more } = take(view.collaborators, 8, Math.max(224, 360 - (transfer ? Buffer.byteLength(JSON.stringify(transfer)) : 0)), ({ name, username }) => ({
    name: name && short(name, 64), username,
  }));
  const people = { owner: short(view.owner.name ?? (view.owner.username ? `@${view.owner.username}` : "Discord user"), 64),
    editors, ...(transfer ? { transfer } : {}), ...(more ? { more } : {}), link: link("editors"), historyLink: link("history") };
  if (!mine || view.role !== "owner") return { ...people, you: "editor" };
  const invites = take(view.invites, 6, 200, ({ username, ended }) => ({ username, ...(ended ? { ended: true } : {}) }));
  return { ...people, invites: invites.items, ...(invites.more ? { moreInvites: invites.more } : {}), ...(!bot.banned ? { addLink: link("add-editor") } : {}) };
}

const publicWhy: Record<PublicLinkWhy, string> = {
  not_live: "Publish the bot first.",
  name_reserved: "Choose a name that doesn’t look like camelBot, Discord or another bot.",
  needs_server_storage: "The bot needs to keep each server’s data separate first.",
  team_blocked: "The camelBots team turned off this link.",
  own_app: "Use its Discord app’s invite link.",
};

function camelPublicLink(info: PublicLink, name: string, link: Link) {
  const why = !info.available ? "Public links are turned off here." : !info.canTurnOn ? publicWhy[info.why] : null;
  return { label: `Anyone can add ${name}`, linkName: `${name}'s link`, on: info.available && info.on, ...(!info.available && info.on ? { savedOn: true } : {}), ...(info.available && info.on && info.url ? { url: info.url } : {}), servers: info.servers,
    ...(why ? { why } : {}), link: link(info.available ? "public-link" : "share") };
}

function publicDashboard(info: PublicLink, ownApp: boolean) {
  const page = info.page;
  if (!info.available || !page || page.ownApp !== ownApp) return {};
  if (!page.url) return page.why ? { why: publicWhy[page.why] } : {};
  return { publicPage: page.url, ...(page.terms && page.privacy ? {
    terms: page.terms.edited ? "yours" : "ready-made", termsUrl: page.terms.url,
    privacy: page.privacy.edited ? "yours" : "ready-made", privacyUrl: page.privacy.url,
    ...(ownApp && page.portalUrl ? { portalUrl: page.portalUrl } : {}),
  } : {}) };
}

async function secretList(bots: Bots, person: string, id: string, mine: boolean, link: Link) {
  const result = await bots.secrets(person, id);
  if (!result.available) return null;
  // The secrets read checks the current role under lock. An editor sees only the names they can remove.
  if (result.mine) return result.secrets.length ? { names: result.secrets.map(secret => secret.name), link: link("secrets") } : null;
  if (!mine) return null;
  const entries = take(result.secrets, 6, 550, ({ name, hosts, inBody }) => {
    const sites = hosts && take(hosts, 5, 270, host => host);
    return { name, sites: sites?.items ?? null, ...(sites?.more ? { moreSites: sites.more } : {}), inBody };
  });
  return { ...entries, link: link("secrets") };
}

async function ownApp(deps: BotPageDeps, person: string, listed: NonNullable<Listed["app"]>, link: Link) {
  if (!deps.apps) return { unavailable: "Couldn’t read its Discord app." };
  const record = await deps.apps.owned(person, listed.id);
  const app = appView(record, deps.apps.interactionsUrl(listed.id));
  // Keep a stream link whole. A long or private address can be seen in More profile options.
  const streamUrl = app.activityUrl && short(app.activityUrl, 320);
  return { name: short(app.name, 100), status: app.status, messageContent: app.messageContent, serverMembers: app.serverMembers,
    picture: !!app.avatarUrl, banner: !!app.bannerUrl, addInOneScreen: app.clientSecret, developerPortal: app.portalUrl, oauthPortal: app.oauthPortalUrl,
    messages: listed.messages, ...(listed.commandsProblem ? { commandsProblem: short(listed.commandsProblem, 140) } : {}),
    ...(listed.commandsFixUrl ? { commandsFixUrl: listed.commandsFixUrl } : {}),
    link: link("app"), oneScreenLink: link("one-screen"),
    ...(app.status === "ready" && listed.status === "ready" ? { aboutMe: short(app.description, 250), presence: { status: app.presenceStatus, activity: app.activityType,
      text: app.activity && short(app.activity, 128), ...(streamUrl && streamUrl === app.activityUrl ? { url: streamUrl } : {}) }, profileLink: link("profile") } : {}) };
}

/** The authorized person's bot page. Owner-only reads are never started for an editor. */
export async function botPageView(deps: BotPageDeps, { person, bot: ref, access, open }: { person: string; bot: { id: string; name: string }; access: BotAccess; open?: "transfer" }) {
  const { bots, publicUrl } = deps;
  const { id } = ref;
  if (access.bot !== id || (access.role === "owner" && access.owner !== person)) throw notFound("No such bot");
  const bot = await bots.get(person, id, { ownServers: true });
  const mine = access.role === "owner" && bot.sharing?.role !== "collaborator";
  const link: Link = (place, extra) => botPageUrl(publicUrl, id, place, extra);
  const dashboard = new URL(botDashboardPath(id), publicUrl).href;
  const app = bot.app;
  const [config, editors, look, appDetails, secrets, webhooks, publicInfo, invite, madeWith, ai, versions] = await Promise.all([
    part("Couldn’t read these settings.", () => configuration(deps, person, bot, dashboard, link)),
    part("Couldn’t read the editor list.", () => editorList(deps, person, bot, mine, link)),
    !app && part("Couldn’t read its look in Discord.", async () => {
      const profile = await bots.profiles.get(id);
      return profile ? { displayName: profile.displayName && short(profile.displayName, 96), aboutMe: profile.bio && short(profile.bio, 220),
        picture: !!profile.avatarUrl, banner: !!profile.bannerUrl, link: link("look") } : { none: true, link: link("look") };
    }),
    mine && app && part("Couldn’t read its Discord app.", () => ownApp(deps, person, app, link)),
    part("Couldn’t read its secret names.", () => secretList(bots, person, id, mine, link)),
    mine && part("Couldn’t read its webhook names.", async () => {
      const hooks = await bots.webhooks.list(id);
      return hooks.length ? { ...take(hooks, 10, 220, hook => hook.name), link: link("webhooks") } : null;
    }),
    // Like the website's GET, reading an own-app bot can create its fixed public page address.
    mine && part("Couldn’t read its public page.", async () => deps.publicLinks
      ? deps.publicLinks.view(id) : { unavailable: "Couldn’t read its public page." }),
    mine && !bot.banned && app && part("Couldn’t read the Discord invite.", async () => {
      if (app.status !== "ready") return { why: "Its invite link will be back when its Discord app is working.", link: link("share") };
      const [permissions, userInvite] = await Promise.all([bots.permissions(id, "own"), bots.userInstallLink(id)]);
      return { inviteUrl: appInstallUrl(app.id, undefined, permissions), ...(userInvite ? { userInviteUrl: userInvite } : {}),
        ...(bot.strangerPagesHidden ? { note: "Its pages stay hidden in other people’s servers because they share one set of data." } : {}), link: link("share") };
    }),
    mine && deps.madeWithOff && (!app || app.status === "ready") && part("Couldn’t read its Made with camelAI setting.", async () => (await bots.madeWithViews(person, [id])).get(id)),
    mine && bot.status !== "draft" && sharedAiState(deps, person, id),
    part("Couldn’t read its versions.", () => bots.listVersions(id)),
  ]);

  const shareLink = mine && !bot.banned ? link("share") : undefined;
  const publicLink = invite || (shareLink && !app && publicInfo && ("unavailable" in publicInfo ? publicInfo : camelPublicLink(publicInfo, bot.name, link)));
  const card = publicInfo && ("unavailable" in publicInfo ? { publicPage: publicInfo } : publicDashboard(publicInfo, !!app));
  const picture = app?.avatarUrl || bot.picture;
  const aboutLinks = mine || !app ? { link: link("name"), pictureLink: link("picture") } : { link: link() };
  const voice = botVoice(bot.voice) ?? botVoice(DEFAULT_VOICE)!;
  const schedules = pagePausedSchedules(bot.pausedSchedules);
  const bindings = bot.bindings.filter(binding => !binding.other);
  const result = {
    bot: { id, name: bot.name }, page: link(open === "transfer" && (mine || bot.sharing?.transfer?.direction === "incoming") ? "transfer" : undefined), status: bot.status, ...(bot.banned ? { banned: true } : {}),
    about: { name: bot.name, description: short(bot.description, 180), picture: picture ? "uploaded" : `emoji ${bot.avatarEmoji}`,
      ...(!picture && bot.avatarColor ? { color: bot.avatarColor } : {}), ...aboutLinks },
    activity: { usesLast24h: bot.usesLast24h, lastUsedAt: bot.lastActivityAt, link: link("activity") },
    versions: Array.isArray(versions) ? { released: bot.releasedVersion, draftChanged: bot.draftChanged, ...(versions.length > 1 ? { link: link("versions") } : {}) } : versions,
    channels: { servers: new Set(bindings.map(binding => binding.guildId)).size, link: link("channels") },
    app: appDetails || (app ? { name: short(app.name, 100), status: app.status } : { camel: true, ...(mine ? { link: link("app") } : {}) }),
    ...(look ? { look } : {}),
    ...(madeWith ? { madeWith: "unavailable" in madeWith ? madeWith : { ...madeWith, ...(look && "none" in look ? { needsLook: true } : {}),
      ...(!app ? { link: link("look") } : appDetails && "profileLink" in appDetails ? { link: appDetails.profileLink } : {}) } } : {}),
    voice: { ...(bot.voiceCharacter ? { voice: short(bot.voiceCharacter.id, 64), name: short(bot.voiceCharacter.name ?? bot.voiceCharacter.id, 80),
      provider: bot.voiceCharacter.provider ?? "openai" } : { voice: voice.id, name: voice.name }), link: link("voice") },
    configuration: config, safetyLimits: safety(bot, link), editors,
    ...(secrets ? { secrets } : {}), ...(webhooks ? { webhooks } : {}), ...(shareLink ? { shareLink } : {}), ...(publicLink ? { publicLink } : {}),
    ...(ai ? { sharedAi: ai } : {}),
    ...(schedules.items.length ? { pausedSchedules: { ...schedules, link: link() } } : {}),
    dashboard: { url: dashboard, link: link("dashboard"), ...(card || {}) },
    ...(mine ? { download: link("more") } : {}),
  };
  // Keep all 20 settings and every stop's link. Give the rest of the page its existing list budget.
  const listBudget = 7100 + Buffer.byteLength(JSON.stringify(result.safetyLimits.stops));
  for (const list of [result.pausedSchedules, result.secrets, result.webhooks]) {
    if (!list || !("items" in list)) continue;
    while (list.items.length > 1 && Buffer.byteLength(JSON.stringify(result)) > listBudget) {
      list.items.pop();
      list.more = (list.more ?? 0) + 1;
    }
  }
  return result;
}
