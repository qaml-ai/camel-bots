// Verification's dashboard reads and actions (page.tsx). Reads stay in this server and change nothing; actions call the
// same plain functions as the cards (staff.ts), which check the person again. The page's words are PAGE in config.ts.
// Every handler needs Manage Server, so a manager's reads ask Discord nothing; each press asks Discord fresh.
import type { Ctx, JsonSchema } from "camel-bots";
import type { ModuleUi, PageCaller } from "../core/index.ts";
import { PAGE } from "./config.ts";
import type { SETTINGS, VerificationCore } from "./settings.ts";

type Args = Record<string, unknown>;
const needs = ["manageServer"] as const;

// ── Reads ──

/**
 * The tiles, the raid box or the quiet box, the chart, the settings the Settings tab's fields start on, and the flags
 * that show a bot's own settings sets. With `part: "panel"` (the panel Form's own arg, which its live preview sends
 * with `panelMessage` as typed), only `panel`: the Verify panel as panelCard draws it.
 */
async function overview(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  void args; void who; void ctx; void core;
  throw new Error("not built");
}

/** One list: `view` waiting, unfinished, turned, activity, or member (one person's last 30 days). */
async function people(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  void args; void who; void ctx; void core;
  throw new Error("not built");
}

/** One person's record, for the Member window, and which buttons it shows. */
async function person(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  void args; void who; void ctx; void core;
  throw new Error("not built");
}

// ── Actions ──

/** Every staff action, by `action`: each calls its plain function in staff.ts, as the cards do. */
async function act(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  void args; void who; void ctx; void core;
  throw new Error("not built");
}

/** One part of the Settings tab, saved as /settings saves it. */
async function settings(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  void args; void who; void ctx; void core;
  throw new Error("not built");
}

// ── Schemas ──
// Closed schemas list every field the page reads, including each view's optional fields. A field that doesn't apply
// is left out, never null.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const list = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const member: JsonSchema = { type: "string", maxLength: 21 };
const ids: JsonSchema = list({ type: "string", maxLength: 21 });
/** The most pages a list has: 10,000 rows at 10 a page. */
const paging = { page: { type: "integer", minimum: 1, maximum: 1_000 } as JsonSchema, limit: { type: "integer", minimum: 1, maximum: 50 } as JsonSchema, q: { type: "string", maxLength: 100 } as JsonSchema };
const choice = object({ label: string, value: string });

/** The Verify panel as panelCard draws it (one container: a section with the server's icon or texts, the button row). */
const button = object({ ...fields(string, "type customId label emoji style") }, ["type"]);
const component = object({
  type: string, text: list(string), content: string, divider: boolean,
  accessory: object({ type: string, url: string }), components: list(button),
}, ["type"]);
const panel = object({ layout: list(object({ type: string, accentColor: integer, components: list(component) }, ["type", "components"])) });

/** What each Settings field starts on: the field's name, a picker's or a duration's with the module's prefix. */
const settingsOutput = object({
  ...fields(string, "challenge question goodAnswer rules panelMessage review raidMode minecraftNames"),
  ...fields(string, "verification_rulesChannel verification_staffChannel verification_logChannel verification_verifiedRole verification_unverifiedRole verification_sendTo"),
  verification_alsoGive: ids, verification_staffRoles: ids,
  ...fields(integer, "verification_newAccounts verification_staffYounger verification_raidLasts verification_removeAfter raidAt"),
  ...fields(boolean, "checkNames agreeRules beforeSetup robloxRequired minecraftRequired minecraftOnePer hideVerify removeMisses"),
}, []);
const flags = fields(boolean, "set_up welcome_on roblox_on minecraft_on kicks_on channels_on");
const overviewOutput = object({
  ...fields(integer, "waiting passed unfinished missed"), newest_wait_at: number,
  ...fields(string, "setup_line oldest_line help_line never_line deny_all_title deny_all_line deny_all_label"),
  ...flags, settings: settingsOutput, panel,
  raid: object({ ...fields(string, "started_line mode_line ends_line"), can_deny_all: boolean }),
  quiet: object({ ...fields(integer, "young raid_at"), ...fields(string, "hint_line manual_line start_line"), can_start: boolean }, ["young", "raid_at", "can_start"]),
  days: list(object({ day: string, ...fields(integer, "passed waited missed") })),
}, []);

const personRow = object({
  ...fields(string, "id user_id name avatar tag tone account_line why_line answer signals_line roblox_line step_name account_age by_line deny_reason denials_line what line"),
  ...fields(number, "at"), misses: integer,
  ...fields(boolean, "can_approve can_deny can_kick can_reset"),
}, ["id", "user_id", "name", "avatar", "at"]);
const peopleOutput = object({ rows: list(personRow), total: integer, steps: list(choice), whats: list(choice) }, ["rows", "total"]);

const personFlags = fields(boolean, "can_approve can_deny can_kick can_verify can_remove can_reset can_unlink");
const personOutput = object({
  ...personFlags, ...fields(number, "account_at joined_at rules_at"),
  ...fields(string, "status_line answer question_line why_line signals_line misses_line break_line roblox_line minecraft_line missing_line"),
}, Object.keys(personFlags));

const actInput = object({
  action: oneOf("approve", "deny", "deny_all", "verify", "remove", "reset", "unlink", "raid_on", "raid_end", "raid_keep", "post_panel"),
  member, reason: { type: "string", maxLength: 200 }, remove: boolean, before: number,
  verification_raidFor: { type: "integer", minimum: 300_000, maximum: 86_400_000 },
}, ["action"]);

/** Each Settings part's fields: the method takes only these from it (a field left empty is cleared). */
export const SETTINGS_PARTS = {
  check: ["challenge", "question", "goodAnswer", "verification_newAccounts", "checkNames", "agreeRules"],
  rules: ["rules", "verification_rulesChannel"],
  staff: ["review", "verification_staffYounger", "verification_staffChannel", "verification_staffRoles", "verification_logChannel"],
  roles: ["verification_verifiedRole", "verification_alsoGive", "verification_unverifiedRole"],
  panel: ["panelMessage"],
  arrival: ["verification_sendTo", "beforeSetup"],
  raid: ["raidAt", "raidMode", "verification_raidLasts"],
  roblox: ["robloxRequired"],
  minecraft: ["minecraftRequired", "minecraftOnePer", "minecraftNames"],
  kicks: ["verification_removeAfter", "removeMisses"],
  channels: ["hideVerify"],
} as const;
const settingsInput = object({
  part: oneOf(...Object.keys(SETTINGS_PARTS)),
  ...fields(string, "challenge review raidMode minecraftNames"),
  question: { type: "string", maxLength: 200 }, goodAnswer: { type: "string", maxLength: 300 },
  rules: { type: "string", maxLength: 1000 }, panelMessage: { type: "string", maxLength: 1000 },
  ...fields(member, "verification_rulesChannel verification_staffChannel verification_logChannel verification_verifiedRole verification_unverifiedRole verification_sendTo"),
  verification_alsoGive: { ...ids, maxItems: 5 } as JsonSchema, verification_staffRoles: { ...ids, maxItems: 25 } as JsonSchema,
  ...fields(integer, "verification_newAccounts verification_staffYounger verification_raidLasts verification_removeAfter raidAt"),
  ...fields(boolean, "checkNames agreeRules beforeSetup robloxRequired minecraftRequired minecraftOnePer hideVerify removeMisses"),
}, ["part"]);

const done = object({ done: string });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: {
      needs, run: overview, output: overviewOutput,
      input: object({ part: oneOf("panel"), panelMessage: { type: "string", maxLength: 1000 } }, []),
      empty: { waiting: 0, passed: 0, unfinished: 0, missed: 0, days: [], set_up: false, welcome_on: false, roblox_on: false, minecraft_on: false, kicks_on: false, channels_on: false },
    },
    people: {
      needs, run: people, output: peopleOutput, empty: { rows: [], total: 0 },
      input: object({
        ...paging, view: oneOf("waiting", "unfinished", "turned", "activity", "member"), member,
        age: oneOf("any", "day", "week", "month", "older"), since: oneOf("day", "week", "month", "quarter"),
        step: oneOf("any", "emoji", "question", "agree", "roblox", "minecraft", "break", "none"),
        show: oneOf("denied", "removed"), what: oneOf("all", "pass", "staff", "miss", "start", "join", "kick"), when: oneOf("day", "week", "month"),
      }, ["view"]),
    },
    person: {
      needs, run: person, output: personOutput, input: object({ member }),
      empty: { can_approve: false, can_deny: false, can_kick: false, can_verify: false, can_remove: false, can_reset: false, can_unlink: false },
    },
  },
  methods: {
    act: { needs, input: actInput, output: done, run: act },
    settings: { needs, input: settingsInput, output: done, run: settings },
  },
};
