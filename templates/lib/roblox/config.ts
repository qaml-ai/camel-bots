// Roblox's switches, numbers, presets and every text members and staff see, the same in every server (settings.ts
// has what each server changes in /settings). camel-builder changes these for the bot as a whole. Another language:
// translate TEXT. Commands in texts come as `cmd` ("roblox verify", or "verify" in a bot of this module alone).

const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

/**
 * Nicknames from the Roblox name or rank ("Sergeant | builderman"). On, the bot asks servers for Kick, Ban, Timeout
 * and Manage Nicknames too (`moderation`, the only way to get Manage Nicknames), so camel-builder turns it on when the
 * bot already asks for `moderation` (the moderation module), where it costs nothing more.
 */
export const NICKNAMES: boolean = false;
/** Staff change group ranks from Discord (/… rank), with a Roblox Open Cloud key the bot's owner saves as a secret. */
export const RANKING: boolean = true;
/**
 * Servers where ranking works although the bot's owner (or an editor) didn't add the bot there: their ids. Elsewhere
 * such a server (ctx.othersServer: reached through the bot's public link, or a stranger's server on its own app)
 * ranks nobody, since the key is the owner's. Only camel-builder changes this list, when the owner asks.
 */
export const RANKING_SERVERS: readonly string[] = [];
/** Members are checked when they talk (at most once per "Check ranks every"). Off: no message handler at all. */
export const SYNC_ON_CHAT: boolean = true;
/** Requirements are checked when someone links. On: at every check, so leaving the group takes the linked role too. */
export const REQUIREMENTS_ONGOING: boolean = false;

/** Roles a server may bind, and Roblox groups they may come from. */
export const MAX_BINDS = 50;
export const MAX_GROUPS = 5;
/** Members the hourly trickle checks in each server (lane `other`, 60 a minute). */
export const SWEEP_PER_HOUR = 100;
/** How often someone talking who never linked is looked at again (they may have linked for another camel bot). */
export const UNLINKED_RECHECK = DAY;
/** Roblox names are refreshed this often, in the sweep (100 a read). */
export const NAME_REFRESH = 7 * DAY;
/** The game status post is read this often, and edited only when a number changed. */
export const GAME_EVERY = 5 * MINUTE;
/** An accepted application's rank waits this long for them to link and join the group. */
export const PENDING_DAYS = 30;
/** After the bot sets a rank, a check that still reads the old one keeps the new one this long (Roblox's read lags). */
export const READBACK_HOLD = 10 * MINUTE;
/** Between presses of Update, Done, whois and the rest, per person. */
export const COOLDOWN_MS = 5_000;
/** The page's Game saves, per presser: each changed Game asks Roblox for the game. */
export const GAME_SAVE_MS = 30_000;
/** A rank card works this long. */
export const CARD_MS = 15 * MINUTE;
/** The highest rank a module may set on the bus (roblox:set-rank): officer ranks are staff's to give on the rank card. */
export const MODULE_RANK_CAP = 100;
/** A check Roblox was too busy for is tried again this much later. */
export const BUSY_RETRY_MS = HOUR;
/** Rows of people who left the server, or never linked, are kept this long; rank changes a year. */
export const LEFT_KEPT_MS = 30 * DAY;
export const RANKS_KEPT_MS = 365 * DAY;
/** ER:LC itself: refused as a status game (a server's ER:LC part is rp-community's erlc module). */
export const ERLC_PLACE = 2534724415;

/** The roles setup makes, by name. */
export const LINKED_ROLE_NAME = "Verified";
export const GROUP_ROLE_NAME = "Group Member";

/** What setup's step 2 sets up (all of it can be changed later). */
export const PRESETS = {
  military: {
    emoji: "🎖️", label: "A military or staff group", about: "Ranks in the group decide roles.",
    /** Every rank matched to a role (with AI suggestions), and Make roles for them offered for the rest. */
    allRanks: true, groupRole: false, nickname: "{rank} | {roblox}", minAgeDays: 30, game: false,
  },
  roleplay: {
    emoji: "🚓", label: "A roleplay server", about: "Police, fire or a city. Departments live in Discord.",
    allRanks: false, groupRole: true, nickname: "{callsign} | {roblox}", minAgeDays: 30, game: false,
  },
  game: {
    emoji: "🎮", label: "A game's community", about: "Players of your game. A Group member role and the game's live status.",
    allRanks: false, groupRole: true, nickname: "{roblox}", minAgeDays: 0, game: true,
  },
} as const;
export type Preset = keyof typeof PRESETS;

/**
 * A rank's name or a role's, as matching compares them: lowercase, without emoji, punctuation, a leading bracketed
 * tag or a leading number. "[E-5] Sergeant", "5 | Sergeant" and "Sergeant 🎖️" are all "sergeant".
 */
export function matchKey(name: string): string {
  return name.toLowerCase().replace(/^\s*[[(][^\])]*[\])]\s*/, "").replace(/^\s*\d+\s*[|:.\-–]?\s*/, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}

/** ctx.decide's suggestions for ranks with no same-name role are shown at this confidence or more. */
export const SUGGEST_AT = 0.8;


/** Everything members and staff read. */
export const TEXT = {
  busy: "Roblox is busy right now. Try again in a minute.",
  cooldown: "One moment. Press again in a few seconds.",
  notYours: "This isn't yours.",
  staffOnly: "Only staff can do that.",
  mistake: "-# If you think this is a mistake, ask a staff member.",

  // The panel (5.2)
  panelTitle: "Verify with Roblox",
  panelText: "Link your Roblox account to get your roles here. You do it once, and it works in every server with camel bots.",
  panelSmall: "-# camel's page asks you to sign in with Discord, then with Roblox. Nobody here sees your passwords.",
  panelButton: "Verify with Roblox",

  // Linking and the member's card (5.3)
  linkTitle: "Link your Roblox account",
  linkSteps: [
    "1. Press **Link Roblox**. camel's page opens in your browser.",
    "2. Sign in with Discord there, then press **Link with Roblox** and sign in to Roblox.",
    "3. Come back here and press **Done**.",
  ].join("\n"),
  linkSmall: "-# You do this once for every server with camel bots. If Roblox's sign-in doesn't work for you, the page also lets you use a few words in your Roblox profile.",
  linkButton: "Link Roblox",
  done: "Done",
  doneNoLink: "I can't see a linked account yet. Finish on camel's page, then press Done again.",
  verifiedTitle: "You're verified 🎉",
  upToDateTitle: "Your roles are up to date",
  nothingChanged: "Nothing needed changing.",
  accountLine: (display: string, name: string) => `**${display}** (@${name}).`,
  rankLine: (rank: string, group: string) => `${rank} in **${group}**.`,
  youGot: (roles: string) => `You got ${roles}.`,
  wasTaken: (roles: string, many: boolean) => `${roles} ${many ? "were" : "was"} taken.`,
  nickNow: (nick: string) => `Your nickname is now **${nick}**.`,
  nickAbove: "I couldn't change your nickname. Your highest role is above mine.",
  nickOwner: "I can't change the server owner's nickname.",
  roleRefused: (role: string) => `I couldn't give you ${role}. Staff have been told.`,
  notInGroup: (group: string) => `You're not in **${group}** on Roblox, so you have no rank roles. Join it to get them.`,
  wrongAccount: "-# Wrong account? Change it on camel's page, then press Update.",
  update: "Update",
  changeAccount: "Change account",
  openGroup: "Open the group",
  beforeSetupTitle: "Your Roblox account",
  beforeSetup: "Staff haven't set up roles here yet.",
  waitForVerification: "Press **Verify** on the server's verify panel to get in. Your Roblox account is linked already, so it's quick.",
  // Requirements, said to the member, and to staff as a reason (verification's review card).
  young: (old: number, need: number, from: string) => `Your Roblox account is ${old} days old. This server asks for accounts at least ${need} days old. You can verify from ${from}.`,
  mustJoin: (group: string) => `You need to be in **${group}** on Roblox first. Join it, then press Update.`,
  banned: "That Roblox account is banned on Roblox, so it can't be used here.",
  shared: "This Roblox account is already linked to another member here. If that's wrong, ask a staff member.",
  unlinked: "You haven't linked a Roblox account yet.",
  staffYoung: (old: number, need: number) => `their Roblox account is ${old} days old (this server asks for ${need})`,
  staffGroup: (group: string) => `they aren't in ${group} on Roblox`,
  staffBanned: "their Roblox account is banned on Roblox",
  staffShared: (other: string) => `this Roblox account is already linked to ${other}`,
  staffUnlinked: "they haven't linked a Roblox account",

  // whois (5.4)
  onRobloxSince: (since: string, age: string) => `On Roblox since ${since} (${age}).`,
  groupRank: (group: string, rank: string, n: number) => `**${group}** · ${rank} (${n})`,
  notInGroupShort: (group: string) => `Not in ${group}.`,
  alsoIn: (groups: string, more: number) => `Also in ${groups}${more ? ` and ${more} more ${more === 1 ? "group" : "groups"}` : ""}.`,
  bannedShort: "Banned on Roblox.",
  nobodyLinked: "Nobody here has linked this account.",
  linkedTo: (who: string, when: string, oauth: boolean) => `Linked to ${who} here, ${when}, with ${oauth ? "Roblox's sign-in" : "words in their Roblox profile"}.`,
  alsoLinked: (who: string) => `⚠️ Also linked to ${who} here.`,
  letInBy: (what: string, who: string) => `Let in past ${what} by ${who}.`,
  lastRank: (verb: string, rank: string, by: string, when: string) => `-# ${verb} to ${rank}${by ? ` by ${by}` : ""}, ${when}.`,
  hasntLinked: (who: string) => `${who} hasn't linked a Roblox account.`,
  noSuchUser: (name: string) => `There's no Roblox account called “${name}”.`,
  profile: "Profile",
  updateRoles: "Update roles",
  letIn: "Let in anyway",
  changeRank: "Change rank",
  letInDone: (who: string) => `Let ${who} in. Their roles are updated.`,

  // update and Update everyone (5.5)
  onlyStaffUpdate: "Only staff can update other people.",
  updated: (who: string, changes: string) => `Updated ${who}.${changes ? ` ${changes}` : ""}`,
  updatedHeld: (who: string, why: string) => `Updated ${who}. They didn't get Roblox roles: ${why}.`,
  updatedGated: (who: string) => `${who} isn't verified yet. They get their Roblox roles once they are.`,
  theyGot: (roles: string) => `They got ${roles}.`,
  theirNick: (nick: string) => `Their nickname is now ${nick}.`,
  nothingFor: (who: string) => `Nothing needed changing for ${who}.`,
  everyoneTitle: "Update everyone?",
  everyoneKnown: (n: number, minutes: number) => `I'll check the ${n.toLocaleString("en-US")} members who linked Roblox here, about 60 a minute, so it takes about ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
  everyoneOthers: (n: number, minutes: number) => `I'll also look at the other ${n.toLocaleString("en-US")} members for anyone who linked for another camel bot. That takes about ${minutes} minutes more.`,
  everyoneFix: "Roles that don't fit get fixed. The log channel gets a summary at the end.",
  everyoneButton: "Update everyone",
  cancel: "Cancel",
  everyoneRunning: (done: number, total: number) => `Update everyone is already running. ${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} done.`,
  everyoneRaid: "Raid mode is on, so this waits until it ends.",
  everyoneStarted: "Started. The log channel gets a summary at the end.",
  everyoneCancelled: "Cancelled. Nothing was changed.",
  everyoneDone: (checked: number, changed: number, left: number, unlinked: number) =>
    `✅ Update everyone finished. ${checked.toLocaleString("en-US")} checked, ${changed.toLocaleString("en-US")} changed, ${left} left the group, ${unlinked} unlinked.`,

  // Ranks (5.6)
  rankCardLine: (group: string, linked: string) => `In **${group}**.${linked ? ` Linked to ${linked} here.` : ""}`,
  promote: (rank: string) => `Promote to ${rank}`,
  demote: (rank: string) => `Demote to ${rank}`,
  setAnother: "Set another rank…",
  rankFooter: (rank: string, n: number, log: string) => `You can give ranks below ${rank} (${n}).${log ? ` Changes go to ${log}.` : ""}`,
  rankDone: (name: string, rank: string, inServer: boolean) => `✅ ${name} is now **${rank}**.${inServer ? " Their Discord roles are updated." : ""}`,
  rankUnchanged: (name: string, rank: string) => `${name} is **${rank}** already.`,
  cardExpired: (cmd: string) => `This card expired. Run /${cmd} again.`,
  whichMember: "Pick a member or type a Roblox username.",
  onlyStaffRank: "Only staff can change ranks.",
  rankingOff: "Ranking from Discord is off in this bot.",
  noKey: "Ranking from Discord isn't set up yet. The bot's owner adds a key on the bot's page. Setup's Ranking page says how.",
  noGroupSet: (cmd: string) => `This server has no Roblox group yet. Pick one with /${cmd}.`,
  ownRank: "You can't change your own rank.",
  belowYours: (rank: string, n: number) => `You can only change ranks below your own (${rank}, ${n}).`,
  linkFirst: (cmd: string) => `Link your Roblox account first with /${cmd}, so I can check your rank.`,
  notInGroupRanker: (group: string) => `You're not in ${group}, so you can't change ranks in it.`,
  ownerRank: "Nobody can be given the owner's rank from Discord.",
  removeOnRoblox: "To remove someone from the group, do it on Roblox.",
  targetNotInGroup: (name: string, group: string) => `${name} isn't in ${group}. They join the group first, then you can rank them.`,
  moduleRankCap: (rank: number, cap: number, group: string) => `Rank ${rank} is above the ${cap} a bot's own code may set in ${group}. Staff can give that rank from the rank card.`,
  rankHeld: (cmd: string) => `Their Roblox roles wait on a requirement here, so their rank stays. Staff can let them in from /${cmd}.`,
  keyRefused: "Roblox didn't accept the key. The bot's owner makes a new one and saves it on the bot's page.",
  rankRefused: (group: string) => `Roblox refused this change. The key's account can only give ranks below its own, and it needs permission to change ranks in ${group}.`,
  othersServerRank: "Ranking works here only if the bot's owner allows this server. They can ask camel-builder.",
  logAppOthersServer: (n: number, role: string, group: string) => `⚠️ Application #${n} gave ${role}, which follows ranks in ${group}. Nobody's rank changes, and ${role} goes at their next check. Ranking works here only if the bot's owner allows this server. They can ask camel-builder.`,
  /** roblox:set-rank asked from an event that isn't that server's own (a schedule, another server). */
  rankNotHere: "A rank changes only from something done in that server, like a command or a button there.",
  rankPaused: "Rank changes are paused for 30 minutes because this bot changed many ranks, or removed many members, in a short time. The bot's owner can raise the limit under Safety limits on the bot's page.",
  noSuchRank: (rank: string, group: string) => `${group} has no rank “${rank}”.`,

  // The Ranking page
  rankingTitle: "Ranking from Discord",
  rankingAbout: (group: string, cmd: string) => `Staff change ranks in ${group} with /${cmd}. The bot uses a Roblox Open Cloud key, never a password.`,
  keyMissing: "⬜ No key yet.",
  keySaved: (name: string) => `✅ A key is saved as ${name}. It's checked on the first rank change.`,
  keySteps: (name: string) => [
    "For the bot's owner:",
    "1. Sign in to create.roblox.com as the account that should do the ranking. It can only give ranks below its own, so the group's owner is simplest.",
    "2. Open Open Cloud, then API Keys, and make a key. Add the Groups API with read and write. Under allowed IP addresses, add 0.0.0.0/0.",
    `3. On the bot's page at bots.camelai.com, add the key as a secret named ${name}.`,
  ].join("\n"),
  rankWho: "The staff roles and members with Can change ranks may change ranks. Change who in /settings.",
  rankLogPick: "Post rank changes in…",
  rankApps: (on: boolean) => `Rank from accepted applications: ${on ? "On" : "Off"}`,
  rankAppsHelp: "When an accepted application gives a role that stands for one rank, the bot sets that rank in the group too.",

  // The rank log and the log (5.6, 5.9). Names are escaped; mentions sit in embeds, so nobody is pinged.
  /** "📈 **Promoted** builderman (@Cy) from **Corporal** to **Sergeant** in Ace Military. By @Ada. “Passed NCO training”", or 📉 **Demoted**. */
  logRanked: (up: boolean, name: string, who: string, from: string, to: string, group: string, by: string, reason: string) =>
    `${up ? "📈 **Promoted**" : "📉 **Demoted**"} ${name}${who ? ` (${who})` : ""} from **${from}** to **${to}** in ${group}. By ${by}.${reason ? ` “${reason}”` : ""}`,
  logSeen: (who: string, to: string, group: string, from: string) => `🔄 ${who} is now **${to}** in ${group} (was ${from}). Changed on Roblox.`,
  logAppRanked: (who: string, n: number, to: string, group: string) => `📝 ${who} was accepted (application #${n}), so they're now **${to}** in ${group}.`,
  logAppPending: (who: string, n: number, to: string, group: string) => `📝 ${who} was accepted (application #${n}). They'll be made **${to}** in ${group} once they link and join the group.`,
  logAppReopened: (n: number, who: string, to: string, group: string) => `↩️ Application #${n} was reopened. ${who} stays **${to}** in ${group} until staff change it, and their roles follow the group.`,
  logAppOff: (n: number, role: string, group: string) => `⚠️ Application #${n} gave ${role}, which follows ranks in ${group}. Rank from accepted applications is off, so ${role} goes at their next check.`,
  logAppDropped: (who: string, n: number, group: string) => `⌛ ${who}'s rank from application #${n} was dropped. They didn't join ${group} within ${PENDING_DAYS} days.`,
  logLinked: (who: string, name: string, oauth: boolean) => `🔗 ${who} linked Roblox **${name}** with ${oauth ? "Roblox's sign-in" : "words in their Roblox profile"}.`,
  logChanged: (who: string, from: string, to: string) => `🔁 ${who} changed their Roblox account from **${from}** to **${to}**.`,
  logUnlinked: (who: string, name: string, kept: boolean) => `✂️ ${who} unlinked Roblox **${name}**. ${kept ? "Their roles stay until staff update them." : "Their Roblox roles were taken."}`,
  logLeftGroup: (who: string, group: string) => `🚪 ${who} left ${group} on Roblox. Their rank roles were taken.`,
  logYoung: (who: string, old: number, need: number) => `⏳ ${who}'s Roblox account is ${old} days old. This server asks for ${need} days, so they didn't get roles.`,
  logShared: (who: string, name: string, other: string) => `⚠️ ${who} linked **${name}**, which is already linked to ${other}. They didn't get Roblox roles.`,
  logNotInGroup: (who: string, group: string) => `⏳ ${who} isn't in ${group} on Roblox, so they didn't get roles.`,
  logBanned: (who: string, name: string) => `⛔ ${who} linked **${name}**, which is banned on Roblox. They didn't get roles.`,
  logLetIn: (staff: string, who: string) => `✅ ${staff} let ${who} in anyway.`,

  // Problems on /settings
  problemRoles: (role: string) => `I couldn't give ${role}. In Server Settings > Roles, drag the bot's role above your rank roles.`,
  problemPerms: "I couldn't change roles because I'm missing the Manage Roles permission in this server. Enable Manage Roles on the bot's role in Server Settings > Roles.",
  problemNick: "I can't change nicknames. The bot needs Manage Nicknames.",
  problemGroup: (id: number, cmd: string) => `Roblox has no group ${id} any more. Pick the group again in /${cmd}.`,
  problemKeyName: "The Key name has to start with ROBLOX_ and use only capital letters, numbers and _, like ROBLOX_API_KEY. It can't be ROBLOX_GAME_SECRET, the game's own secret. Until then, ranking from Discord is off.",
  problemKey: "Roblox didn't accept the ranking key. The bot's owner makes a new one and saves it on the bot's page.",
  problemBind: (role: string) => `${role} was deleted. Remove it on setup's Roles page.`,
  problemGame: "The game status post was deleted or can't be edited. Post it again on setup's Game page.",
  recheck: "Cleared. It shows here again if it happens again.",

  // Setup (section 4)
  setupNotYours: (cmd: string) => `This setup isn't yours. Run /${cmd} to get your own.`,
  needManageServer: "Setting up Roblox needs Manage Server.",
  pickGroupTitle: "Which Roblox group is this server for?",
  pickGroup: "You're in these groups on Roblox. Pick yours, or type another group's link.",
  pickGroupUnlinked: "Link your Roblox account to pick from your groups, or type the group's link.",
  pickGroupPlaceholder: "Your groups",
  owner: "you're the owner",
  iveLinked: "I've linked",
  typeGroup: "Type a group link",
  noGroup: "No group",
  groupForm: "Your Roblox group",
  groupField: "Group link or id",
  noSuchGroup: "There's no Roblox group with that link. Copy it from the group's page and try again.",
  setupGroupBusy: "Roblox is temporarily rate-limited or unreachable, so I couldn't load your groups. Type a group link or try again in a minute.",
  setupCreateRoleFailed: "I couldn't create the setup roles — check that I have Manage Roles permission in Server Settings > Roles, then try again.",
  setupRolesAboveBot: (n: number) => `⚠️ ${n} existing ${n === 1 ? "role couldn't" : "roles couldn't"} be matched because ${n === 1 ? "it sits" : "they sit"} at or above my role. Drag my role above them in Server Settings > Roles, then press Match by name again.`,
  presetTitle: "What is this server for?",
  linkedRoleRefused: (role: string) => `I couldn't give you ${role}. In Server Settings > Roles, drag the bot's role above the roles it gives.`,
  suggestTitle: "These look like the same rank",
  useThese: "Use these",
  notThese: "Not these",
  matched: (bound: number, of: number, missing: string[]) =>
    `Matched ${bound} of ${of} ranks to roles.${missing.length ? ` ${missing.length} ${missing.length === 1 ? "rank has" : "ranks have"} no role yet (${missing.join(", ").replace(/, ([^,]*)$/, " and $1")}).` : ""}`,
  makeRoles: "Make roles for them",
  leaveThem: "Leave them",
  madeRoles: (n: number) => `Made ${n} ${n === 1 ? "role" : "roles"}.`,
  setupTitle: "Roblox setup",
  setupAbout: "Members link their Roblox account once on camel's page. This bot gives them roles from it.",
  setupFooter: "Everything else is in /settings, Roblox page.",
  stepGroup: (name: string, ranks: number, members: number) => `✅ **Group** ${name} · ${ranks} ranks · ${members.toLocaleString("en-US")} members`,
  stepGroupBusy: (name: string, id: number) => `⚠️ **Group** ${name} (\`${id}\`) — Roblox is temporarily rate-limited or unreachable. Existing roles are unchanged.`,
  stepGroupInvalid: (id: number) => `⚠️ **Group** \`${id}\` was not found on Roblox. Pick a valid group on the Group page.`,
  stepNoGroup: "⬜ **Group** None. Members are only linked.",
  stepRoles: (ranks: number, linked: string, other = 0) => {
    const parts: string[] = [];
    if (ranks || !other) parts.push(`${ranks} ${ranks === 1 ? "rank gives" : "ranks give"} a role`);
    if (other) parts.push(`${other} other ${other === 1 ? "binding" : "bindings"}`);
    if (linked) parts.push(`${linked} for everyone linked`);
    return `${ranks || other || linked ? "✅" : "⬜"} **Roles** ${parts.join(" · ")}`;
  },
  stepLastSync: (when: string | null) => when ? `✅ **Last successful sync** ${when}` : "⬜ **Last successful sync** never run",
  checkSetup: "Check setup",
  rolesGroupBusy: "⚠️ Roblox is temporarily rate-limited or unreachable, so live group ranks couldn't be loaded. Existing bindings are shown below; try again in a minute.",
  // Read-only admin diagnostic (/… status & Setup → Check setup)
  diagTitle: "Roblox sync diagnostics",
  diagFooter: "Read-only check: no roles, ranks or settings were changed.",
  diagRefresh: "Refresh",
  diagNotSetUp: (cmd: string) => `⚠️ **Setup** Not finished yet. Run /${cmd} to pick your group and role bindings.`,
  diagGroupOk: (name: string, id: number, ranks: number) => `✅ **Group** ${name} (\`${id}\`) · ${ranks} assignable ranks`,
  diagGroupBusy: (name: string, id: number) => `⚠️ **Group** ${name} (\`${id}\`) — Roblox is temporarily rate-limited or unreachable. Existing roles are left unchanged; try again in a minute.`,
  diagGroupInvalid: (id: number, cmd: string) => `❌ **Group** Roblox group \`${id}\` was not found (invalid or deleted group). Pick a valid group in /${cmd} → Group.`,
  diagGroupNone: (cmd: string) => `⬜ **Group** None configured (linking only). Pick a group in /${cmd} → Group to sync ranks.`,
  diagBindingsSummary: (ranks: number, other: number, linked: string) => {
    const parts = [`${ranks} rank ${ranks === 1 ? "binding" : "bindings"}`];
    if (other) parts.push(`${other} group/guest/linked ${other === 1 ? "binding" : "bindings"}`);
    if (linked) parts.push(`${linked} for linked members`);
    return `✅ **Bindings** ${parts.join(" · ")}`;
  },
  diagBindingsNone: (cmd: string) => `⚠️ **Bindings** None configured yet. Add rank-to-role mappings in /${cmd} → Roles.`,
  diagLastSync: (when: string, everyoneLast: string) => `✅ **Last successful sync** ${when}${everyoneLast ? ` (${everyoneLast})` : ""}`,
  diagLastSyncNever: "⬜ **Last successful sync** never run",
  diagMissingPerms: "❌ **Discord permissions** Missing Manage Roles permission (or role access in this server). Enable Manage Roles on the bot's role in Server Settings → Roles.",
  diagHierarchy: (roles: string, bot: string) => `❌ **Role hierarchy** ${roles} sit at or above ${bot}. In Server Settings → Roles, drag ${bot} above them.`,
  diagDeletedRoles: (roles: string, cmd: string) => `❌ **Invalid role mapping** ${roles} no longer exist in this server. Remove or replace them in /${cmd} → Roles.`,
  diagInvalidRanks: (ranks: string, group: string, cmd: string) => `⚠️ **Invalid rank mapping** Rank ${ranks} no longer exists in **${group}**. Update those bindings in /${cmd} → Roles.`,
  diagUnlinked: (who: string, cmd: string) => `⬜ **Account check** ${who}: no Roblox account linked yet. Run /${cmd} (or press Link Roblox) to link once, then re-check.`,
  diagMemberBusy: (who: string) => `⚠️ **Account check** ${who}: Roblox is temporarily rate-limited or unreachable, so group ranks couldn't be read. Existing roles are left unchanged; try again in a minute.`,
  diagMemberHeld: (who: string, account: string, why: string) => `⚠️ **Account check** ${who} (${account}): held by server requirement (${why}).`,
  diagMemberNotInGroup: (who: string, account: string, group: string) => `⬜ **Account check** ${who} (${account}): linked, not a member of **${group}** on Roblox (no rank roles match).`,
  diagMemberInGroup: (who: string, account: string, rankName: string, rank: number, group: string, roles: string) =>
    `✅ **Account check** ${who} (${account}): **${rankName}** (${rank}) in **${group}** → ${roles ? `maps to ${roles}` : "no binding covers this rank yet"}.`,
  diagMemberLinked: (who: string, account: string) => `✅ **Account check** ${who} (${account}): linked.`,
  diagRankingOff: "⬜ **Rank changes (optional)** Off in this bot. Linking and Discord role sync still work normally.",
  diagRankingOthersServer: "⬜ **Rank changes (optional)** Not enabled for this server (only the bot owner's servers or allowed servers can use the owner's Open Cloud key).",
  diagRankingBadName: "⚠️ **Rank changes (optional)** Invalid Key name setting (must start with `ROBLOX_` and not be `ROBLOX_GAME_SECRET`).",
  diagRankingMissing: (name: string) => `⬜ **Rank changes (optional)** No Open Cloud key saved as \`${name}\` (not required for linking or role sync). To enable Discord rank changes, the bot owner creates a narrowly scoped Open Cloud key (Groups API: \`group:read\` + \`group:write\` for this group) on create.roblox.com and saves it as secret \`${name}\`.`,
  diagRankingRefused: (name: string) => `❌ **Rank changes (optional)** Roblox refused \`${name}\` (expired/invalid key, missing \`group:write\` permission for this group, or the key owner's rank isn't above the target rank). Create or fix the Open Cloud key on create.roblox.com and update \`${name}\`.`,
  diagRankingPaused: "⚠️ **Rank changes (optional)** Paused for 30 minutes by the safety limit after a burst of rank changes.",
  diagRankingReady: (name: string, cmd: string) => `✅ **Rank changes (optional)** Open Cloud key saved as \`${name}\` (not write-tested here). Staff using /${cmd} must be linked, in the group, and outrank the member and target rank.`,
  diagNextStep: (stepText: string) => `**Next step:** ${stepText}`,
  diagNextSetup: (cmd: string) => `Run /${cmd} to pick your Roblox group and configure rank-to-role bindings.`,
  diagNextBusy: "Wait a minute for Roblox's rate limit or outage to clear, then re-run this check. Existing Discord roles are untouched.",
  diagNextInvalidGroup: (cmd: string) => `Open /${cmd} → Group and enter a valid Roblox group link or ID.`,
  diagNextPerms: "In Discord Server Settings → Roles, grant Manage Roles to the bot's role.",
  diagNextHierarchy: (bot: string) => `In Discord Server Settings → Roles, drag ${bot} above the bound roles.`,
  diagNextMappings: (cmd: string) => `Open /${cmd} → Roles to remove deleted Discord roles or stale Roblox rank bindings.`,
  diagNextAddBinds: (cmd: string) => `Open /${cmd} → Roles to bind Roblox group ranks to Discord roles.`,
  diagNextLink: (cmd: string, isSelf: boolean) => isSelf ? `Run /${cmd} (or click Link Roblox below) to link your account, then test sync.` : `Ask the member to run /${cmd} and link their Roblox account.`,
  diagNextKeyName: "Update the Key name setting in /settings to a valid ROBLOX_* secret name.",
  diagNextKeyRefused: (name: string) => `Replace secret ${name} on the bot's page with a valid Open Cloud key scoped to group:read + group:write for this group.`,
  diagNextHealthy: (cmd: string) => `Setup looks healthy. Have a member run /${cmd} (or press Test it on me in setup) to verify role sync.`,
  stepNickOff: "⬜ **Nicknames** Off in this bot. The bot's owner can turn them on.",
  stepNick: (nick: string) => `✅ **Nicknames** Yours would be **${nick}**.`,
  stepNickNone: "⬜ **Nicknames** None: the Nickname setting is empty.",
  stepPanel: (where: string) => `✅ **Verify panel** Posted in ${where}.`,
  stepNoPanel: "⬜ **Verify panel** Not posted yet.",
  stepPanelVerification: "⬜ **Verify panel** Verification's panel links Roblox. Set it up with /verify setup.",
  stepRankingOff: "⬜ **Ranking from Discord** Off in this bot.",
  stepRankingNotAllowed: "⬜ **Ranking from Discord** Works here only if the bot's owner allows this server. They can ask camel-builder.",
  stepNoKey: "⬜ **Ranking from Discord** Needs a key. See Ranking.",
  stepKey: (name: string) => `✅ **Ranking from Discord** A key is saved as ${name}.`,
  stepGameOff: "⬜ **Game status** Off.",
  stepGame: (name: string, where: string) => `✅ **Game status** ${name}${where ? `, in ${where}` : ". Pick a channel on the Game page"}.`,
  postPanel: "Post the verify panel here",
  panelPosted: (where: string) => `Posted the verify panel in ${where}.`,
  panelFailed: (why: string) => `I couldn't post the panel here. ${why}`,
  panelVerification: "Verification's panel links Roblox. Set it up with /verify setup.",
  testOnMe: "Test it on me",
  pages: { group: "Group", roles: "Roles", ranking: "Ranking", game: "Game", back: "Back" },

  // The Roles page and binds
  rolesTitle: "Roles from Roblox",
  everyoneGets: (role: string) => `Everyone linked gets ${role}.`,
  rankRow: (rank: number, name: string, roles: string) => `\`${rank}\` ${name} → ${roles || "no role"}`,
  moreRoles: (list: string) => `**More roles** ${list}`,
  rolesFooter: "A rank's role goes to members at exactly that rank. Ranges and \"any rank\" add to it.",
  bindRange: (from: number, to: number, group: string) => from === to ? `Rank ${from}${group ? ` in ${group}` : ""}` : `Ranks ${from}-${to}${group ? ` in ${group}` : ""}`,
  bindGroup: (group: string) => `Any rank${group ? ` in ${group}` : ""}`,
  bindGuest: (group: string) => `Not in ${group || "the group"}`,
  bindLinked: "Linked",
  bindPass: (name: string) => `Owning ${name}`,
  rankGone: (rank: number, group: string) => `no rank ${rank} in ${group} any more`,
  matchAgain: "Match by name again",
  makeMissing: (n: number) => `Make roles for the ${n} missing`,
  addRole: "Add a role",
  removeRole: "Remove a role",
  pickRole: "Pick the role",
  whatGives: (role: string) => `What gives ${role}?`,
  kindRange: "One rank or a range of ranks…",
  kindGroup: (group: string) => `Any rank in ${group}`,
  kindGuest: (group: string) => `Not being in ${group}`,
  kindLinked: "Being linked",
  bindForm: "A role from ranks",
  fromRank: "From rank",
  toRank: "To rank",
  otherGroup: "Another group's link or id",
  rankNumbers: "Ranks are numbers from 1 to 254.",
  bound: (role: string, what: string) => `${role} now follows: ${what}. Members get it at their next check, or press Update everyone on the setup card.`,
  removed: (role: string) => `Removed. Nobody loses ${role} now. The bot stops managing it from their next check.`,
  removePick: "Pick a role to stop managing",
  noBinds: "No roles follow Roblox yet.",
  noGroupForBind: "Pick the server's Roblox group first, on the Group page.",
  refuseEveryone: "@everyone can't be given.",
  refuseManaged: (role: string) => `${role} is a bot's or an integration's role, so nobody can give it.`,
  refuseAbove: (role: string) => `${role} is at or above my role. In Server Settings > Roles, drag my role above it.`,
  refuseVerified: (role: string) => `${role} is verification's role. It opens the server, so it stays verification's.`,
  refuseLevel: (role: string) => `${role} is a leveling reward. A role follows either levels or Roblox, not both.`,
  refuseRoster: (role: string, dept: string) => `${role} is a ${dept} rank on the roster. A role follows either the roster or Roblox, not both.`,
  refuseLinkedRole: (role: string) => `${role} is the Role for linked members already.`,
  refuseDangerous: (role: string, powers: string) => `${role} has ${powers}, so I don't match a rank to it by name. Add it on the Roles page if you mean to.`,
  tooManyBinds: `That's ${MAX_BINDS} roles already. Remove one first.`,
  tooManyGroups: `That's ${MAX_GROUPS} groups already.`,

  // The game status post (5.7)
  gameTitle: "Game status",
  gameNone: "No game is set yet.",
  gamePick: "Pick the game",
  gameForm: "Your game",
  gameField: "Game link or id",
  gamePostIn: "Post it in…",
  gameAgain: "Post it again",
  gameNotFound: "There's no Roblox game with that link or id. Copy the link from the game's page and try again.",
  gameErlc: "That's ER:LC itself, which thousands play at once. Your private server's players show with the bot's ER:LC part. Ask the bot's owner to add it.",
  gameSet: (name: string) => `The game is **${name}**. Pick a channel for its status post.`,
  gamePosted: (where: string) => `The status post is in ${where}. It updates every few minutes.`,
  playing: (n: string) => `🟢 **${n}** playing now`,
  visits: (visits: string, favs: string) => `👀 **${visits}** visits · ⭐ **${favs}** favourites`,
  peak: (n: string, at: string) => `📈 Today's peak **${n}** at ${at}`,
  gameUpdated: (now: string, game: string) => `-# Updated ${now}. The game was last updated ${game}.`,
  play: "Play",
  panelLine: (group: string, ranks: number, linked: number) => `${group} · ${ranks} rank ${ranks === 1 ? "role" : "roles"} · ${linked.toLocaleString("en-US")} members linked here`,
  notSetUp: (cmd: string) => `Not set up yet. Run /${cmd}.`,
} as const;

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago": how long ago, for the page. */
export function agoWords(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  const [n, unit] = days ? [days, "day"] : hours ? [hours, "hour"] : [minutes, "minute"];
  return n === 0 ? "just now" : `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

const count = (n: number) => n.toLocaleString("en-US");

/**
 * Everything the dashboard page shows that its handlers word (dashboard.ts; page.tsx keeps its fixed labels), in the
 * voice of TEXT. A page shows no mentions, markdown or slash-command pills: names are plain words, cleaned and cut by
 * the handler. `cmd` is a command as people type it after the slash ("roblox setup", or "setup" in a bot of this
 * module alone).
 */
export const PAGE = {
  // The top of the page
  notSetUp: (cmd: string) => `Roblox isn't set up in this server yet. Run /${cmd} in Discord to pick your group and roles.`,
  help: (cmd: string) => `Change the group and which ranks give which roles with /${cmd} in Discord.`,
  /** The Ranking tile: its value, and its small line. */
  ranking: { off: "Off", othersServer: "Not allowed here", noGroup: "No group", noKey: "No key", unknown: "Not checked", paused: "Paused", refused: "Key refused", ready: "Ready", working: "Working" },
  rankingHint: {
    off: "Off in this bot", othersServer: "The bot's owner decides", noGroup: "Needs the group", noKey: "See Settings", unknown: "Looks within the hour",
    paused: "For 30 minutes", refused: "See Settings", ready: "Not used yet",
  },
  workedHint: (ago: string) => `Last rank change ${ago}`,
  /** The Paused tile's small line: the time left, counted down. */
  pausedHint: (left: string) => `${left} left`,
  /** "25 minutes", "1 minute": what is left of camel's 30-minute pause. */
  minutes: (n: number) => `${count(n)} ${n === 1 ? "minute" : "minutes"}`,
  /** The ranking key on the Settings tab. Its name is shown only when it is a name a secret can have; never its value. */
  key: {
    off: "Ranking from Discord is off in this bot. The bot's owner can turn it on through camel-builder.",
    othersServer: "Ranking works here only if the bot's owner allows this server. They can ask camel-builder.",
    noGroup: (cmd: string) => `Ranking needs the server's Roblox group. Pick it with /${cmd} in Discord.`,
    badName: "The Key name setting has to start with ROBLOX_ and use only capital letters, numbers and underscores, like ROBLOX_API_KEY. It can't be ROBLOX_GAME_SECRET, the game's own secret. Change it with /settings in Discord.",
    missing: (name: string) => `Ranking needs a key, and none is saved yet. The bot's owner makes one with these steps and saves it on the bot's page as a secret named ${name}.`,
    unknown: "The bot looks for the key every hour and hasn't looked yet. If the bot's owner hasn't saved one, here's how.",
    /** Ready: what proves it works is the last rank change that went through. */
    ready: (ago: string) => `Ranking works. The last rank change went through ${ago}.`,
    readyUnused: "Ranking is ready. No rank has been changed from Discord yet.",
    refused: (ago: string) => `Roblox refused the key ${ago}, so ranks can't be changed. The bot's owner makes a new key with these steps and saves it on the bot's page.`,
    paused: (left: string) => `Rank changes are paused for ${left} more. This bot changed many ranks, or removed many members, in a short time. The bot's owner can raise the limit under Safety limits on the bot's page.`,
    /** Markdown (the page draws it as a numbered list). Roblox's own button names stay, as the owner has to find them. */
    steps: (name: string, replace: boolean) => [
      "1. Sign in to create.roblox.com as your group's owner, or another account that can change ranks there. The key can only give ranks below that account's own.",
      "2. Go to Open Cloud, then API Keys, and press Create API Key. Give it any name.",
      "3. Add the Groups API, pick your group, and allow Read and Write.",
      "4. Under Accepted IP Addresses, add 0.0.0.0/0. It lets the bot reach Roblox from anywhere.",
      "5. Save the key, and copy it when Roblox shows it. Roblox shows it only once.",
      `6. On the bot's page at bots.camelai.com, open Secrets and add a secret named ${name}, with the key as its value.${replace ? ` Replace the ${name} that's there.` : ""}`,
      "",
      replace ? "The Ranking tile says Working once a rank change goes through with the new key."
        : "The Ranking tile says Ready once the bot finds the key, within the hour, and Working after the first rank change.",
    ].join("\n"),
  },
  /** Problems the module keeps for /settings (by purpose), in fixed words: a problem's own text names roles as mentions. */
  problem: {
    /** `bot`: the bot's own role's name, or "" when it can't be read. */
    /** `roles`: the bound roles above the bot's, read live ("" when none are now, or the read failed). */
    roles: (ago: string, bot: string, roles: string, many: boolean) => roles
      ? `The bot can't give ${roles}, because ${bot ? `its role, ${bot},` : "its role"} is below ${many ? "them" : "it"}. This started ${ago}. The steps are on the Roles tab.`
      : `The bot can't give one of your rank roles, because ${bot ? `its role, ${bot},` : "its role"} is below it. This started ${ago}. The Roles tab shows which role.`,
    /** The key's notices on every tab: short, pointing to the Settings tab, which says the rest once. */
    keyRefused: (ago: string) => `Roblox refused the ranking key ${ago}, so ranks can't be changed. The Settings tab shows how the bot's owner makes a new one.`,
    paused: (left: string) => `Rank changes are paused for ${left} more. The Settings tab says why.`,
    bind: (cmd: string) => `A role that ranks give was deleted. Remove it on the Roles page of /${cmd}.`,
    group: (cmd: string) => `Roblox can't find this server's group any more. Pick it again with /${cmd}.`,
    game: "The game status post was deleted or can't be edited. Post it again on the Game tab.",
    nick: "The bot can't change nicknames. It needs Manage Nicknames.",
    log: "The bot can't post in the log channel. Check it can see the channel and send messages there, or pick another on the Settings tab.",
    rankLog: "The bot can't post in the rank log channel. Check it can see the channel and send messages there, or pick another on the Settings tab.",
  },
  /** Update everyone's last summary (its counts), and how long ago it finished when the bot knows. */
  everyoneLast: (counts: string, ago: string) => ago ? `Last run ${ago}. ${counts}` : `Last run. ${counts}`,

  // Members
  /** The Status tag: a held member's tag is the reason itself. */
  status: { linked: "Linked", allowed: "Let in", notIn: "Linked, not in group", kept: "Unlinked, roles kept" },
  heldTag: { young: "Account too new", group: "Not in group", banned: "Banned on Roblox", shared: "Shared account" } as Readonly<Record<string, string>>,
  rank: (name: string, n: number) => `${name} (${n})`,
  notIn: (group: string) => `Not in ${group}`,
  notRead: "Not read yet",
  member: "Member",
  account: (display: string, name: string) => display && display !== name ? `${display} (@${name})` : `@${name}`,
  /** Why a member is held back (requirements.ts), as staff read it in their window. */
  why: {
    young: (old: number, need: number, from: string) => `Held back. Their Roblox account is ${old} days old, and this server asks for ${need}. They pass on ${from}.`,
    group: (group: string) => `Held back. They aren't in ${group} on Roblox, and this server asks for it.`,
    banned: "Held back. Their Roblox account is banned on Roblox.",
    shared: (other: string) => `Held back. ${other}, another member here, linked this same Roblox account.`,
    unlinked: "They unlinked Roblox. The roles they had stay until staff update them.",
  },
  /** What Let in anyway skips (whois's FLAG_WORDS). */
  rule: { young: "the age limit", group: "the group rule", banned: "the Roblox ban", shared: "the one-account rule" } as Readonly<Record<string, string>>,
  anotherMember: "another member",
  aStaffMember: "a staff member",
  allowed: (rule: string, who: string) => `Let in past ${rule} by ${who}.`,
  /** What Let in anyway skips, in each rule's own words (the window's first line says they get their roles now). */
  letIn: {
    young: (old: number, from: string) => `Their account is ${old} days old. Without this, they'd get roles on ${from}.`,
    group: (group: string) => `They aren't in ${group} on Roblox.`,
    banned: "Their Roblox account is banned on Roblox.",
    shared: (name: string, other: string, account: string) => `${name} and ${other} will both use ${account}. If ${name} links a different account, the rule checks again.`,
  },
  rankNow: (name: string, rank: string) => `${name} is ${rank}.`,
  yourRank: (rank: string) => `Your rank is ${rank}, so you can give any rank below it.`,
  /** Change rank on a Roblox account another member here also linked: the rank is the account's. */
  sharedRank: (other: string, account: string) => `${other} uses ${account} too, so ${other}'s rank changes as well.`,
  /** Why a linked member who isn't held back has no rank role, and what to do. */
  roleWhy: {
    notIn: (group: string) => `They aren't in ${group} on Roblox, so no rank gives them a role.`,
    none: (rank: string, cmd: string) => `${rank} has no role set up. Add one on the Roles page of /${cmd} in Discord.`,
    deleted: (rank: string, cmd: string) => `The role for ${rank} was deleted. Remove it on the Roles page of /${cmd}, then add another.`,
    above: (role: string, bot: string) => `${role} is above ${bot ? `the bot's role, ${bot},` : "the bot's role"} so the bot can't give it. The Roles tab has the steps.`,
  },
  /** Change rank hidden while the key is refused or rank changes are paused (the press would fail). */
  cantRankKey: {
    refused: "Roblox refused the ranking key, so ranks can't be changed until there's a new one. The Settings tab says how.",
    paused: (left: string) => `Rank changes are paused for ${left} more.`,
  },
  /** Why a member window's Change rank is missing (Update roles and Let in anyway say core.mayActOn's own words). */
  cantRank: {
    staff: "Only the staff roles and Can change ranks can change ranks.",
    notIn: (name: string, group: string) => `${name} isn't in ${group}, so their rank can't be changed here.`,
    owner: "Nobody can change the owner's rank from Discord.",
    own: "You can't change your own rank.",
    noRanks: "No other ranks are known here yet. The ranks you can pick are the ones members here hold or held.",
    notRead: "Their rank hasn't been read yet. Press Update roles first.",
    othersServer: "Ranking works here only if the bot's owner allows this server. They can ask camel-builder.",
  },

  // Roles
  bindsAbout: (cmd: string) => `Each row is a role the bot gives and takes by Roblox rank. Change them on the Roles page of /${cmd}.`,
  noBinds: (cmd: string) => `No roles follow Roblox ranks yet. Add them on the Roles page of /${cmd} in Discord.`,
  roleTag: { deleted: "Deleted", above: "Above the bot" },
  gives: (powers: string) => `Gives ${powers}`,
  /** `bot`: the bot's own role's name, or "" when it can't be read. */
  /** The steps, naming the roles from the live read (`roles`: their names joined). */
  belowBot: (bot: string, roles: string) => `Drag ${bot || "the bot's role"} above ${roles} in Server Settings, Roles. Then press Update everyone at the bottom of this tab.`,
  /** The live check is clean while the problem a check stored stands: the roles were moved since. */
  fixedNow: (bot: string) => `Every rank role is below ${bot || "the bot's role"} now. Press Update everyone to give the roles it missed.`,
  linkedRow: "Linked, not held back",
  deletedRoles: (n: number, cmd: string) => `${n === 1 ? "One of these roles was" : `${n} of these roles were`} deleted. Remove ${n === 1 ? "it" : "them"} on the Roles page of /${cmd}.`,
  rolesUnread: "The bot couldn't read the server's roles just now, so problems with them aren't shown.",
  unboundMore: (n: number) => `And ${count(n)} more ${n === 1 ? "rank" : "ranks"}.`,
  /** `linked`: as the Linked members tile counts them; `kept`: those who unlinked and kept their roles, checked too. */
  /**
   * `take`: When someone unlinks is Take their roles, so a check takes an unlinked member's roles; with Keep, Update
   * everyone leaves them (only Update roles on that member takes them).
   */
  everyoneLine: (linked: number, kept: number, take: boolean) => {
    const n = linked + kept, minutes = Math.max(1, Math.ceil(n / 60));
    const time = `It checks about 60 people a minute, so this takes about ${count(minutes)} ${minutes > 1 ? "minutes" : "minute"}.`;
    const who = kept ? `This checks ${count(n)} members: the ${count(linked)} linked here, and ${count(kept)} who unlinked.` : `This checks the ${count(n)} ${n === 1 ? "member" : "members"} linked here.`;
    const unlinked = take ? " Anyone who unlinked loses their Roblox roles." : kept ? ` ${kept === 1 ? "The one who unlinked keeps their roles" : "Those who unlinked keep their roles"}. Update roles on ${kept === 1 ? "them" : "one of them"} takes ${kept === 1 ? "them" : "theirs"}.` : "";
    return `${who} ${time}${unlinked}`;
  },
  /** Update everyone's window, while the stored "role refused" stands and the live read names the roles. */
  everyoneAbove: (roles: string, many: boolean) => `${roles} ${many ? "are" : "is"} above the bot's role, so nobody gets ${many ? "them" : "it"} until you fix the role order.`,
  everyoneRaid: "Raid mode is on, so the checks wait until it ends.",

  // The rank log
  change: (from: string, to: string) => `${from} to ${to}`,
  up: "Promoted", down: "Demoted",
  byStaff: (name: string) => `By ${name}`,
  byApp: (n: string) => `From application #${n}`,
  byRoblox: "Made on Roblox",
  byBot: "By the bot",
  inGroup: (group: string) => `In ${group}`,
  /** A rank change in a group the server no longer uses (each change is logged in the server's group of the time). */
  previousGroup: "In your previous group",
  notHere: "Not in this server",
  robloxAccount: (id: number) => `Roblox account ${id}`,

  // The game
  gameNone: "No game is set. Add your game's link below to post its players and visits in a channel.",
  gameName: (name: string) => name || "Your game",
  shown: "As the status post last showed them. It updates every few minutes when a number changes.",
  noPost: "The status post isn't up. Press Post the game status.",
  noChannel: "Pick a channel for the status post below.",

  // Settings
  groupNow: (group: string, cmd: string) => `Your Roblox group is ${group}. Change it with /${cmd} in Discord.`,
  noGroupNow: (cmd: string) => `No Roblox group is set. Pick one with /${cmd} in Discord.`,

  // Done
  saved: "Saved.",
  updated: (name: string, changes: string) => `Updated ${name}.${changes ? ` ${changes}` : ""}`,
  theyGot: (roles: string) => `They got ${roles}.`,
  wasTaken: (roles: string, many: boolean) => `${roles} ${many ? "were" : "was"} taken.`,
  nothingFor: (name: string) => `Nothing needed changing for ${name}.`,
  updatedHeld: (name: string, why: string) => `Updated ${name}. They didn't get Roblox roles: ${why}.`,
  updatedGated: (name: string) => `${name} isn't verified yet. They get their Roblox roles once they are.`,
  hasntLinked: (name: string) => `${name} hasn't linked a Roblox account, so nothing changed.`,
  left: (name: string) => `${name} isn't in the server any more.`,
  staffWhy: {
    young: (old: number, need: number) => `their Roblox account is ${old} days old (this server asks for ${need})`,
    group: (group: string) => `they aren't in ${group} on Roblox`,
    banned: "their Roblox account is banned on Roblox",
    shared: (other: string) => `this Roblox account is already linked to ${other}`,
  },
  letInDone: (name: string) => `Let ${name} in. Their roles are updated.`,
  letInBusy: (name: string) => `Let ${name} in. Roblox is busy, so their roles come at their next check.`,
  rankDone: (name: string, rank: string, inServer: boolean) => `${name} is now ${rank}.${inServer ? " Their Discord roles are updated." : ""}`,
  rankSame: (name: string, rank: string) => `${name} is ${rank} already.`,
  /** The rank changed, and the check that moves their Discord roles waits for Roblox. */
  rankDoneLater: (name: string, rank: string) => `${name} is now ${rank}. Their Discord roles update within the hour.`,
  /** Roblox refused the key, or camel's limit paused rank changes: nothing changed, and the state is kept for the tile. */
  rankKeyRefused: "The rank didn't change. Roblox refused the ranking key, so the bot's owner needs to replace it. The steps are on the Settings tab.",
  rankPausedDone: (left: string) => `The rank didn't change. Rank changes are paused for ${left} more, because this bot changed many ranks in a short time. The Settings tab says more.`,
  /** Update roles: roles Discord refused (the bot's role below them), and a nickname the bot set. */
  updatedRefused: (roles: string, many: boolean) => `The bot couldn't give ${roles}, because its role is below ${many ? "them" : "it"}. The Roles tab has the steps.`,
  theirNick: (nick: string) => `Their nickname is now ${nick}.`,
  everyoneStarted: (n: number, raid: boolean) => `Started on ${count(n)} linked ${n === 1 ? "member" : "members"}. The log channel gets a summary at the end.${raid ? " Raid mode is on, so the checks wait until it ends." : ""}`,
  gamePosted: "Posted the game status. It updates every few minutes.",

  // Refusals
  reload: "This changed since the page loaded. Reload the page and try again.",
  notFound: "That member isn't on this list any more. Reload the page.",
  cooldown: TEXT.cooldown,
  busy: TEXT.busy,
  notHeld: (name: string) => `${name} isn't held back any more.`,
  alreadyIn: (name: string) => `${name} was let in already.`,
  notLinked: (name: string) => `${name} isn't linked to Roblox any more.`,
  setUpFirst: (cmd: string) => `Set up Roblox with /${cmd} in Discord first.`,
  running: (done: number, total: number) => `Update everyone is running already. ${count(done)} of ${count(total)} checked.`,
  /** canRank's and changeRank's refusals (by their `code`), in the page's words. */
  refuse: {
    staff: "Only the staff roles and Can change ranks can change ranks.",
    off: "Ranking from Discord is off in this bot.",
    noKey: "Ranking needs a key first. The Settings tab says how.",
    noGroup: (cmd: string) => `This server has no Roblox group yet. Pick one with /${cmd} in Discord.`,
    groupGone: (cmd: string) => `Roblox has no group with this server's group id any more. Pick the group again with /${cmd}.`,
    own: "You can't change your own rank.",
    below: (rank: string, n: number) => `You can only change ranks below your own (${rank}, ${n}).`,
    linkFirst: (cmd: string) => `Link your Roblox account first with /${cmd} in Discord, so the bot can check your rank.`,
    youNotIn: (group: string) => `You're not in ${group}, so you can't change ranks in it.`,
    owner: TEXT.ownerRank,
    remove: TEXT.removeOnRoblox,
    theyNotIn: (name: string, group: string) => `${name} isn't in ${group}. They join the group first, then you can rank them.`,
    noRank: (rank: number, group: string) => `${group} has no rank ${rank}. Reload the page and pick another.`,
    keyRefused: TEXT.keyRefused,
    paused: TEXT.rankPaused,
    othersServer: "Ranking works here only if the bot's owner allows this server. They can ask camel-builder.",
    refused: (group: string) => `Roblox refused this change. The key's account can only give ranks below its own, and it needs permission to change ranks in ${group}.`,
  },
  noGame: "No game is set. Add your game's link first.",
  noGameChannel: "Pick a channel for the status post first.",
  postUp: "The status post is up already.",
  postFailed: "The bot couldn't post there. Check it can see the channel and send messages in it.",
  gameNotFound: TEXT.gameNotFound,
  gameErlc: "That's ER:LC itself, which thousands play at once, so it can't be this server's game.",
  notUsed: "That setting isn't used in this bot. Reload the page.",
  /** Discord asked the bot to wait (a read of the server's members, channels or roles). */
  discordBusy: "Discord asked the bot to wait. Try again in a minute.",
  /** A server reached by the bot's public link that hasn't allowed roles: the bot can't read the role order. */
  rolesNotAllowed: "This server hasn't let the bot read roles. Allow it on the bot's page, then try again.",
  /** The window showed another hold or Roblox account than the member has now. */
  changedSince: "Their account changed since you opened this. Open it again.",
  rankChangedSince: "Their rank changed since you opened this. Open it again.",
  /** A Game save Roblox can't take: done words, as the save's wait is kept. */
  gameNotSaved: (why: string) => `Nothing was saved. ${why}`,
  gameCooldown: (seconds: number) => `You saved the game a moment ago. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
  /** Post the game status didn't post because Roblox didn't answer about the game (busy, or the game is gone). */
  gameUnread: "The bot couldn't read the game from Roblox just now. Try again in a minute.",
  badSetting: (label: string) => `That value doesn't fit ${label}. Reload the page and try again.`,
} as const;
