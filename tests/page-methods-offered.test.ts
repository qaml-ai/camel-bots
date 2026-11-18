import assert from "node:assert/strict";
import { test } from "node:test";
import { PageRoutes } from "../src/api/page-routes.ts";
import { compilePages, isGeneratedPage } from "../src/api/pages.ts";
import type { BotManifest } from "../src/types.ts";

/**
 * A page method runs only as one of the bot's pages offers it (prepareInvocation): the Field checks come from those
 * pages, so a method no page offers, which a bot can have when an update never added its module's page or the owner
 * deleted it, is refused as a missing one, before anything runs.
 */
const G = "100000000000000001", U = "300000000000000001";
const session = { id: "offered-session", user: { id: U, name: "Owner", avatarUrl: null } };
const missing = { status: 403, code: "page_forbidden", message: "You no longer have access" };
const refusal = (error: any) => ({ status: error.status, code: error.code, message: error.message });
const SAVE = 'import { Page, Form, Field, bot } from "@camel/ui"; export default <Page title="Main" access="member"><Form action={bot.method("save")}><Field name="text" label="Text" type="text" /></Form></Page>;';

function serving(files: Record<string, string>, methods: Record<string, { access: "owner" | "guildAdmin" | "member" }>) {
  const manifest = { ui: { data: {}, methods: Object.fromEntries(Object.entries(methods).map(([name, spec]) => [name, { ...spec, input: { type: "object" } }])) } } as unknown as BotManifest;
  const { pages, problems } = compilePages(files, manifest);
  assert.deepEqual(problems, []);
  const state = { rights: "owner" as "owner" | "manager" | "member", runs: [] as string[] };
  const bots = {
    setPageAuthorizer() {}, worked: async () => ({}),
    pageBuild: async (_user: string, _bot: string, preview: boolean) => ({ version: 1, ...(preview ? { generation: 1, savedHash: null } : {}),
      manifest, pages, config: {}, guild: { id: G, name: "Server" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: { name: string }) => { state.runs.push(event.name); return { ok: true, result: null }; },
  };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: state.rights, guild: { id: G, name: "Server" }, version: 1 }) };
  const routes = new PageRoutes(bots as any, access as any);
  let n = 0;
  const call = (method: string, args: Record<string, unknown> = {}, scope: object = {}) =>
    routes.call(session, "bot", { guild: G, preview: false, version: 1, id: `offered-${++n}`, method, args, ...scope });
  const refused = async (method: string, args: Record<string, unknown> = {}, scope: object = {}) => {
    let error: unknown;
    await assert.rejects(call(method, args, scope), thrown => { error = thrown; return true; });
    return refusal(error);
  };
  return { state, pages, routes, call, refused };
}

test("a method in the manifest that no page offers is refused as a missing one, and never runs", async () => {
  // bot.ts exports `close`, but no page names it: the bot never got its module's page, or the owner deleted it.
  const { state, pages, refused } = serving({ "ui/index.tsx": SAVE }, { save: { access: "member" }, close: { access: "member" } });
  assert.deepEqual(pages.flatMap(page => page.methods), ["save"]);
  for (const rights of ["owner", "manager", "member"] as const) {
    state.rights = rights;
    assert.deepEqual(await refused("close", { text: "anything" }), missing);
    // The same status, code and words as a method the manifest doesn't have.
    assert.deepEqual(await refused("nothere"), missing);
  }
  assert.deepEqual(state.runs, []);
});

test("a name every object inherits (toString) is missing, as a method and as data, live and in a preview, and nothing runs", async () => {
  // The owner's own access: an inherited entry has no `access`, so it would pass as owner-only if the lookup found it.
  const { state, routes, refused } = serving({ "ui/index.tsx": SAVE }, { save: { access: "member" } });
  const fetch = (name: string, preview = false) => routes.data(session, "bot", { guild: G, preview, version: 1, fetches: [{ name, args: {} }] });
  for (const name of ["toString", "constructor", "valueOf", "hasOwnProperty"]) for (const preview of [false, true]) {
    assert.deepEqual(await refused(name, {}, { preview }), missing, `method ${name}`);
    assert.deepEqual(await fetch(name, preview), [{ ok: false, error: missing }], `data ${name}`);
  }
  assert.deepEqual(await fetch("nothere"), [{ ok: false, error: missing }]);
  assert.deepEqual(state.runs, []);
});

test("the same method offered on a page runs as before, live and in a preview", async () => {
  const offered = { "ui/index.tsx": SAVE.replace("</Form>", '</Form><Form action={bot.method("close")}><Field name="text" label="Text" type="text" /></Form>') };
  const { state, call } = serving(offered, { save: { access: "member" }, close: { access: "member" } });
  for (const rights of ["owner", "manager", "member"] as const) {
    state.rights = rights;
    assert.deepEqual(await call("close", { text: "Hi" }), { ok: true, result: null });
  }
  assert.deepEqual(await call("close", { text: "Hi" }, { preview: true }), { ok: true, result: null });
  assert.deepEqual(state.runs, ["close", "close", "close", "close"]);
});

test("a preview reaches the methods its draft's pages offer, and only those", async () => {
  const { state, call, refused } = serving({ "ui/index.tsx": SAVE }, { save: { access: "member" }, close: { access: "member" } });
  for (const as of [undefined, "admin", "member"] as const) {
    const scope = { preview: true, ...(as ? { as } : {}) };
    assert.deepEqual(await call("save", { text: "Hi" }, scope), { ok: true, result: null });
    assert.deepEqual(await refused("close", {}, scope), missing);
  }
  assert.deepEqual(state.runs, ["save", "save", "save"]);
});

test("a method offered only on a page the caller can't see is still the access check's: bot-level offering decides no rights", async () => {
  const admin = 'import { Page, Form, Field, bot } from "@camel/ui"; export default <Page title="Admin" access="guildAdmin">'
    + '<Form action={bot.method("ban")}><Field name="reason" label="Reason" type="text" /></Form>'
    + '<Form action={bot.method("note")}><Field name="when" label="When" type="date" /></Form></Page>';
  const { state, pages, call, refused } = serving({ "ui/index.tsx": SAVE, "ui/admin.tsx": admin },
    { save: { access: "member" }, ban: { access: "guildAdmin" }, note: { access: "member" } });
  assert.deepEqual(pages.find(page => page.id === "admin")?.methods, ["ban", "note"]);
  // A member never sees the admin page, and `ban` is a manager's: the access check refuses it, as before.
  state.rights = "member";
  assert.deepEqual(await refused("ban", { reason: "spam" }), missing);
  assert.deepEqual(await refused("ban", { reason: "spam" }, { preview: true, as: "member" }), missing);
  // A member-access method that only the admin page offers is offered at bot level, so this check passes it; a Field
  // the member's own pages don't offer still takes nothing from them (offeredFields).
  await assert.rejects(call("note", { when: "2026-11-18" }), (error: any) => error.status === 400 && error.code === "field_invalid" && error.field === "when");
  assert.deepEqual(await call("note"), { ok: true, result: null });
  state.rights = "manager";
  assert.deepEqual(await call("ban", { reason: "spam" }), { ok: true, result: null });
  assert.deepEqual(state.runs, ["note", "ban"]);
});

test("the generated Settings page opens, offers no method, and leaves every method missing", async () => {
  // No ui/ files: the bot gets the generated Settings page, which saves through the settings routes, never a method.
  const { state, pages, routes, refused } = serving({}, { save: { access: "member" } });
  assert.equal(pages.length, 1);
  assert.ok(isGeneratedPage(pages[0]!));
  assert.deepEqual(pages[0]!.methods, []);
  state.rights = "manager";
  const listed = await routes.list(session, "bot", { guild: G, preview: false });
  assert.deepEqual(listed.map(({ id, title, ...rest }) => [id, title, "generated" in rest]), [["index", "Settings", true]]);
  const opened = await routes.tree(session, "bot", "index", { guild: G, preview: false }, 4);
  assert.match(JSON.stringify(opened.tree.root), /"t":"Settings"/);
  assert.deepEqual(await refused("save", { text: "Hi" }), missing);
  assert.deepEqual(await refused("save", { text: "Hi" }, { preview: true }), missing);
  assert.deepEqual(state.runs, []);
});
