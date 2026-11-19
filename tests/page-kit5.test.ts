import assert from "node:assert/strict";
import { test } from "node:test";
import { PageRoutes } from "../src/api/page-routes.ts";
import { pageLiveMethods } from "../src/api/page-fields.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";

const G = "100000000000000001", C = "200000000000000001", U = "300000000000000001", R = "800000000000000001";
const field = (name: string, type: string, extra: object = {}): PageNode => ({ t: "Field", p: { name: { lit: name }, type: { lit: type }, ...extra } });
const submit: PageNode = { t: "Submit", p: { action: { lit: "post" }, label: { lit: "Post" } } };
const list = (...c: PageNode[]): PageNode => ({ t: "FieldList", p: { name: { lit: "questions" }, max: { lit: 3 } }, c });
let revision = 0;
function serving(children: PageNode[]) {
  const pages: PageTree[] = [{ v: 1, kit: 5, id: "index", title: { lit: "Test" }, access: "member", refresh: "off", data: [{ name: "preview", args: {} }], methods: ["save", "post"], configKeys: [], sourceHash: `kit5-${++revision}`,
    root: { t: "Page", c: [{ t: "Form", p: { action: { lit: "save" } }, c: [...children, submit] }] } }];
  const state = { events: [] as Array<{ op: string; name: string; args: unknown }>, lookups: [] as string[], rights: "manager" as "manager" | "member", postAccess: "guildAdmin" as "guildAdmin" | "owner" | "member" };
  const bots = {
    setPageAuthorizer() {}, worked: async () => {},
    pageBuild: async () => ({ version: 1, manifest: { ui: { methods: { save: { access: "member" }, post: { access: state.postAccess } }, data: { preview: { access: "member" } } } }, pages, config: {}, guild: { id: G, name: "Server" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: { op: string; name: string; args: unknown }) => { state.events.push(event); return { ok: true, result: event.args }; },
    pickerChannels: async () => { state.lookups.push("channels"); return [{ id: C, name: "general", kind: "text", category: null, everyoneCanView: true }]; },
    pickerRoles: async () => { state.lookups.push("roles"); return [{ id: R, name: "Helpers", color: 1 }]; },
  };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: state.rights, guild: { id: G, name: "Server" }, version: 1 }) };
  const routes = new PageRoutes(bots as any, access as any);
  const session = { id: "kit5-session", user: { id: U, name: "Owner", avatarUrl: null } };
  let callId = 0;
  const call = (method: string, args: Record<string, unknown>) => routes.call(session, "bot", { guild: G, preview: false, version: 1, id: `kit5-${revision}-${++callId}`, method, args });
  const read = (args: Record<string, unknown>) => routes.data(session, "bot", { guild: G, preview: false, version: 1, fetches: [{ name: "preview", args }] });
  return { pages, state, call, read };
}
const invalid = (field?: string) => (error: any) => error.status === 400 && error.code === "field_invalid" && error.field === field;

test("the Form and Submit methods check pickers, colours and FieldList cells before running", async () => {
  const { call, state } = serving([field("channel", "channel"), field("color", "color"), list(field("role", "role"), field("color", "color"))]);
  for (const method of ["save", "post"]) {
    const count = state.events.length;
    await assert.rejects(call(method, { channel: R, questions: [] }), invalid("channel"));
    await assert.rejects(call(method, { color: "#bad", questions: [] }), invalid("color"));
    await assert.rejects(call(method, { questions: [{ role: C }] }), invalid("questions.0.role"));
    await assert.rejects(call(method, { questions: [{ color: "#bad" }] }), invalid("questions.0.color"));
    await assert.rejects(call(method, {}), invalid());
    assert.equal(state.events.length, count);
    state.lookups.length = 0;
    const args = { channel: C, color: "#aabb00", questions: [{ role: R, color: "#123abc" }, { role: R }] };
    assert.deepEqual((await call(method, args)).result, { ...args, color: 0xaabb00, questions: [{ role: R, color: 0x123abc }, { role: R }] });
    assert.equal(state.events.at(-1)!.name, method);
    assert.deepEqual(state.lookups, ["channels", "roles"]);
  }
});

test("a Submit drops hidden fields and row cells before picker checks", async () => {
  const channel = field("channel", "channel", { showIf: { lit: { key: "on", equals: true } } });
  const { call, state } = serving([field("on", "boolean"), channel, list(field("on", "boolean"), channel)]);
  state.rights = "member"; state.postAccess = "member";
  const args = { on: false, channel: R, questions: [{ on: false, channel: R }] };
  assert.deepEqual((await call("post", args)).result, { on: false, questions: [{ on: false }] });
  assert.equal(args.channel, R);
  assert.deepEqual(state.lookups, []);
  await assert.rejects(call("post", { on: true, channel: C, questions: [] }), (error: any) => error.status === 403 && error.code === "page_forbidden");
});

const liveParts: PageNode[] = [
  { t: "Message", p: { live: { lit: true }, of: { data: 0, path: [] } } },
  { t: "Modal", p: { live: { lit: true }, of: { data: 0, path: [] } } },
  { t: "Text", p: { live: { lit: true } }, c: [{ data: 0, path: ["answer"] }] },
  { t: "Tag", p: { live: { lit: true }, text: { lit: "Answer" }, tone: { data: 0, path: ["tone"] } } },
];
for (const live of liveParts) test(`live ${live.t} includes only its Form's own action`, async () => {
  const { pages, read, state } = serving([field("color", "color"), list(field("role", "role")), live]);
  // Only the Submit action has this extra field elsewhere. A live call checks its Form's own action.
  pages[0]!.root.c!.push({ t: "Form", p: { action: { lit: "post" } }, c: [field("channel", "channel"), list(field("role", "role"))] });
  // The fetch sends `channel` itself (a setting), so the name is offered: what's checked here is which Field checks it.
  pages[0]!.data[0]!.args = { channel: { config: "channel" } };
  assert.deepEqual(pageLiveMethods(pages, "preview"), ["save"]);
  const bad = await read({ channel: R, color: "#bad", questions: [] });
  assert.ok(!bad[0]!.ok);
  if (!bad[0]!.ok) assert.equal(bad[0]!.error.code, "field_invalid");
  assert.equal(state.events.length, 0);
  const good = await read({ channel: R, color: "#abcdef", questions: [{ role: R }] });
  assert.ok(good[0]!.ok);
  assert.deepEqual(state.events[0]!.args, { channel: R, color: 0xabcdef, questions: [{ role: R }] });
  assert.deepEqual(state.lookups, ["roles"]);
});

test("a pruned Submit cannot be called, and a pruned Form removes its Submit's fields", async () => {
  const { pages, call, state } = serving([field("color", "color")]);
  state.postAccess = "owner";
  await assert.rejects(call("post", { color: 1 }), (error: any) => error.status === 403);
  state.postAccess = "guildAdmin";
  pages[0]!.access = "owner";
  await assert.rejects(call("post", { color: 1 }), (error: any) => error.status === 400 && error.code === "field_invalid");
  assert.equal(state.events.length, 0);
});

test("25 FieldList rows are checked for methods and live previews, with 26 refused before running", async () => {
  const items = list(field("color", "color"));
  items.p!.max = { lit: 25 };
  const {call, read, state} = serving([items, {t:"Modal",p:{of:{data:0,path:[]},live:{lit:true}}}]);
  const questions = Array.from({length:25}, () => ({color:"#abcdef"}));
  const expected = questions.map(() => ({color:0xabcdef}));
  for (const method of ["save", "post"]) assert.deepEqual((await call(method, {questions})).result, {questions:expected});
  const live = await read({questions});
  assert.ok(live[0]!.ok);
  assert.deepEqual(state.events.at(-1)!.args, {questions:expected});
  const count = state.events.length;
  for (const method of ["save", "post"]) {
    await assert.rejects(call(method, {questions:[...questions, questions[0]]}), invalid("questions"));
    await assert.rejects(call(method, {questions:questions.map((item,i) => i === 24 ? {color:"bad"} : item)}), invalid("questions.24.color"));
  }
  const bad = await read({questions:[...questions, questions[0]]});
  assert.ok(!bad[0]!.ok);
  assert.equal(state.events.length, count);
});
