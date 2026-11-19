// Every sentence economy's dashboard page (page.tsx, its handlers in dashboard.ts) shows, in the voice of the cards.
// The cards keep their own words in their files. Amounts come in as written for the page ("🪙 1,250", or
// "1,250 tacos" when the money's emoji is one of the server's), names already cleaned: no Discord markup here.
import { joinList, plural } from "../core/index.ts";

/** "1 day", "3 hours": a wait in words (format.ts inWords). */
type Words = string;

/** "once a minute", "once an hour", "once every 5 minutes". */
const onceEvery = (wait: Words) => (/^1 \w+$/.test(wait) ? `once a${wait === "1 hour" ? "n" : ""} ${wait.slice(2)}` : `once every ${wait}`);

export const PAGE = {
  reload: "That didn't work. Reload the page and try again.",

  // The top of the page, and Wallet.
  notOnBoard: "Not on the board",
  noStreak: "None",
  streak: (days: number) => plural(days, "day"),
  frozen: "Staff froze your coins, so you can't send, bet or buy for now. You still earn them.",
  boost: (x: number, left: Words) => `🔥 A ${x}× coin boost is on for ${left} more. Daily, work, chat and role pay count ${x === 2 ? "double" : `${x} times`}.`,
  dailyFirst: (command: string) => `Your first daily is ready. Claim it with ${command} in Discord.`,
  dailyReady: (command: string) => `Your daily is ready. Claim it with ${command} in Discord.`,
  dailyKeep: (command: string, streak: number) => `Your daily is ready. Claim it with ${command} in Discord to keep your ${streak}-day streak.`,
  dailyWait: (left: Words) => `Your next daily is ready in ${left}.`,
  workReady: (command: string) => `You can work a shift now with ${command} in Discord.`,
  workWait: (left: Words) => `Your next shift starts in ${left}.`,
  chat: (low: string, high: string, wait: Words, cap: string | null) => `Chatting earns ${low === high ? low : `${low} to ${high}`} a message, ${onceEvery(wait)}${cap ? `, up to ${cap} a day` : ""}.`,
  chatOff: "Chatting doesn't earn coins in this server.",
  roleFor: (until: Words) => `Ends in ${until}.`,
  roleForGood: "Yours for good.",
  useLabel: (name: string) => `Use ${name}`,
  requestFoot: "Request items ask staff for something. Press Use when you want it.",
  // A request item's Use window, under "It's used up, and staff get a message.": where staff see it, and how the
  // member says what they want (items.ts useItem: the post names only the member and the item).
  useChannel: "It goes to their request channel and only says you used it, so tell them what you want in Discord.",
  useTicket: "It opens a ticket in Discord, where you tell them what you want.",
  useNoChannel: "Staff haven't picked a channel for requests yet, so it can't be used for now.",
  casinoHere: (games: number, bet: string, back: string, share: string) => `In the last 30 days, members here bet ${bet} in ${plural(games, "game")} and got ${back} back (${share}).`,
  casinoNobody: "Nobody has played here in the last 30 days.",
  casinoWhere: (flip: string, slots: string, channels: number) => `Play with ${flip} or ${slots} in Discord${channels ? ` in the casino ${channels === 1 ? "channel" : "channels"}` : ""}.`,

  // Shop.
  gives: (role: string, length: Words | null) => `Gives ${role}${length ? ` for ${length}` : ""}.`,
  left: (stock: number) => `${stock} left.`,
  buyLabel: (price: string) => `Buy for ${price}`,
  afterBuy: (left: string) => `You'll have ${left} left.`,
  adds: (role: string, until: Words, length: Words) => `You already have ${role} for ${until} more, so this adds ${length}.`,
  asksStaff: "Staff do it for you when you use it from your Wallet.",
  haveRole: (until: Words, length: Words) => `You have it for ${until} more. Buying again adds ${length}.`,
  why: {
    frozen: "Staff froze your coins, so you can't buy.",
    // What only staff can fix: a member sees only that it isn't for sale (staff see why in the item's window).
    gone: "Not for sale right now.",
    powers: "Not for sale right now.",
    staffRole: "Not for sale right now.",
    above: "Its role is above your own highest role, and you have staff powers, so you can't buy it.",
    soldOut: "Sold out.",
    onlyFor: (role: string) => `Only for ${role}.`,
    // The shop list's, with the role shown under it (the list reads no roles of the server).
    onlyForRole: "Only members with this role can buy it.",
    have: "You have this.",
    timed: (role: string) => `You already have ${role}, so a timed one would take it away at the end.`,
    short: (need: string) => `You need ${need} more.`,
  },
  aRole: "a role",
  thatRole: "that role",

  // Buying and using, when pressed.
  itemGone: "That item isn't in the shop any more.",
  priceChanged: (price: string) => `The price changed to ${price}. Look again, then buy.`,
  soldOut: "Someone bought the last one.",
  notEnough: (balance: string) => `You have ${balance} now, which isn't enough.`,
  oneAtATime: "One at a time. Try again in a few seconds.",
  timedOut: "You're timed out in this server, so you can't do that until it ends.",
  roleRefused: (role: string) => `I couldn't give you ${role}, so you weren't charged. Staff have been told. Try again in a few minutes.`,
  bought: (name: string, left: string) => `You bought ${name}. You have ${left} left.`,
  boughtRole: (role: string, length: Words | null) => ` You have ${role}${length ? ` for ${length}` : ""}.`,
  onItsWay: " Your role is on its way. It can take a minute.",
  itsMessage: " Its message is under Your items.",
  noItem: "You don't have that item any more.",
  notRequest: "That item isn't one you use.",
  untold: "I couldn't tell staff, so your item wasn't used. Try again later.",
  noRequestChannel: "There's no channel to tell staff in, so your item wasn't used. Ask staff to pick a request channel.",
  cantPost: "I couldn't post your request for staff, so your item wasn't used. Staff have been told.",
  used: "Staff have been told. They'll get to it soon.",
  usedTicket: "I opened a ticket for it. Staff will get to it there.",
  ticketNo: "Tickets couldn't open one for it, so your item wasn't used. Try again later.",

  // Members and the member window.
  casinoOn: (share: string) => `The casino is on. It paid back ${share} of what was bet here in the last 30 days.`,
  casinoQuiet: "The casino is on. Nobody has played in the last 30 days.",
  casinoOff: "The casino is off.",
  start: (command: string) => `Members can buy only the medal and trophy so far. Add a role to the shop below, or press Starter shop on ${command} in Discord for a ready VIP role.`,
  emptyShop: (command: string) => `The shop is empty. Add an item below, or press Starter shop on ${command} in Discord.`,
  unseeded: (command: string) => `A medal and a trophy go in the shop the first time anyone opens it. Add a role below too, or press Starter shop on ${command} in Discord for a ready VIP role.`,
  items: (names: string[], more: number) => `${names.join(", ")}${more ? `, and ${more} more` : ""}`,
  roles: (lines: string[]) => joinList(lines),
  cantSelf: "You can't change your own coins. The server owner can, or turn on Staff can change their own coins on the Settings tab.",
  bot: "Bots don't have coins.",
  notIn: "They aren't in this server. You can still change their coins.",
  giveLine: (name: string, balance: string) => `${name} has ${balance}. Gifts from staff skip the daily limit on coins from other members. They don't count on Top earners this week.`,
  takeLine: (name: string, balance: string) => `${name} has ${balance}. You can't take more than they have.`,
  setLine: (name: string, balance: string) => `${name} has ${balance} now.`,
  freezeLine: (name: string) => `${name} still earns, but can't send, bet or buy until you unfreeze them.`,
  resetLine: (name: string, balance: string) => `${name}'s ${balance}, items, streak and history go. Roles from the shop stay.`,
  // `only`: what they have now, when it is less than the undo takes back (coins never go below 0).
  undoLine: (change: string, name: string, after: string, only: string | null) =>
    `Your last change to ${name} was ${change}${only ? `, and they have only ${only} now` : ""}. After the undo, ${name} will have ${after}. You can undo it once, within 15 minutes.`,
  amount: (least: number) => `The amount is a whole number from ${least} to 1,000,000,000.`,
  changed: {
    give: (name: string, balance: string, change: string) => `${name} now has ${balance}. That's ${change} more.`,
    take: (name: string, balance: string, change: string, had: string | null) => `${name} now has ${balance}. That's ${change} less.${had ? ` They only had ${had}.` : ""}`,
    set: (name: string, balance: string, had: string) => `${name} now has ${balance}. They had ${had}.`,
    reset: (name: string) => `${name}'s coins, items, streak and history are reset. Roles from the shop stay.`,
    freeze: (name: string) => `Staff froze ${name}'s coins. They still earn, but can't send, bet or buy.`,
    unfreeze: (name: string) => `${name}'s coins work again.`,
  },
  undoGone: "That change was undone already, or it's too old to undo.",
  undone: (name: string, balance: string) => `Undone. ${name} has ${balance} again.`,
  undonePart: (name: string, had: string) => `Undone as far as it goes. ${name} had only ${had}, so I took that.`,

  // History lines: LOG_TEXT's (views.ts) with names in place of mentions, and the amount left to the line's tag.
  aMember: "a member",
  log: {
    sent: "Gift to {other}.{note}", got: "Gift from {other}.{note}", bought: "Bought {item}.", refund: "Refund for {item}.", used: "Used {item}.",
    reward: "Prize from {source}.{note}", charge: "Paid to {source}.{note}", staff_give: "Staff ({staff}) gave coins.{note}",
    staff_take: "Staff ({staff}) took coins.{note}", staff_set: "Staff ({staff}) set the balance.{note}", undo: "Staff ({staff}) undid a change.",
    freeze: "Staff ({staff}) froze these coins.{note}", unfreeze: "Staff ({staff}) unfroze these coins.{note}", staff_reset: "Staff ({staff}) reset these coins.",
  } as Readonly<Record<string, string>>,
  aChange: "A change.",
  you: (name: string) => `${name} (you)`,
  frozenName: (name: string) => `${name} (frozen)`,

  // Requests.
  usedItem: (item: string) => `Used ${item}.`,
  doneBy: (name: string) => `Done by ${name}.`,
  doneByTicket: "Done when its ticket closed.",
  inTicket: "Answer it in its ticket.",
  requestGone: "That request is gone.",
  requestDone: "That request is done already.",
  markedDone: "Marked done.",
  postNotUpdated: " Its post in Discord couldn't be updated.",

  // Managing the shop.
  itemsHelp: "Turn an item off to hide it from the shop. Press an item to change it.",
  collectible: "A collectible",
  cantGive: (role: string) => `Can't give ${role}`,
  tellsStaff: "Tells staff when used",
  noLimit: "No limit",
  stockLeft: (stock: number) => (stock > 0 ? `${stock} left` : "Sold out"),
  forGood: "for good",
  needName: "Give the item a name.",
  price: "The price is a whole number from 1 to 1,000,000,000.",
  limit: "Each member can buy a whole number up to 1,000,000, or 0 for no limit.",
  needRole: "Pick the role it gives.",
  added: (name: string) => `Added ${name} to the shop.`,
  saved: "Saved.",
  notSaved: (why: string) => `Not saved. ${why}`,
  cappedItem: " Today's AI for staff saves is used up, so a word list checked its words instead.",
  cappedJob: " Today's AI for staff saves is used up, so it has a plain line. Add your own lines any time.",
  nothingChanged: "Nothing changed.",
  inShop: (name: string) => `${name} is in the shop again.`,
  hidden: (name: string) => `${name} is hidden from the shop.`,
  deleted: (name: string) => `Deleted ${name}. Members keep what they bought.`,

  // Earning.
  workJobs: "Members work the best-paid job open to them. With none, they work Odd jobs at the pay above.",
  pay: (low: string, high: string) => (low === high ? low : `${low} to ${high}`),
  payDaily: (amount: string) => `+${amount}`,
  jobs: (max: number) => `A server has ${max} jobs at most.`,
  jobName: "Give the job a name.",
  jobPay: "Least and most pay are whole numbers up to 1,000,000.",
  jobSaved: (name: string) => `Saved ${name}.`,
  jobDeleted: (name: string) => `Deleted ${name}.`,
  jobGone: "That job is gone.",
  pickRole: "Pick a role.",
  payEveryone: "Everyone has @everyone. Raise Daily coins on this page instead.",
  paySaved: (role: string, amount: string) => `Members with ${role} get ${amount} more with each daily.`,
  payRemoved: (role: string) => `${role} gets no role pay now.`,
  noBoost: "No boost is on.",
  boostOff: "No boost is on. Start one to make daily, work, chat and role pay count more for a while.",
  boostNow: (x: number, left: Words) => `A ${x}× boost is on for ${left} more. Starting another replaces it.`,
  boostBad: "A boost's multiplier is from 1.1 to 10, for up to 14 days.",
  boostStarted: (x: number, length: Words) => `A ${x}× coin boost is on for ${length}.`,
  boostEnded: "The coin boost ended.",

  // Settings.
  nameLength: "A name is 1 to 24 characters.",
  notEmoji: "That isn't an emoji. Pick one from the emoji list, or one of this server's.",
  inDiscord: (command: string) => `Reset everyone, export, Starter shop, posting the shop and announcing a boost are on ${command} in Discord.`,
} as const;
