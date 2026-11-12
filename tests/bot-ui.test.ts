// A bot's page data and methods (docs/design/pages.md §3): the ui export's checks, who may call what, and the trusted
// call the server builds. Pure: no sandbox, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_INPUT, PAGE_ACCESS, PAGE_RIGHTS, accessAllows, jsonValueProblem, pageCallProblem, uiFromDescribed, uiWarnings, type JsonSchema, type PageAccess, type PageRights } from "../src/shared/bot-ui.ts";
import { PageCallError, pageEvent, type PageViewer } from "../src/app/page-calls.ts";

const viewer: PageViewer = { user: { id: "300000000000000001", name: "ana" }, rights: "member", guild: { id: "100000000000000001", name: "Cafe" }, surface: "web", preview: false };

test("access: owner is the default; a member reaches only what is declared member; managers reach guildAdmin", () => {
  const allowed: Record<PageAccess, PageRights[]> = { owner: ["owner"], guildAdmin: ["owner", "manager"], member: ["owner", "manager", "member"] };
  for (const access of PAGE_ACCESS) for (const rights of PAGE_RIGHTS) assert.equal(accessAllows(access, rights), allowed[access].includes(rights), `${access} ${rights}`);
  // Anything that isn't one of the three never passes.
  assert.equal(accessAllows("owner", "admin" as PageRights), false);
  assert.equal(accessAllows("member", "" as PageRights), false);
  assert.equal(accessAllows("public" as PageAccess, "owner"), false);
  const described = uiFromDescribed({ data: { top: {} }, methods: { reset: {}, join: { access: "member" }, close: { access: "guildAdmin" } } });
  assert.ok("ui" in described && described.ui);
  assert.equal(described.ui.data.top!.access, "owner");
  assert.deepEqual(described.ui.data.top!.input, DEFAULT_INPUT);
  assert.equal(described.ui.methods.reset!.access, "owner");
  assert.equal(described.ui.methods.join!.access, "member");
  assert.equal(described.ui.methods.close!.access, "guildAdmin");
  assert.deepEqual(uiWarnings(described.ui), ["ui.methods.join: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)"]);
});

test("the ui export is checked: names, fields, access values, closed object input schemas, sizes", () => {
  const problems = (value: unknown) => { const result = uiFromDescribed(value); return "problems" in result ? result.problems : []; };
  assert.deepEqual(uiFromDescribed(null), { ui: null });
  assert.match(problems("nope")[0]!, /must be an object/);
  assert.match(problems({ invalid: "ui.data.top must be an object with a run function" })[0]!, /run function/);
  assert.match(problems({ pages: {} })[0]!, /ui.pages: the ui export has only data and methods/);
  assert.match(problems({ data: [] })[0]!, /ui.data: an object/);
  assert.match(problems({ data: { "bad-name": {} } })[0]!, /a name is 1-64 letters/);
  assert.match(problems({ data: { "1st": {} } })[0]!, /a name is 1-64 letters/);
  assert.match(problems({ methods: { x: { access: "admin" } } })[0]!, /ui.methods.x.access: "owner", "guildAdmin" or "member"/);
  assert.match(problems({ methods: { x: { access: "public" } } })[0]!, /access/);
  assert.match(problems({ methods: { x: { access: 1 } } })[0]!, /access/);
  assert.match(problems({ methods: { x: { scope: "guild" } } })[0]!, /ui.methods.x.scope: not a field/);
  assert.match(problems({ data: { x: { input: { type: "string" } } } })[0]!, /must be a schema for an object/);
  assert.match(problems({ data: { x: { input: { type: "object", additionalProperties: true } } } })[0]!, /additionalProperties must be false/);
  assert.match(problems({ data: { x: { input: { type: "object", $ref: "http://x" } } } })[0]!, /not supported/);
  assert.match(problems({ data: { x: { output: { type: "date" } } } })[0]!, /ui.data.x.output: .*supported JSON type/);
  assert.match(problems({ data: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`d${i}`, {}])) })[0]!, /at most 32/);
  assert.match(problems({ data: { x: { input: { type: "object", description: "x".repeat(9000) } } } })[0]!, /8 KiB/);
  assert.deepEqual(problems({ data: { x: { access: "member", input: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } }, output: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } } } } }), []);
});

test("args are checked against the input: unknown fields, wrong types and bounds, non-JSON, size", () => {
  const input = { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["limit"], additionalProperties: false } as JsonSchema;
  assert.equal(jsonValueProblem(input, { limit: 5 }), null);
  assert.match(jsonValueProblem(input, {})!, /limit: required/);
  assert.match(jsonValueProblem(input, { limit: 5, rights: "owner" })!, /rights: no such field/);
  assert.match(jsonValueProblem(input, { limit: 0 })!, /at least 1/);
  assert.match(jsonValueProblem(input, { limit: 1.5 })!, /integer/);
  assert.match(jsonValueProblem(DEFAULT_INPUT, { call: { rights: "owner" } })!, /call: no such field/);
  assert.match(jsonValueProblem(DEFAULT_INPUT, new Date())!, /plain JSON/);
  assert.match(jsonValueProblem({ type: "object", properties: { s: { type: "string" } } }, { s: "x".repeat(140_000) })!, /128 KiB/);
});

test("the call is built from the server's viewer alone: nothing else in the request becomes part of it", () => {
  const forged = {
    bot: "b1", op: "method" as const, name: "reset", callId: "call-0001",
    args: { call: { rights: "owner" }, rights: "owner", user: { id: "1" } },
    // Fields a browser might add: none of them reach the event's call.
    call: { rights: "owner" }, rights: "owner", guild: "999",
  };
  const event = pageEvent(forged, viewer, 5);
  assert.deepEqual(event.call, { id: "call-0001", user: viewer.user, rights: "member", guild: viewer.guild, channel: null, surface: "web", instance: null, preview: false });
  assert.equal(event.guild, viewer.guild.id);
  assert.deepEqual(event.user, viewer.user);
  // The args stay args: the handler's input schema refuses them (above), and they never touch `call`.
  assert.deepEqual(event.args, forged.args);
  assert.equal(pageCallProblem(event.call, event), null);
  // A malformed request is refused before any event exists.
  assert.throws(() => pageEvent({ ...forged, callId: "x" }, viewer), PageCallError);
  assert.throws(() => pageEvent({ ...forged, name: "__proto__" }, viewer), PageCallError);
  assert.throws(() => pageEvent({ ...forged, op: "admin" as "data" }, viewer), PageCallError);
  assert.throws(() => pageEvent(forged, { ...viewer, rights: "admin" as PageRights }), PageCallError);
  assert.throws(() => pageEvent(forged, { ...viewer, surface: "activity" }), /instance/);
  const activity = pageEvent(forged, { ...viewer, surface: "activity", instance: "i-1234-gc-5", channel: "200000000000000001" });
  assert.equal(activity.channel, "200000000000000001");
  assert.equal(activity.call.instance, "i-1234-gc-5");
});

test("a call that the server could not have built for its event is refused", () => {
  const event = pageEvent({ bot: "b1", op: "data", name: "top", args: {}, callId: "call-0002" }, viewer);
  const problem = (change: Record<string, unknown>, at: { guild: unknown; channel: unknown } = event) => pageCallProblem({ ...event.call, ...change }, at);
  assert.equal(problem({}), null);
  assert.match(problem({ rights: "admin" })!, /rights/);
  assert.match(problem({ rights: undefined })!, /rights/);
  assert.match(problem({ extra: true })!, /wrong fields/);
  assert.match(problem({ guild: { id: "100000000000000002", name: "Other" } })!, /another server/);
  assert.match(problem({ channel: "200000000000000009" })!, /another channel/);
  assert.match(problem({ user: { id: "1", name: "x", isOwner: true } })!, /user/);
  assert.match(problem({ preview: "yes" })!, /preview/);
  assert.match(problem({ id: "short" })!, /call id/);
  assert.match(pageCallProblem(null, event)!, /missing/);
});
