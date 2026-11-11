import type { PageAccess, PageNode, PageTree, PageValue } from "@shared/pages";
import type { PageMentions } from "../pages";

/**
 * Kit 3's pages for the mock (`?mockPages=kit3`, docs/design/pages.md, Kit 3): a "Server" page with a donut, stacked
 * bars, date axes, tiles with icons and units, cards, a rules fold, a FAQ of folds and a long log in a fold (whose data
 * loads only when it opens), and a "Welcome" page of Message previews: plain words with mentions and a time, a rich
 * embed with fields, buttons and a select, a layout ticket panel, and messages in a list's rows. Trees are written by
 * hand in the spec's shapes; the names of mentions come with each answer, as the server sends them.
 */

export const KIT3_ACCESS: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> } = {
  data: { kit3_overview: "member", kit3_charts: "member", kit3_events: "member", kit3_faq: "member", kit3_log: "guildAdmin", kit3_messages: "member", kit3_posts: "member", kit3_shop: "member", kit3_giveaways: "member", kit3_flagged: "guildAdmin" },
  methods: { kit3_signup: "member" },
};
const KIT3_DATA = new Set(Object.keys(KIT3_ACCESS.data));
export const isKit3Data = (name: string) => KIT3_DATA.has(name);
export const isKit3Method = (name: string) => name === "kit3_signup";

const lit = (value: unknown): PageValue => ({ lit: value as never });
const data = (index: number, ...path: Array<string | number>): PageValue => ({ data: index, path });
const row = (...path: Array<string | number>): PageValue => ({ row: path });
/** A node of any name: kit 3's own (`Message`) are written before the tree's types know them. */
const n = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}): PageNode =>
  ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const text = (words: string, p: Record<string, unknown> = {}) => n("Text", p, [lit(words)]);

const SERVER_TREE: PageTree = {
  v: 1, kit: 3, id: "kit3-server", title: lit("Server") as PageTree["title"], access: "member", refresh: "live",
  data: [{ name: "kit3_overview", args: {} }, { name: "kit3_charts", args: {} }, { name: "kit3_events", args: {} }, { name: "kit3_faq", args: {} },
    { name: "kit3_log", args: { page: lit(1), limit: lit(10) } }, { name: "kit3_shop", args: {} }, { name: "kit3_giveaways", args: {} }, { name: "kit3_flagged", args: {} }],
  methods: ["kit3_signup"], configKeys: [], sourceHash: "mock-kit3-server",
  root: n("Page", { title: lit("Server") }, [
    n("Section", {}, [
      n("Stat", { label: lit("Members"), value: data(0, "members"), format: lit("number"), icon: lit("users"), hint: data(0, "joined_line") }),
      n("Stat", { label: lit("Messages, all time"), value: data(0, "messages"), format: lit("number"), icon: lit("messages-square") }),
      n("Stat", { label: lit("Average first reply"), value: data(0, "reply"), unit: lit("min"), icon: lit("timer") }),
      n("Stat", { label: lit("Coins in the bank"), value: data(0, "coins"), format: lit("number"), unit: lit("coins"), icon: lit("coins") }),
    ]),
    n("Section", { columns: lit(2) }, [
      n("Chart", { of: data(1, "roles"), kind: lit("donut"), x: lit("role"), y: lit("members"), label: lit("Members by role"), format: lit("number") }),
      n("Chart", { of: data(1, "channels"), kind: lit("bar"), stacked: lit(true), x: lit("day"), y: lit(["general", "games", "help"]), label: lit("Messages by channel"),
        names: lit({ general: "#general", games: "#looking-for-group", help: "#help" }) }),
    ]),
    n("Chart", { of: data(1, "joins"), kind: lit("line"), x: lit("day"), y: lit("members"), label: lit("Members, last 30 days"), format: lit("number") }),
    // A card's last part is its button, or the label that says why there is none, in the same place.
    n("Section", { title: lit("Game nights this week"), icon: lit("calendar"), description: lit("Sign-ups close an hour before each starts.") }, [
      n("List", { of: data(2, "rows"), columns: lit(3), empty: lit("Nothing planned yet.") }, undefined, { row: n("Section", { title: row("name") }, [
        n("Text", { format: lit("relative"), size: lit("sm"), tone: lit("muted") }, [row("starts_at")]),
        n("Text", {}, [row("blurb")]),
        // The card's foot: its label, then its button, faded and still in its place when the night is full.
        n("Tag", { text: row("spots_line"), tone: row("tone") }),
        n("Button", { action: lit("kit3_signup"), label: lit("Sign up"), args: { args: { night: row("id") } }, disabled: row("full") }),
      ]) }),
    ]),
    // A List alone in a Section with columns: its rows as cards, three across (the shop the builder probe wrote).
    n("Section", { title: lit("Shop"), icon: lit("coins"), description: lit("Spend the coins you earn by chatting."), columns: lit(3) }, [
      n("List", { of: data(5, "items") }, undefined, { row: n("Section", { title: row("title") }, [
        // The price as a number, in the viewer's own way of writing one ("2,500", "2 500", "2.500").
        n("Text", { format: lit("number") }, [row("price"), lit(" coins")]),
        n("Text", { size: lit("sm"), tone: lit("muted") }, [row("description")]),
        n("Tag", { text: row("stock_line"), tone: row("tone") }),
        n("Button", { action: lit("kit3_signup"), label: lit("Buy"), args: { args: { item: row("id") } }, disabled: row("sold_out") }),
      ]) }),
    ]),
    // Titled rows that open a window start at the row's left edge, and end on a chevron when they show no Button.
    n("Section", { title: lit("Running giveaways"), icon: lit("gift") }, [
      n("List", { of: data(6, "rows"), opens: lit("giveaway"), empty: lit("Nothing is running right now.") }, undefined, { row: n("Section", { title: row("prize") }, [
        n("Text", { format: lit("relative"), size: lit("sm"), tone: lit("muted") }, [row("ends_at")]),
        n("Text", { size: lit("sm"), tone: lit("muted") }, [row("entries_line")]),
      ]) }),
    ]),
    // `<Text quote spoiler>`: what a flagged message said, hidden until a moderator chooses to read it.
    n("Section", { title: lit("Flagged for review"), icon: lit("shield-alert") }, [
      n("List", { of: data(7, "rows"), empty: lit("Nothing flagged.") }, undefined, { row: n("Section", {}, [
        n("Person", { name: row("name"), avatar: row("avatar"), time: row("at") }),
        n("Text", { quote: lit(true), spoiler: lit(true) }, [row("text")]),
        n("Text", { size: lit("sm"), tone: lit("muted") }, [row("rule")]),
      ]) }),
    ]),
    n("Window", { id: lit("giveaway"), title: lit("Giveaway") }, undefined, { row: n("Section", {}, [
      n("Text", { title: lit(true) }, [row("prize")]),
      n("Text", {}, [row("entries_line")]),
      // Every row opens the same way (its chevron); ending one early is in here.
      n("Button", { action: lit("kit3_signup"), label: lit("End now"), tone: lit("danger"), args: { args: { night: row("id") } }, when: row("can_end"), confirm: lit("End this giveaway now?") }),
    ]) }),
    n("Section", { title: lit("Server rules"), fold: lit(true), icon: lit("scroll-text"), description: lit("What everyone agreed to when they joined.") }, [
      text("1. Be kind. No slurs, no harassment, no hate."),
      text("2. Keep spoilers in the spoilers channel, and hide them with the spoiler marks."),
      text("3. No self-promotion outside the share-your-stuff channel."),
      text("4. Dice rolls are final. Arguing with the dice is a 10-minute timeout."),
      text("Breaking a rule earns a strike. Three strikes is a one-day timeout.", { tone: lit("muted"), size: lit("sm") }),
    ]),
    n("Section", { title: lit("Questions people ask"), icon: lit("circle-help") }, [
      n("List", { of: data(3, "rows"), empty: lit("No questions yet.") }, undefined, { row: n("Section", { title: row("q"), fold: lit(true) }, [n("Text", {}, [row("a")])]) }),
    ]),
    // A long log, ten a page, which loads when it opens.
    n("Section", { title: lit("Moderation log"), fold: lit(true), icon: lit("shield"), description: lit("Everything moderators did, newest first. It loads when you open it.") }, [
      n("Table", { of: data(4, "rows"), paged: lit(true), limit: lit(10), columns: lit([{ key: "who", label: "Member", avatar: "avatar" }, { key: "what", label: "What", tag: "tone" }, { key: "by", label: "By" }, { key: "at", label: "When", format: "relative" }]) }),
    ]),
  ]),
};

const WELCOME_TREE: PageTree = {
  v: 1, kit: 3, id: "kit3-welcome", title: lit("Welcome") as PageTree["title"], access: "member", refresh: "live",
  data: [{ name: "kit3_messages", args: {} }, { name: "kit3_posts", args: {} }],
  methods: [], configKeys: [], sourceHash: "mock-kit3-welcome",
  root: n("Page", { title: lit("Welcome") }, [
    n("Section", { title: lit("Welcome message"), icon: lit("party-popper"), description: lit("What a new member sees in #welcome.") }, [n("Message", { of: data(0, "welcome") })]),
    n("Section", { title: lit("Server guide"), icon: lit("book-open"), description: lit("Pinned in #start-here.") }, [n("Message", { of: data(0, "guide") })]),
    n("Section", { title: lit("Ticket panel"), icon: lit("ticket"), description: lit("Posted in #support.") }, [n("Message", { of: data(0, "panel") })]),
    n("Section", { title: lit("Level-up message"), icon: lit("trophy"), description: lit("Sent in #levels.") }, [n("Message", { of: data(0, "levelUp") })]),
    n("Section", { title: lit("Natural 20"), icon: lit("dice-5"), description: lit("Sent when someone rolls a 20.") }, [n("Message", { of: data(0, "cheer") })]),
    // Each post's head says when it goes out (`time`), as Discord will.
    n("Section", { title: lit("Scheduled posts"), icon: lit("megaphone") }, [
      n("List", { of: data(1, "rows"), empty: lit("Nothing scheduled.") }, undefined, { row: n("Message", { of: row("message"), time: row("at") }) }),
    ]),
  ]),
};

export const KIT3_TREES: readonly PageTree[] = [SERVER_TREE, WELCOME_TREE];

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const MIKA = "111111111111111111", ADA = "111111111111111112", GONE = "999999999999999999";
const MODS = "444444444444444444", NEW = "555555555555555555", OLD_ROLE = "888888888888888888";
const ROLES_CHANNEL = "222222222222222222", GENERAL = "333333333333333333", STAFF = "666666666666666666", FAQ = "777777777777777777";

/** The server's names for the ids in these messages: a member can't see #staff-room, so it is Discord's "No Access". */
function mentionsFor(viewer: string): PageMentions {
  return {
    users: { [MIKA]: "Mika", [ADA]: "ada" },
    roles: { [MODS]: { name: "Moderators", color: 0x57f287 }, [NEW]: { name: "New here", color: 0xf0b232 } },
    channels: { [ROLES_CHANNEL]: "pick-roles", [GENERAL]: "general", [FAQ]: "faq", [STAFF]: viewer === "member" ? null : "staff-room" },
  };
}

const unix = (ms: number) => Math.floor(ms / 1000);

function messages(now: number) {
  const night = unix(now + 3 * HOUR + 20 * MINUTE);
  return {
    welcome: `Hey <@${MIKA}>, welcome to **Dice Goblins**! 🎲\nGrab your roles in <#${ROLES_CHANNEL}>, then say hi in <#${GENERAL}>. The <@&${MODS}> are around if you need anything, and game night starts <t:${night}:R>.\n-# You're member #1,240. Staff talk in <#${STAFF}>.`,
    guide: {
      content: `<@&${NEW}> new to the server? Start here.`,
      embeds: [{
        author: { name: "Dice Goblins" },
        title: "Your first week at Dice Goblins",
        url: "https://dicegoblins.example/guide",
        color: 0x5865f2,
        description: "Everything you need before your first game.\n\n**Game nights** run every Friday. Sign up with `/signup` and bring snacks.\n> Be kind. Roll fair.\n||The secret room is behind the tavern.||",
        fields: [
          { name: "🎲 Games", value: "D&D 5e\nPathfinder\nBlades in the Dark", inline: true },
          { name: "📅 Schedule", value: `Fridays <t:${night}:t>\nSundays <t:${night + 2 * 86400}:t>`, inline: true },
          { name: "👥 Players", value: "1,240", inline: true },
          { name: "Rules", value: `Read [the rules](https://dicegoblins.example/rules) before your first game. Questions go to <#${FAQ}>.` },
        ],
        thumbnail: { url: "attachment://logo.png" },
        footer: { text: "Dice Goblins" },
        timestamp: new Date(now - 2 * HOUR).toISOString(),
      }],
      components: [
        { type: "row", components: [
          { type: "button", customId: "roles", label: "Pick roles", emoji: "🎭", style: "primary" },
          { type: "button", customId: "rules", label: "Rules", style: "secondary" },
          { type: "button", url: "https://dicegoblins.example", label: "Website" },
          { type: "button", customId: "leave", label: "Not for me", style: "danger" },
        ] },
        { type: "row", components: [{ type: "select", customId: "games", placeholder: "Choose the games you play", options: [{ label: "D&D 5e", value: "dnd" }, { label: "Pathfinder", value: "pf" }] }] },
      ],
    },
    panel: {
      layout: [
        { type: "container", accentColor: 0xeb459e, components: [
          { type: "section", text: ["## Need help?", `Open a ticket and one of the <@&${MODS}> answers, usually within the hour.`], accessory: { type: "thumbnail", url: "attachment://support.png", description: "Support" } },
          { type: "separator" },
          { type: "text", content: `**Before you open one**\n- Check <#${FAQ}> first\n- One ticket for each problem\n  - Add screenshots if you can\n- We're volunteers, so be patient` },
          { type: "gallery", items: [{ url: "attachment://step-1.png", description: "Step 1" }, { url: "attachment://step-2.png", description: "Step 2" }, { url: "attachment://step-3.png", description: "Step 3", spoiler: true }] },
          { type: "file", url: "attachment://ticket-rules.pdf" },
          { type: "separator", divider: false },
          { type: "row", components: [
            { type: "button", customId: "ticket:open", label: "Open a ticket", emoji: "🎫", style: "success" },
            { type: "button", customId: "ticket:faq", label: "Read the FAQ", style: "secondary" },
          ] },
        ] },
        { type: "text", content: "-# Tickets close after 48 hours without a reply." },
      ],
    },
    levelUp: `GG <@${ADA}>, you just reached **level 12**! 🎉 Thanks to <@${GONE}> for the invite, and to everyone in <@&${OLD_ROLE}>.\nNext up: level 13 at \`4,800 XP\`. Your commands:\n\`\`\`\n/rank    your card\n/top     the leaderboard\n\`\`\`\n1. Roll a d20\n2. Add your *strength*\n3. ~~Cry~~ __Celebrate__`,
    cheer: "🎲🎉🏆",
  };
}

function charts(now: number) {
  const days = Array.from({ length: 30 }, (_, i) => new Date(now - (29 - i) * DAY));
  const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return {
    roles: [
      { role: "Players", members: 812 }, { role: "Lurkers", members: 214 }, { role: "Dungeon masters", members: 64 }, { role: "Moderators", members: 12 },
      { role: "Artists", members: 48 }, { role: "Musicians", members: 22 }, { role: "Bots", members: 6 }, { role: "Patrons", members: 31 }, { role: "Alumni", members: 19 },
      { role: "Guests", members: 12 },
    ],
    channels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day, i) => ({ day, general: 420 + ((i * 97) % 260), games: 180 + ((i * 53) % 220) + (i === 4 ? 340 : 0), help: 40 + ((i * 31) % 70) })),
    joins: days.map((date, i) => ({ day: iso(date), members: 1100 + i * 4 + Math.round(6 * Math.sin(i / 2.5)) + (i > 20 ? 12 : 0) })),
  };
}

function events(now: number) {
  return { rows: [
    { id: "n1", name: "Curse of Strahd, session 14", starts_at: now + 3 * HOUR + 20 * MINUTE, blurb: "Barovia awaits. Level 6 characters.", spots_line: "2 spots left", tone: "warning", full: false },
    { id: "n2", name: "One-shot: The Goblin Market", starts_at: now + 2 * DAY, blurb: "New players welcome. Characters provided.", spots_line: "5 of 6 spots open", tone: "success", full: false },
    { id: "n3", name: "Blades in the Dark", starts_at: now + 4 * DAY + 5 * HOUR, blurb: "Heist night in Doskvol.", spots_line: "Full", tone: "muted", full: true },
    { id: "n4", name: "Board game social", starts_at: now + 5 * DAY + 2 * HOUR, blurb: "Wingspan, Root and Cascadia on the voice table.", spots_line: "Open to all", tone: "default", full: false },
  ] };
}

const FAQ_ROWS = [
  { q: "How do I join a game night?", a: "Pick the night under Game nights this week and press Sign up. You'll get a ping an hour before it starts." },
  { q: "I'm new to role-playing games. Can I still play?", a: "Yes. One-shots are made for first-timers, and a dungeon master walks you through your character." },
  { q: "Why was my message removed?", a: "The bot removes links from accounts younger than a day. Wait a day, or ask a moderator to approve you." },
  { q: "How do I get the Artist role?", a: "Share something you made in #share-your-stuff. A moderator adds the role within a day." },
];

/** The log: 40 things, a page of them at a time (`page` from 1, `limit`), with the total. */
function log(now: number, args: Record<string, unknown>) {
  const whats = [["Warned", "warning"], ["Timed out", "warning"], ["Message removed", "muted"], ["Banned", "danger"], ["Note", "default"]] as const;
  const names = ["Mika", "ada", "rowan", "noor", "Bex", "Cal", "Dax", "Eli"];
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: `l${i}`, who: names[i % names.length], avatar: null, what: whats[i % whats.length]![0], tone: whats[i % whats.length]![1], by: i % 3 ? "Moderator Fern" : "Dice Goblins bot", at: now - (i * 37 + 5) * MINUTE }));
  const limit = typeof args.limit === "number" ? args.limit : 10, page = typeof args.page === "number" ? args.page : 1;
  return { rows: rows.slice((page - 1) * limit, page * limit), total: rows.length };
}

function flagged(now: number) {
  return { rows: [
    { id: "f1", name: "noor", avatar: null, at: now - 12 * MINUTE, text: "the ending of the campaign is that the king was the dragon all along", rule: "Spoilers outside #spoilers" },
    { id: "f2", name: "Dax", avatar: null, at: now - 2 * HOUR, text: "join my server for free nitro, link in my profile", rule: "Self-promotion" },
  ] };
}

/** The next Sunday at 6 PM, the viewer's time: when a weekly post goes out. */
function nextSunday(now: number): number {
  const day = new Date(now);
  day.setDate(day.getDate() + (7 - day.getDay()));
  day.setHours(18, 0, 0, 0);
  return day.getTime();
}

function posts(now: number) {
  return { rows: [
    { at: now + 20 * HOUR, message: `Game night is tonight! <@&${MODS}> are setting up in <#${GENERAL}>. Doors open <t:${unix(now + 26 * HOUR)}:t>.` },
    { at: nextSunday(now), message: { embeds: [{ title: "Weekly recap", color: 0xf0b232, description: "**312** new messages, **14** new members, and one very lucky natural 20.", footer: { text: "Every Sunday" } }] } },
  ] };
}

/** A kit 3 fetch's answer: its value and, for the pages with messages, the names of the ids in them. */
export function kit3Data(name: string, viewer: string, now = Date.now(), args: Record<string, unknown> = {}): { value: unknown; mentions?: PageMentions } {
  switch (name) {
    case "kit3_overview": return { value: { members: 1240, joined_line: "38 joined this week", messages: 5_218_340, reply: 4, coins: 2_500_000 } };
    case "kit3_charts": return { value: charts(now) };
    case "kit3_events": return { value: events(now) };
    case "kit3_faq": return { value: { rows: FAQ_ROWS } };
    case "kit3_log": return { value: log(now, args) };
    case "kit3_flagged": return { value: flagged(now) };
    case "kit3_shop": return { value: { items: [
      { id: "s1", title: "Custom role colour", description: "Pick any colour for your name for 30 days.", price: 2500, stock_line: "In stock", tone: "success", sold_out: false },
      { id: "s2", title: "Extra character slot", description: "Keep one more character sheet with the bot.", price: 5000, stock_line: "3 left", tone: "warning", sold_out: false },
      { id: "s3", title: "Name a tavern", description: "Your name on the tavern in the next campaign.", price: 12000, stock_line: "Sold out", tone: "muted", sold_out: true },
    ] } };
    case "kit3_giveaways": return { value: { rows: [
      { id: "g1", prize: "Discord Nitro (1 year)", ends_at: now + 2 * DAY, entries_line: "2 winners, 812 entered", can_end: true },
      { id: "g2", prize: "$25 Steam gift card", ends_at: now + 5 * HOUR, entries_line: "1 winner, 204 entered", can_end: false },
    ] } };
    case "kit3_messages": return { value: messages(now), mentions: mentionsFor(viewer) };
    case "kit3_posts": return { value: posts(now), mentions: mentionsFor(viewer) };
    default: throw new Error(`No kit 3 data named "${name}"`);
  }
}
