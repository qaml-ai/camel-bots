import type { PageAccess, PageNode, PageTree, PageValue, PageViewer } from "@shared/pages";
import { ApiError } from "../types";
import type { PageMentions } from "../pages";

/**
 * Kit 4's display parts for the mock (`?mockPages=kit4-parts`, docs/design/pages.md, Kit 4): an "Auto-replies" page
 * with four progress bars in `<Section columns={4}>`, a card of Switches (one that can't be pressed), tabs with counts
 * (none at 0, 3, "99+", and one whose count fails), a Table put in order by hand with markdown and role columns and a
 * Switch in each row, a List of roles put in order by hand with a Switch at each row's end, a wide reports Table, and a
 * reply's window (tiles three across, facts two across, markdown and a role, Switch rows); and an "Announcements" page
 * with a Pause or Resume button whose words come from the row, Switches the bot says no to, that fail, and that answer
 * with done words, a list of staff (rows that start with a person) put in order, and one whose order the bot refuses.
 * Trees are written by hand in the spec's shapes; mentions come with each answer, as the server sends them.
 */

export const KIT4_PARTS_ACCESS: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> } = {
  data: { k4_overview: "guildAdmin", k4_features: "guildAdmin", k4_counts: "guildAdmin", k4_broken: "guildAdmin", k4_replies: "guildAdmin", k4_roles: "guildAdmin", k4_reports: "guildAdmin", k4_words: "guildAdmin", k4_log: "guildAdmin", k4_card: "guildAdmin", k4_history: "guildAdmin",
    k4_posts: "guildAdmin", k4_posting: "guildAdmin", k4_staff: "guildAdmin", k4_steps: "guildAdmin" },
  methods: { k4_set_feature: "guildAdmin", k4_set_reply: "guildAdmin", k4_move_replies: "guildAdmin", k4_set_role: "guildAdmin", k4_move_roles: "guildAdmin", k4_pause: "guildAdmin",
    k4_threads: "guildAdmin", k4_ping: "guildAdmin", k4_preview: "guildAdmin", k4_move_staff: "guildAdmin", k4_move_steps: "guildAdmin", k4_delete_reply: "guildAdmin", k4_move_words: "guildAdmin", k4_lift: "guildAdmin", k4_unwarn: "guildAdmin" },
};
const DATA = new Set(Object.keys(KIT4_PARTS_ACCESS.data));
const METHODS = new Set(Object.keys(KIT4_PARTS_ACCESS.methods));
export const isKit4PartsData = (name: string) => DATA.has(name);
export const isKit4PartsMethod = (name: string) => METHODS.has(name);

const lit = (value: unknown): PageValue => ({ lit: value as never });
const data = (index: number, ...path: Array<string | number>): PageValue => ({ data: index, path });
const row = (...path: Array<string | number>): PageValue => ({ row: path });
const args = (values: Record<string, PageValue>) => ({ args: values });
/** A node of any name: kit 4's own (`Switch`) are written as the compiler writes them. */
const n = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}): PageNode =>
  ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const fact = (title: string, part: PageNode) => n("Section", { title: lit(title), fact: lit(true) }, [part]);

const REPLIES_TREE: PageTree = {
  v: 1, kit: 4, id: "kit4-replies", title: lit("Auto-replies") as PageTree["title"], access: "guildAdmin", refresh: "live",
  data: [{ name: "k4_overview", args: {} }, { name: "k4_features", args: {} }, { name: "k4_counts", args: {} }, { name: "k4_broken", args: {} },
    { name: "k4_replies", args: {} }, { name: "k4_roles", args: {} }, { name: "k4_reports", args: {} }, { name: "k4_words", args: { id: row("id") } },
    { name: "k4_log", args: { page: lit(1), limit: lit(6) } }],
  methods: ["k4_set_feature", "k4_set_reply", "k4_move_replies", "k4_set_role", "k4_move_roles", "k4_delete_reply", "k4_move_words", "k4_lift", "k4_unwarn"], configKeys: [], sourceHash: "mock-kit4-replies",
  root: n("Page", { title: lit("Auto-replies") }, [
    // Four bars across, two where the room is narrow.
    n("Section", { columns: lit(4) }, [
      n("Progress", { label: lit("Replies today"), value: data(0, "today"), max: lit(500), format: lit("number") }),
      n("Progress", { label: lit("Saved replies"), value: data(0, "saved"), max: lit(25) }),
      n("Progress", { label: lit("Pickable roles"), value: data(0, "pickable"), max: lit(10), tone: lit("success") }),
      n("Progress", { label: lit("Reports read"), value: data(0, "read"), max: lit(128), tone: lit("warning") }),
    ]),
    // Three short tiles with long labels, as the probe's automod: three across on a phone only while their labels fit.
    n("Section", { columns: lit(3) }, [
      n("Stat", { label: lit("Actions this week"), value: data(0, "actions"), format: lit("number"), icon: lit("shield-alert") }),
      n("Stat", { label: lit("People caught this week"), value: data(0, "people"), format: lit("number"), icon: lit("users") }),
      n("Stat", { label: lit("Busiest rule"), value: data(0, "busiest"), icon: lit("flame") }),
    ]),
    // A card of switches under its title: each saves when pressed.
    n("Section", { title: lit("How replies work"), description: lit("Each one saves as you switch it.") }, [
      n("Switch", { label: lit("Reply in threads"), value: data(1, "threads"), action: lit("k4_set_feature"), args: args({ key: lit("threads") }) }),
      n("Switch", { label: lit("Ignore other bots"), hint: lit("Messages from bots never set off a reply."), value: data(1, "bots"), action: lit("k4_set_feature"), args: args({ key: lit("bots") }) }),
      n("Switch", { label: lit("Answer edited messages"), hint: lit("A message changed after it was sent can set off a reply too."), value: data(1, "edits"), action: lit("k4_set_feature"), args: args({ key: lit("edits") }) }),
      n("Switch", { label: lit("Match close spellings"), hint: lit("Comes with camelBot Plus."), value: data(1, "fuzzy"), action: lit("k4_set_feature"), args: args({ key: lit("fuzzy") }), disabled: lit(true) }),
    ]),
    n("Tabs", {}, [
      // A count of 0 shows no badge.
      n("Tab", { title: lit("Replies"), count: data(2, "replies") }, [
        n("Section", { title: lit("Replies"), description: lit("The first one that matches is sent. Drag them to change which comes first.") }, [
          n("Table", { of: data(4, "rows"), reorder: lit("k4_move_replies"), opens: lit("reply"), empty: lit("No replies yet."),
            columns: lit([{ key: "trigger", label: "Trigger" }, { key: "reply", label: "Reply", format: "markdown" }, { key: "role", label: "Only for", format: "role" }, { key: "uses", label: "Uses", align: "end", format: "number" }]) },
          undefined, { row: n("Switch", { label: row("trigger"), value: row("enabled"), action: lit("k4_set_reply"), args: args({ id: row("id") }) }) }),
        ]),
      ]),
      n("Tab", { title: lit("Roles"), count: data(2, "waiting") }, [
        n("Section", { title: lit("Roles people can pick"), description: lit("The order they show in /roles. Drag one, or use Alt and the arrow keys.") }, [
          n("List", { of: data(5, "rows"), reorder: lit("k4_move_roles") }, undefined, { row: n("Section", {}, [
            n("Text", { format: lit("role") }, [row("id")]),
            n("Text", { size: lit("sm"), tone: lit("muted") }, [row("members_line")]),
            n("Switch", { label: row("name"), value: row("pickable"), action: lit("k4_set_role"), args: args({ id: row("id") }) }),
          ]) }),
        ]),
      ]),
      // Past 99 the badge says 99+.
      n("Tab", { title: lit("Reports"), count: data(2, "reports") }, [
        n("Table", { of: data(6, "rows"), columns: lit([{ key: "who", label: "Member" }, { key: "message", label: "Message", format: "markdown" }, { key: "rule", label: "Rule" },
          { key: "where", label: "Channel" }, { key: "what", label: "Done", tag: "tone" }, { key: "at", label: "When", format: "relative" }]) }),
        // An automod log as the probe's (seven columns and row buttons in a 960px card): its words wrap before it
        // scrolls. Its Rule filter's choices come from the answer (`choices: "rules"`).
        n("Section", { title: lit("What it did"), icon: lit("scroll-text") }, [
          n("Table", { of: data(8, "rows"), paged: lit(true), limit: lit(6), search: lit("Search names and messages"),
            filters: lit([{ name: "rule", label: "Rule", choices: "rules" }]), empty: lit("Nothing caught yet."),
            columns: lit([{ key: "name", label: "Who", avatar: "avatar" }, { key: "rule", label: "Rule", tag: "ruleTone" }, { key: "did", label: "Did" }, { key: "content", label: "Message" },
              { key: "channel", label: "Where", format: "channel" }, { key: "at", label: "When", format: "relative", align: "end" }]) },
          undefined, { row: n("Section", {}, [
            n("Button", { action: lit("k4_lift"), args: args({ id: row("id") }), label: lit("Lift timeout"), when: row("canLift") }),
            n("Button", { action: lit("k4_unwarn"), args: args({ id: row("id") }), label: lit("Remove warning"), when: row("canUnwarn") }),
          ]) }),
        ]),
      ]),
      // Its count's data fails: no badge.
      n("Tab", { title: lit("Log"), count: data(3, "count") }, [
        // The bot's words from data, so the server names the role in them (fixed words get no names).
        n("Text", { format: lit("markdown") }, [data(2, "log_line")]),
      ]),
    ]),
    n("Window", { id: lit("reply"), title: lit("Auto-reply") }, undefined, { row: n("Section", {}, [
      n("Text", { title: lit(true) }, [row("trigger")]),
      n("Section", { columns: lit(3) }, [
        n("Stat", { label: lit("Uses"), value: row("uses"), format: lit("number") }),
        n("Stat", { label: lit("Today"), value: row("today"), format: lit("number") }),
        n("Stat", { label: lit("This week"), value: row("week"), format: lit("number") }),
      ]),
      n("Section", { columns: lit(2) }, [
        fact("Only for", n("Text", { format: lit("role") }, [row("role")])),
        fact("Last used", n("Text", { format: lit("relative") }, [row("last_used")])),
      ]),
      n("Section", { title: lit("Reply") }, [n("Text", { format: lit("markdown") }, [row("reply")])]),
      // A list put in order inside the window, its method told which reply (`reorderArgs`).
      n("Section", { title: lit("Also set off by") }, [
        n("List", { of: data(7, "rows"), reorder: lit("k4_move_words"), reorderArgs: args({ id: row("id") }) }, undefined, { row: n("Text", {}, [row("word")]) }),
      ]),
      n("Switch", { label: lit("On"), hint: lit("Off keeps the reply but stops sending it."), value: row("enabled"), action: lit("k4_set_reply"), args: args({ id: row("id") }) }),
      n("Switch", { label: lit("Delete the message that set it off"), value: row("delete_trigger"), action: lit("k4_set_reply"), name: lit("delete_trigger"), args: args({ id: row("id") }) }),
      n("Button", { action: lit("k4_delete_reply"), label: lit("Delete"), tone: lit("danger"), confirm: lit("The reply stops at once."), args: args({ id: row("id") }) }),
    ]) }),
  ]),
};

const POSTS_TREE: PageTree = {
  v: 1, kit: 4, id: "kit4-posts", title: lit("Announcements") as PageTree["title"], access: "guildAdmin", refresh: "live",
  data: [{ name: "k4_posts", args: {} }, { name: "k4_posting", args: {} }, { name: "k4_staff", args: {} }, { name: "k4_steps", args: {} }, { name: "k4_card", args: {} }, { name: "k4_history", args: {} }],
  methods: ["k4_pause", "k4_threads", "k4_ping", "k4_preview", "k4_move_staff", "k4_move_steps"], configKeys: [], sourceHash: "mock-kit4-posts",
  root: n("Page", { title: lit("Announcements") }, [
    // The row's button says Pause or Resume, from the row.
    n("Section", { title: lit("Scheduled posts") }, [
      n("Table", { of: data(0, "rows"), columns: lit([{ key: "name", label: "Post" }, { key: "channel", label: "Channel", format: "channel" }, { key: "repeats", label: "Repeats" },
        { key: "next", label: "Next", format: "relative" }, { key: "last", label: "Last post" }, { key: "state", label: "Status", tag: "tone" }]) },
      undefined, { row: n("Button", { action: lit("k4_pause"), label: row("pause_label"), args: args({ id: row("id") }) }) }),
    ]),
    // A channel id in words, as Discord's #channel mention.
    n("Text", { format: lit("channel"), tone: lit("muted") }, [lit("Posts go to "), data(1, "channel"), lit(" unless a post says another channel.")]),
    n("Section", { title: lit("History") }, [
      n("Table", { of: data(5, "rows"), columns: lit([{ key: "name", label: "Announcement" }, { key: "channel", label: "Channel", format: "channel" }, { key: "when", label: "When" },
        { key: "status", label: "", tag: "tone" }, { key: "why", label: "Why it failed" }]) }),
    ]),
    // A card with a thumbnail and a big picture: its words keep their column.
    n("Section", { title: lit("Welcome card"), description: lit("What a new member sees.") }, [n("Message", { of: data(4, "card") })]),
    n("Section", { title: lit("Posting") }, [
      n("Switch", { label: lit("Post in a thread"), hint: lit("Each post starts its own thread."), value: data(1, "threads"), action: lit("k4_threads") }),
      n("Switch", { label: lit("Ping the role"), value: data(1, "ping"), action: lit("k4_ping") }),
      n("Switch", { label: lit("Show a preview first"), value: data(1, "preview"), action: lit("k4_preview") }),
    ]),
    n("Section", { title: lit("Who posts first"), description: lit("When two posts go out at once, the first person's goes first.") }, [
      n("List", { of: data(2, "rows"), reorder: lit("k4_move_staff") }, undefined, { row: n("Section", {}, [
        n("Person", { name: row("name"), avatar: row("avatar") }),
        n("Text", { size: lit("sm"), tone: lit("muted") }, [row("line")]),
        n("Tag", { text: row("tag"), tone: lit("success") }),
      ]) }),
    ]),
    n("Section", { title: lit("Steps of a post") }, [
      n("List", { of: data(3, "rows"), reorder: lit("k4_move_steps") }, undefined, { row: n("Text", { format: lit("markdown") }, [row("step")]) }),
    ]),
  ]),
};

export const KIT4_PARTS_TREES: readonly PageTree[] = [REPLIES_TREE, POSTS_TREE];

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const MIKA = "111111111111111111", ADA = "111111111111111112", RULES = "333333333333333333", ROLES_CHANNEL = "222222222222222222";
/** Channels by id. `hidden` isn't in the server's names (gone, or one the bot can't see): Discord's "No Access". */
const CHANNEL = { announcements: "333333333333333340", general: "333333333333333341", updates: "333333333333333342", lfg: "333333333333333343", hidden: "333333333333333349" };
const ROLE = { mods: "444444444444444444", helpers: "444444444444444445", newHere: "555555555555555555", members: "555555555555555556", artists: "555555555555555557",
  musicians: "555555555555555558", gamers: "555555555555555559", gone: "888888888888888888" };
/** The server's names for the ids in these answers, as it sends them: a role with colour 0 has none (blurple). */
const MENTIONS: PageMentions = {
  users: { [MIKA]: "Mika", [ADA]: "ada" },
  roles: { [ROLE.mods]: { name: "Moderators", color: 0x57f287 }, [ROLE.helpers]: { name: "Helpers", color: 0x3498db }, [ROLE.newHere]: { name: "New here", color: 0xf0b232 },
    [ROLE.members]: { name: "Members", color: 0 }, [ROLE.artists]: { name: "Artists", color: 0xeb459e }, [ROLE.musicians]: { name: "Musicians", color: 0x9b59b6 },
    [ROLE.gamers]: { name: "Gamers", color: 0xe67e22 } },
  channels: { [RULES]: "rules", [ROLES_CHANNEL]: "pick-roles", [CHANNEL.announcements]: "announcements", [CHANNEL.general]: "general", [CHANNEL.updates]: "updates", [CHANNEL.lfg]: "looking-for-group" },
};

interface Reply { id: string; trigger: string; reply: string; role: string | null; uses: number; today: number; week: number; enabled: boolean; delete_trigger: boolean; last_used: number; words: Array<{ id: string; word: string }> }
interface Role { id: string; name: string; members: number; pickable: boolean }
interface Post { id: string; name: string; channel: string; repeats: string; next: number; paused: boolean; last: string }
export interface Kit4PartsBook {
  features: Record<string, boolean>;
  replies: Reply[];
  roles: Role[];
  posts: Post[];
  posting: { threads: boolean; ping: boolean; preview: boolean };
  staff: Array<{ id: string; name: string; line: string; tag: string }>;
  steps: Array<{ id: number; step: string }>;
}

export function kit4PartsBook(now = Date.now()): Kit4PartsBook {
  return {
    features: { threads: true, bots: true, edits: false, fuzzy: false },
    replies: [
      { id: "r1", trigger: "!rules", reply: `Read **the rules** in <#${RULES}> before you post. Questions go to <@&${ROLE.mods}>.`, role: null, uses: 1240, today: 31, week: 212, enabled: true, delete_trigger: false, last_used: now - 5 * MINUTE, words: [{ id: "r1w1", word: "rules?" }, { id: "r1w2", word: "where are the rules" }, { id: "r1w3", word: "what are the rules" }] },
      { id: "r2", trigger: "!ip", reply: "Server address: **play.example.net**, version `1.21`", role: ROLE.members, uses: 812, today: 12, week: 96, enabled: true, delete_trigger: true, last_used: now - 2 * HOUR, words: [{ id: "r2w1", word: "server ip" }, { id: "r2w2", word: "what is the ip" }, { id: "r2w3", word: "how do i join" }] },
      { id: "r3", trigger: "how do i get roles", reply: `Use </roles> or pick them in <#${ROLES_CHANNEL}>. <@${MIKA}> wrote a guide.`, role: ROLE.newHere, uses: 96, today: 0, week: 7, enabled: false, delete_trigger: false, last_used: now - 3 * DAY, words: [{ id: "r3w1", word: "roles" }, { id: "r3w2", word: "get a role" }] },
      { id: "r4", trigger: "!apply", reply: "Staff applications are __closed__ until Friday. ~~Sorry~~", role: ROLE.gone, uses: 14, today: 0, week: 1, enabled: true, delete_trigger: false, last_used: now - 6 * DAY, words: [{ id: "r4w1", word: "apply for staff" }, { id: "r4w2", word: "staff app" }] },
      { id: "r5", trigger: "!help", reply: "Try </help:123456789012345678> for every command, or ask a <@&444444444444444445>.", role: ROLE.mods, uses: 402, today: 4, week: 40, enabled: true, delete_trigger: false, last_used: now - 40 * MINUTE, words: [{ id: "r5w1", word: "commands" }, { id: "r5w2", word: "what can the bot do" }] },
    ],
    roles: [
      { id: ROLE.artists, name: "Artists", members: 48, pickable: true },
      { id: ROLE.musicians, name: "Musicians", members: 22, pickable: true },
      { id: ROLE.gamers, name: "Gamers", members: 214, pickable: false },
      { id: ROLE.members, name: "Members", members: 1102, pickable: true },
      { id: ROLE.gone, name: "Old role", members: 0, pickable: false },
    ],
    posts: [
      { id: "p1", name: "Weekly game night", channel: CHANNEL.announcements, repeats: "Every Friday at 6:00 PM", next: now + 2 * DAY, paused: false, last: "Posted last Friday" },
      { id: "p2", name: "Server rules reminder", channel: CHANNEL.hidden, repeats: "Every month on the 1st", next: now + 9 * DAY, paused: true, last: "Failed: the bot can't post in that channel" },
      { id: "p3", name: "Patch notes", channel: CHANNEL.updates, repeats: "Once", next: now + 5 * HOUR, paused: false, last: "Not posted yet" },
    ],
    posting: { threads: false, ping: true, preview: false },
    staff: [
      { id: "u1", name: "Mika", line: "Posts game nights", tag: "Admin" },
      { id: "u2", name: "ada", line: "Posts patch notes", tag: "Mod" },
      { id: "u3", name: "rowan", line: "Posts the rules reminder", tag: "Mod" },
    ],
    steps: [
      { id: 1, step: "Ping **@Events**" },
      { id: 2, step: "Post the message" },
      { id: 3, step: "Start a thread called *Game night chat*" },
      { id: 4, step: "Pin it in `#announcements`" },
    ],
  };
}

function reports(now: number) {
  const rows = [
    { who: "@noor", message: `<@${MIKA}> said the **ending** of the campaign in #general`, rule: "Spoilers", where: "#general", what: "Removed", tone: "warning" },
    { who: "@Dax", message: "join my server for **free nitro**, link in my profile", rule: "Self-promotion", where: "#lfg", what: "Timed out", tone: "danger" },
    { who: "@Bex", message: `asked <@&${ROLE.mods}> for help with </roles>`, rule: "Mention spam", where: "#help", what: "Warned", tone: "default" },
  ];
  return { rows: rows.map((one, at) => ({ id: `rep${at}`, ...one, at: now - (at * 47 + 12) * MINUTE })) };
}

/** A kit 4 parts fetch's answer, with the server's names for the ids in it. */
export function kit4PartsData(book: Kit4PartsBook, name: string, now = Date.now(), args: Record<string, unknown> = {}): { value: unknown; mentions?: PageMentions } {
  switch (name) {
    case "k4_overview": return { value: { today: 312, saved: book.replies.length, pickable: book.roles.filter(one => one.pickable).length, read: 96, actions: 186, people: 54, busiest: "Links" } };
    case "k4_features": return { value: { ...book.features } };
    case "k4_counts": return { value: { replies: 0, waiting: 3, reports: 128,
      log_line: `Nothing logged **yet**. Try </replies list> or </help:123456789012345678> in Discord, or ask <@&${ROLE.mods}>.` }, mentions: MENTIONS };
    case "k4_broken": throw new ApiError(500, "handler_error", 'Error in data "k4_broken": Cannot read properties of undefined (reading \'count\')');
    case "k4_replies": return { value: { rows: book.replies.map(({ words: _, ...one }) => one) }, mentions: MENTIONS };
    case "k4_words": return { value: { rows: (book.replies.find(one => one.id === args.id)?.words ?? []).map(one => ({ ...one })) } };
    case "k4_roles": return { value: { rows: book.roles.map(one => ({ id: one.id, name: one.name, members_line: `${one.members.toLocaleString("en")} members`, pickable: one.pickable })) }, mentions: MENTIONS };
    case "k4_reports": return { value: reports(now), mentions: MENTIONS };
    case "k4_posts": return { value: { rows: book.posts.map(one => ({ id: one.id, name: one.name, channel: one.channel, repeats: one.repeats, next: one.next, last: one.last,
      state: one.paused ? "Paused" : "On", tone: one.paused ? "muted" : "success", pause_label: one.paused ? "Resume" : "Pause" })) }, mentions: MENTIONS };
    case "k4_posting": return { value: { ...book.posting, channel: CHANNEL.announcements }, mentions: MENTIONS };
    case "k4_history": return { value: { rows: [
      { id: "h1", name: "Weekly game night", channel: CHANNEL.announcements, when: "Fri, Nov 7, 6:00 PM", status: "Posted", tone: "success", why: "" },
      { id: "h2", name: "Server rules reminder", channel: CHANNEL.hidden, when: "Sat, Nov 1, 12:00 PM", status: "Failed", tone: "danger", why: "The bot can't post in that channel. Give it Send Messages there." },
      { id: "h3", name: "Patch notes for the spring update: new commands, the shop's sale and every fix since March", channel: CHANNEL.updates, when: "Wed, Oct 29, 9:00 AM", status: "Posted", tone: "success", why: "" },
    ] }, mentions: MENTIONS };
    case "k4_card": return { value: { card: { embeds: [{
      author: { name: "Dice Goblins" }, title: "Welcome, Mika!", color: 0x5865f2,
      description: `You're member **#1,240**. Grab your roles in <#${ROLES_CHANNEL}>, read <#${RULES}>, and say hi. Game night is every Friday.`,
      thumbnail: { url: "https://cdn.discordapp.com/embed/avatars/2.png" }, image: { url: "attachment://banner.png" }, footer: { text: "Dice Goblins" },
    }] } }, mentions: MENTIONS };
    case "k4_log": return { value: automodLog(now, args), mentions: MENTIONS };
    case "k4_staff": return { value: { rows: book.staff.map(one => ({ ...one, avatar: null })) } };
    case "k4_steps": return { value: { rows: book.steps.map(one => ({ ...one })) } };
    default: throw new ApiError(404, "not_found", `No data named "${name}"`);
  }
}

/** An automod log as the probe's: 30 things, six a page, searchable, filtered by a rule the answer lists. */
function automodLog(now: number, args: Record<string, unknown>) {
  const rules = [["Spam", "danger", "spam"], ["Links", "warning", "links"], ["Bad words", "danger", "words"], ["ALL CAPS", "warning", "caps"], ["Discord invites", "warning", "invites"]] as const;
  const people = ["xXsniperXx", "Rowan", "Kai", "Theo", "Lena", "Kai"];
  const did = ["deleted, timed out for 10m", "deleted", "deleted, warned", "deleted", "deleted, warned (warning removed by Orange)", "deleted, warned"];
  const said = ["join my server", "check this out https://free-robux.ru/claim", "ur such a noob lol", "WHY IS NOBODY ON THE SERVER TONIGHT", "discord.gg/abc123 come play", "stfu"];
  const where = [CHANNEL.general, CHANNEL.lfg, CHANNEL.general, CHANNEL.announcements, CHANNEL.lfg, CHANNEL.hidden];
  const all = Array.from({ length: 30 }, (_, i) => ({ id: `log${i}`, name: people[i % 6]!, avatar: null, rule: rules[i % 5]![0], ruleTone: rules[i % 5]![1], ruleKey: rules[i % 5]![2],
    did: did[i % 6]!, content: said[i % 6]!, channel: where[i % 6]!, at: now - (i * 23 + 3) * MINUTE, canLift: i % 6 === 0, canUnwarn: i % 6 === 2 || i % 6 === 5 }));
  const q = typeof args.q === "string" ? args.q.toLowerCase() : "";
  const rule = typeof args.rule === "string" ? args.rule : "";
  const kept = all.filter(one => (!rule || one.ruleKey === rule) && (!q || `${one.name} ${one.content}`.toLowerCase().includes(q)));
  const limit = typeof args.limit === "number" ? args.limit : 6, page = typeof args.page === "number" ? args.page : 1;
  return { rows: kept.slice((page - 1) * limit, page * limit).map(({ ruleKey: _, ...one }) => one), total: kept.length,
    rules: [{ label: "Every rule", value: "" }, ...rules.map(([label, , value]) => ({ label, value }))] };
}

function refuse(words: string): never { throw new ApiError(400, "refused", words); }

/** The rows in the order `ids` gives, when it names each of them once; else the bot's no, as a reorder method's is. */
function ordered<T extends { id: string | number }>(rows: T[], ids: unknown): T[] {
  const list = Array.isArray(ids) ? ids : [];
  const byId = new Map(rows.map(one => [one.id, one]));
  if (list.length !== rows.length || new Set(list).size !== list.length || list.some(id => !byId.has(id as never))) refuse("This list changed while you moved it. Load it again.");
  return list.map(id => byId.get(id as never)!);
}

/** A kit 4 parts method: what it changes, and its done words when it has any. */
export function kit4PartsCall(book: Kit4PartsBook, method: string, args: Record<string, unknown>, viewer: PageViewer): unknown {
  if (viewer === "member") throw new ApiError(403, "page_forbidden", "You no longer have access");
  switch (method) {
    case "k4_set_feature": {
      if (typeof args.key !== "string" || !(args.key in book.features) || typeof args.on !== "boolean") throw new ApiError(400, "invalid_request", "k4_set_feature: key and on");
      if (args.key === "fuzzy") refuse("Matching close spellings comes with camelBot Plus.");
      book.features[args.key] = args.on;
      return { ok: true };
    }
    case "k4_set_reply": {
      const reply = book.replies.find(one => one.id === args.id);
      if (!reply) refuse("That reply was deleted.");
      if (typeof args.on === "boolean") reply.enabled = args.on;
      if (typeof args.delete_trigger === "boolean") reply.delete_trigger = args.delete_trigger;
      return { ok: true };
    }
    case "k4_delete_reply":
      book.replies = book.replies.filter(one => one.id !== args.id);
      return { ok: true, done: "Deleted." };
    case "k4_move_replies": book.replies = ordered(book.replies, args.ids); return { ok: true };
    case "k4_move_words": {
      const reply = book.replies.find(one => one.id === args.id);
      if (!reply) refuse("That reply was deleted.");
      reply.words = ordered(reply.words, args.ids);
      return { ok: true };
    }
    case "k4_set_role": {
      const role = book.roles.find(one => one.id === args.id);
      if (!role) refuse("That role was deleted.");
      if (role.id === ROLE.gone) refuse("That role was deleted in Discord. Take it off the list.");
      role.pickable = args.on === true;
      return { ok: true };
    }
    case "k4_move_roles": book.roles = ordered(book.roles, args.ids); return { ok: true };
    case "k4_pause": {
      const post = book.posts.find(one => one.id === args.id);
      if (!post) refuse("That post was deleted.");
      post.paused = !post.paused;
      return { ok: true, done: post.paused ? `Paused ${post.name}.` : `${post.name} posts again.` };
    }
    case "k4_threads": refuse("mochi can't start threads in #announcements. Give it Create Public Threads there first.");
    // A crash in the bot's method: the switch goes back, with our words.
    case "k4_ping": throw new ApiError(500, "handler_error", "Error in method \"k4_ping\": role is not defined");
    case "k4_preview":
      book.posting.preview = args.on === true;
      return { ok: true, done: book.posting.preview ? "Previews are on. You'll see each post first." : "Previews are off." };
    case "k4_move_staff": book.staff = ordered(book.staff, args.ids); return { ok: true };
    case "k4_move_steps": refuse("The ping has to stay first. Move the other steps.");
    case "k4_lift": return { ok: true, done: "They can talk again." };
    case "k4_unwarn": return { ok: true, done: "Warning removed." };
    default: throw new ApiError(404, "not_found", `No method named "${method}"`);
  }
}
