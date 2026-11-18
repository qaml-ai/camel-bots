// The page's four reads and five actions. Optional fields belong to different tabs, windows and forms.
import type { Ctx, JsonSchema } from "camel-bots";
import type { ModuleUi, PageCaller } from "../core/index.ts";
import { decide, parts, position, reorder, review, settings } from "./dashboard-actions.ts";
import { application, list, overview, setup, type Args } from "./dashboard-reads.ts";
import { KIND_NAMES } from "./positions.ts";
import type { AppsCore, SETTINGS } from "./settings.ts";

const needs = ["manageServer"] as const;
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...values: string[]): JsonSchema => ({ type: "string", enum: values });
const array = (items: JsonSchema, maxItems?: number): JsonSchema => ({ type: "array", items, ...(maxItems === undefined ? {} : { maxItems }) });
const words = (maxLength: number): JsonSchema => ({ type: "string", maxLength });
const strings = array(string), option = object({ label: string, value: string }), options = array(option);
const listOutput = (row: JsonSchema, extra: Record<string, JsonSchema> = {}) => object({ rows: array(row), total: integer, ...extra });

const overviewOutput = object({
  ...fields(integer, "waiting accepted no_cards"), ...fields(number, "oldest_ms decide_ms"), ...fields(boolean, "many_positions pinged"),
  ...fields(string, "waiting_hint oldest_hint denied_hint ping_hint no_cards_line help_line"),
  positions: array(object({ id: string, title: string, waiting: integer, accepted: integer, oldest_ms: number, decide_ms: number }, ["id", "title", "waiting", "accepted"])),
  problems: array(object({ id: string, text: string, at: number, channel: string }, ["id", "text", "at"])),
}, ["waiting", "accepted", "positions", "many_positions", "pinged", "no_cards", "problems"]);
const listRow = object({
  ...fields(string, "id user_id name avatar tag tone position votes_line ai_line history_line decided_line reason deleted_line"),
  number: integer, sent_at: number,
}, ["id", "number", "user_id", "name", "avatar", "sent_at", "tag", "tone", "position"]);
const appRow = object({ ...fields(string, "id question marks_line answer files_line thread_id message_id user_id text"), at: number, skipped: boolean }, ["id"]);
const appOutput = object({
  rows: array(appRow), total: integer, number: integer, ...fields(number, "sent_at account_at joined_at"),
  ...fields(string, "user_id tag tone position before_line finished_line ai_line ai_summary deleted_line votes_line my_vote_line vote_for_label vote_against_label decided_line decided_by reason again_line roles_line problem_line others_line thread_id review_channel review_message_id missing_line accept_line deny_line interview_line reopen_line forget_line roles_label again_default"),
  ...fields(boolean, "ai_done has_answers can_accept can_deny can_interview can_vote can_note can_join can_reopen can_roles can_retry_ai can_forget"),
  voters: array(object(fields(string, "id user_id tag tone"))), again_choices: options,
}, []);

// panelMessage emits either sections with a button or a row with a select inside its container.
const panelButton = object({ ...fields(string, "type customId label style"), disabled: boolean }, ["type", "customId", "label", "style"]);
const selectOption = object(fields(string, "label value description"), ["label", "value"]);
const panelSelect = object({ ...fields(string, "type customId placeholder"), options: array(selectOption) });
const panelPart = object({ ...fields(string, "type content text"), accessory: panelButton, components: array(panelSelect) }, ["type"]);
const panel = object({ layout: array(object({ type: string, accentColor: number, components: array(panelPart) })) });
const positionRow = object({ ...fields(string, "id name title facts_line who_line origin_line"), open: boolean }, ["id", "name", "title", "open", "facts_line", "who_line"]);
const positionDetail = object({
  ...fields(string, "name emoji description criteria review_in origin_line undo_label undo_line remove_line"), ...fields(strings, "gives takes needs reviewers"),
  ...fields(integer, "min_account min_member"), own: boolean, questions_full: boolean,
}, ["name", "description", "criteria", "gives", "takes", "needs", "reviewers", "min_account", "min_member", "own", "undo_label", "undo_line", "remove_line", "questions_full"]);
const questionRow = object({ ...fields(string, "id position text kind kind_name help good choices_line help_line good_line"), choices: strings, required: boolean },
  ["id", "position", "text", "kind", "kind_name", "choices", "required"]);
const settingsOutput = object({
  ...fields(string, "reviewChannel pingRole announceChannel atOnce panelTitle panelText announceText"), ...fields(strings, "reviewerRoles blockedRoles"),
  ...fields(integer, "remindAfter reapplyWait timeToFinish keepAnswers"), aiNotes: boolean,
}, ["atOnce", "panelTitle", "panelText", "announceText", "reviewerRoles", "blockedRoles", "remindAfter", "reapplyWait", "timeToFinish", "keepAnswers", "aiNotes"]);
const setupOutput = object({
  positions: array(positionRow), position: positionDetail, questions: array(questionRow), presets: options, panel, welcome: string,
  full: boolean, ...fields(string, "full_line ping_line general_line"), settings: settingsOutput,
}, []);

const id: JsonSchema = { type: "string", minLength: 15, maxLength: 21 }, app: JsonSchema = { type: "integer", minimum: 1 };
const positionId = words(40), paging = { page: { type: "integer", minimum: 1, maximum: 1_000 } as JsonSchema, limit: integer };
const listInput = object({
  ...paging, q: string, view: oneOf("waiting", "history"), position: positionId, show: oneOf("open", "waiting", "interview"), order: oneOf("oldest", "newest"),
  outcome: oneOf("all", "open", "accepted", "denied", "withdrawn"), when: oneOf("all", "30d", "90d", "year"),
}, ["view"]);
const appInput = object({ ...paging, app, part: oneOf("answers", "notes") }, ["app"]);
const preview = { panelTitle: words(100), panelText: words(500), announceText: words(300) };
const setupInput = object({ position: positionId, part: oneOf("panel", "welcome"), ...preview, applications_announceChannel: words(21) }, []);
const decideInput = object({
  app, action: oneOf("accept", "deny", "interview", "reopen", "roles"), message: words(1_000), reason: words(1_000), again: oneOf("wait", "now", "never"),
}, ["action", "app"]);
const reviewInput = object({ app, action: oneOf("for", "against", "note", "join", "ai", "pings", "repost", "forget"), note: words(1_000), on: boolean }, ["action"]);
const positionInput = object({
  position: positionId, action: oneOf("new", "words", "rules", "open", "remove", "undo", "panel", "q-add", "q-edit", "q-required", "q-remove"),
  on: boolean, question: words(20), preset: string, name: words(40), applications_emoji: words(64), description: words(200), criteria: words(500),
  applications_gives: array(id, 3), applications_takes: array(id, 3), applications_needs: array(id, 5), applications_reviewers: array(id, 5), applications_reviewIn: id,
  minAccount: { type: "integer", enum: [0, 7, 30, 90, 365] }, minMember: { type: "integer", enum: [0, 1, 7, 30, 90] },
  text: words(200), kind: oneOf(...Object.keys(KIND_NAMES)), applications_choices: array(words(100), 25), help: words(100), good: words(300), applications_panelChannel: id,
}, ["action"]);
const reorderInput = object({ position: positionId, ids: array(string, 25) });
const settingsInput = object({
  part: oneOf(...Object.keys(parts)), aiNotes: boolean, atOnce: oneOf("one", "perPosition"), ...preview, applications_announceChannel: id, applications_reviewChannel: id,
  applications_pingRole: id, applications_reviewerRoles: array(id, 10), applications_blockedRoles: array(id, 10),
  ...fields(integer, "applications_reapplyWait applications_timeToFinish applications_remindAfter applications_keepAnswers"),
}, ["part"]);

const doneOutput = object({ done: string });
type Action = (args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) => Promise<{ done: string }>;

// camel checks each call's args against `input` before `run`.
const method = (input: JsonSchema, run: Action) => ({ needs, input, output: doneOutput, run });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview, output: overviewOutput, empty: { waiting: 0, accepted: 0, positions: [], many_positions: false, pinged: false, no_cards: 0, problems: [] } },
    list: { needs, run: list, input: listInput, output: listOutput(listRow, { positions: options }), empty: { rows: [], total: 0, positions: [] } },
    app: { needs, run: application, input: appInput, output: appOutput, empty: { rows: [], total: 0 } },
    setup: { needs, run: setup, input: setupInput, output: setupOutput, empty: { positions: [], presets: [], full: false, questions: [] } },
  },
  methods: {
    decide: method(decideInput, decide), review: method(reviewInput, review), position: method(positionInput, position),
    reorder: method(reorderInput, reorder), settings: method(settingsInput, settings),
  },
};
