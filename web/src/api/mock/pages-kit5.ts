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
    k5_categories: "guildAdmin", k5_category: "guildAdmin", k5_staff: "guildAdmin" },
  methods: { k5_welcome_save: "guildAdmin", k5_welcome_test: "guildAdmin", k5_announce_schedule: "guildAdmin", k5_announce_test: "guildAdmin", k5_announce_now: "guildAdmin",
    k5_rr_save: "guildAdmin", k5_rr_save_post: "guildAdmin", k5_rr_delete: "guildAdmin",
    k5_ticket_save: "guildAdmin", k5_ticket_test: "guildAdmin", k5_ticket_post: "guildAdmin", k5_category_move: "guildAdmin", k5_category_save: "guildAdmin", k5_staff_move: "guildAdmin" },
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

export const KIT5_TREES: readonly PageTree[] = [WELCOME_TREE, ROLES_TREE, TICKETS_TREE];

const MIKA = "218340561972840000";
interface Category { id: string; panel: string; emoji: string; name: string; questions: Array<Record<string, unknown>>; staff: Array<{ id: string; name: string; line: string }> }
interface Book {
  welcome: Record<string, unknown>;
  rr: Array<Record<string, unknown>>;
  tickets: Array<Record<string, unknown>>;
  categories: Category[];
}
function fresh(): Book {
  return {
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
export function resetKit5() { book = fresh(); }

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
    default: throw new ApiError(404, "not_found", `No method named "${method}"`);
  }
}
