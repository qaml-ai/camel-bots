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
  problemNick: "I can't change nicknames. The bot needs Manage Nicknames.",
  problemGroup: (id: number, cmd: string) => `Roblox has no group ${id} any more. Pick the group again in /${cmd}.`,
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
  typeGroup: "Type a group link",
  noGroup: "No group",
  groupForm: "Your Roblox group",
  groupField: "Group link or id",
  noSuchGroup: "There's no Roblox group with that link. Copy it from the group's page and try again.",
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
  stepNoGroup: "⬜ **Group** None. Members are only linked.",
  stepRoles: (ranks: number, linked: string) => `${ranks || linked ? "✅" : "⬜"} **Roles** ${ranks} ${ranks === 1 ? "rank gives" : "ranks give"} a role${linked ? ` · ${linked} for everyone linked` : ""}`,
  stepNickOff: "⬜ **Nicknames** Off in this bot. The bot's owner can turn them on.",
  stepNick: (nick: string) => `✅ **Nicknames** Yours would be **${nick}**.`,
  stepNickNone: "⬜ **Nicknames** None: the Nickname setting is empty.",
  stepPanel: (where: string) => `✅ **Verify panel** Posted in ${where}.`,
  stepNoPanel: "⬜ **Verify panel** Not posted yet.",
  stepPanelVerification: "⬜ **Verify panel** Verification's panel links Roblox. Set it up with /verify setup.",
  stepRankingOff: "⬜ **Ranking from Discord** Off in this bot.",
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
