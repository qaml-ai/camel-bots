import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pageCachedNames, pageOfferedArgs } from "../src/api/page-fields.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import { compilePages } from "../src/api/pages.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";
import type { BotManifest } from "../src/types.ts";

/**
 * A page call carries only the argument names an offering of its handler sends, in any page of the version
 * (pageOfferedArgs, checked in prepareInvocation): one carrying any other is refused as a missing method, before
 * anything runs. Only names are checked: a value is the call's, and a picker's still gets its Field check. So a page
 * that still names a method but has lost the Field checking one of its args (an owner's edit, an update that kept an
 * old page) never lets that arg through unchecked.
 */
const G = "100000000000000001", U = "300000000000000001", C = "200000000000000001", OTHER = "200000000000000099";
const session = { id: "args-session", user: { id: U, name: "Owner", avatarUrl: null } };
const missing = { status: 403, code: "page_forbidden", message: "You no longer have access" };
const refusal = (error: any) => ({ status: error.status, code: error.code, message: error.message });
const ui = (body: string, access = "member") => `import { Page, Section, Text, Table, List, Form, Field, FieldList, Submit, Switch, Button, Message, Window, bot } from "@camel/ui";
export default <Page title="Main" access="${access}">${body}</Page>;`;
type Access = "owner" | "guildAdmin" | "member";
const OBJECT = { type: "object" } as const;
/** A handler's input listing these names, each any JSON (what a page's literals must fit, compilePages). */
const taking = (...names: string[]) => ({ type: "object", properties: Object.fromEntries(names.map(name => [name, {}])) });

/** `inputs`: a handler's input, by name (an object of anything otherwise): the runs are stubs, so nothing checks it. */
function serving(files: Record<string, string> | PageTree[], methods: Record<string, Access>, data: Record<string, Access> = {}, inputs: Record<string, object> = {}, manifest?: BotManifest) {
  const specs = (items: Record<string, Access>) => Object.fromEntries(Object.entries(items).map(([name, access]) => [name, { access, input: inputs[name] ?? OBJECT }]));
  manifest ??= { ui: { data: specs(data), methods: specs(methods) } } as unknown as BotManifest;
  let pages: PageTree[];
  if (Array.isArray(files)) pages = files;
  else {
    const compiled = compilePages(files, manifest);
    assert.deepEqual(compiled.problems, []);
    pages = compiled.pages;
  }
  const state = { rights: "owner" as "owner" | "manager" | "member", runs: [] as Array<[string, string, unknown]> };
  const bots = {
    setPageAuthorizer() {}, worked: async () => ({}),
    pageBuild: async (_user: string, _bot: string, preview: boolean) => ({ version: 1, ...(preview ? { generation: 1, savedHash: null } : {}),
      manifest, pages, config: {}, guild: { id: G, name: "Server" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: { op: string; name: string; args: unknown }) => {
      state.runs.push([event.op, event.name, event.args]);
      return { ok: true, result: null };
    },
    pickerChannels: async () => [{ id: C, name: "general", kind: "text", category: null, everyoneCanView: true }],
    previewConfigTargets: async () => ({ channels: [{ id: C, name: "general", kind: "text", category: null, everyoneCanView: true }], roles: [], emojis: [] }),
  };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: state.rights, guild: { id: G, name: "Server" }, version: 1 }) };
  const routes = new PageRoutes(bots as any, access as any);
  let n = 0;
  const call = (method: string, args: Record<string, unknown> = {}, scope: object = {}) =>
    routes.call(session, "bot", { guild: G, preview: false, version: 1, id: `args-call-${++n}`, method, args, ...scope });
  const refused = async (method: string, args: Record<string, unknown> = {}, scope: object = {}) => {
    let error: unknown;
    await assert.rejects(call(method, args, scope), thrown => { error = thrown; return true; });
    return refusal(error);
  };
  const read = async (name: string, args: Record<string, unknown> = {}, scope: object = {}) =>
    (await routes.data(session, "bot", { guild: G, preview: false, version: 1, fetches: [{ name, args }], ...scope }))[0]!;
  return { state, pages, routes, call, refused, read };
}
/** Every way a test looks at a page: live as each of its people, and the owner's preview as each of them. */
const VIEWS = [
  ...(["owner", "manager", "member"] as const).map(rights => ({ rights, scope: {} })),
  ...([undefined, "admin", "member"] as const).map(as => ({ rights: "owner" as const, scope: { preview: true, ...(as ? { as } : {}) } })),
];
const ok = { ok: true, result: null };

test("an arg name no offering sends is refused as a missing method and never runs; the names its page sends run", async () => {
  const page = ui('<Form action={bot.method("save")} args={{ id: 1 }}><Field name="text" label="Text" type="text" /></Form>'
    + '<Form action={bot.method("close")}><Field name="reason" label="Reason" type="text" /></Form>');
  const { state, pages, call, refused } = serving({ "ui/index.tsx": page }, { save: "member", close: "member" });
  assert.deepEqual([...pageOfferedArgs(pages, "method", "save")].sort(), ["id", "text"]);
  for (const { rights, scope } of VIEWS) {
    state.rights = rights;
    const label = JSON.stringify({ rights, scope });
    // A name no page sends, alone or beside offered ones; and a name only another method's page sends.
    for (const args of [{ extra: 1 }, { text: "Hi", extra: 1 }, { id: 1, text: "Hi", reason: "spam" }]) assert.deepEqual(await refused("save", args, scope), missing, label);
    // The same status, code and words as a method the manifest doesn't have.
    assert.deepEqual(await refused("nothere", {}, scope), missing, label);
    assert.equal(state.runs.length, 0, label);
    // What the Form sends: its args and its Field, any of them left out.
    for (const args of [{ id: 1, text: "Hi" }, { id: 1 }, {}]) assert.deepEqual(await call("save", args, scope), ok, label);
    assert.deepEqual(state.runs.splice(0), [["method", "save", { id: 1, text: "Hi" }], ["method", "save", { id: 1 }], ["method", "save", {}]], label);
  }
});

test("names are the bot's, as methods are: a member may send a name only a staff part sends, so the handler checks rights", async () => {
  const everyone = ui('<List of={bot.data("rows")}>{(row) => <Section><Text>{row.name}</Text><Button action={bot.method("close")} label="Close" args={{ id: row.id }} /></Section>}</List>');
  const staff = ui('<List of={bot.data("rows")}>{(row) => <Section><Text>{row.name}</Text><Button action={bot.method("close")} label="Force close" args={{ id: row.id, force: true }} /></Section>}</List>', "guildAdmin");
  const { state, call, refused } = serving({ "ui/index.tsx": everyone, "ui/staff.tsx": staff }, { close: "member" }, { rows: "member" });
  for (const scope of [{}, { preview: true, as: "member" }]) {
    // Live as a member, and the owner's preview looked at as its member.
    state.rights = Object.keys(scope).length ? "owner" : "member";
    // The member can't open the staff page, and its `force` still passes: who may do what is call.rights's.
    assert.deepEqual(await call("close", { id: 1, force: true }, scope), ok);
    assert.deepEqual(await refused("close", { id: 1, sneaky: true }, scope), missing);
  }
  assert.deepEqual(state.runs, Array(2).fill(["method", "close", { id: 1, force: true }]));
});

test("a made-up name builds and caches nothing: the index is built only for a declared handler a page names", async () => {
  const page = ui('<Form action={bot.method("save")}><Field name="text" label="Text" type="text" /></Form>');
  const { state, routes, call, refused, read } = serving({ "ui/index.tsx": page }, { save: "member", close: "member" }, { stats: "member" });
  // Made-up names, as methods and reads, with args and without; and declared ones no page names (close, stats).
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(await refused(`made_up_${i}`, { text: "Hi", [`made_${i}`]: 1 }), missing);
    assert.deepEqual(await refused(`made_up_${i}`), missing);
    assert.deepEqual(await read(`made_up_${i}`, { [`made_${i}`]: 1 }), { ok: false, error: missing });
  }
  assert.deepEqual(await refused("close", { text: "Hi" }), missing);
  assert.deepEqual(await read("stats", { text: "Hi" }), { ok: false, error: missing });
  const views = [...(routes as any).views.values()] as Array<{ all: PageTree[] }>;
  assert.equal(views.length, 1);
  assert.deepEqual(pageCachedNames(views[0]!.all), []);
  // A declared handler a page names: its index is built once, and its Fields' declarations with it.
  assert.deepEqual(await call("save", { text: "Hi" }), ok);
  assert.deepEqual(await call("save", { text: "Again" }), ok);
  assert.deepEqual(pageCachedNames(views[0]!.all).sort(), [JSON.stringify(["fields", "save"]), JSON.stringify(["method", "save"])]);
  assert.equal(state.runs.length, 2);
});

test("a page that kept the method but lost the picker Field: the arg it checked is refused, never run unchecked", async () => {
  // ui/setup.tsx checks `channel` for `save`; the index page calls `save` with `enabled` only.
  const index = ui('<Button action={bot.method("save")} label="Turn it off" args={{ enabled: false }} />', "guildAdmin");
  const setup = ui('<Form action={bot.method("save")}><Field name="channel" label="Channel" type="channel" /><Field name="enabled" label="On" type="boolean" /></Form>', "guildAdmin");
  const both = serving({ "ui/index.tsx": index, "ui/setup.tsx": setup }, { save: "guildAdmin" });
  // With the Form there, a picker arg still gets its Field check, live and in a preview, before the method runs.
  for (const scope of [{}, { preview: true }]) {
    await assert.rejects(both.call("save", { channel: "not an id" }, scope), (error: any) => error.status === 400 && error.code === "field_invalid" && error.field === "channel");
    await assert.rejects(both.call("save", { channel: OTHER }, scope), (error: any) => error.status === 400 && error.code === "field_invalid" && error.field === "channel"
      && error.message === "That channel isn't in this server. Pick another.");
    assert.equal(both.state.runs.length, 0);
    assert.deepEqual(await both.call("save", { channel: C, enabled: true }, scope), ok);
    assert.deepEqual(await both.call("save", { enabled: false }, scope), ok);
    assert.deepEqual(both.state.runs.splice(0).map(([, , args]) => args), [{ channel: C, enabled: true }, { enabled: false }]);
  }
  // The owner deletes ui/setup.tsx: `save` is still offered (the Button), but nothing sends `channel` any more.
  const kept = serving({ "ui/index.tsx": index }, { save: "guildAdmin" });
  for (const { rights, scope } of VIEWS.filter(view => view.rights !== "member" && !("as" in view.scope && view.scope.as === "member"))) {
    kept.state.rights = rights;
    assert.deepEqual(await kept.refused("save", { channel: C }, scope), missing);
    assert.deepEqual(await kept.refused("save", { channel: C, enabled: true }, scope), missing);
    assert.deepEqual(await kept.call("save", { enabled: false }, scope), ok);
  }
  assert.deepEqual(kept.state.runs.map(([, , args]) => args), Array(4).fill({ enabled: false }));
});

test("a Button's args offer their names, whatever value the row gives; its window's Fields theirs", async () => {
  const page = ui('<List of={bot.data("cases")}>{(row) => <Section><Text>{row.name}</Text>'
    + '<Button action={bot.method("act")} label="Warn" args={{ case: row.case_id, what: "warn" }} confirm="They are told."><Field name="reason" label="Reason" type="text" /></Button>'
    + '</Section>}</List>');
  const { state, pages, call, refused } = serving({ "ui/index.tsx": page }, { act: "member" }, { cases: "member" });
  assert.deepEqual([...pageOfferedArgs(pages, "method", "act")].sort(), ["case", "reason", "what"]);
  for (const { rights, scope } of VIEWS) {
    state.rights = rights;
    // A value is the call's: another case, another kind, any shape.
    for (const args of [{ case: 7, what: "warn", reason: "spam" }, { case: "any words", what: "ban" }, { case: { nested: [1] }, what: null }, { reason: "only this" }]) {
      assert.deepEqual(await call("act", args, scope), ok);
    }
    assert.deepEqual(await refused("act", { case: 7, what: "warn", member: U }, scope), missing);
  }
  assert.equal(state.runs.length, VIEWS.length * 4);
});

test("kit 5: a Submit sends its Form's args, Fields and FieldLists; a window's Buttons and Form send theirs", async () => {
  const page = ui('<List of={bot.data("panels")} opens="panel">{(row) => <Text>{row.name}</Text>}</List>'
    + '<Window id="panel" title="Panel">{(row) => <Section><Text title>{row.name}</Text>'
    + '<Button action={bot.method("remove")} label="Delete panel" args={{ panel: row.id }} confirm="The panel is deleted." />'
    + '<Form action={bot.method("save")} args={{ panel: row.id }} submit="Save"><Field name="title" label="Title" type="text" />'
    + '<FieldList name="roles" label="Roles"><Field name="label" label="Label" type="text" /></FieldList>'
    + '<Submit action={bot.method("post")} label="Save and post" /></Form></Section>}</Window>', "guildAdmin");
  const { state, pages, call, refused } = serving({ "ui/index.tsx": page }, { save: "guildAdmin", post: "guildAdmin", remove: "guildAdmin" }, { panels: "guildAdmin" });
  for (const method of ["save", "post"]) assert.deepEqual([...pageOfferedArgs(pages, "method", method)].sort(), ["panel", "roles", "title"]);
  assert.deepEqual([...pageOfferedArgs(pages, "method", "remove")], ["panel"]);
  for (const { rights, scope } of VIEWS.filter(view => view.rights !== "member" && !("as" in view.scope && view.scope.as === "member"))) {
    state.rights = rights;
    for (const method of ["save", "post"]) {
      assert.deepEqual(await call(method, { panel: 3, title: "Roles", roles: [{ label: "Red" }] }, scope), ok);
      assert.deepEqual(await refused(method, { panel: 3, roles: [], channel: C }, scope), missing);
      // A row's keys are still the FieldList's own check.
      await assert.rejects(call(method, { panel: 3, roles: [{ colour: "red" }] }, scope), (error: any) => error.status === 400 && error.code === "field_invalid");
    }
    assert.deepEqual(await call("remove", { panel: 3 }, scope), ok);
    assert.deepEqual(await refused("remove", { panel: 3, title: "Roles" }, scope), missing);
  }
  assert.deepEqual(state.runs.map(([, name]) => name), Array(4).fill(["save", "post", "remove"]).flat());
});

test("a Switch sends its name (on, unless it names one) and args; a reorder its ids and reorderArgs", async () => {
  const page = ui('<Switch label="Welcome" value={bot.data("state").welcome} action={bot.method("toggle")} args={{ part: "welcome" }} />'
    + '<Switch label="Logs" value={bot.data("state").logs} action={bot.method("toggle")} name="logs" />'
    + '<List of={bot.data("rows")} reorder={bot.method("move")} reorderArgs={{ panel: 1 }}>{(row) => <Text>{row.name}</Text>}</List>', "guildAdmin");
  const { state, pages, call, refused } = serving({ "ui/index.tsx": page }, { toggle: "guildAdmin", move: "guildAdmin" }, { state: "guildAdmin", rows: "guildAdmin" });
  assert.deepEqual([...pageOfferedArgs(pages, "method", "toggle")].sort(), ["logs", "on", "part"]);
  assert.deepEqual([...pageOfferedArgs(pages, "method", "move")].sort(), ["ids", "panel"]);
  for (const scope of [{}, { preview: true }, { preview: true, as: "admin" }]) {
    assert.deepEqual(await call("toggle", { part: "welcome", on: true }, scope), ok);
    assert.deepEqual(await call("toggle", { logs: false }, scope), ok);
    assert.deepEqual(await refused("toggle", { enabled: true }, scope), missing);
    assert.deepEqual(await call("move", { panel: 1, ids: [2, 1] }, scope), ok);
    assert.deepEqual(await refused("move", { panel: 1, ids: [2, 1], part: "welcome" }, scope), missing);
  }
  assert.equal(state.runs.length, 9);
});

test("data takes the names its fetches, its lists' controls and its Forms' live parts send, live and in a preview", async () => {
  // The compiler writes the list's first state (its filter's first choice, page 1 and limit) into its fetch; `q` is the web's.
  const page = ui('<Table of={bot.data("people").rows} paged limit={10} search="Search by name"'
    + ' filters={[{ name: "who", label: "Show", choices: [{ label: "Strikes", value: "strikes" }, { label: "Anyone", value: "all" }] }]} columns={[{ key: "name", label: "Name" }]} />'
    + '<Form action={bot.method("save")} args={{ id: 1 }}><Field name="text" label="Text" type="text" /><Message live of={bot.data("preview", { kind: "welcome" })} /></Form>'
    + '<Text>{bot.data("count").total}</Text>');
  const { state, pages, read } = serving({ "ui/index.tsx": page }, { save: "member" }, { people: "member", preview: "member", count: "member", unread: "member" },
    { people: taking("who", "q", "page", "limit"), preview: taking("kind", "id", "text") });
  assert.deepEqual([...pageOfferedArgs(pages, "data", "people")].sort(), ["limit", "page", "q", "who"]);
  assert.deepEqual([...pageOfferedArgs(pages, "data", "preview")].sort(), ["id", "kind", "text"]);
  for (const { rights, scope } of VIEWS) {
    state.rights = rights;
    for (const [name, args] of [["people", { who: "all", page: 2, limit: 10, q: "bo" }], ["people", {}], ["preview", { kind: "welcome", id: 1, text: "Hi" }], ["count", {}]] as const) {
      assert.deepEqual(await read(name, args, scope), { ok: true, value: null }, `${name} ${JSON.stringify({ rights, scope })}`);
    }
    // A fetch with a name no part sends is refused as a missing handler, the other fetches answering. So is a read
    // the manifest has but no page fetches, with or without args.
    for (const [name, args] of [["people", { member: U }], ["preview", { channel: C }], ["count", { total: 1 }], ["unread", {}], ["unread", { any: 1 }], ["nothere", {}]] as const) {
      assert.deepEqual(await read(name, args, scope), { ok: false, error: missing }, `${name} ${JSON.stringify({ rights, scope })}`);
    }
  }
  assert.equal(state.runs.length, VIEWS.length * 4);
  assert.ok(state.runs.every(([op]) => op === "data"));
});

test("a live part's Form names go only to its own words' reads, never to its when or a Message's time", async () => {
  const page = ui('<Form action={bot.method("save")}><Field name="channel" label="Channel" type="channel" /><Field name="note" label="Note" type="text" />'
    + '<Message live of={bot.data("preview")} time={bot.data("clock").at} when={bot.data("flags").show} />'
    + '<Text live when={bot.data("shown").on}>{bot.data("answer").words}</Text></Form>', "guildAdmin");
  const reads = { preview: "guildAdmin", clock: "guildAdmin", flags: "guildAdmin", shown: "guildAdmin", answer: "guildAdmin" } as const;
  const { state, pages, read } = serving({ "ui/index.tsx": page }, { save: "guildAdmin" }, reads, { preview: taking("channel", "note"), answer: taking("channel", "note") });
  for (const name of ["preview", "answer"]) assert.deepEqual([...pageOfferedArgs(pages, "data", name)].sort(), ["channel", "note"], name);
  for (const name of ["clock", "flags", "shown"]) assert.deepEqual([...pageOfferedArgs(pages, "data", name)], [], name);
  for (const scope of [{}, { preview: true }]) {
    // The parts' own words: the Form's names, with the channel Field's check (another server's channel is refused).
    for (const name of ["preview", "answer"]) {
      assert.deepEqual(await read(name, { channel: C, note: "Hi" }, scope), { ok: true, value: null }, name);
      const bad = await read(name, { channel: OTHER, note: "Hi" }, scope);
      assert.deepEqual(bad.ok ? bad : [bad.error.status, bad.error.code], [400, "field_invalid"], name);
    }
    // Their conditions and the Message's time: no Form name, so a channel can't reach them unchecked.
    for (const name of ["clock", "flags", "shown"]) {
      assert.deepEqual(await read(name, {}, scope), { ok: true, value: null }, name);
      for (const args of [{ channel: OTHER }, { note: "Hi" }]) assert.deepEqual(await read(name, args, scope), { ok: false, error: missing }, name);
    }
  }
  assert.deepEqual(state.runs.map(([, name]) => name), Array(2).fill(["preview", "answer", "clock", "flags", "shown"]).flat());
});

test("a read runs only as a page fetches it: in a when, a label, a live Message and a Window only; bot-level, as methods", async () => {
  const page = ui('<Section when={bot.data("flags").on}><Text>Shown</Text></Section>'
    + '<Button action={bot.method("act")} label={bot.data("labels").act} />'
    + '<Form action={bot.method("save")}><Field name="text" label="Text" type="text" /><Message live of={bot.data("preview")} /></Form>'
    + '<List of={bot.data("rows")} opens="row">{(row) => <Text>{row.name}</Text>}</List>'
    + '<Window id="row" title="Row">{(row) => <Section><Text title>{row.name}</Text><Section title="More"><Text>{bot.data("detail", { id: row.id }).line}</Text></Section></Section>}</Window>');
  // `staff` is read only on a page for managers: a member can't open it, but the read is offered (who may read is its access).
  const admin = ui('<Text>{bot.data("staff").line}</Text>', "guildAdmin");
  const reads = { flags: "member", labels: "member", preview: "member", rows: "member", detail: "member", staff: "member", gone: "member" } as const;
  const { state, pages, read } = serving({ "ui/index.tsx": page, "ui/admin.tsx": admin }, { act: "member", save: "member" }, reads, { preview: taking("text"), detail: taking("id") });
  assert.deepEqual([...new Set(pages.flatMap(tree => tree.data.map(fetch => fetch.name)))].sort(), ["detail", "flags", "labels", "preview", "rows", "staff"]);
  for (const { rights, scope } of VIEWS) {
    state.rights = rights;
    const label = JSON.stringify({ rights, scope });
    for (const [name, args] of [["flags", {}], ["labels", {}], ["preview", { text: "Hi" }], ["rows", {}], ["detail", { id: 3 }], ["staff", {}]] as const) {
      assert.deepEqual(await read(name, args, scope), { ok: true, value: null }, `${name} ${label}`);
    }
    // `gone` is in the manifest, and no page fetches it: its page was deleted, or never came.
    assert.deepEqual(await read("gone", {}, scope), { ok: false, error: missing }, label);
  }
  assert.equal(state.runs.length, VIEWS.length * 6);
  // The generated Settings page saves through the settings routes and fetches nothing: no read runs.
  const generated = serving({}, { save: "member" }, { stats: "member" });
  assert.deepEqual(generated.pages.flatMap(tree => tree.data), []);
  for (const { rights, scope } of VIEWS) {
    generated.state.rights = rights;
    assert.deepEqual(await generated.read("stats", {}, scope), { ok: false, error: missing });
  }
  assert.equal(generated.state.runs.length, 0);
});

test("a Button arg and a picker Field of one name: every call gets the Field's check, whichever way it's sent", async () => {
  // Hand-made trees, as a stored or edited version can hold them: the compiler refuses this pair (field_arg_clash).
  let hash = 0;
  const tree = (id: string, access: Access, ...c: PageNode[]): PageTree => ({ v: 1, kit: 3, id, title: { lit: id }, access, refresh: "off", data: [],
    methods: ["save"], configKeys: [], sourceHash: `clash-${id}-${++hash}`, root: { t: "Page", c } });
  const button: PageNode = { t: "Button", p: { action: { lit: "save" }, label: { lit: "Use this channel" }, args: { args: { channel: { lit: C } } } } };
  const form: PageNode = { t: "Form", p: { action: { lit: "save" } }, c: [
    { t: "Field", p: { name: { lit: "channel" }, label: { lit: "Channel" }, type: { lit: "channel" } } },
    { t: "Field", p: { name: { lit: "note" }, label: { lit: "Note" }, type: { lit: "text" } } },
  ] };
  const pickedWrong = (error: any) => error.status === 400 && error.code === "field_invalid" && error.field === "channel";
  // One page holding both. The server can't tell which offering sent `channel`, so both get the Field's check.
  const one = serving([tree("index", "guildAdmin", button, form)], { save: "guildAdmin" });
  assert.deepEqual([...pageOfferedArgs([tree("index", "guildAdmin", button, form)], "method", "save")].sort(), ["channel", "note"]);
  for (const { rights, scope } of [{ rights: "manager" as const, scope: {} }, { rights: "owner" as const, scope: { preview: true, as: "admin" } }]) {
    one.state.rights = rights;
    for (const args of [{ channel: OTHER }, { channel: "#general" }, { channel: OTHER, note: "Hi" }]) await assert.rejects(one.call("save", args, scope), pickedWrong, JSON.stringify(args));
    assert.equal(one.state.runs.length, 0);
    assert.deepEqual(await one.call("save", { channel: C }, scope), ok);
    assert.deepEqual(await one.call("save", { channel: C, note: "Hi" }, scope), ok);
    assert.deepEqual(one.state.runs.splice(0).map(([, , args]) => args), [{ channel: C }, { channel: C, note: "Hi" }]);
  }
  // The Button on a member page, the Form on a staff one: a member sending `channel` the Button's way is refused (a
  // server picker is a manager's), and a manager still gets the Field's check.
  const two = serving([tree("index", "member", button), tree("staff", "guildAdmin", form)], { save: "member" });
  for (const scope of [{}, { preview: true, as: "member" }]) {
    two.state.rights = Object.keys(scope).length ? "owner" : "member";
    await assert.rejects(two.call("save", { channel: C }, scope), (error: any) => error.status === 403 && error.code === "page_forbidden");
  }
  two.state.rights = "manager";
  await assert.rejects(two.call("save", { channel: OTHER }), pickedWrong);
  assert.deepEqual(await two.call("save", { channel: C }), ok);
  assert.equal(two.state.runs.length, 1);
  // Without the picker Field anywhere, `channel` is a plain arg, never looked at: the module checks it itself
  // (checkSettingIn; ruling A stays suspended, thread A's ruling 5).
  const plain = serving([tree("index", "guildAdmin", button)], { save: "guildAdmin" });
  plain.state.rights = "manager";
  assert.deepEqual(await plain.call("save", { channel: OTHER }), ok);
  assert.deepEqual(plain.state.runs, [["method", "save", { channel: OTHER }]]);
});

test("moderation's page (version 20): every call its replay recorded, through the page API, as its staff", async () => {
  const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/pages/template/${name}`, import.meta.url), "utf8"));
  const tree: PageTree = fixture("moderation.json");
  const handlers = fixture("moderation-ui.json") as Record<"data" | "methods", Record<string, { input: object }>>;
  const named = (items: Record<string, { input: object }>) => Object.fromEntries(Object.entries(items).map(([name, spec]) => [`moderation_${name}`, { access: "guildAdmin", input: spec.input }]));
  const manifest = { ui: { data: named(handlers.data), methods: named(handlers.methods) } } as unknown as BotManifest;
  const replay = JSON.parse(readFileSync(new URL("../web/src/api/mock/replay/moderation.json", import.meta.url), "utf8")) as {
    done: Array<{ method: string; args: Record<string, unknown> }>; answers: Array<{ name: string; args: Record<string, unknown> }>;
  };
  assert.ok(replay.done.length >= 8 && replay.answers.length >= 100);
  // Only names are checked, so one recorded call for each set of names (the viewer's page budget is 60 at once).
  const once = <T extends { args: Record<string, unknown> }>(calls: T[], key: (call: T) => string) =>
    [...new Map(calls.map(call => [JSON.stringify([key(call), Object.keys(call.args).sort()]), call])).values()];
  const methods = once(replay.done, call => call.method), reads = once(replay.answers, answer => answer.name);
  for (const rights of ["owner", "manager"] as const) {
    const { state, call, read } = serving([tree], {}, {}, {}, manifest);
    state.rights = rights;
    for (const { method, args } of methods) assert.deepEqual(await call(method, args), ok, `${method} ${JSON.stringify(args)}`);
    for (const { name, args } of reads) assert.deepEqual(await read(name, args), { ok: true, value: null }, `${name} ${JSON.stringify(args)}`);
    assert.equal(state.runs.length, methods.length + reads.length);
  }
  // Each method gets only names its handler declares: the page sends nothing its closed input refuses.
  for (const method of tree.methods) {
    const declared = Object.keys((handlers.methods[method.replace("moderation_", "")]!.input as { properties: object }).properties);
    assert.deepEqual([...pageOfferedArgs([tree], "method", method)].filter(name => !declared.includes(name)), [], method);
  }
});
