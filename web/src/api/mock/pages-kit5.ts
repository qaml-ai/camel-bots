import type { PageAccess, PageNode, PageTree, PageValue, PageViewer } from "@shared/pages";
import { ApiError } from "../types";
import type { PageMentions } from "../pages";

/**
 * Kit 5's parts, imitated (`?mockPages=kit5`, on bot_mochi beside its own pages; the kit 5 spec, sections 1 to 3): a
 * "Welcome" page whose form saves and sends a test of what it shows (`<Submit keep>`), and an announcement form with
 * two Submits ("Send me a test", "Post it now") before its "Schedule"; a "Reaction roles" page whose panel window ends
 * in its form, so "Save and post" and "Save" are the footer's, with "Delete panel" on its left; and a "Tickets" page
 * whose panel window lists its categories (dragged into order), ends in a form with two Submits (all three buttons the
 * footer's), and opens each category over itself (`opensOver`): a category's window holds who answers first (dragged
 * into order too) and its questions (a FieldList). Trees are written by hand in the shapes the kit 5 compiler writes;
 * calls answer as the server would, with done words.
 */

export const KIT5_ACCESS: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> } = {
  data: { k5_welcome: "guildAdmin", k5_welcome_preview: "guildAdmin", k5_rr_panels: "guildAdmin", k5_rr_panel: "guildAdmin", k5_ticket_panels: "guildAdmin", k5_ticket_panel: "guildAdmin",
    k5_categories: "guildAdmin", k5_category: "guildAdmin", k5_staff: "guildAdmin",
    k5_card: "guildAdmin", k5_card_preview: "guildAdmin", k5_board_stats: "guildAdmin", k5_board_top: "guildAdmin", k5_board_posts: "guildAdmin", k5_board_log: "guildAdmin", k5_board_xp: "guildAdmin",
    k5_board_tickets: "guildAdmin", k5_board_roles: "guildAdmin", k5_board_shop: "guildAdmin", k5_test: "guildAdmin", k5_rolls: "guildAdmin", k5_alert_preview: "guildAdmin", k5_form: "guildAdmin", k5_form_edit: "guildAdmin", k5_form_preview: "guildAdmin", k5_forms: "guildAdmin" },
  methods: { k5_welcome_save: "guildAdmin", k5_welcome_test: "guildAdmin", k5_announce_schedule: "guildAdmin", k5_announce_test: "guildAdmin", k5_announce_now: "guildAdmin",
    k5_rr_save: "guildAdmin", k5_rr_save_post: "guildAdmin", k5_rr_delete: "guildAdmin",
    k5_ticket_save: "guildAdmin", k5_ticket_test: "guildAdmin", k5_ticket_post: "guildAdmin", k5_category_move: "guildAdmin", k5_category_save: "guildAdmin", k5_staff_move: "guildAdmin",
    k5_card_save: "guildAdmin", k5_card_test: "guildAdmin", k5_bye_save: "guildAdmin", k5_board_toggle: "guildAdmin", k5_board_keep: "guildAdmin", k5_board_xp: "guildAdmin", k5_board_reopen: "guildAdmin", k5_board_buy: "guildAdmin",
    k5_test_add: "guildAdmin", k5_rolls_save: "guildAdmin", k5_alert_save: "guildAdmin", k5_form_save: "guildAdmin" },
};
export const isKit5Data = (name: string): boolean => Object.hasOwn(KIT5_ACCESS.data, name);
export const isKit5Method = (name: string): boolean => Object.hasOwn(KIT5_ACCESS.methods, name);

const lit = (value: unknown): PageValue => ({ lit: value as never });
const data = (index: number, ...path: Array<string | number>): PageValue => ({ data: index, path });
const row = (...path: string[]): PageValue => ({ row: path }) as unknown as PageValue;
/** A node of any name, as the tree holds it (kit 5's `Submit` among them). */
const n = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}): PageNode => ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const field = (p: Record<string, unknown>): PageNode => n("Field", Object.fromEntries(Object.entries(p).map(([key, value]) => [key, lit(value)])));
/** A field that starts from the bot's data: what is saved. */
const savedField = (p: Record<string, unknown>, from: PageValue): PageNode => ({ ...field(p), p: { ...field(p).p, default: from } }) as PageNode;
const text = (words: Array<PageValue | string>, p: Record<string, unknown> = {}) => n("Text", p, words.map(word => (typeof word === "string" ? lit(word) : word)));
/** A Form's second button, as the compiler writes it in the Form's `c`. */
const submit = (action: string, label: string, extra: Record<string, unknown> = {}) => n("Submit", { action: lit(action), label: lit(label), ...Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, lit(value)])) });
const tree = (id: string, title: string, root: PageNode[], extra: Partial<PageTree>): PageTree => ({
  v: 1, kit: 5, id, title: lit(title) as PageTree["title"], access: "guildAdmin", refresh: "live", data: [], methods: [], configKeys: [], sourceHash: `mock-${id}`,
  root: n("Page", { title: lit(title), access: lit("guildAdmin") }, root), ...extra,
});

/** Welcome: a page form that saves, and sends a test of what it shows without saving it (`keep`). */
const WELCOME_TREE = tree("k5-welcome", "Welcome", [
  n("Section", { title: lit("Welcome message"), icon: lit("party-popper"), description: lit("What a new member sees when they join.") }, [
    n("Form", { action: lit("k5_welcome_save"), submit: lit("Save") }, [
      field({ name: "channel", label: "Post it in", type: "channel", channelTypes: ["text", "announcement"] }),
      savedField({ name: "message", label: "Message", type: "text", multiline: true, max: 400, hint: "{user} pings them and {server} is the server's name." }, data(0, "message")),
      savedField({ name: "color", label: "Card colour", type: "color" }, data(0, "color")),
      n("Message", { of: data(1), live: lit(true) }),
      submit("k5_welcome_test", "Send me a test", { keep: true }),
    ]),
  ]),
  // A form that makes something (its fields start empty): two Submits before its own button.
  n("Section", { title: lit("Announcement"), icon: lit("megaphone"), description: lit("Post it now, or at a time you pick.") }, [
    n("Form", { action: lit("k5_announce_schedule"), submit: lit("Schedule") }, [
      field({ name: "title", label: "Title", type: "text", required: true, max: 80 }),
      field({ name: "message", label: "Message", type: "text", multiline: true, required: true, max: 1000 }),
      field({ name: "when", label: "When", type: "datetime" }),
      submit("k5_announce_test", "Send me a test", { keep: true }),
      submit("k5_announce_now", "Post it now", { confirm: "It goes to everyone in #announcements." }),
    ]),
  ]),
], {
  data: [{ name: "k5_welcome", args: {} }, { name: "k5_welcome_preview", args: { message: lit("Welcome {user} to **{server}**! Grab your roles and say hi."), color: lit(0x5865f2) } }],
  methods: ["k5_welcome_save", "k5_welcome_test", "k5_announce_schedule", "k5_announce_test", "k5_announce_now"],
});

/** Reaction roles: a panel's window ends in its form, so its two buttons are the footer's; Delete panel stays on the left. */
const ROLES_TREE = tree("k5-roles", "Reaction roles", [
  n("Section", { title: lit("Panels"), icon: lit("sparkles"), description: lit("Each panel is a message in Discord. People react to get a role.") }, [
    n("List", { of: data(0, "rows"), opens: lit("panel"), empty: lit("No panels yet.") }, undefined, { row: n("Section", {}, [text([row("name")]), text([row("line")], { size: lit("sm"), tone: lit("muted") })]) }),
  ]),
  n("Window", { id: lit("panel"), title: lit("Panel") }, undefined, { row: n("Section", {}, [
    text([row("name")], { title: lit(true) }),
    text([row("line")], { size: lit("sm") }),
    n("Form", { action: lit("k5_rr_save"), submit: lit("Save"), args: { args: { id: row("id") } } }, [
      savedField({ name: "title", label: "Title", type: "text", required: true, max: 80, hint: "The words over the roles in Discord." }, data(1, "title")),
      savedField({ name: "color", label: "Colour", type: "color" }, data(1, "color")),
      n("FieldList", { name: lit("roles"), label: lit("Roles"), add: lit("Add a role"), min: lit(1), max: lit(10), default: data(1, "roles") }, [
        field({ name: "emoji", label: "Emoji", type: "emoji", required: true }),
        field({ name: "role", label: "Role", type: "role", required: true }),
      ]),
      submit("k5_rr_save_post", "Save and post"),
    ]),
    n("Button", { action: lit("k5_rr_delete"), label: lit("Delete panel"), tone: lit("danger"), confirm: lit("Its message in Discord is deleted too."), submit: lit("Delete panel"), args: { args: { id: row("id") } } }),
  ]) }),
], {
  data: [{ name: "k5_rr_panels", args: {} }, { name: "k5_rr_panel", args: { id: row("id") } }],
  methods: ["k5_rr_save", "k5_rr_save_post", "k5_rr_delete"],
});

/** Tickets: a panel's window lists its categories, in order; each opens over it, with who answers first and its questions. */
const TICKETS_TREE = tree("k5-tickets", "Tickets", [
  n("Section", { title: lit("Ticket panels"), icon: lit("ticket"), description: lit("Each panel is a message with a button for each category.") }, [
    n("List", { of: data(0, "rows"), opens: lit("panel"), empty: lit("No panels yet.") }, undefined, { row: n("Section", {}, [text([row("name")]), text([row("line")], { size: lit("sm"), tone: lit("muted") })]) }),
  ]),
  n("Window", { id: lit("panel"), title: lit("Panel") }, undefined, { row: n("Section", {}, [
    text([row("name")], { title: lit(true) }),
    text([row("line")], { size: lit("sm") }),
    n("Section", { title: lit("Categories"), description: lit("Drag to change their order on the panel.") }, [
      n("List", { of: data(2, "rows"), opensOver: lit("category"), reorder: lit("k5_category_move"), reorderArgs: { args: { panel: row("id") } }, empty: lit("No categories yet.") }, undefined,
        { row: n("Section", {}, [text([row("emoji"), " ", row("name")]), text([row("line")], { size: lit("sm"), tone: lit("muted") })]) }),
    ]),
    n("Form", { action: lit("k5_ticket_save"), submit: lit("Save"), args: { args: { id: row("id") } } }, [
      savedField({ name: "title", label: "Panel title", type: "text", required: true, max: 80, hint: "The words over the buttons in Discord." }, data(1, "title")),
      submit("k5_ticket_test", "Send me a test", { keep: true }),
      submit("k5_ticket_post", "Save and post"),
    ]),
  ]) }),
  // Opened over the panel's window: its row is the category's, from the list there.
  n("Window", { id: lit("category"), title: lit("Category") }, undefined, { row: n("Section", {}, [
    text([row("emoji"), " ", row("name")], { title: lit(true) }),
    text([row("line")], { size: lit("sm") }),
    n("Section", { title: lit("Who answers first"), description: lit("mochi pings them in this order.") }, [
      n("List", { of: data(4, "rows"), reorder: lit("k5_staff_move"), reorderArgs: { args: { category: row("id") } } }, undefined,
        { row: n("Section", {}, [text([row("name")]), text([row("line")], { size: lit("sm"), tone: lit("muted") })]) }),
    ]),
    n("Form", { action: lit("k5_category_save"), submit: lit("Save"), args: { args: { id: row("id") } } }, [
      savedField({ name: "name", label: "Name", type: "text", required: true, max: 40 }, data(3, "name")),
      n("FieldList", { name: lit("questions"), label: lit("Questions"), add: lit("Add a question"), min: lit(1), max: lit(5), hint: lit("Asked before the ticket opens."), default: data(3, "questions") }, [
        field({ name: "label", label: "Question", type: "text", required: true, max: 45 }),
        field({ name: "style", label: "Answer", type: "select", choices: [{ label: "Short", value: "short" }, { label: "Long", value: "long" }] }),
      ]),
    ]),
  ]) }),
], {
  data: [{ name: "k5_ticket_panels", args: {} }, { name: "k5_ticket_panel", args: { id: row("id") } }, { name: "k5_categories", args: { panel: row("id") } },
    { name: "k5_category", args: { id: row("id") } }, { name: "k5_staff", args: { category: row("id") } }],
  methods: ["k5_ticket_save", "k5_ticket_test", "k5_ticket_post", "k5_category_move", "k5_category_save", "k5_staff_move"],
});

/* ---- Round 2 (the kit 5 spec's §4 and §5, spec-commands.md's Modal, spec-pictures.md's field). */

/**
 * A welcome card: its banner a picture field (filled from what is saved), the member's picture as the card's
 * thumbnail, the card previewed live (thumbnail and banner together, §5); a leave card whose banner field is empty;
 * and a "Rules" button whose window takes a picture too.
 */
const CARD_TREE = tree("k5-card", "Welcome card", [
  n("Section", { title: lit("Welcome card"), icon: lit("party-popper"), description: lit("Posted when someone joins.") }, [
    n("Form", { action: lit("k5_card_save"), submit: lit("Save") }, [
      savedField({ name: "message", label: "Message", type: "text", multiline: true, max: 300, hint: "{user} pings them." }, data(0, "message")),
      savedField({ name: "banner", label: "Banner", type: "picture", hint: "Shown across the bottom of the card." }, data(0, "banner")),
      n("Message", { of: data(1), live: lit(true) }),
      submit("k5_card_test", "Send me a test", { keep: true }),
    ]),
  ]),
  n("Section", { title: lit("Goodbye card"), icon: lit("user-minus"), description: lit("Posted when someone leaves.") }, [
    n("Form", { action: lit("k5_bye_save"), submit: lit("Save") }, [
      savedField({ name: "words", label: "Words", type: "text", max: 120 }, data(0, "bye")),
      savedField({ name: "banner", label: "Banner", type: "picture", required: true }, data(0, "byeBanner")),
    ]),
  ]),
], {
  data: [{ name: "k5_card", args: {} }, { name: "k5_card_preview", args: { message: lit("Welcome {user}! Grab your roles in #roles."), banner: lit(null) } }],
  methods: ["k5_card_save", "k5_card_test", "k5_bye_save"],
});

/**
 * A server board: three tiles with long labels (§5: cut at 390), a leaderboard whose viewer's own row is lit
 * (`highlight`), announcements whose times are on the server's clock (`columnZones`, from the table's own answer)
 * with a row switch that's off while its channel is gone (`disabledUnless`), and the automod log of long words with
 * a Switch column pinned at the right (§5), XP settings whose number boxes are sized by their `max` (§5), and a
 * ticket list whose window holds a short table of questions and answers (§5). Two lists of people (the renderer's look
 * fixes, 2026-11-24): who opened each ticket, a long name with a detail, a Tag and a Reopen that only one row shows,
 * so a phone puts its Tags under the names; and who closed them, short names whose Tags fit beside them.
 */
const BOARD_TREE = tree("k5-board", "Server board", [
  n("Section", { columns: lit(3) }, [
    n("Stat", { label: lit("Actions this week"), value: data(0, "actions"), format: lit("number"), icon: lit("shield-alert") }),
    n("Stat", { label: lit("People caught this week"), value: data(0, "people"), format: lit("number"), icon: lit("users") }),
    n("Stat", { label: lit("Last raid"), value: data(0, "raid"), format: lit("date"), zone: data(0, "tz"), icon: lit("calendar") }),
  ]),
  n("Section", { title: lit("Leaderboard"), icon: lit("trophy"), description: lit("Your row is lit.") }, [
    n("Table", { of: data(1, "rows"), numbered: lit(true), highlight: lit("isMe"), columns: lit([{ key: "name", label: "Member", avatar: "avatar" }, { key: "level", label: "Level", align: "end", format: "number" }, { key: "xp", label: "XP", align: "end", format: "number" }]) }),
  ]),
  n("Section", { title: lit("Announcements"), icon: lit("megaphone") }, [
    n("Table", { of: data(2, "rows"), columnZones: { args: { 1: data(2, "tz"), 2: data(2, "tz") } },
      columns: lit([{ key: "name", label: "Announcement" }, { key: "next", label: "Next post", format: "datetime" }, { key: "last", label: "Last post", format: "date" }, { key: "channel", label: "Channel" }]) },
    undefined, { row: n("Switch", { label: row("name"), value: row("on"), action: lit("k5_board_toggle"), args: { args: { id: row("id") } }, disabledUnless: row("channelOk") }) }),
  ]),
  n("Section", { title: lit("What automod did"), icon: lit("scroll-text") }, [
    n("Table", { of: data(3, "rows"), filters: lit([{ name: "rule", label: "Show", choices: [{ label: "Every rule", value: "all" }, { label: "Invite links", value: "invites" }, { label: "Bad words", value: "words" }, { label: "Spam", value: "spam" }] }]),
      columns: lit([{ key: "name", label: "Who" }, { key: "rule", label: "Rule" }, { key: "message", label: "Message" }, { key: "where", label: "Where" }, { key: "at", label: "When", format: "relative" }]) },
    undefined, { row: n("Switch", { label: lit("Keep the warning"), value: row("kept"), action: lit("k5_board_keep"), args: { args: { id: row("id") } } }) }),
  ]),
  n("Section", { title: lit("XP"), icon: lit("zap"), description: lit("How fast people level up.") }, [
    n("Form", { action: lit("k5_board_xp"), submit: lit("Save") }, [
      savedField({ name: "per", label: "XP for each message", type: "number", min: 1, max: 100, required: true }, data(4, "per")),
      savedField({ name: "cooldown", label: "Seconds between messages that count", type: "number", min: 0, max: 3600 }, data(4, "cooldown")),
    ]),
  ]),
  n("Section", { title: lit("Closed tickets"), icon: lit("ticket") }, [
    n("List", { of: data(5, "rows"), opens: lit("ticket"), highlight: lit("mine") }, undefined, { row: n("Section", {}, [text([row("name")]), text([row("line")], { size: lit("sm"), tone: lit("muted") })]) }),
  ]),
  // Round 3 (the lead): a role whose name is longer than its cell, cut with "…"; a shop of cards three across whose
  // short names keep their price tags whole, the cards' parts at the left.
  n("Section", { title: lit("Level roles"), icon: lit("medal") }, [
    n("Table", { of: data(6, "rows"), columns: lit([{ key: "level", label: "Level", align: "end", format: "number" }, { key: "role", label: "Role", format: "role" }, { key: "members", label: "Members", align: "end", format: "number" }, { key: "note", label: "Note" }]) }),
  ]),
  n("Section", { title: lit("Shop"), icon: lit("coins"), description: lit("Spend the coins you earn by chatting.") }, [
    n("List", { of: data(7, "items"), columns: lit(3) }, undefined, { row: n("Section", {}, [
      text([row("name")]),
      n("Tag", { text: row("price") }),
      text([row("line")], { size: lit("sm"), tone: lit("muted") }),
      n("Button", { action: lit("k5_board_buy"), label: lit("Buy"), args: { args: { id: row("id") } } }),
    ]) }),
  ]),
  n("Section", { title: lit("People who opened tickets"), icon: lit("ticket") }, [
    n("List", { of: data(5, "rows"), opens: lit("ticket") }, undefined, { row: n("Section", {}, [
      n("Person", { name: row("memberName"), avatar: row("avatar"), time: row("opened"), detail: row("name") }),
      n("Tag", { text: row("category"), when: row("canReopen") }),
      text([row("line")]),
      n("Button", { action: lit("k5_board_reopen"), label: lit("Reopen"), args: { args: { id: row("id") } }, when: row("canReopen") }),
    ]) }),
  ]),
  n("Section", { title: lit("People who closed tickets"), icon: lit("ticket") }, [
    n("List", { of: data(5, "rows"), opens: lit("ticket") }, undefined, { row: n("Section", {}, [
      n("Person", { name: row("closer"), time: row("closed") }),
      n("Tag", { text: lit("Staff") }),
      text([row("name")]),
    ]) }),
  ]),
  n("Window", { id: lit("ticket"), title: lit("Ticket") }, undefined, { row: n("Section", {}, [
    text([row("name")], { title: lit(true) }),
    text([row("line")], { size: lit("sm") }),
    // Facts one after another (§5): in a window their labels and values line up in two columns.
    n("Section", { title: lit("Opened by"), fact: lit(true) }, [n("Person", { name: row("by"), avatar: row("avatar") })]),
    n("Section", { title: lit("Category"), fact: lit(true) }, [n("Tag", { text: row("category"), tone: lit("default") })]),
    n("Section", { title: lit("Opened"), fact: lit(true) }, [text([row("opened")], { format: lit("datetime") })]),
    n("Section", { title: lit("Time to first answer"), fact: lit(true) }, [text([row("first")], { format: lit("duration") })]),
    n("Section", { title: lit("Closed by"), fact: lit(true) }, [text([row("closer")])]),
    // A fold straight in the window's scrolling body (its root Section is unwrapped): it must keep its height.
    n("Section", { title: lit("What was said"), fold: lit(true), icon: lit("scroll-text"), description: lit("The conversation, oldest first.") }, [
      text(["mika: Hi, I can't see the roles channel after I verified."]),
      text(["Support: Thanks for the details. Can you try leaving and rejoining the server?"]),
      text(["mika: Done, nothing changed."]),
      text(["Support: Found it. The verified role was missing the right to see that channel. It is fixed now."]),
      text(["mika: I can see it. Thank you!"]),
      text(["Support: Glad that worked. Closing this ticket."]),
    ]),
    n("Table", { of: row("answers"), columns: lit([{ key: "question", label: "Question" }, { key: "answer", label: "Answer" }]) }),
    n("Button", { action: lit("k5_board_reopen"), label: lit("Open it again"), args: { args: { id: row("id") } }, disabledUnless: row("canReopen") }),
  ]) }),
], {
  data: [{ name: "k5_board_stats", args: {} }, { name: "k5_board_top", args: {} }, { name: "k5_board_posts", args: {} }, { name: "k5_board_log", args: { rule: lit("all") } }, { name: "k5_board_xp", args: {} }, { name: "k5_board_tickets", args: {} },
    { name: "k5_board_roles", args: {} }, { name: "k5_board_shop", args: {} }],
  methods: ["k5_board_toggle", "k5_board_keep", "k5_board_xp", "k5_board_reopen", "k5_board_buy"],
});

/**
 * Auto-replies' test: which reply answers a message, as a live Tag and a live Text among the form's fields, the reply
 * as the bot would post it beside them, and a Text that shows only while "Explain why" is on. A form that tries
 * something (its fields start empty): never "Not saved yet". A dice roller's rolls (a FieldList of a 24-character
 * name, a 40-character roll and a note), sized by each field's `max`.
 */
const TEST_TREE = tree("k5-test", "Auto-replies", [
  n("Section", { title: lit("Try a message"), icon: lit("message-square"), description: lit("See which reply answers it, before anyone in the server does.") }, [
    n("Form", { action: lit("k5_test_add"), submit: lit("Add as a trigger") }, [
      field({ name: "message", label: "Message", type: "text", max: 200 }),
      field({ name: "channel", label: "Sent in", type: "select", choices: [{ label: "#general", value: "general" }, { label: "#help", value: "help" }, { label: "#off-topic", value: "off" }] }),
      n("Tag", { live: lit(true), text: data(0, "label"), tone: data(0, "tone") }),
      n("Text", { live: lit(true) }, [data(0, "answer")]),
      field({ name: "why", label: "Explain why", type: "boolean" }),
      n("Text", { size: lit("sm"), tone: lit("muted"), showIf: lit({ key: "why", equals: true }) }, [lit("Triggers are checked from the top of the list. The first one that matches answers.")]),
      n("Message", { of: data(0, "reply"), live: lit(true) }),
    ]),
  ]),
  // Round 3: a stream alert's live preview beside its form, a Discord layout whose section has a button at its side
  // (the streams critic's "strea / m / title": words never split inside a word, however narrow the preview).
  n("Section", { title: lit("Live alert"), icon: lit("bell"), description: lit("What each live alert looks like.") }, [
    n("Form", { action: lit("k5_alert_save"), submit: lit("Save") }, [
      field({ name: "line", label: "Live message", type: "text", max: 200, default: "{ping} **{name}** is live on {platform}!", hint: "{ping} is the ping role, {name} the channel." }),
      n("Message", { of: data(2), live: lit(true) }),
    ]),
  ]),
  n("Section", { title: lit("Saved rolls"), icon: lit("dice-5"), description: lit("Rolls people can use by name: /roll fireball.") }, [
    n("Form", { action: lit("k5_rolls_save"), submit: lit("Save") }, [
      n("FieldList", { name: lit("rolls"), label: lit("Rolls"), add: lit("Add a roll"), max: lit(25), default: data(1, "rolls") }, [
        field({ name: "name", label: "Name", type: "text", required: true, max: 24 }),
        field({ name: "roll", label: "Roll", type: "text", required: true, max: 40 }),
        field({ name: "note", label: "Note", type: "text", multiline: true, max: 300 }),
      ]),
    ]),
  ]),
], {
  data: [{ name: "k5_test", args: {} }, { name: "k5_rolls", args: {} }, { name: "k5_alert_preview", args: { line: lit("{ping} **{name}** is live on {platform}!") } }],
  methods: ["k5_test_add", "k5_rolls_save", "k5_alert_save"],
});

/**
 * A ticket category's form, drawn as Discord draws it: on the page from what is saved, live in the form that edits
 * its questions (a FieldList whose rows say the kind of each), and in each category's window.
 */
const FORM_TREE = tree("k5-forms", "Ticket forms", [
  n("Section", { title: lit("What people fill in"), icon: lit("ticket"), description: lit("The form a Bug report opens, before any channel exists.") }, [
    n("Modal", { of: data(0) }),
  ]),
  n("Section", { title: lit("Edit the questions"), icon: lit("scroll-text") }, [
    n("Form", { action: lit("k5_form_save"), submit: lit("Save") }, [
      savedField({ name: "title", label: "Form title", type: "text", required: true, max: 45 }, data(1, "title")),
      n("FieldList", { name: lit("questions"), label: lit("Questions"), add: lit("Add a question"), min: lit(1), max: lit(5), default: data(1, "questions") }, [
        field({ name: "label", label: "Question", type: "text", required: true, max: 45 }),
        field({ name: "kind", label: "Answer", type: "select", choices: [{ label: "Short", value: "short" }, { label: "Long", value: "paragraph" }, { label: "Pick one", value: "radio" }, { label: "A file", value: "file" }] }),
      ]),
      n("Modal", { of: data(2), live: lit(true) }),
    ]),
  ]),
  n("Section", { title: lit("Other forms") }, [
    n("List", { of: data(3, "rows"), opens: lit("form") }, undefined, { row: n("Section", {}, [text([row("name")]), text([row("line")], { size: lit("sm"), tone: lit("muted") })]) }),
  ]),
  n("Window", { id: lit("form"), title: lit("Form") }, undefined, { row: n("Section", {}, [
    text([row("name")], { title: lit(true) }),
    n("Modal", { of: row("form") }),
  ]) }),
], {
  data: [{ name: "k5_form", args: {} }, { name: "k5_form_edit", args: {} }, { name: "k5_form_preview", args: {} }, { name: "k5_forms", args: {} }],
  methods: ["k5_form_save"],
});

export const KIT5_TREES: readonly PageTree[] = [WELCOME_TREE, ROLES_TREE, TICKETS_TREE, CARD_TREE, BOARD_TREE, TEST_TREE, FORM_TREE];

/* ---- Pictures (spec-pictures.md's routes, imitated): the server's list, an upload, a removal. */

/** The host the mock's signed links are on (the page view's `pictureHost`): the end-to-end tests draw what it serves. */
export const KIT5_PICTURE_HOST = "pictures.mock.camelai.test";
const pictureLink = (id: string) => `https://${KIT5_PICTURE_HOST}/p/${id}.png?sig=mock`;
/** The server's ids: "pic_" and 26 of base32's a to z and 2 to 7. */
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
let made = 0;
const pictureId = () => `pic_${Array.from({ length: 26 }, (_, i) => BASE32[(i * 7 + ++made * 13 + Math.floor(Math.random() * 32)) % 32]).join("")}`;
interface StoredPicture { id: string; width: number; height: number; bytes: number; at: string }
/** Eleven pictures the server holds already, newest first: banners, a square, a tall one. */
const SEEDED: readonly StoredPicture[] = [
  [1200, 400], [1024, 1024], [1600, 900], [800, 1200], [1200, 400], [640, 640], [1920, 1080], [1200, 480], [512, 512], [1280, 720], [900, 300],
].map(([width, height], index) => ({ id: `pic_seed${"abcdefghijk"[index]}${"a".repeat(21)}`, width: width!, height: height!, bytes: 180_000 + index * 9_000, at: new Date(Date.UTC(2026, 10, 17 - index)).toISOString() }));
let pictures: StoredPicture[] = SEEDED.map(one => ({ ...one }));
const PICTURE_MOST = 50;

const MIKA = "218340561972840000";
interface Category { id: string; panel: string; emoji: string; name: string; questions: Array<Record<string, unknown>>; staff: Array<{ id: string; name: string; line: string }> }
interface Book {
  card: { message: string; banner: string | null; bye: string; byeBanner: string | null };
  posts: Array<{ id: string; name: string; next: string; last: string; channel: string; on: boolean; channelOk: boolean }>;
  kept: Record<string, boolean>;
  xp: { per: number; cooldown: number };
  rolls: Array<{ name: string; roll: string; note?: string }>;
  form: { title: string; questions: Array<{ label: string; kind: string }> };
  welcome: Record<string, unknown>;
  rr: Array<Record<string, unknown>>;
  tickets: Array<Record<string, unknown>>;
  categories: Category[];
}
function fresh(): Book {
  return {
    card: { message: "Welcome {user}! Grab your roles in #roles.", banner: SEEDED[0]!.id, bye: "See you around, {user}.", byeBanner: null },
    posts: [
      { id: "a1", name: "Game night", next: "2026-11-21T01:30:00.000Z", last: "2026-11-14T01:30:00.000Z", channel: "#events", on: true, channelOk: true },
      { id: "a2", name: "Weekly rules reminder", next: "2026-11-23T15:00:00.000Z", last: "2026-11-16T15:00:00.000Z", channel: "#announcements", on: true, channelOk: true },
      { id: "a3", name: "Patch notes", next: "2026-11-25T18:00:00.000Z", last: "2026-11-11T18:00:00.000Z", channel: "Deleted channel", on: false, channelOk: false },
    ],
    kept: { l1: true, l2: false, l3: true, l4: true },
    xp: { per: 15, cooldown: 60 },
    rolls: [
      { name: "Fireball", roll: "8d6", note: "Dexterity save for half. 20 ft radius." },
      { name: "Sneak attack", roll: "1d20+5 then 3d6" },
      { name: "Healing word", roll: "1d4+3", note: "Bonus action." },
    ],
    form: { title: "Bug report", questions: [{ label: "What happened?", kind: "paragraph" }, { label: "Which game mode?", kind: "radio" }, { label: "A screenshot", kind: "file" }] },
    welcome: { message: "Welcome {user} to **{server}**! Grab your roles and say hi.", color: 0x5865f2 },
    rr: [
      { id: "r1", name: "Pick your colour", channel: "#roles", title: "Pick your colour", color: 0x9b59b6, roles: [{ emoji: "🟣", role: "1181000000000000001" }, { emoji: "🔵", role: "1181000000000000002" }], posted: true },
      { id: "r2", name: "Game night", channel: "#events", title: "Who's in this Friday?", color: 0xe67e22, roles: [{ emoji: "<:d20:1180000000000000002>", role: "1181000000000000003" }], posted: true },
    ],
    tickets: [
      { id: "t1", name: "Support tickets", title: "Need a hand? Pick a category." },
      { id: "t2", name: "Staff applications", title: "Apply to join the team" },
    ],
    categories: [
      { id: "c1", panel: "t1", emoji: "🛠️", name: "Bug report", questions: [{ label: "What happened?", style: "long" }, { label: "Which game mode?", style: "short" }],
        staff: [{ id: "s1", name: "Bug hunters", line: "4 people" }, { id: "s2", name: "Moderators", line: "6 people" }] },
      { id: "c2", panel: "t1", emoji: "💳", name: "Billing", questions: [{ label: "What did you buy?", style: "short" }], staff: [{ id: "s3", name: "Shop team", line: "2 people" }] },
      { id: "c3", panel: "t1", emoji: "🚨", name: "Report a member", questions: [{ label: "Who is it?", style: "short" }, { label: "What did they do?", style: "long" }, { label: "Any screenshots?", style: "short" }],
        staff: [{ id: "s2", name: "Moderators", line: "6 people" }, { id: "s4", name: "Admins", line: "2 people" }] },
      { id: "c4", panel: "t2", emoji: "📝", name: "Moderator", questions: [{ label: "Why do you want to help?", style: "long" }], staff: [{ id: "s4", name: "Admins", line: "2 people" }] },
    ],
  };
}
let book = fresh();
/** For tests: the pages' data as it first was. */
export function resetKit5() { book = fresh(); pictures = SEEDED.map(one => ({ ...one })); }

const rrLine = (panel: Record<string, unknown>) => `${String(panel.channel)} · ${(panel.roles as unknown[]).length} roles${panel.posted ? "" : " · Not posted yet"}`;
const questionsWords = (count: number) => (count === 1 ? "1 question" : `${count} questions`);
const categoryRow = (category: Category) => ({ id: category.id, emoji: category.emoji, name: category.name, line: `${questionsWords(category.questions.length)} · ${category.staff.map(one => one.name).join(", ")}` });

export function kit5Data(name: string, args: Record<string, unknown>): { value: unknown; mentions?: PageMentions } {
  switch (name) {
    case "k5_welcome": return { value: { ...book.welcome } };
    case "k5_welcome_preview": {
      const words = typeof args.message === "string" ? args.message : "";
      const fill = (line: string) => line.replace(/\{user\}/g, `<@${MIKA}>`).replace(/\{server\}/g, "Dice Goblins");
      const color = typeof args.color === "number" ? args.color : undefined;
      return { value: { content: `<@${MIKA}>`, embeds: [{ title: "Welcome!", description: fill(words) || "Say hi!", ...(color !== undefined ? { color } : {}), footer: { text: "Member #4,812" } }] }, mentions: { users: { [MIKA]: "Mika" } } };
    }
    case "k5_rr_panels": return { value: { rows: book.rr.map(panel => ({ id: panel.id, name: panel.name, line: rrLine(panel) })) } };
    case "k5_rr_panel": {
      const panel = book.rr.find(one => one.id === args.id);
      if (!panel) throw new ApiError(404, "not_found", "That panel is gone.");
      return { value: { title: panel.title, color: panel.color, roles: (panel.roles as Array<Record<string, unknown>>).map(one => ({ ...one })) } };
    }
    case "k5_ticket_panels": return { value: { rows: book.tickets.map(panel => ({ id: panel.id, name: panel.name, line: `#support · ${book.categories.filter(one => one.panel === panel.id).length} categories` })) } };
    case "k5_ticket_panel": {
      const panel = book.tickets.find(one => one.id === args.id);
      if (!panel) throw new ApiError(404, "not_found", "That panel is gone.");
      return { value: { title: panel.title } };
    }
    case "k5_categories": return { value: { rows: book.categories.filter(one => one.panel === args.panel).map(categoryRow) } };
    case "k5_category": {
      const category = book.categories.find(one => one.id === args.id);
      if (!category) throw new ApiError(404, "not_found", "That category is gone.");
      return { value: { name: category.name, questions: category.questions.map(one => ({ ...one })) } };
    }
    case "k5_staff": return { value: { rows: (book.categories.find(one => one.id === args.category)?.staff ?? []).map(one => ({ ...one })) } };
    case "k5_card": return { value: { ...book.card } };
    case "k5_card_preview": {
      const words = typeof args.message === "string" ? args.message : "";
      const banner = typeof args.banner === "string" && args.banner ? args.banner : null;
      // As the bot builds it: the member's picture as the thumbnail, the banner the card's picture (a picture's id).
      return { value: { content: `<@${MIKA}>`, embeds: [{ title: "Welcome to Dice Goblins!", description: words.replace(/\{user\}/g, `<@${MIKA}>`) || "Say hi!", color: 0x5865f2,
        thumbnail: { url: "https://cdn.discordapp.com/embed/avatars/2.png" }, ...(banner ? { image: { url: banner } } : {}), footer: { text: "Member #4,812" } }] }, mentions: { users: { [MIKA]: "Mika" } } };
    }
    case "k5_board_stats": return { value: { actions: 214, people: 37, raid: "2026-11-15T03:30:00.000Z", tz: "America/New_York" } };
    case "k5_board_top": return { value: { rows: [
      { id: "u1", name: "Rin", avatar: "https://cdn.discordapp.com/embed/avatars/1.png", level: 42, xp: 128_400 },
      { id: "u2", name: "Dax", avatar: "https://cdn.discordapp.com/embed/avatars/3.png", level: 39, xp: 112_050 },
      { id: "u3", name: "Mika", avatar: "https://cdn.discordapp.com/embed/avatars/2.png", level: 35, xp: 96_720, isMe: true },
      { id: "u4", name: "Sol", avatar: "https://cdn.discordapp.com/embed/avatars/4.png", level: 31, xp: 80_300 },
      { id: "u5", name: "Juno", avatar: "https://cdn.discordapp.com/embed/avatars/0.png", level: 28, xp: 71_980 },
    ] } };
    case "k5_board_posts": return { value: { tz: "America/New_York", rows: book.posts.map(one => ({ ...one })) } };
    case "k5_board_log": {
      const all = [
      { id: "l1", name: "Toaster", rule: "Invite links", message: "WHY IS NOBODY ON THE SERVER come play discord.gg/abc123 right now", where: "#general", at: new Date(Date.now() - 7 * 60_000).toISOString(), kept: book.kept.l1 },
      { id: "l2", name: "Quill", rule: "Bad words", message: "That boss fight was so (removed) hard", where: "#raids", at: new Date(Date.now() - 52 * 60_000).toISOString(), kept: book.kept.l2 },
      { id: "l3", name: "Pebble", rule: "Spam", message: "free nitro free nitro free nitro free nitro", where: "#off-topic", at: new Date(Date.now() - 3 * 3_600_000).toISOString(), kept: book.kept.l3 },
      { id: "l4", name: "Mx. Lantern of the Northern Reach", rule: "Mentions", message: "@everyone @here look at this", where: "#announcements", at: new Date(Date.now() - 26 * 3_600_000).toISOString(), kept: book.kept.l4 },
      ];
      // Its "Show" filter: one rule's, or every one's.
      const only = ({ invites: "Invite links", words: "Bad words", spam: "Spam" } as Record<string, string>)[String(args.rule)];
      return { value: { rows: only ? all.filter(one => one.rule === only) : all } };
    }
    case "k5_board_xp": return { value: { ...book.xp } };
    case "k5_board_roles": return { value: { rows: [
      { level: 5, role: "1181000000000000021", members: 214, note: "Can post pictures" },
      { level: 20, role: "1181000000000000022", members: 37, note: "Joins game nights early" },
      { level: 50, role: "1181000000000000023", members: 4, note: "Picks the next game" },
    ] }, mentions: { roles: { "1181000000000000021": { name: "Regular", color: 0x3498db }, "1181000000000000022": { name: "Veteran", color: 0x2ecc71 },
      "1181000000000000023": { name: "Legendary Dungeon Master of the Northern Reach", color: 0xe67e22 } } } };
    case "k5_board_shop": return { value: { items: [
      { id: "s1", name: "Ribbon", price: "🪙 25", line: "A ribbon for your profile card." },
      { id: "s2", name: "Keyring", price: "🪙 25", line: "Shows on your balance." },
      { id: "s3", name: "Patch", price: "🪙 1,250", line: "Rare. Five a month." },
      { id: "s4", name: "VIP for a week", price: "🪙 300", line: "Gives @VIP for 7 days." },
      { id: "s5", name: "Name colour for a whole month", price: "🪙 2,000", line: "Pick any colour." },
      { id: "s6", name: "Print", price: "🪙 40", line: "Sold out." },
    ] } };
    case "k5_board_tickets": return { value: { rows: [
      { id: "t1", name: "#ticket-0412 · Mika", line: "Closed by Rin, yesterday", mine: true, canReopen: true, by: "Mika", avatar: "https://cdn.discordapp.com/embed/avatars/2.png", category: "Report a member",
        memberName: "Mika of the Northern Watch", opened: "2026-11-16T22:05:00.000Z", closed: "2026-11-17T10:30:00.000Z", first: 1_260_000, closer: "Rin", answers: [
        { question: "What's your in-game name?", answer: "MikaTheBrave" }, { question: "Who are you reporting?", answer: "Pebble, for spam in #off-topic" },
        { question: "What happened?", answer: "They posted the same link eight times in a minute and kept going after a warning." }] },
      { id: "t2", name: "#ticket-0409 · Dax", line: "Closed by Sol, 3 days ago", canReopen: false, by: "Dax", avatar: "https://cdn.discordapp.com/embed/avatars/3.png", category: "Billing",
        memberName: "Dax", opened: "2026-11-14T09:40:00.000Z", closed: "2026-11-14T14:10:00.000Z", first: 5_400_000, closer: "Sol", answers: [
        { question: "What's your in-game name?", answer: "Daxter" }, { question: "What happened?", answer: "Lost my role after the update." }] },
    ] } };
    case "k5_alert_preview": {
      const line = typeof args.line === "string" ? args.line : "";
      const PINGS = "1181000000000000009";
      const words = line.replace(/\{ping\}/g, `<@&${PINGS}>`).replace(/\{name\}/g, "Ari After Hours").replace(/\{platform\}/g, "Twitch");
      return { value: { layout: [
        ...(words.trim() ? [{ type: "text", content: words }] : []),
        { type: "container", accentColor: 0x9146ff, components: [
          { type: "section", text: ["### 🔴 Ari After Hours is live", "**Your stream title**\n🎮 Just Chatting"], accessory: { type: "button", style: "link", label: "Watch on Twitch", url: "https://twitch.tv/ariafterhours" } },
          { type: "text", content: `-# Started <t:${Math.floor(Date.now() / 1000) - 7 * 60}:R>` },
          // Round 5: a short button that fits beside 200px of words stays there, at its own width.
          { type: "section", text: ["**Watch party**\nIn the stage channel"], accessory: { type: "button", style: "secondary", label: "Join", customId: "join" } },
          { type: "row", components: [{ type: "button", style: "secondary", label: "Notify me", emoji: "🔔", customId: "notify" }] },
        ] },
      ] }, mentions: { roles: { [PINGS]: { name: "Stream pings", color: 0x9b59b6 } } } };
    }
    case "k5_test": {
      const words = typeof args.message === "string" ? args.message.trim().toLowerCase() : "";
      const where = typeof args.channel === "string" ? args.channel : "general";
      const hit = !words ? null : /\bip\b|server address/.test(words) ? { trigger: "ip", reply: "The server is **play.dicegoblins.gg**. Java and Bedrock." }
        : /\brules?\b/.test(words) ? { trigger: "rules", reply: "Read the rules in #rules before posting. Be kind!" } : null;
      if (!words) return { value: { label: "Type a message", tone: "muted", answer: "Nothing to check yet.", reply: null } };
      if (where === "off") return { value: { label: "Nothing answers", tone: "muted", answer: "Replies are off in #off-topic.", reply: null } };
      return { value: hit
        ? { label: `"${hit.trigger}" answers`, tone: "success", answer: `It matches the trigger "${hit.trigger}". mochi replies in the same channel.`, reply: { content: hit.reply } }
        : { label: "Nothing answers", tone: "warning", answer: "No trigger matches this message.", reply: null } };
    }
    case "k5_rolls": return { value: { rolls: book.rolls.map(one => ({ ...one })) } };
    case "k5_form": return { value: modalOf(book.form.title, book.form.questions) };
    case "k5_form_edit": return { value: { title: book.form.title, questions: book.form.questions.map(one => ({ ...one })) } };
    case "k5_form_preview": {
      const title = typeof args.title === "string" && args.title.trim() ? args.title : "Untitled form";
      const questions = Array.isArray(args.questions) ? (args.questions as Array<Record<string, unknown>>).map(one => ({ label: typeof one.label === "string" ? one.label : "", kind: typeof one.kind === "string" ? one.kind : "short" })) : book.form.questions;
      return { value: modalOf(title, questions) };
    }
    case "k5_forms": return { value: { rows: [
      { id: "f1", name: "Staff application", line: "4 questions", form: { title: "Apply to join the team", fields: [
        { type: "text", content: "Thanks for wanting to help! A <@&1181000000000000001> reads every one within a week." },
        { id: "age", label: "How old are you?", type: "select", options: [{ label: "13–15", value: "a" }, { label: "16–17", value: "b" }, { label: "18 or older", value: "c" }] },
        { id: "why", label: "Why do you want to help?", style: "paragraph", placeholder: "A few sentences is plenty." },
        { id: "who", label: "Who can vouch for you?", type: "userSelect", required: false },
        { id: "rules", label: "I've read the rules", type: "checkbox" },
      ] } },
      { id: "f2", name: "Ban appeal", line: "2 questions", form: { title: "Appeal your ban", fields: [
        { id: "name", label: "Your Discord name", placeholder: "As it was when you were banned" },
        { id: "why", label: "Why should we lift it?", description: "Be honest. We check the logs.", style: "paragraph" },
      ] } },
    ] } };
    default: throw new ApiError(404, "not_found", `No data named "${name}"`);
  }
}

function invalid(field: string | undefined, words: string): never { throw new ApiError(400, "field_invalid", words, undefined, undefined, field); }
function refuse(words: string): never { throw new ApiError(400, "refused", words); }
/** The ids a reorder sends, checked as a handler would: every one of the list's, once each. */
function reordered<T extends { id: string }>(items: readonly T[], ids: unknown): T[] {
  if (!Array.isArray(ids) || ids.length !== items.length || new Set(ids).size !== ids.length) refuse("That list changed. Reload the page.");
  return ids.map(id => items.find(one => one.id === id) ?? refuse("That list changed. Reload the page."));
}
const rowsOf = (value: unknown, name: string): Array<Record<string, unknown>> => {
  if (!Array.isArray(value)) invalid(undefined, "This page changed. Reload it to save.");
  return value.map(one => (one && typeof one === "object" && !Array.isArray(one) ? one as Record<string, unknown> : invalid(name, "This page changed. Reload it to save.")));
};

export function kit5Call(method: string, args: Record<string, unknown>, viewer: PageViewer): unknown {
  if (viewer === "member") throw new ApiError(403, "page_forbidden", "You no longer have access");
  switch (method) {
    case "k5_welcome_save": {
      book.welcome = { ...book.welcome, ...Object.fromEntries(["channel", "message", "color"].filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]])) };
      return { ok: true, done: "Saved. New members get this message." };
    }
    // A test of what the form shows: nothing is saved.
    case "k5_welcome_test":
    case "k5_announce_test":
    case "k5_ticket_test": return { ok: true, done: "Sent you a test in your DMs." };
    case "k5_announce_schedule":
    case "k5_announce_now": {
      if (typeof args.title !== "string" || !args.title.trim()) invalid("title", "Give it a title.");
      if (method === "k5_announce_schedule" && typeof args.when !== "string") invalid("when", "Pick when it posts.");
      return { ok: true, done: method === "k5_announce_now" ? "Posted in #announcements." : "Scheduled." };
    }
    case "k5_rr_save":
    case "k5_rr_save_post": {
      const panel = book.rr.find(one => one.id === args.id) ?? refuse("That panel is gone.");
      if (typeof args.title !== "string" || !args.title.trim()) invalid("title", "Give it a title.");
      const roles = rowsOf(args.roles, "roles");
      if (!roles.length) invalid("roles", "Add at least 1.");
      Object.assign(panel, { title: args.title, color: args.color, roles, posted: method === "k5_rr_save_post" });
      return { ok: true, done: method === "k5_rr_save_post" ? `Saved and posted in ${String(panel.channel)}.` : "Saved. Post it to show it in Discord." };
    }
    case "k5_rr_delete": {
      book.rr = book.rr.filter(one => one.id !== args.id);
      return { ok: true, done: "Deleted. Its message in Discord is gone." };
    }
    case "k5_ticket_save":
    case "k5_ticket_post": {
      const panel = book.tickets.find(one => one.id === args.id) ?? refuse("That panel is gone.");
      if (typeof args.title !== "string" || !args.title.trim()) invalid("title", "Give it a title.");
      Object.assign(panel, { title: args.title });
      return { ok: true, done: method === "k5_ticket_post" ? "Saved and posted in #support." : "Saved." };
    }
    case "k5_category_move": {
      // The handler checks the ids are this panel's own, in any order.
      const own = book.categories.filter(one => one.panel === args.panel);
      const moved = reordered(own, args.ids);
      book.categories = [...book.categories.filter(one => one.panel !== args.panel), ...moved];
      return { ok: true };
    }
    case "k5_category_save": {
      const category = book.categories.find(one => one.id === args.id) ?? refuse("That category is gone.");
      if (typeof args.name !== "string" || !args.name.trim()) invalid("name", "Give it a name.");
      const questions = rowsOf(args.questions, "questions");
      if (!questions.length) invalid("questions", "Add at least 1.");
      questions.forEach((one, index) => { if (typeof one.label !== "string" || !one.label.trim()) invalid(`questions.${index}.label`, "Write the question."); });
      Object.assign(category, { name: args.name, questions: questions.map(one => ({ label: one.label, style: one.style })) });
      return { ok: true, done: `Saved. ${questionsWords(questions.length)}.` };
    }
    case "k5_staff_move": {
      const category = book.categories.find(one => one.id === args.category) ?? refuse("That category is gone.");
      category.staff = reordered(category.staff, args.ids);
      return { ok: true };
    }
    case "k5_card_save": {
      if (Object.hasOwn(args, "message")) book.card.message = String(args.message);
      book.card.banner = typeof args.banner === "string" ? args.banner : null;
      return { ok: true, done: "Saved. New members get this card." };
    }
    case "k5_card_test": return { ok: true, done: "Sent you a test in your DMs." };
    case "k5_bye_save": {
      if (typeof args.banner !== "string") invalid("banner", "Pick a picture again.");
      Object.assign(book.card, { bye: typeof args.words === "string" ? args.words : book.card.bye, byeBanner: args.banner });
      return { ok: true, done: "Saved." };
    }
    case "k5_board_toggle": {
      const post = book.posts.find(one => one.id === args.id) ?? refuse("That announcement is gone.");
      if (!post.channelOk) refuse("Its channel is gone. Pick another first.");
      post.on = args.on === true;
      return { ok: true };
    }
    case "k5_board_keep": { book.kept[String(args.id)] = args.on === true; return { ok: true }; }
    case "k5_board_xp": {
      if (typeof args.per !== "number" || args.per < 1 || args.per > 100) invalid("per", "Enter 1 to 100.");
      book.xp = { per: args.per, cooldown: typeof args.cooldown === "number" ? args.cooldown : book.xp.cooldown };
      return { ok: true, done: "Saved." };
    }
    case "k5_board_reopen": return { ok: true, done: "Opened again." };
    case "k5_board_buy": return { ok: true, done: "Bought. It's in your wallet." };
    case "k5_test_add": return { ok: true, done: "Added as a trigger." };
    case "k5_alert_save": return { ok: true, done: "Saved. Alerts post this way now." };
    case "k5_rolls_save": {
      book.rolls = rowsOf(args.rolls, "rolls").map(one => ({ name: String(one.name ?? ""), roll: String(one.roll ?? ""), ...(typeof one.note === "string" && one.note ? { note: one.note } : {}) }));
      return { ok: true, done: `Saved. ${book.rolls.length} rolls.` };
    }
    case "k5_form_save": {
      if (typeof args.title !== "string" || !args.title.trim()) invalid("title", "Give it a title.");
      const questions = rowsOf(args.questions, "questions");
      book.form = { title: args.title, questions: questions.map(one => ({ label: String(one.label ?? ""), kind: String(one.kind ?? "short") })) };
      return { ok: true, done: "Saved. People get the new form." };
    }
    default: throw new ApiError(404, "not_found", `No method named "${method}"`);
  }
}

/** A ticket form as the bot builds it from its questions: a line of words first, then each question as its kind. */
function modalOf(title: string, questions: ReadonlyArray<{ label: string; kind: string }>) {
  return { title, fields: [
    { type: "text", content: "Tell us what went wrong. A <@&1181000000000000002> answers in your ticket, usually within a day. Posting in <#1180000000000000053> is fine too." },
    ...questions.slice(0, 4).map((one, index) => {
      const label = one.label.trim() || "Untitled question";
      if (one.kind === "radio") return { id: `q${index}`, label, type: "radio", options: [{ label: "Adventure", value: "a", default: true }, { label: "Creative", value: "c" }, { label: "Hardcore", value: "h", description: "The one with one life." }] };
      if (one.kind === "file") return { id: `q${index}`, label, type: "file", required: false, description: "A picture or a short video." };
      return { id: `q${index}`, label, ...(one.kind === "paragraph" ? { style: "paragraph", placeholder: "As much as you remember." } : {}) };
    }),
  ] };
}

/** What the end-to-end tests steer (`window.mockPictures`): an upload held part way, the next one refused. */
const control = { held: null as null | Promise<void>, release: () => {}, refuse: null as string | null };
if (typeof window !== "undefined") (window as unknown as { mockPictures: unknown }).mockPictures = {
  hold() { control.held = new Promise<void>(resolve => { control.release = () => { control.held = null; resolve(); }; }); },
  release() { control.release(); },
  refuseNext(words = "This picture can't be used here.") { control.refuse = words; },
};
/** `?mockPictures=off`: the server keeps uploads off (no bucket), as a page tree's `pictures: false` says. */
export const kit5PicturesOff = () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mockPictures") === "off";
const off = () => { if (kit5PicturesOff()) throw new ApiError(503, "pictures_off", "Picture upload isn't on yet."); };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const kit5Pictures = {
  list(): { pictures: Array<StoredPicture & { url: string }>; used: number; max: number } {
    off();
    return { pictures: pictures.map(one => ({ ...one, url: pictureLink(one.id) })), used: pictures.length, max: PICTURE_MOST };
  },
  async upload(picture: Blob, onProgress?: (fraction: number) => void): Promise<{ id: string; width: number; height: number; url: string }> {
    off();
    for (const fraction of [0.2, 0.45, 0.6]) { await wait(60); onProgress?.(fraction); }
    if (control.held) await control.held;
    for (const fraction of [0.85, 1]) { await wait(60); onProgress?.(fraction); }
    // The server redraws and checks it.
    await wait(200);
    if (control.refuse) { const words = control.refuse; control.refuse = null; throw new ApiError(400, "picture_refused", words); }
    if (pictures.length >= PICTURE_MOST) throw new ApiError(429, "limit_hit", "This server has 50 pictures. Remove one to add another.");
    const bitmap = typeof createImageBitmap === "function" ? await createImageBitmap(picture).catch(() => null) : null;
    const stored = { id: pictureId(), width: bitmap?.width ?? 1200, height: bitmap?.height ?? 400, bytes: picture.size, at: new Date().toISOString() };
    bitmap?.close();
    pictures = [stored, ...pictures];
    return { id: stored.id, width: stored.width, height: stored.height, url: pictureLink(stored.id) };
  },
  remove(id: string) {
    off();
    if (!pictures.some(one => one.id === id)) throw new ApiError(404, "not_found", "That picture is gone.");
    pictures = pictures.filter(one => one.id !== id);
  },
};

/** Every item of a list, in a picture's path (the server's PAGE_EACH). */
const EACH = Symbol("each");
type PicturePath = { fetch: string; path: Array<string | number | typeof EACH>; message: boolean };
const isNode = (value: unknown): value is PageNode => typeof value === "object" && value !== null && "t" in value;
/**
 * Where the kit 5 pages draw a picture from a fetch's answer, as the server finds them (src/api/page-picture-paths.ts):
 * an Image's `src` and a Message's `of`, through lists' rows and the Window a list's rows open. A Field's default is no
 * such place: the server signs nothing there, and nor does this mock (round 3: signing every id hid a live preview
 * and a row's window that never got their links).
 */
const PICTURE_PATHS: readonly PicturePath[] = (() => {
  const out: PicturePath[] = [];
  for (const tree of [WELCOME_TREE, ROLES_TREE, TICKETS_TREE, CARD_TREE, BOARD_TREE, TEST_TREE, FORM_TREE]) {
    const windows = new Map<string, PageNode>();
    const find = (node: PageNode) => {
      if (node.t === "Window") { windows.set(String((node.p?.id as { lit?: unknown } | undefined)?.lit), node); return; }
      for (const child of node.c ?? []) if (isNode(child)) find(child);
      if (node.row) find(node.row);
    };
    find(tree.root);
    type Bound = { fetch: string; path: PicturePath["path"] };
    const bind = (prop: unknown, row?: Bound): Bound | undefined => {
      if (prop && typeof prop === "object" && "data" in prop) {
        const fetch = tree.data[(prop as { data: number }).data]?.name;
        return fetch ? { fetch, path: [...((prop as { path?: Array<string | number> }).path ?? [])] } : undefined;
      }
      if (prop && typeof prop === "object" && "row" in prop && row) return { fetch: row.fetch, path: [...row.path, ...(prop as { row: string[] }).row] };
      return undefined;
    };
    const visit = (node: PageNode, row?: Bound, inWindow = false) => {
      if (node.t === "Window") return;
      const of = bind(node.p?.of, row);
      const shown = node.t === "Image" ? bind(node.p?.src, row) : node.t === "Message" ? of : undefined;
      if (shown) out.push({ ...shown, message: node.t === "Message" });
      for (const child of node.c ?? []) if (isNode(child)) visit(child, row, inWindow);
      const item: Bound | undefined = of && { fetch: of.fetch, path: [...of.path, EACH] as PicturePath["path"] };
      if (node.row) visit(node.row, item, inWindow);
      const opens = (node.p?.opens as { lit?: unknown } | undefined)?.lit;
      if (!inWindow && item && typeof opens === "string") { const window = windows.get(opens); if (window?.row) visit(window.row, item, true); }
    };
    visit(tree.root);
  }
  return out;
})();

/** The signed links for the server's picture ids where the fetch's answer is drawn as a picture, as the server adds them. */
export function kit5PictureLinks(value: unknown, fetch: string): Record<string, string> | undefined {
  const found: Record<string, string> = {};
  const sign = (at: unknown): void => {
    if (typeof at === "string") { if (pictures.some(one => one.id === at)) found[at] = pictureLink(at); return; }
    if (Array.isArray(at)) { at.forEach(sign); return; }
    if (at && typeof at === "object") Object.values(at).forEach(sign);
  };
  const follow = (at: unknown, path: PicturePath["path"], message: boolean): void => {
    if (!path.length) { if (message) sign(at); else if (typeof at === "string") sign(at); return; }
    const [step, ...rest] = path;
    if (step === EACH) { if (Array.isArray(at)) for (const item of at) follow(item, rest, message); return; }
    if (at && typeof at === "object") follow((at as Record<string | number, unknown>)[step as string | number], rest, message);
  };
  for (const one of PICTURE_PATHS) if (one.fetch === fetch) follow(value, one.path, one.message);
  return Object.keys(found).length ? found : undefined;
}
