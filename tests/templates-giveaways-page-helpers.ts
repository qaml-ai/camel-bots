// Shared helpers for templates-giveaways-page tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, type PageNode, type PageProp, type PageTree } from "../src/shared/pages/tree.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { SETTINGS } from "../templates/lib/giveaways/settings.ts";
import { checkBotClean, TemplateRig, type Run } from "./template-harness.ts";
import { CY, DAY, GUILD, seed } from "./templates-giveaways-page-seed.ts";

export const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
export const pool = new LocalWorkerdExec();
export const options = { skip, timeout: 300_000 };

export const MEMBER_METHOD = "ui.methods.giveaways_entry: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)";
export const methods = ["giveaways_entry", "giveaways_run", "giveaways_settings"];
export const tabs = ["Running", "Yours", "Results", "Start", "Manage", "Settings"];
export const firstPage = { page: 1, limit: 10 };

export const lit = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;
export function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
export const parts = (node: PageNode, type: PageNode["t"]) => [...nodes(node)].filter(part => part.t === type);
export const fetchPlan = (tree: PageTree) => tree.data.map(fetch => [fetch.name, Object.fromEntries(
  Object.entries(fetch.args).map(([key, value]) => [key, "row" in value ? `row.${value.row.join(".")}` : lit(value)]),
)]);

export async function compile(ids: string[]) {
  const { files } = await assembleTemplate(ids);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings.filter(warning => warning !== MEMBER_METHOD), []);
  const page = checked.pages?.find(page => page.id === "giveaways");
  assert.ok(page, "giveaways page");
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
export const compiled = () => compiling ??= compile(["giveaways"]);

export type Args = Record<string, unknown>;
export type Answer = Record<string, any>;
export type Handler = "board" | "admin" | "preview";
export type Viewer = "owner" | "member" | "Cy with Manage Server";

export const forbidden = /<[@#]|<t:|<\/|\b\d{15,}\b/;
export function checkWords(value: unknown, at = ""): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    // The post preview and the About field intentionally render Discord markdown.
    if (key === "about" || key === "layout") continue;
    const path = `${at}.${key}`;
    if (typeof child !== "string") { checkWords(child, path); continue; }
    assert.doesNotMatch(child, /<[@#]|<t:|<\//, path);
    if (/(?:_(?:line|title|label)|^(?:title|prize|name|host|tag|done|label|message))$/.test(key)) {
      assert.doesNotMatch(child, /\b\d{15,}\b/, path);
    }
  }
}

/** Check the actual handler contract and every list the renderer keys by id, including the lists of roles. */
export async function read(rig: TemplateRig, name: Handler, args: Args, viewer: Viewer, quiet = false): Promise<Answer> {
  const full = `giveaways_${name}`;
  const run = viewer === "Cy with Manage Server"
    ? await rig.page("data", full, args, { user: CY, rights: "manager" })
    : await rig.pageAs(viewer, "data", full, args);
  assert.equal(run.outcome.ok, true, `${viewer} ${full} ${JSON.stringify(args)}: ${run.outcome.error}`);
  if (quiet || name === "preview") assert.deepEqual(run.calls, [], full);
  const answer = run.outcome.result as Answer;
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[full]!.output!, answer, Infinity), null, full);
  checkWords(answer, full);
  for (const key of ["rows", "running", "blocked_roles", "bonus_roles"]) {
    if (!Array.isArray(answer[key])) continue;
    const ids = (answer[key] as Answer[]).map(row => row.id);
    assert.ok(ids.every(id => (typeof id === "string" && id.length > 0) || Number.isInteger(id)), `${full}.${key} row ids`);
    assert.equal(new Set(ids).size, ids.length, `${full}.${key} unique row ids`);
  }
  return answer;
}

/** Cy tries the same staff reads as Ada, with ordinary member rights. */
export async function memberGate(rig: TemplateRig, name: Handler, args: Args) {
  const run = await rig.pageAs("member", "data", `giveaways_${name}`, args);
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "request", "This page data is for server managers only"]);
  assert.doesNotMatch(run.outcome.error!, forbidden);
  assert.deepEqual(run.calls, []);
}
export async function staffRead(rig: TemplateRig, name: "admin" | "preview", args: Args, quiet = false) {
  await memberGate(rig, name, args);
  // Check Cy's actual answer too when camel grants the staff read, including his host name in Start's preview.
  await read(rig, name, args, "Cy with Manage Server", quiet);
  return read(rig, name, args, "owner", quiet);
}

export const emptyBoard = { running_count: 0, mine: 0, to_claim: 0, wins: 0, running: [], rows: [], total: 0, blocked_roles: [], bonus_roles: [] };
export const defaultSettings = { account_age: 7 * DAY, member_age: 0, bonus_entries: 1, claim_time: 0, message: SETTINGS.message.default, blocked_roles: [], bonus_roles: [] };

export async function seeded() {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // The fixture ends #18 by command. Fix the key at insertion so Bo is drawn first, even on a slow runner.
    const init = await rig.command("giveaway list");
    assert.ok(init.outcome.ok, init.outcome.error);
    rig.exec(`create trigger fixture_seed after insert on giveaways_giveaways begin
      update giveaways_giveaways set seed = '0123456789abcdef0123456789abcdef' where guild_id = new.guild_id and number = new.number; end`);
    await seed(rig);
    rig.inServer.set(`${GUILD}:${CY.id}`, ["view", "send", "history"]);
    return rig;
  } catch (error) { rig.close(); throw error; }
}
let seeding: ReturnType<typeof seeded> | undefined;
export const board = () => seeding ??= seeded();

/** Register shared runtime pool and seeded board teardown hooks. */
export function registerGiveawaysPageLifecycle(): void {
  test.after(async () => {
    try { (await seeding?.catch(() => undefined))?.close(); }
    finally { await pool.close(); }
  });
}

export const rows = (answer: Answer, key = "rows"): Answer[] => answer[key];
export const numbers = (answer: Answer, key = "rows") => rows(answer, key).map(r => r.number);
export function findRow(list: Answer[], number: number) {
  const row = list.find(r => r.number === number);
  assert.ok(row, `giveaway #${number} in the list`);
  return row;
}
export const asked = (run: Run) => run.calls.map(call => [call.method, call.args[2]]);
