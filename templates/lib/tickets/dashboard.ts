// Tickets' dashboard reads and actions (page.tsx; README.md, "Dashboard"). Only server managers open the page, and
// every manager reads every type. Reads stay in this server and change nothing; actions call the same plain functions
// as the cards (staff.ts, close.ts, setup.ts), which check the person again: ticket staff for that ticket's type, read
// fresh, never while timed out. config.ts keeps the page's words (PAGE).
import type { Ctx, JsonSchema } from "camel-bots";
import type { ModuleUi, PageCaller } from "../core/index.ts";
import type { SETTINGS, TicketsCore } from "./settings.ts";

type Args = Record<string, unknown>;

// ─── Handlers (bodies: see the build brief; shapes below are fixed) ───

async function overview(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<Record<string, unknown>> {
  throw new Error("TODO");
}

async function tickets(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<Record<string, unknown>> {
  throw new Error("TODO");
}

async function ticket(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<Record<string, unknown>> {
  throw new Error("TODO");
}

async function act(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<{ done: string }> {
  throw new Error("TODO");
}

async function setup(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<{ done: string }> {
  throw new Error("TODO");
}

// ─── Schemas: closed, every field the page reads; a field that doesn't apply is left out (no nulls) ───

const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const list = (row: JsonSchema): JsonSchema => ({ type: "array", items: row });
const ids: JsonSchema = { type: "array", items: { type: "string", maxLength: 20 }, maxItems: 25 };
const id: JsonSchema = { type: "string", maxLength: 20 };
const ticketNumber: JsonSchema = { type: "integer", minimum: 1 };
const choice = object({ label: string, value: string });
const needs = ["manageServer"] as const;

/** `part` top: the tiles and intro. stats: the Stats tab. setup: the Settings tab (every setting's value, types, panels, pings). */
const overviewOutput = object({
  // top
  ...fields(integer, "waiting unclaimed mine closed_today"), first_half: number, intro_line: string,
  // stats
  periods: list(object({ id: string, label: string, ...fields(integer, "opened closed"), ...fields(number, "first_half first_most close_half"), rating: string }, ["id", "label", "opened", "closed", "rating"])),
  days: list(object({ id: string, day: string, ...fields(integer, "opened closed") })),
  by_type: list(object({ id: string, type: string, open: integer })),
  staff: list(object({ id: string, user_id: string, ...fields(integer, "helped closed"), rating: string })),
  ...fields(string, "ai_line cap_line"),
  // setup: the settings' values as the Forms' defaults (a channel or role left out when none)
  staffRoles: ids, ...fields(string, "logChannel transcriptChannel where category blockedRole pingRole ai faqChannel"),
  ...fields(integer, "maxOpen remindStaff quietClose deleteAfter"), ...fields(boolean, "ratings transcripts role_pings faq_here can_ping pinged"),
  ...fields(string, "faq_text helpdesk_line ping_line no_ping_line ping_role_line"),
  types: list(object({ id: string, type: string, form_line: string, handled_by: string, pinged: string, open: integer, team: ids })),
  panels: list(object({ id: string, title: string, offers_line: string })),
  posted: list(object({ id: string, message_id: string, channel_id: string, panel_title: string, posted_at: number, stale: boolean })),
}, []);

/** A row of a list: the window's head reads `title name avatar opened_at removed`, and sends `number` and `opener_id`. */
const ticketRow = object({
  id: integer, number: integer, ...fields(string, "ref title type_name name avatar opener_id"), opened_at: number, removed: boolean,
  // open
  ...fields(string, "stands stands_tone priority priority_tone claimer_id"),
  // closed
  closed_at: number, closed_by: string, took: number, stars: string,
}, ["id", "number", "ref", "title", "type_name", "name", "avatar", "opener_id", "opened_at", "removed"]);

const ticketFlags = fields(boolean, "can_join can_claim can_take can_unclaim can_note can_priority can_move can_close can_reopen can_add");

const ticketOutput = object({
  ...ticketFlags,
  ...fields(string, "state state_tone priority_tag priority_tone stands_line claimer_id first_line channel_id gone_line heading files_line"),
  wrote: boolean,
  answers: list(object({ id: string, label: string, value: string })),
  lines: list(object({ id: string, text: string })),
  notes: list(object({ id: string, name: string, avatar: string, at: number, text: string })),
  priority: integer, closed_at: number, took: number,
  ...fields(string, "closed_by rating_line reason outcome rating_note summary transcript_channel transcript_message transcript_line"),
  people: list(object({ id: string, number: integer, ref: string, user_id: string, member: string, role_line: string, can_remove: boolean })),
  move_choices: list(choice), close_choices: list(choice),
  ...fields(string, "close_line reopen_line take_line missing_line"),
  // part messages
  messages: list(object({ id: string, name: string, avatar: string, at: number, detail: string, text: string, files_line: string }, ["id", "name", "avatar", "at"])),
  messages_line: string,
}, Object.keys(ticketFlags));

/** One method per permission boundary: `act` is ticket staff's (each action checks staff for that ticket's type), `setup` the server's settings. */
const actInput = object({
  action: oneOf("join", "claim", "take", "unclaim", "note", "priority", "move", "close", "reopen", "add", "remove", "pings"),
  number: ticketNumber, note: string, priority: { type: "integer", minimum: 0, maximum: 3 }, to: string, how: oneOf("now", "ask"), reason: string,
  tickets_member: id, member: id, on: boolean,
}, ["action"]);

const setupInput = object({
  action: oneOf("settings", "team", "panel", "faq"),
  form: oneOf("staff", "opening", "ping", "quiet", "ratings", "transcripts", "ai"),
  tickets_staffRoles: ids, ...fields(id, "tickets_logChannel tickets_transcriptChannel tickets_category tickets_blockedRole tickets_pingRole tickets_faqChannel tickets_channel"),
  where: oneOf("thread", "channel"), maxOpen: integer, ai: oneOf("off", "sort", "answer"),
  ...fields(integer, "tickets_remindStaff tickets_quietClose tickets_deleteAfter"), ...fields(boolean, "ratings transcripts"),
  type: string, tickets_team: ids, panel: string, message: id, faq: { type: "string", maxLength: 4000 },
}, ["action"]);

const done = object({ done: string });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: {
      needs, run: overview, output: overviewOutput, input: object({ part: oneOf("top", "stats", "setup") }, []),
      empty: { waiting: 0, unclaimed: 0, mine: 0, closed_today: 0, periods: [], days: [], by_type: [], staff: [], types: [], panels: [], posted: [] },
    },
    tickets: {
      needs, run: tickets, empty: { rows: [], total: 0, type_choices: [] },
      input: object({
        view: oneOf("open", "closed", "member"), page: { type: "integer", minimum: 1, maximum: 1_000 }, limit: integer, q: string,
        show: oneOf("all", "staff", "unclaimed", "mine", "member", "closing"), type: string, when: oneOf("all", "today", "7d", "30d"),
        rating: oneOf("all", "rated", "low"), member: id, except: ticketNumber,
      }, ["view"]),
      output: object({ rows: list(ticketRow), total: integer, type_choices: list(choice) }, ["rows", "total", "type_choices"]),
    },
    ticket: {
      needs, run: ticket, input: object({ number: ticketNumber, part: oneOf("messages") }, ["number"]), output: ticketOutput,
      empty: Object.fromEntries(Object.keys(ticketFlags).map(key => [key, false])),
    },
  },
  methods: {
    act: { needs, input: actInput, output: done, run: act },
    setup: { needs, input: setupInput, output: done, run: setup },
  },
};
