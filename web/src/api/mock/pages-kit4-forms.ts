import { PAGE_KIT, type PageAccess, type PageNode, type PageTree, type PageValue, type PageViewer } from "@shared/pages";
import { ApiError, type ConfigRole, type ServerEmoji } from "../types";
import type { PageMentions, PageScope } from "../pages";

/**
 * Kit 4's form parts, imitated (`?mockPages=kit4-forms`, on bot_mochi beside its own pages; docs/design/pages.md and
 * the kit 4 spec, sections 1, 2, 4 and 6): a "Welcome" page with a live preview beside its form (a colour, an emoji, a
 * message with help words) and Settings in a half column; a "Support" page of FieldLists (questions with a field that
 * shows for short answers only, reaction roles side by side, replies stacked); and an "AutoMod" page with fields that
 * show and hide, words as chips, a big Button window that scrolls, and times in a named zone. The Welcome form and a
 * panel's window edit what is saved (their fields start from the bot's data), so they have unsaved changes; the
 * panel's window has "Update" and "Delete panel" in its footer (the probe's save trap). The call route answers
 * as the server would: `field_invalid` with a cell's path (`questions.1.label`) or none ("This page changed. Reload it
 * to save."), and `call.refuse` words. Trees are written by hand in the shapes the kit 4 compiler writes.
 */

export const KIT4_FORMS_ACCESS: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> } = {
  data: { k4_welcome_preview: "guildAdmin", k4_welcome: "guildAdmin", k4_rules: "guildAdmin", k4_panel: "guildAdmin", k4_panels: "guildAdmin", k4_panel_one: "guildAdmin" },
  methods: { k4_welcome_save: "guildAdmin", k4_questions_save: "guildAdmin", k4_roles_save: "guildAdmin", k4_replies_save: "guildAdmin", k4_rule_save: "guildAdmin", k4_announce: "guildAdmin", k4_hours_save: "guildAdmin",
    k4_panel_save: "guildAdmin", k4_panel_post: "guildAdmin", k4_panel_delete: "guildAdmin" },
};
export const isKit4FormsData = (name: string): boolean => Object.hasOwn(KIT4_FORMS_ACCESS.data, name);
export const isKit4FormsMethod = (name: string): boolean => Object.hasOwn(KIT4_FORMS_ACCESS.methods, name);

/** Whether this page load asked for kit 4's form pages, or kit 5's, which name the same roles (pages.ts keeps the choice for the tab). */
export const kit4FormsAsked = () => {
  const asked = new URLSearchParams(globalThis.window?.location?.search ?? "").get("mockPages");
  const named = (kit: string | null | undefined) => kit === "kit4-forms" || kit === "kit5";
  try { return named(asked ?? globalThis.sessionStorage?.getItem("mockPages")); } catch { return named(asked); }
};

/** A server's own emojis (the emoji route and the preview's), with ids the screenshot spec draws pictures for. */
export const KIT4_EMOJIS: readonly ServerEmoji[] = [
  { id: "1180000000000000001", name: "goblin_wave", animated: false }, { id: "1180000000000000002", name: "d20", animated: false },
  { id: "1180000000000000003", name: "crit", animated: true }, { id: "1180000000000000004", name: "loot", animated: false },
  { id: "1180000000000000005", name: "tavern", animated: false }, { id: "1180000000000000006", name: "dragon", animated: false },
  { id: "1180000000000000007", name: "potion", animated: false }, { id: "1180000000000000008", name: "gg", animated: false },
  { id: "1180000000000000009", name: "pog_goblin", animated: true }, { id: "1180000000000000010", name: "shield", animated: false },
];
export const kit4Emojis = (): ServerEmoji[] => KIT4_EMOJIS.map(emoji => ({ ...emoji }));

/** The roles kit 4's pages name (a reaction role panel), the same ids in every server and the preview: in kit 4's mock only. */
export function kit4Roles(): ConfigRole[] {
  if (!kit4FormsAsked()) return [];
  const made = (n: number, name: string, color: number): ConfigRole => ({ id: `11810000000000000${String(n).padStart(2, "0")}`, name, color });
  return [made(1, "Purple", 0x9b59b6), made(2, "Blue", 0x3498db), made(3, "Game Night", 0xe67e22), made(4, "Artists", 0xe91e63), made(5, "LFG", 0x2ecc71)];
}

const MIKA = "218340561972840000";
/** The roles a call is checked against: index.ts gives its own (the server's or the test server's). */
let rolesOf: (scope: PageScope) => ConfigRole[] = () => [];
export function setKit4Roles(roles: (scope: PageScope) => ConfigRole[]) { rolesOf = roles; }

const lit = (value: unknown): PageValue => ({ lit: value as never });
const data = (index: number, ...path: Array<string | number>): PageValue => ({ data: index, path });
/** A node of any name: kit 4's own (`FieldList`, `Message`) as the tree holds them. */
const n = (t: string, p: Record<string, unknown> = {}, c?: unknown[]): PageNode => ({ t, p, ...(c ? { c } : {}) }) as unknown as PageNode;
const field = (p: Record<string, unknown>): PageNode => n("Field", Object.fromEntries(Object.entries(p).map(([key, value]) => [key, lit(value)])));
/** A field that starts from the bot's data (`default={bot.data("welcome").message}`): what is saved. */
const savedField = (p: Record<string, unknown>, from: PageValue): PageNode => ({ ...field(p), p: { ...field(p).p, default: from } }) as PageNode;
const row = (...path: string[]): PageValue => ({ row: path }) as unknown as PageValue;
const text = (words: string, p: Record<string, unknown> = {}) => n("Text", p, [lit(words)]);
const tree = (id: string, title: string, root: PageNode[], extra: Partial<PageTree>): PageTree => ({
  v: 1, kit: PAGE_KIT, id, title: lit(title) as PageTree["title"], access: "guildAdmin", refresh: "live", data: [], methods: [], configKeys: [], sourceHash: `mock-${id}`,
  root: n("Page", { title: lit(title), access: lit("guildAdmin") }, root), ...extra,
});

/** Welcome: a live preview beside its form, and Settings in a half column (the probe's crushed rows). */
const WELCOME_TREE = tree("k4-welcome", "Welcome", [
  n("Section", { title: lit("Welcome message"), icon: lit("party-popper"), description: lit("What a new member sees when they join.") }, [
    // What is saved (`k4_welcome`): the form edits it, so a change is unsaved until Save.
    n("Form", { action: lit("k4_welcome_save"), submit: lit("Save") }, [
      field({ name: "channel", label: "Post it in", type: "channel", channelTypes: ["text", "announcement"] }),
      savedField({ name: "message", label: "Message", type: "text", multiline: true, max: 400, hint: "{user} pings them and {server} is the server's name." }, data(1, "message")),
      savedField({ name: "color", label: "Card colour", type: "color" }, data(1, "color")),
      savedField({ name: "emoji", label: "Reaction", type: "emoji", hint: "mochi reacts to the welcome with it." }, data(1, "emoji")),
      savedField({ name: "minutes", label: "Delete it after (minutes)", type: "number", min: 0, max: 60, hint: "0 keeps it." }, data(1, "minutes")),
      savedField({ name: "ping", label: "Ping them", type: "boolean" }, data(1, "ping")),
      n("Message", { of: data(0), live: lit(true) }),
    ]),
  ]),
  n("Section", { columns: lit(2) }, [
    n("Section", { title: lit("Settings") }, [n("Settings", { fields: lit(["greeting", "tone", "cooldown", "announceChannel"]) })]),
    n("Section", { title: lit("Last welcome"), description: lit("Sent to Mika 3 minutes ago.") }, [n("Message", { of: data(0) })]),
  ]),
], {
  data: [{ name: "k4_welcome_preview", args: { message: lit("Welcome {user} to **{server}**! Grab your roles and say hi."), color: lit(0x5865f2), emoji: lit("👋"), ping: lit(true) } }, { name: "k4_welcome", args: {} }],
  methods: ["k4_welcome_save"],
});

/** Tickets: FieldLists, stacked and side by side, with a field that shows for some rows only. */
const TICKETS_TREE = tree("k4-tickets", "Support", [
  n("Section", { title: lit("Ticket form"), icon: lit("ticket"), description: lit("What someone answers when they open a ticket.") }, [
    n("Form", { action: lit("k4_questions_save"), submit: lit("Save questions") }, [
      n("FieldList", { name: lit("questions"), label: lit("Questions"), add: lit("Add a question"), min: lit(1), max: lit(5), hint: lit("Up to 5. People answer them in order."),
        // The saved questions (kit 4: a FieldList's default may be a data field): after a save the list shows them.
        default: data(0, "questions") }, [
        field({ name: "label", label: "Question", type: "text", required: true, max: 45 }),
        field({ name: "style", label: "Answer", type: "select", choices: [{ label: "Short", value: "short" }, { label: "Long", value: "long" }] }),
        field({ name: "example", label: "Example answer", type: "text", showIf: { key: "style", equals: "short" } }),
        field({ name: "must", label: "Must answer", type: "boolean", default: true }),
      ]),
    ]),
  ]),
  n("Section", { columns: lit(2) }, [
    n("Section", { title: lit("Reaction roles"), description: lit("One emoji for each role, on the roles panel.") }, [
      n("Form", { action: lit("k4_roles_save"), submit: lit("Save panel") }, [
        n("FieldList", { name: lit("roles"), label: lit("Roles"), add: lit("Add a role"), max: lit(8),
          default: lit([{ emoji: "🟣", role: "1181000000000000001" }, { emoji: "<:d20:1180000000000000002>", role: "1181000000000000003" }]) }, [
          field({ name: "emoji", label: "Emoji", type: "emoji", required: true }),
          field({ name: "role", label: "Role", type: "role", required: true }),
        ]),
      ]),
    ]),
    n("Section", { title: lit("Auto replies"), description: lit("mochi picks one of these at random.") }, [
      n("Form", { action: lit("k4_replies_save"), submit: lit("Save replies") }, [
        // At least one (`min`): the list starts with one empty reply, not "None yet".
        n("FieldList", { name: lit("replies"), label: lit("Replies"), add: lit("Add a reply"), min: lit(1), max: lit(3) }, [
          field({ name: "words", label: "Reply", type: "text", multiline: true, required: true, max: 300 }),
        ]),
      ]),
    ]),
  ]),
  // Panels, each opening its window: a Form that edits the panel (its fields from `k4_panel_one`), and in the window's
  // footer "Update" (posts what is saved) and "Delete panel": held back while the form has unsaved changes.
  n("Section", { title: lit("Panels"), description: lit("Each panel is a message in Discord with its roles.") }, [
    { ...n("List", { of: data(1, "rows"), opens: lit("panel"), empty: lit("No panels yet.") }), row: n("Section", {}, [n("Text", {}, [row("name")]), n("Text", { size: lit("sm"), tone: lit("muted") }, [row("line")])]) } as PageNode,
  ]),
  { ...n("Window", { id: lit("panel"), title: lit("Panel") }), row: n("Section", {}, [
    n("Text", { title: lit(true) }, [row("name")]),
    n("Text", { size: lit("sm") }, [row("line")]),
    n("Form", { action: lit("k4_panel_save"), submit: lit("Save panel"), args: { args: { id: row("id") } } }, [
      savedField({ name: "name", label: "Name", type: "text", required: true, max: 40 }, data(2, "name")),
      savedField({ name: "title", label: "Title", type: "text", max: 80, hint: "The words over the buttons in Discord." }, data(2, "title")),
      savedField({ name: "color", label: "Colour", type: "color" }, data(2, "color")),
      savedField({ name: "cooldown", label: "Cooldown (seconds)", type: "number", min: 0, max: 3600, hint: "How long before someone can pick again." }, data(2, "cooldown")),
    ]),
    n("Button", { action: lit("k4_panel_post"), label: lit("Update"), args: { args: { id: row("id") } } }),
    n("Button", { action: lit("k4_panel_delete"), label: lit("Delete panel"), tone: lit("danger"), confirm: lit("Its message in Discord is deleted too."), submit: lit("Delete panel"), args: { args: { id: row("id") } } }),
  ]) } as PageNode,
], {
  data: [{ name: "k4_panel", args: {} }, { name: "k4_panels", args: {} }, { name: "k4_panel_one", args: { id: row("id") } }],
  methods: ["k4_questions_save", "k4_roles_save", "k4_replies_save", "k4_panel_save", "k4_panel_post", "k4_panel_delete"],
});

const DAYS = [{ label: "Monday", value: "mon" }, { label: "Tuesday", value: "tue" }, { label: "Wednesday", value: "wed" }, { label: "Thursday", value: "thu" },
  { label: "Friday", value: "fri" }, { label: "Saturday", value: "sat" }, { label: "Sunday", value: "sun" }];

/** AutoMod: fields that show and hide, chips, a big window that scrolls, times in a named zone. */
const AUTOMOD_TREE = tree("k4-automod", "AutoMod", [
  n("Section", { title: lit("Blocked words"), icon: lit("shield"), description: lit("What mochi does when someone writes one of these.") }, [
    n("Form", { action: lit("k4_rule_save"), submit: lit("Save rule") }, [
      field({ name: "words", label: "Words", type: "text", multiple: true, max: 50, default: ["free nitro", "discord.gift", "steamcommunity.ru"], hint: "Not case sensitive. A word matches inside longer words too." }),
      field({ name: "action", label: "When someone writes one", type: "select", choices: [{ label: "Delete the message", value: "delete" }, { label: "Warn them", value: "warn" }, { label: "Time them out", value: "timeout" }] }),
      field({ name: "timeout", label: "Time out for", type: "duration", default: 600_000, min: 60_000, showIf: { key: "action", equals: "timeout" } }),
      field({ name: "warning", label: "Warning", type: "text", default: "Please don't post that here.", showIf: { key: "action", equals: ["warn", "timeout"] } }),
      field({ name: "skip", label: "Never for these roles", type: "role", multiple: true, max: 5 }),
      field({ name: "also", label: "Also check", type: "select", multiple: true, choices: [{ label: "Links", value: "links" }, { label: "Invites", value: "invites" }, { label: "Spoilers", value: "spoilers" }] }),
      field({ name: "sites", label: "Allowed sites", type: "text", multiple: true, max: 20, showIf: { key: "also", equals: "links" }, hint: "Links to these are fine." }),
    ]),
  ]),
  n("Section", { title: lit("Announcements"), icon: lit("megaphone"), description: lit("One New button, with the repeat chosen in its window.") }, [
    n("Button", { action: lit("k4_announce"), label: lit("New announcement"), submit: lit("Schedule") }, [
      n("Text", { title: lit(true) }, [lit("New announcement")]),
      text("mochi posts it in the channel you pick, on time, in New York time."),
      field({ name: "title", label: "Title", type: "text", required: true, max: 80 }),
      field({ name: "message", label: "Message", type: "text", multiline: true, required: true, max: 1000 }),
      field({ name: "channel", label: "Post it in", type: "channel", channelTypes: ["text", "announcement"], required: true }),
      field({ name: "repeats", label: "Repeats", type: "select", choices: [{ label: "Once", value: "once" }, { label: "Every day", value: "day" }, { label: "Every week", value: "week" }], default: "week" }),
      field({ name: "when", label: "When", type: "datetime", zone: "America/New_York", showIf: { key: "repeats", equals: "once" }, required: true }),
      field({ name: "days", label: "Days", type: "select", multiple: true, choices: DAYS, default: ["mon"], showIf: { key: "repeats", equals: "week" } }),
      field({ name: "at", label: "At", type: "time", zone: "America/New_York", default: "18:00", showIf: { key: "repeats", equals: ["day", "week"] } }),
      field({ name: "color", label: "Card colour", type: "color" }),
    ]),
  ]),
  n("Section", { title: lit("Open hours"), description: lit("Tickets opened outside these hours wait for the morning.") }, [
    n("Form", { action: lit("k4_hours_save"), submit: lit("Save hours") }, [
      field({ name: "opens", label: "Opens at", type: "time", zone: "Asia/Tokyo", default: "09:00", hint: "In Tokyo time, whoever opens the ticket." }),
      field({ name: "closes", label: "Closes at", type: "time", zone: "Asia/Tokyo", default: "21:30" }),
      field({ name: "holiday", label: "Next day off", type: "date", zone: "Asia/Tokyo" }),
    ]),
  ]),
], { data: [{ name: "k4_rules", args: {} }], methods: ["k4_rule_save", "k4_announce", "k4_hours_save"] });

export const KIT4_FORMS_TREES: readonly PageTree[] = [WELCOME_TREE, TICKETS_TREE, AUTOMOD_TREE];

/** What the welcome would look like with these args: the bot builds it as it would post it. */
function welcomeOf(args: Record<string, unknown>): { value: unknown; mentions?: PageMentions } {
  const words = typeof args.message === "string" ? args.message : "";
  const fill = (line: string) => line.replace(/\{user\}/g, `<@${MIKA}>`).replace(/\{server\}/g, "Dice Goblins");
  const emoji = typeof args.emoji === "string" ? args.emoji : "";
  const color = typeof args.color === "number" ? args.color : undefined;
  return {
    value: {
      content: args.ping === false ? "" : `<@${MIKA}>`,
      embeds: [{ title: `${emoji && !emoji.startsWith("<") ? `${emoji} ` : ""}Welcome!`, description: `${fill(words) || "Say hi!"}${emoji.startsWith("<") ? ` ${emoji}` : ""}`, ...(color !== undefined ? { color } : {}),
        footer: { text: "Member #4,812" } }],
    },
    mentions: { users: { [MIKA]: "Mika" } },
  };
}

/** The ticket form's questions as saved: what its FieldList starts from. One copy for the page load. */
const FIRST_QUESTIONS: ReadonlyArray<Record<string, unknown>> = [{ label: "What do you need help with?", style: "long", must: true }, { label: "Your in-game name", style: "short", must: true, example: "GoblinKing42" }];
let questions: Array<Record<string, unknown>> = FIRST_QUESTIONS.map(row => ({ ...row }));
/** The welcome as saved: what its form starts from. */
const FIRST_WELCOME = { message: "Welcome {user} to **{server}**! Grab your roles and say hi.", color: 0x5865f2, emoji: "👋", minutes: 0, ping: true };
let welcome: Record<string, unknown> = { ...FIRST_WELCOME };
/** The panels as saved: their list, and what each one's window form starts from. */
const FIRST_PANELS: ReadonlyArray<Record<string, unknown>> = [
  { id: "p1", name: "Roles panel", channel: "#roles", roles: 5, title: "Pick your roles", color: 0x5865f2, cooldown: 30, posted: "Pick your roles" },
  { id: "p2", name: "Game night", channel: "#events", roles: 2, title: "Who's in this Friday?", color: 0xe67e22, cooldown: 0, posted: "Who's in this Friday?" },
];
let panels: Array<Record<string, unknown>> = FIRST_PANELS.map(panel => ({ ...panel }));
/** For tests: the questions, the welcome and the panels as they first were. */
export function resetKit4Forms() {
  questions = FIRST_QUESTIONS.map(row => ({ ...row }));
  welcome = { ...FIRST_WELCOME };
  panels = FIRST_PANELS.map(panel => ({ ...panel }));
}
/** A panel's line in its list and window: where it is, its roles, and whether Discord shows what is saved. */
const panelLine = (panel: Record<string, unknown>) => `${String(panel.channel)} · ${String(panel.roles)} roles${panel.posted === panel.title ? "" : " · Not updated in Discord"}`;

export function kit4FormsData(name: string, args: Record<string, unknown>): { value: unknown; mentions?: PageMentions } {
  if (name === "k4_panel") return { value: { questions: questions.map(row => ({ ...row })) } };
  if (name === "k4_welcome") return { value: { ...welcome } };
  if (name === "k4_panels") return { value: { rows: panels.map(panel => ({ id: panel.id, name: panel.name, line: panelLine(panel) })) } };
  if (name === "k4_panel_one") {
    const panel = panels.find(one => one.id === args.id);
    if (!panel) throw new ApiError(404, "not_found", "That panel is gone.");
    return { value: { name: panel.name, title: panel.title, color: panel.color, cooldown: panel.cooldown } };
  }
  if (name === "k4_welcome_preview") {
    // A preview that fails, for its error state: a message with "fail" in it.
    if (typeof args.message === "string" && /\bfail\b/i.test(args.message)) throw new ApiError(500, "handler_error", "Error in data \"k4_welcome_preview\": Cannot read properties of undefined (reading 'name')");
    return welcomeOf(args);
  }
  if (name === "k4_rules") return { value: [] };
  throw new ApiError(404, "not_found", `No data named "${name}"`);
}

function invalid(field: string | undefined, words: string): never { throw new ApiError(400, "field_invalid", words, undefined, undefined, field); }
function refuse(words: string): never { throw new ApiError(400, "refused", words); }
const RELOAD = "This page changed. Reload it to save.";
const rowsOf = (value: unknown, name: string, max: number): Array<Record<string, unknown>> => {
  // An older tab sends no list: the server can't tell what it meant.
  if (!Array.isArray(value)) invalid(undefined, RELOAD);
  if (value.length > max) invalid(name, `Add at most ${max}.`);
  return value.map(row => (row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : invalid(name, RELOAD)));
};

export function kit4FormsCall(method: string, args: Record<string, unknown>, viewer: PageViewer, scope: PageScope): unknown {
  if (viewer === "member") throw new ApiError(403, "page_forbidden", "You no longer have access");
  switch (method) {
    case "k4_welcome_save": {
      if (args.color !== undefined && (typeof args.color !== "number" || !Number.isInteger(args.color) || args.color < 0 || args.color > 0xffffff)) invalid("color", "Pick a colour.");
      if (typeof args.message === "string" && /\bfail\b/i.test(args.message)) refuse("mochi can't save a message that says fail.");
      welcome = { ...welcome, ...Object.fromEntries(["message", "color", "emoji", "minutes", "ping"].filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]])) };
      return { ok: true, done: "Saved. New members get this message." };
    }
    case "k4_questions_save": {
      const rows = rowsOf(args.questions, "questions", 5);
      if (!rows.length) invalid("questions", "Add at least 1.");
      rows.forEach((row, index) => {
        if (typeof row.label !== "string" || !row.label.trim()) invalid(`questions.${index}.label`, "Write the question.");
        if (/https?:|www\./i.test(row.label)) invalid(`questions.${index}.label`, "A question can't hold a link.");
      });
      questions = rows.map(row => Object.fromEntries(["label", "style", "example", "must"].filter(key => Object.hasOwn(row, key)).map(key => [key, row[key] as unknown])));
      return { ok: true, done: `Saved. ${rows.length === 1 ? "1 question" : `${rows.length} questions`}.` };
    }
    case "k4_roles_save": {
      const rows = rowsOf(args.roles, "roles", 8);
      const roles = rolesOf(scope);
      rows.forEach((row, index) => {
        if (typeof row.role !== "string" || !roles.some(role => role.id === row.role)) invalid(`roles.${index}.role`, "That role isn't in this server. Pick another.");
      });
      return { ok: true, done: "Saved. The panel shows the new roles." };
    }
    case "k4_replies_save": {
      const rows = rowsOf(args.replies, "replies", 3);
      return { ok: true, done: rows.length ? `Saved. ${rows.length === 1 ? "1 reply" : `${rows.length} replies`}.` : "Saved. mochi stays quiet." };
    }
    case "k4_rule_save": {
      if (!Array.isArray(args.words)) invalid(undefined, RELOAD);
      if (args.action !== "timeout" && args.timeout !== undefined) refuse("Got a timeout for a rule that doesn't time out.");
      return { ok: true, done: `Saved. ${args.words.length} blocked words.` };
    }
    case "k4_announce": {
      if (typeof args.title !== "string" || !args.title.trim()) refuse("Give it a title.");
      if (args.at !== undefined && (typeof args.at !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(args.at))) invalid("at", "Pick a time.");
      return { ok: true, done: args.repeats === "once" ? "Scheduled. It posts once." : "Scheduled. It posts on time, in New York time." };
    }
    case "k4_hours_save": return { ok: true, done: "Saved. Tickets wait outside these hours." };
    case "k4_panel_save": {
      const panel = panels.find(one => one.id === args.id);
      if (!panel) refuse("That panel is gone.");
      if (typeof args.name !== "string" || !args.name.trim()) invalid("name", "Give it a name.");
      Object.assign(panel, Object.fromEntries(["name", "title", "color", "cooldown"].filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]])));
      return { ok: true, done: panel.posted === panel.title ? "Saved." : "Saved. Press Update to show it in Discord." };
    }
    case "k4_panel_post": {
      const panel = panels.find(one => one.id === args.id);
      if (!panel) refuse("That panel is gone.");
      panel.posted = panel.title;
      return { ok: true, done: `Updated in ${String(panel.channel)}.` };
    }
    case "k4_panel_delete": {
      panels = panels.filter(one => one.id !== args.id);
      return { ok: true, done: "Deleted. Its message in Discord is gone." };
    }
    default: throw new ApiError(404, "not_found", `No method named "${method}"`);
  }
}
