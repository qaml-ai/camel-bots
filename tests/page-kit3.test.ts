import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi } from "../src/api/api.ts";
import { Bots, CONFIG_LABELS_MS, MEMBER_SEARCH_MS, PICKER_READ_MS, PICKER_REREAD_MS, PICKER_WAIT_MS, PREVIEW_PEOPLE, previewPagePeople } from "../src/api/bots.ts";
import { ApiError } from "../src/api/http.ts";
import { PAGE_MENTION_LOOKUPS, PageRoutes } from "../src/api/page-routes.ts";
import { Dispatcher } from "../src/app/dispatcher.ts";
import { pageEvent } from "../src/app/page-calls.ts";
import { Permissions } from "../src/discord/api.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { HostError, PageBusyError, SendLimiter } from "../src/discord/host.ts";
import { DiscordApiError, DiscordRest, DiscordTimeoutError } from "../src/discord/rest.ts";
import { FakeRest } from "./discord/fakes.ts";
import { forgetRefusedLookups } from "../src/discord/channel-lookups.ts";
import { BOT_INVALID_MAX, NODE_INVALID_MAX, noteDiscordResponse, resetDiscordGuard } from "../src/discord/invalid-requests.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";

const G = "100000000000000001", C = "200000000000000001", PRIVATE = "200000000000000002", UNKNOWN = "200000000000000003";
const U = "300000000000000001", M = "300000000000000002", R = "800000000000000001";
const field = (name: string, type: string, extra: object = {}): PageNode => ({ t: "Field", p: { name: { lit: name }, type: { lit: type }, ...extra } });
const message = (of: object): PageNode => ({ t: "Message", p: { of } } as unknown as PageNode);
let sourceHash = 0;
const tree = (root: PageNode): PageTree => ({ v: 1, kit: 3, id: "index", title: { lit: "Test" }, access: "member", refresh: "off", data: [{ name: "messages", args: {} }], methods: ["save"], configKeys: [], sourceHash: `test-${++sourceHash}`, root });
const form = (...fields: PageNode[]): PageNode => ({ t: "Form", p: { action: { lit: "save" } }, c: fields });

function serving() {
  const state = { rights: "owner" as "owner" | "manager" | "member", pages: [] as PageTree[], result: null as unknown, events: [] as any[], lookups: [] as string[], listCalls: [] as string[], failure: "", conflict: "", searches: [] as string[],
    checked: [] as Array<[string, readonly string[]]>, requestsPerList: 0 };
  const channels = [{ id: C, name: "general", kind: "text" as const, category: null, everyoneCanView: true },
    { id: PRIVATE, name: "staff", kind: "voice" as const, category: null, everyoneCanView: false },
    { id: UNKNOWN, name: "unknown", kind: "text" as const, category: null }];
  const roles = [{ id: R, name: "Helpers", color: 0x123456 }];
  const session = { id: "test-session", user: { id: U, name: "Owner", avatarUrl: null } };
  const listed = <T>(kind: "channels" | "roles", ids: readonly string[], spend: () => void, value: T): T => {
    state.listCalls.push(kind); state.checked.push([kind, ids]);
    for (let i = 0; i < state.requestsPerList; i++) spend();
    if (state.failure === kind) throw new ApiError(503, "discord_unavailable", "Couldn't reach Discord.");
    if (state.failure === `${kind} rate`) throw new ApiError(429, "rate_limited", "Discord is rate limiting this; try again in 0 s");
    if (state.conflict) throw new ApiError(409, state.conflict, "camel bots is not in that server anymore: install it again");
    return value;
  };
  const manifest = { ui: { data: { messages: { access: "member", input: { type: "object" } } }, methods: { save: { access: "member", input: { type: "object" } } } } };
  const bots = {
    setPageAuthorizer() {}, worked: async () => {},
    pageBuild: async () => ({ version: 1, generation: 0, savedHash: null, manifest, pages: state.pages, config: {}, guild: { id: G, name: "Test" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: any) => { state.events.push(event); return { ok: true, result: event.op === "method" ? event.args : state.result }; },
    pageMember: async (_event: unknown, _manifest: unknown, id: string): Promise<string | null> => {
      state.lookups.push(id);
      if (state.failure === "member") throw new Error("Discord failed");
      // The host's refusal past the bot's share for pages, or the viewer's slice of it, with its wait (6.4 s).
      if (state.failure === "member busy") throw new PageBusyError(6400);
      return id === M ? "Alex" : null;
    },
    configChannels: async () => { state.listCalls.push("channels"); return channels; },
    configRoles: async () => { state.listCalls.push("roles"); return roles; },
    // A picker check's lists: the ids it looks up, and `requestsPerList` Discord requests charged to the viewer.
    pickerChannels: async (_guild: string, _bot: string, ids: readonly string[], spend: () => void) => listed("channels", ids, spend, channels),
    pageRoles: async (_guild: string, _bot: string, spend: () => void) => listed("roles", [], spend, roles),
    pickerRoles: async (_guild: string, _bot: string, ids: readonly string[], spend: () => void) => listed("roles", ids, spend, roles),
    previewConfigTargets: async () => ({ channels: [{ id: "100000000000000002", name: "general", kind: "text" as const, category: null, everyoneCanView: true },
      { id: "100000000000000003", name: "staff", kind: "text" as const, category: null, everyoneCanView: false }], roles: [{ id: "100000000000000010", name: "Moderator", color: 0 }], members: previewPagePeople(session.user) }),
  };
  // The release the rights were checked against: the same one the build is (a release changed mid-request answers 409).
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: state.rights, guild: { id: G, name: "Test" }, version: 1 }),
    members: async (_session: unknown, _guild: string, bot: string) => { state.searches.push(bot); return { members: [] }; } };
  const api = createApi({ publicUrl: "https://example.test", bots, auth: { session: async () => session }, guildAccess: access } as any);
  const request = async (path: string, input?: object) => {
    const res = (await api(new Request(`https://example.test/api/bots/pages/pages${path}`, input ? { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "fetch" }, body: JSON.stringify(input) } : {})))!;
    return { status: res.status, body: await res.json() as any };
  };
  let sequence = 0;
  const call = (args: object, scope: object = {}) => request("/call", { guild: G, preview: false, version: 1, id: `kit3-call-${++sequence}`, method: "save", args, ...scope });
  const read = (scope: object = {}) => request("/data", { guild: G, preview: false, version: 1, fetches: [{ name: "messages", args: {} }], ...scope });
  const search = async (bot = "pages", q = "Al") => {
    const res = (await api(new Request(`https://example.test/api/servers/${G}/bots/${bot}/members?q=${q}`)))!;
    return { status: res.status, body: await res.json() as any, retryAfter: res.headers.get("retry-after") };
  };
  return { state, bots, access, session, call, read, request, search };
}

test("a member field whose check is past the bot's share for pages, or the viewer's slice of it, is the busy answer, not \"Couldn't check that\"", async () => {
  const { state, call } = serving();
  state.pages = [{ ...tree({ t: "Page", c: [form(field("person", "member"))] }), access: "guildAdmin" }];
  state.rights = "manager";
  state.failure = "member busy";
  const answer = await call({ person: U });
  assert.deepEqual([answer.status, answer.body.error.code, answer.body.error.message], [429, "page_calls_queued", "The bot is busy. Try again in a moment."]);
  // When to ask again: when the share or slice has room, as for a call past it.
  assert.deepEqual([answer.body.error.retryAfter, answer.body.error.retryAfterMs], [7, 6400]);
  assert.equal(state.events.length, 0, "the method never ran");
  // Discord failing otherwise is still a failure to check.
  state.failure = "member";
  assert.deepEqual([(await call({ person: U })).status, (await call({ person: U })).body.error.code], [503, "page_unavailable"]);
});

test("HTTP calls check picker fields in the full build before running the method", async () => {
  const { state, call } = serving();
  // An admins' page with every picker (in a Form, and a Button in a Window's rows), and the members' own page.
  state.pages = [{ ...tree({ t: "Page", c: [
    { t: "Form", p: { action: { lit: "save" } }, c: [field("channel", "channel", { channelTypes: { lit: ["text"] } }), field("date", "date"), field("time", "datetime"), field("old", "number")] },
    { t: "Window", row: { t: "List", row: { t: "Button", p: { action: { lit: "save" } }, c: [field("role", "role"), field("person", "member"),
      field("many", "member", { multiple: { lit: true }, max: { lit: 2 } }), field("select", "select", { multiple: { lit: true }, choices: { lit: [{ label: "A", value: "a" }] } })] } } },
  ] }), access: "guildAdmin" }, { ...tree({ t: "Page", c: [form(field("date", "date"), field("time", "datetime"),
    field("select", "select", { multiple: { lit: true }, choices: { lit: [{ label: "A", value: "a" }] } }))] }), id: "members" }];
  state.rights = "member";
  for (const args of [{ channel: C }, { role: R }, { person: M }, { many: [] }]) {
    const answer = await call(args); assert.deepEqual([answer.status, answer.body.error.code], [403, "page_forbidden"]);
  }
  assert.equal(state.events.length, 0);
  assert.deepEqual(state.listCalls, []);
  assert.equal((await call({ date: "2024-02-29", time: "2026-11-12T15:00:00.000Z", select: ["a"], old: "unchanged" })).status, 200);
  state.rights = "manager";
  const bad = [
    { channel: "900000000000000001" }, { channel: PRIVATE }, { channel: [C] }, { role: C }, { person: R }, { person: "name" },
    { date: "2026-02-29" }, { time: "2026-11-12T15:00:00" }, { many: M }, { many: [M, M] }, { many: [M, U, R] },
    { many: [M, R] }, { select: ["absent"] }, { select: [1] }, { select: ["a", "a"] },
  ];
  for (const args of bad) {
    const before: number = state.events.length, answer = await call(args);
    assert.deepEqual([answer.status, answer.body.error.code], [400, "field_invalid"], JSON.stringify(args));
    assert.deepEqual(answer.body.error.field, Object.keys(args)[0], "the error names the refused field");
    assert.equal(state.events.length, before, "a refused pick never reaches the method");
  }
  const args = { channel: C, role: R, person: M, many: [M], date: "2026-11-12", time: "2026-11-12T15:00:00Z", select: ["a"], old: "unchanged" };
  const answer = await call(args);
  assert.deepEqual(answer, { status: 200, body: { ok: true, result: args } });
  assert.equal((await call({})).status, 200, "an absent field remains the handler's to decide");
  const asked = state.lookups.length;
  assert.equal((await call({ person: M })).status, 200);
  assert.equal(state.lookups.length, asked, "someone found a moment ago is not asked again");
  // Discord failing, rate limiting or too slow fails the call (503 with when to try again), never passes it.
  for (const [failure, args] of [["channels", { channel: C }], ["roles", { role: R }], ["channels rate", { channel: C }], ["roles rate", { role: R }], ["member", { person: U }]] as const) {
    state.failure = failure;
    const before: number = state.events.length, answer = await call(args);
    assert.deepEqual([answer.status, answer.body.error.code, answer.body.error.message], [503, "page_unavailable", "Couldn't check that. Try again shortly."], failure);
    if (failure !== "member") assert.equal(answer.body.error.retryAfter, 5);
    assert.equal(state.events.length, before);
  }
  state.failure = "";
  const preview = { guild: null, preview: true };
  const previewArgs = { channel: "100000000000000002", role: "100000000000000010", person: PREVIEW_PEOPLE.alex.id, many: [U, PREVIEW_PEOPLE.sam.id] };
  const lists = state.listCalls.length, lookups = state.lookups.length;
  assert.equal((await call(previewArgs, preview)).status, 200);
  assert.equal(state.listCalls.length, lists); assert.equal(state.lookups.length, lookups);
  for (const args of [{ channel: C }, { role: R }, { person: M }]) assert.equal((await call(args, preview)).body.error.code, "field_invalid");
  assert.equal((await call(previewArgs, { ...preview, as: "member" })).status, 403);
});

test("data answers add only Message mentions, resolve roles and hide private or unknown channels from members", async () => {
  const { state, read, request } = serving();
  state.pages = [tree({ t: "Page", c: [{ t: "List", p: { of: { data: 0, path: ["rows"] } }, row: message({ row: ["message"] }) }] })];
  state.result = { title: "Welcome", rows: [{ message: { content: `<@${M}> <@!${M}> <@${R}> <@&${R}> <#${C}> <#${PRIVATE}> <#${UNKNOWN}>`, ignored: "<@300000000000000099>" } }], ignored: "<@300000000000000098>" };
  state.rights = "member";
  const result = (await read()).body[0];
  assert.deepEqual(result.mentions, { users: { [M]: "Alex" }, roles: { [R]: { name: "Helpers", color: 0x123456 } }, channels: { [C]: "general", [PRIVATE]: null, [UNKNOWN]: null } });
  assert.deepEqual(state.lookups, [M, R]);
  assert.deepEqual(result.value, state.result);
  state.rights = "manager";
  assert.deepEqual((await read()).body[0].mentions.channels, { [C]: "general", [PRIVATE]: "staff", [UNKNOWN]: "unknown" });
  state.rights = "owner";
  assert.deepEqual((await read()).body[0].mentions.channels, { [C]: "general", [PRIVATE]: "staff", [UNKNOWN]: "unknown" });
  // Each change below is a new page source (a new sourceHash), as a new draft or release is: the server keeps what one
  // version's pages show, so a tree changed in place under the same version and source would not be seen.
  const text = tree({ t: "Page", c: [{ t: "Text", c: [{ data: 0, path: ["rows"] }] }] });
  state.pages = [text];
  const before = [...state.listCalls], lookups = [...state.lookups];
  assert.ok(!("mentions" in (await read()).body[0]));
  assert.deepEqual(state.listCalls, before); assert.deepEqual(state.lookups, lookups);
  // Dynamic titles still receive the value, not the new envelope around it.
  state.pages = [{ ...text, title: { data: 0, path: ["title"] }, sourceHash: `${text.sourceHash}-title` }];
  assert.equal((await request(`?guild=${G}`)).body[0].title, "Welcome");
  state.pages = [{ ...tree({ t: "Page", c: [message({ data: 0, path: [] })] }), title: { data: 0, path: ["title"] } }];
  state.result = { content: `<@${U}> <@${PREVIEW_PEOPLE.sam.id}> <#100000000000000002> <@&100000000000000010>` };
  assert.deepEqual((await read({ guild: null, preview: true })).body[0].mentions, {
    users: { [U]: "Owner", [PREVIEW_PEOPLE.sam.id]: "Sam" }, roles: { "100000000000000010": { name: "Moderator", color: 0 } }, channels: { "100000000000000002": "general" },
  });
});

test("Message names share the 100-id budget with user formatting across answers, with 50 ids per kind per answer", async () => {
  const { state, bots, access, session } = serving();
  const ids = Array.from({ length: 140 }, (_, i) => String(BigInt(M) + BigInt(i)));
  bots.pageMember = async (_event, _manifest, id) => { state.lookups.push(id); return `Person ${id}`; };
  state.pages = [tree({ t: "Page", c: [
    { t: "Table", p: { of: { data: 0, path: ["people"] }, columns: { lit: [{ key: "id", label: "Person", format: "user" }] } } },
    message({ data: 0, path: ["message"] }),
  ] })];
  const routes = new PageRoutes(bots as any, access as any);
  const read = (count = 1) => routes.data(session, "bot", { guild: G, preview: false, version: 1,
    fetches: Array.from({ length: count }, () => ({ name: "messages", args: {} })) });
  state.result = { people: ids.slice(0, 80).map(id => ({ id })), message: ids.slice(70).map(id => `<@${id}><@&${id}><#${id}>`).join(" ") };
  // Three charged fetches give the batch enough steps to reach each kind's cap in this long Message.
  const first = (await read(3))[0];
  assert.ok(first.ok);
  assert.equal(Object.keys(first.mentions!.users!).length, 30);
  assert.equal(Object.keys(first.mentions!.channels!).length, 50);
  assert.equal(state.lookups.length, 100);
  state.result = { message: ids.slice(100).map(id => `<@${id}>`).join(" ") };
  const second = (await read())[0];
  assert.ok(second.ok); assert.ok(!second.mentions);
  assert.equal(state.lookups.length, 100);
});

test("member search uses the bot app's REST client, caps answers and maps Discord failures", async () => {
  const requests: string[] = [];
  const members = Array.from({ length: 30 }, (_, i) => ({ nick: i === 0 ? "Nick" : null, avatar: i === 0 ? "guild-avatar" : null,
    user: { id: String(BigInt(U) + BigInt(i)), username: `user${i}`, global_name: i < 2 ? "Global" : null, avatar: i === 1 ? "user-avatar" : null } }));
  let error: unknown;
  // Keep the real app selection and channel listing, so searching cannot accidentally use the shared app.
  const actual = new Bots({ db: {}, rest: { get: async () => { throw new Error("shared app must not be asked"); } }, admin: {
    directory: { bot: async () => ({ app: "own-app" }) }, apps: { client: async () => ({ rest: { get: async (path: string) => {
      requests.push(path);
      if (error) throw error; return members;
    } } }) },
  } } as any);
  const listed = await actual.configMembers(G, "bot", "Al & S");
  assert.equal(listed.length, 25);
  assert.deepEqual(listed.slice(0, 3), [
    { id: U, name: "Nick", username: "user0", avatar: `https://cdn.discordapp.com/guilds/${G}/users/${U}/avatars/guild-avatar.png?size=256` },
    { id: String(BigInt(U) + 1n), name: "Global", username: "user1", avatar: `https://cdn.discordapp.com/avatars/${BigInt(U) + 1n}/user-avatar.png?size=256` },
    { id: String(BigInt(U) + 2n), name: "user2", username: "user2", avatar: null },
  ]);
  assert.equal(requests.length, 1, "one Discord call: the search, and no channel listing before it");
  const searched = new URL(requests[0], "https://discord.test");
  assert.equal(searched.pathname, `/guilds/${G}/members/search`);
  assert.equal(searched.searchParams.get("query"), "Al & S"); assert.equal(searched.searchParams.get("limit"), "25");
  // A Discord id answers that one member, or nobody when they are not in the server.
  const byId: string[] = [];
  const one = new Bots({ db: {}, admin: { directory: { bot: async () => ({ app: "own-app" }) }, apps: { client: async () => ({ rest: { get: async (path: string) => {
    byId.push(path);
    if (path.endsWith(`/members/${U}`)) return { nick: null, user: { id: U, username: "one", global_name: "One", avatar: null } };
    throw new DiscordApiError("GET", path, 404, { code: 10007, message: "Unknown Member" });
  } } }) } } } as any);
  assert.deepEqual(await one.configMembers(G, "bot", U), [{ id: U, name: "One", username: "one", avatar: null }]);
  assert.deepEqual(await one.configMembers(G, "bot", M), []);
  assert.ok(byId.every(path => !path.includes("/members/search")), "an id is looked up, not searched");
  assert.deepEqual(byId, [`/guilds/${G}/members/${U}`, `/guilds/${G}/members/${M}`]);
  error = new DiscordTimeoutError("search", 1000);
  await assert.rejects(actual.configMembers(G, "bot", "a"), (error: any) => error.status === 503 && error.code === "discord_unavailable");
});

const people = (n: number) => Array.from({ length: n }, (_, i) => String(BigInt(M) + BigInt(i)));

test("a call asks Discord about at most 25 people across its member fields, each once, and trusts the minute's names", async () => {
  const { state, bots, call, read } = serving();
  const ids = people(50), inServer = new Set(ids.slice(0, 40));
  bots.pageMember = async (_event, _manifest, id) => { state.lookups.push(id); return inServer.has(id) ? `Person ${id}` : null; };
  state.pages = [tree({ t: "Page", c: [
    { t: "Table", p: { of: { data: 0, path: ["people"] }, columns: { lit: [{ key: "id", label: "Person", format: "user" }] } } },
    form(field("a", "member", { multiple: { lit: true } }), field("b", "member", { multiple: { lit: true } }), field("c", "member")),
  ] })];
  state.rights = "manager";
  // 26 people: refused on the field that passed 25, before anyone is asked.
  const over = await call({ a: ids.slice(0, 20), b: ids.slice(15, 25), c: ids[25] });
  assert.deepEqual([over.status, over.body.error.code, over.body.error.field, over.body.error.message], [400, "field_invalid", "c", "Pick at most 25 people."]);
  assert.deepEqual(state.lookups, []);
  // 25 across the fields, with repeats between them: each asked once.
  assert.equal((await call({ a: ids.slice(0, 20), b: ids.slice(15, 25), c: ids[0] })).status, 200);
  assert.deepEqual(state.lookups, ids.slice(0, 25));
  assert.equal((await call({ a: ids.slice(0, 25) })).status, 200);
  assert.deepEqual(state.lookups, ids.slice(0, 25), "found a moment ago: not asked again");
  // Someone the page itself showed by name counts as found; someone not found is asked each time.
  state.result = { people: ids.slice(30, 35).map(id => ({ id })) };
  assert.ok((await read()).body[0].ok);
  assert.deepEqual(state.lookups.slice(25), ids.slice(30, 35));
  assert.equal((await call({ c: ids[30] })).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await call({ c: ids[45] })).body.error.code, "field_invalid");
  assert.deepEqual(state.lookups.slice(30), [ids[45], ids[45]]);
  assert.equal(state.events.filter(event => event.op === "method").length, 3, "the refused calls never reached the method");
});

test("each person asked of Discord costs the viewer one of the page budget, charged before any is asked", async () => {
  const { state, bots, call } = serving();
  bots.pageMember = async (_event, _manifest, id) => { state.lookups.push(id); return null; };
  state.pages = [tree({ t: "Page", c: [form(field("many", "member", { multiple: { lit: true } }))] })];
  state.rights = "manager";
  const ids = people(25);
  // 60 at once: a call and its 25 lookups take 26, twice.
  for (let i = 0; i < 2; i++) assert.equal((await call({ many: ids })).body.error.code, "field_invalid");
  assert.equal(state.lookups.length, 50);
  const limited = await call({ many: ids });
  assert.deepEqual([limited.status, limited.body.error.code], [429, "page_rate_limited"]);
  assert.ok(limited.body.error.retryAfterMs > 1000, "it says how long to wait");
  assert.equal(state.lookups.length, 50, "nobody is asked past the budget");
});

test("a picker check told the bot's app left the server says so in words, not with a 409 the page reads as a reload", async () => {
  const { state, call } = serving();
  state.pages = [tree({ t: "Page", c: [form(field("channel", "channel"), field("role", "role"))] })];
  state.rights = "manager";
  state.conflict = "app_not_installed";
  for (const args of [{ channel: C }, { role: R }]) {
    const answer = await call(args);
    assert.deepEqual([answer.status, answer.body.error.code, answer.body.error.message], [400, "field_invalid", "The bot isn't in this server any more."]);
    assert.ok(!("field" in answer.body.error), "said over the buttons: it is about no one field");
  }
  state.conflict = "app_unavailable";
  const other = await call({ channel: C });
  assert.deepEqual([other.status, other.body.error.code], [503, "page_unavailable"]);
  assert.equal(state.events.length, 0);
});

test("member search costs the viewer one of the page budget, per bot, and past it is 429 with retryAfterMs", async () => {
  const { state, search } = serving();
  let passed = 0, limited: Awaited<ReturnType<typeof search>> | undefined;
  for (let i = 0; i < 80 && !limited; i++) {
    const answer = await search();
    if (answer.status === 429) limited = answer;
    else { assert.equal(answer.status, 200); passed++; }
  }
  assert.ok(limited, "the budget runs out");
  assert.ok(passed >= 60 && passed < 70, `60 at once, then 5 a second (passed ${passed})`);
  assert.equal(limited.body.error.code, "page_rate_limited");
  assert.ok(limited.body.error.retryAfterMs > 0); assert.ok(Number(limited.retryAfter) >= 1);
  assert.equal(state.searches.length, passed, "charged before the rights check and Discord");
  assert.equal((await search("other")).status, 200, "another bot's budget is its own");
});

test("the whole server sees a channel only by @everyone's own permissions and @everyone's overwrites", async () => {
  const BOT = "500000000000000009", BOT_ROLE = "400000000000000009", VERIFIED = "400000000000000001";
  const view = String(Permissions.VIEW_CHANNEL), admin = String(Permissions.ADMINISTRATOR);
  const everyone = (allow: string, deny: string) => ({ id: G, type: 0, allow, deny });
  const channel = (id: string, name: string, permission_overwrites?: object[], parent_id?: string, type = 0) => ({ id, name, type, ...(parent_id ? { parent_id } : {}), ...(permission_overwrites ? { permission_overwrites } : {}) });
  const listing = (channels: object[], base: string | null) => {
    const asked: string[] = [];
    const roles = [...(base === null ? [] : [{ id: G, permissions: base }]), { id: VERIFIED, permissions: view }, { id: BOT_ROLE, permissions: admin }];
    const bots = new Bots({ db: {}, admin: { directory: { bot: async () => ({}) } }, rest: { get: async (path: string) => {
      asked.push(path);
      if (path === `/guilds/${G}/channels`) return channels;
      if (path === `/guilds/${G}/roles`) { if (base === "fail") throw new DiscordTimeoutError("roles", 1000); return roles; }
      if (path === "/users/@me") return { id: BOT };
      if (path === `/guilds/${G}/members/${BOT}`) return { roles: [BOT_ROLE] };
      throw new Error(`unexpected ${path}`);
    } } } as any);
    return { asked, seen: async () => Object.fromEntries((await bots.configChannels(G, "bot")).map(entry => [entry.name, entry.everyoneCanView])) };
  };
  const plain = [
    channel("200000000000000011", "general", []), channel("200000000000000012", "staff", [everyone("0", view)]),
    channel("200000000000000013", "closed", [everyone("0", view)], undefined, 4), channel("200000000000000014", "synced", [everyone("0", view)], "200000000000000013"),
    channel("200000000000000015", "opened", [everyone(view, "0")], "200000000000000013"), channel("200000000000000016", "unsynced", [], "200000000000000013"),
    channel("200000000000000017", "unlisted parent", [], "200000000000000099"), channel("200000000000000018", "no overwrites"),
  ];
  const server = listing(plain, view);
  assert.deepEqual(await server.seen(), { general: true, staff: false, closed: false, synced: false, opened: true, unsynced: false, "unlisted parent": undefined, "no overwrites": undefined });
  assert.equal(server.asked.filter(path => path.endsWith("/roles")).length, 1, "the view check's roles are used again");
  // Verification-gated: @everyone has no View Channel and a Verified role grants it, so only a channel opened to @everyone is everyone's.
  const gated = listing([channel("200000000000000011", "general", []), channel("200000000000000019", "rules", [everyone(view, "0")]),
    channel("200000000000000020", "verified chat", [{ id: VERIFIED, type: 0, allow: view, deny: "0" }])], "0");
  assert.deepEqual(await gated.seen(), { general: false, rules: true, "verified chat": false });
  assert.deepEqual(gated.asked, [`/guilds/${G}/channels`, `/guilds/${G}/roles`], "no channel denies View Channel, so the roles are read once, for this");
  assert.deepEqual(await listing(plain, admin).seen().then(seen => [seen.general, seen.staff, seen.synced]), [true, true, true], "@everyone as Administrator sees all");
  // Not told: no channel is everyone's, and the listing still answers.
  for (const base of ["fail", null]) assert.deepEqual(await listing([channel("200000000000000011", "general", [])], base).seen(), { general: undefined });
});

test("a page's member lookups fill at most half of the bot's action window, each viewer a third of that, and its own events keep the rest", async () => {
  const fake = await new FakeRest().start();
  try {
    fake.handler = req => /^\/guilds\/\d+\/members\/\d+$/.test(req.path) ? { body: { user: { id: M, username: "alex", global_name: "Alex" }, nick: null, roles: [] } } : undefined;
    const directory = new MemoryBotDirectory();
    await directory.upsertBot({ id: "bot", name: "bot" });
    await directory.bind("bot", G, [C]);
    // A window of 12: pages' share is 6, a viewer's slice 2.
    const limiter = new SendLimiter({ limit: 12 });
    const dispatcher = new Dispatcher({ db: {}, versions: { releasedMetadata: async () => null },
      discord: { rest: new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 }), applicationId: "500000000000000001", directory, limiter } } as any);
    const viewer = (id: string, n: number) => pageEvent({ bot: "bot", op: "data", name: "messages", args: {}, callId: `kit3-share-${n}` }, { user: { id, name: "Viewer" }, rights: "manager", guild: { id: G, name: "Test" }, surface: "web", preview: false });
    const busy = (error: unknown) => error instanceof HostError && /own Discord actions come first/.test(error.message);
    const viewers = ["300000000000000011", "300000000000000012", "300000000000000013", "300000000000000014"];
    // Each of three viewers: two lookups, then their slice is used up.
    for (const [n, id] of viewers.slice(0, 3).entries()) {
      for (let i = 0; i < 2; i++) assert.equal(await dispatcher.pageMember(viewer(id, n), {} as any, M), "Alex");
      await assert.rejects(dispatcher.pageMember(viewer(id, n), {} as any, M), busy, `viewer ${n + 1}'s third`);
    }
    // The share is used up too: a fourth viewer's first lookup waits for the bot's own events.
    await assert.rejects(dispatcher.pageMember(viewer(viewers[3]!, 3), {} as any, M), busy);
    assert.equal(fake.requests.length, 6, "no refused lookup reached Discord");
    for (let i = 0; i < 6; i++) assert.ok(limiter.tryTake("bot"), "the bot's own actions still have their half");
    assert.equal(limiter.tryTake("bot"), false);
  } finally { await fake.stop(); }
});

test("a call's choices, channel kinds and ranges are only what the caller's own pages offer", async () => {
  const { state, call } = serving();
  const colors = (values: string[]) => field("colors", "select", { multiple: { lit: true }, choices: { lit: values.map(value => ({ label: value, value })) } });
  // The members' page and an admins' page with Forms for the same member method: the admins' offers more.
  state.pages = [
    tree({ t: "Page", c: [form(colors(["red", "blue"]), field("wait", "duration", { max: { lit: 60_000 } }))] }),
    { ...tree({ t: "Page", c: [form(colors(["staff"]), field("wait", "duration", { max: { lit: 3_600_000 } }), field("when", "date"))] }), id: "admin", access: "guildAdmin" },
  ];
  state.rights = "member";
  for (const args of [{ colors: ["staff"] }, { colors: ["red", "staff"] }, { wait: 120_000 }, { when: "2026-11-12" }]) {
    const answer = await call(args);
    assert.deepEqual([answer.status, answer.body.error.code, answer.body.error.field], [400, "field_invalid", Object.keys(args)[0]], JSON.stringify(args));
  }
  assert.equal((await call({ colors: ["blue", "red"], wait: 60_000 })).status, 200);
  state.rights = "manager";
  assert.equal((await call({ colors: ["staff", "red"], wait: 3_600_000, when: "2026-11-12" })).status, 200, "an admin's form offers them: the widest range of the two");
  assert.equal(state.events.length, 2, "the refused calls never reached the method");
});

test("each Discord request a channel or role check sends costs the viewer one of the page budget", async () => {
  const { state, call } = serving();
  state.pages = [tree({ t: "Page", c: [form(field("channel", "channel"), field("more", "channel", { multiple: { lit: true } }), field("role", "role"))] })];
  state.rights = "manager";
  // The ids one call names, every field's of a kind together: one list each.
  const ELSEWHERE = "900000000000000001";
  assert.equal((await call({ channel: C, more: [PRIVATE, ELSEWHERE], role: R })).body.error?.field, "more");
  assert.deepEqual(state.checked, [["channels", [C, PRIVATE, ELSEWHERE]]]);
  state.checked = [];
  assert.equal((await call({ more: [], role: R })).status, 200);
  assert.deepEqual(state.checked, [["roles", [R]]], "an empty list needs no list");
  // 60 at once: a call and the 4 requests its check sent take 5, about twelve times (without them, 60 calls pass).
  const fresh = serving();
  fresh.state.pages = state.pages; fresh.state.rights = "manager"; fresh.state.requestsPerList = 4;
  let passed = 0, limited: Awaited<ReturnType<typeof call>> | undefined;
  for (let i = 0; i < 30 && !limited; i++) {
    const answer = await fresh.call({ channel: C });
    if (answer.status === 429) limited = answer; else { assert.equal(answer.status, 200); passed++; }
  }
  assert.ok(passed >= 12 && passed <= 14, `passed ${passed}`);
  assert.equal(limited?.body.error.code, "page_rate_limited");
});

test("a picker check reads a server again at most once every few seconds per app, whatever ids it is sent", async t => {
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  fake.handler = req => {
    if (req.path === `/guilds/${G}/channels`) return { body: [{ id: C, name: "general", type: 0, permission_overwrites: [] }] };
    if (req.path === `/guilds/${G}/roles`) return { body: [{ id: G, name: "@everyone", permissions: String(Permissions.VIEW_CHANNEL) }, { id: R, name: "Helpers", color: 1, position: 1 }] };
    return undefined;
  };
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const bots = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), admin: { directory: { bot: async () => ({}) } } } as any);
  let spent = 0;
  const spend = () => { spent++; };
  const channels = `/guilds/${G}/channels`, roles = `/guilds/${G}/roles`;
  const asked = (path: string) => fake.find("GET", path).length;
  assert.deepEqual((await bots.pickerChannels(G, "bot", [C], spend)).map(channel => channel.id), [C]);
  assert.deepEqual([asked(channels), asked(roles), spent], [1, 1, 2], "the listing, and @everyone's role for who sees which: each charged");
  // Made-up ids, many at once, a moment later: the copy answers them all.
  await Promise.all(Array.from({ length: 10 }, (_, i) => bots.pickerChannels(G, "bot", [String(BigInt(UNKNOWN) + BigInt(i))], spend)));
  assert.deepEqual([asked(channels), spent], [1, 2]);
  // Later: an id the copy has is still answered from it; one it lacks reads again, once for all who ask.
  offset += PICKER_REREAD_MS + 1;
  await bots.pickerChannels(G, "bot", [C], spend);
  assert.equal(asked(channels), 1);
  await Promise.all(Array.from({ length: 10 }, () => bots.pickerChannels(G, "bot", [UNKNOWN], spend)));
  assert.deepEqual([asked(channels), spent], [2, 4]);
  await bots.pickerChannels(G, "bot", [UNKNOWN], spend);
  assert.equal(asked(channels), 2, "the new copy answers for the next few seconds");
  // Roles: through the bot's app alone, no channel listing; their copy is the one Settings' role picker reads.
  assert.deepEqual((await bots.pickerRoles(G, "bot", [R], spend)).map(role => role.id), [R]);
  assert.deepEqual([asked(roles), spent], [3, 5]);
  await bots.configRoles(G, "bot");
  assert.equal(asked(roles), 3, "Settings' picker reads the same copy");
  await bots.configRoles(G, "bot", true);
  assert.equal(asked(roles), 4, "a Settings save still reads fresh");
  assert.equal(asked(channels), 2, "roles never list the channels");
});

test("a picker check waits on Discord only briefly: a rate limit or a slow answer fails it at once", { timeout: 20_000 }, async t => {
  t.mock.method(console, "error", () => {});
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  let slow = false;
  fake.handler = () => slow ? { delayMs: 10_000, body: [] } : { status: 429, body: { message: "You are being rate limited.", retry_after: 10, global: false } };
  const bots = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 3 }), admin: { directory: { bot: async () => ({}) } } } as any);
  let started = Date.now();
  await assert.rejects(bots.pickerRoles(G, "bot", [R], () => {}), (error: any) => error.status === 429 && error.code === "rate_limited");
  assert.ok(Date.now() - started < PICKER_WAIT_MS + 1_000, "not held for Discord's 10 seconds");
  // The failure answers the next checks for a few seconds, without asking Discord again.
  const before = fake.requests.length;
  await assert.rejects(bots.pickerRoles(G, "bot", [R], () => {}), (error: any) => error.code === "rate_limited");
  assert.equal(fake.requests.length, before);
  slow = true;
  started = Date.now();
  await assert.rejects(bots.pickerChannels(G, "bot", [C], () => {}), (error: any) => error.status === 503 && error.code === "discord_unavailable");
  assert.ok(Date.now() - started < PICKER_READ_MS + 1_000, "not held for Discord's 10 seconds");
});

test("member search answers the same words in a server from a short copy, and is off with pages", async t => {
  const realNow = Date.now;
  let offset = 0, fail = false;
  t.mock.method(Date, "now", () => realNow() + offset);
  const requests: string[] = [];
  const answer = [{ nick: null, user: { id: U, username: "al", global_name: null, avatar: null } }];
  const bots = new Bots({ db: {}, admin: { directory: { bot: async (id: string) => ({ app: id === "own" ? "own-app" : null }) },
    apps: { client: async () => ({ rest: { get: async (path: string) => { requests.push(`own ${path}`); return answer; } } }) } },
  rest: { get: async (path: string) => { requests.push(path); if (fail) throw new DiscordTimeoutError("search", 1000); return answer; } } } as any);
  await bots.configMembers(G, "a", "Al");
  await bots.configMembers(G, "b", "Al");
  assert.equal(requests.length, 1, "two bots on the shared app, the same words: one search");
  await bots.configMembers(G, "a", "Sam");
  await bots.configMembers("100000000000000002", "a", "Al");
  await bots.configMembers(G, "own", "Al");
  assert.equal(requests.length, 4, "other words, another server, or another app ask again");
  offset += MEMBER_SEARCH_MS + 1;
  await bots.configMembers(G, "a", "Al");
  assert.equal(requests.length, 5, "a copy is kept a few seconds");
  fail = true;
  await assert.rejects(bots.configMembers(G, "a", "Zed"), (error: any) => error.status === 503);
  fail = false;
  assert.deepEqual(await bots.configMembers(G, "a", "Zed"), [{ id: U, name: "al", username: "al", avatar: null }]);
  assert.equal(requests.length, 7, "a failure isn't kept");
  const { bots: fakeBots, access, session, state } = serving();
  const off = createApi({ publicUrl: "https://example.test", bots: fakeBots, auth: { session: async () => session }, guildAccess: access, pagesEnabled: false } as any);
  const res = (await off(new Request(`https://example.test/api/servers/${G}/bots/pages/members?q=Al`)))!;
  assert.deepEqual([res.status, (await res.json() as any).error.code], [404, "pages_off"]);
  assert.deepEqual(state.searches, []);
});

test("a Message's people are looked up together, a few at a time, within the 100 names", async () => {
  const { state, bots, read } = serving();
  const ids = people(30);
  let running = 0, most = 0;
  bots.pageMember = async (_event, _manifest, id) => {
    most = Math.max(most, ++running);
    await new Promise(resolve => setTimeout(resolve, 5));
    running--; state.lookups.push(id);
    return `Person ${id}`;
  };
  state.pages = [tree({ t: "Page", c: [message({ data: 0, path: [] })] })];
  state.result = { content: ids.map(id => `<@${id}>`).join(" ") };
  const answer = (await read()).body[0];
  assert.equal(Object.keys(answer.mentions.users).length, 30);
  assert.equal(answer.mentions.users[ids[29]], `Person ${ids[29]}`);
  assert.equal(most, PAGE_MENTION_LOOKUPS);
  assert.equal(state.lookups.length, 30);
});

test("one data request's fetches share its mention lookups, a few at a time between them (security review A3, finding 3)", async () => {
  const { state, bots, read } = serving();
  const ids = people(30);
  let running = 0, most = 0;
  bots.pageMember = async (_event, _manifest, id) => {
    most = Math.max(most, ++running);
    await new Promise(resolve => setTimeout(resolve, 5));
    running--; state.lookups.push(id);
    return `Person ${id}`;
  };
  // The page asks for its messages with n, so the page API takes n. Three fetches of the same data, ten people each.
  state.pages = [{ ...tree({ t: "Page", c: [message({ data: 0, path: [] })] }), data: [{ name: "messages", args: { n: { lit: 0 } } }] }];
  bots.runPage = async (_bot: string, _user: string, _build: unknown, event: any) => {
    state.events.push(event);
    return { ok: true, result: { content: ids.slice(event.args.n * 10, event.args.n * 10 + 10).map(id => `<@${id}>`).join(" ") } };
  };
  const answers = (await read({ fetches: [0, 1, 2].map(n => ({ name: "messages", args: { n } })) })).body;
  for (const [n, answer] of answers.entries()) assert.equal(answer.mentions.users[ids[n * 10 + 9]], `Person ${ids[n * 10 + 9]}`);
  assert.equal(most, PAGE_MENTION_LOOKUPS, "not 8 for each fetch");
  assert.equal(state.lookups.length, 30);
});

test("Message mentions name channels and roles from the picker check's reads, charged to the viewer, and a failure leaves the names out (security review A3, finding 1)", async () => {
  const { state, read } = serving();
  state.pages = [tree({ t: "Page", c: [message({ data: 0, path: [] })] })];
  state.result = { content: `<@&${R}> <#${C}> <#${PRIVATE}>` };
  state.rights = "member";
  assert.deepEqual((await read()).body[0].mentions, { roles: { [R]: { name: "Helpers", color: 0x123456 } }, channels: { [C]: "general", [PRIVATE]: null } });
  // Read as a picker check reads them, but with no ids: names need no fresh list, so a mention the copy lacks never makes
  // Discord be asked again before the copy runs out (security review A4).
  assert.deepEqual(state.checked, [["roles", []], ["channels", []]], "the pickers' copy, asked for no ids");
  // Discord failing (a rate limit, the app gone, no answer) fails no fetch: the names it couldn't read are left out.
  for (const failure of ["roles", "channels rate"]) {
    state.failure = failure;
    const answer = (await read()).body[0];
    assert.ok(answer.ok, failure);
    assert.deepEqual(answer.mentions, failure === "roles" ? { channels: { [C]: "general", [PRIVATE]: null } } : { roles: { [R]: { name: "Helpers", color: 0x123456 } }, channels: { [C]: null, [PRIVATE]: null } });
  }
  state.failure = ""; state.conflict = "app_not_installed";
  const gone = (await read()).body[0];
  assert.ok(gone.ok);
  assert.deepEqual(gone.mentions, { channels: { [C]: null, [PRIVATE]: null } });
  // Each Discord request the reads send costs this viewer one of the page budget: 20 a read here, so the third request waits.
  const fresh = serving();
  fresh.state.pages = state.pages; fresh.state.result = state.result; fresh.state.requestsPerList = 20;
  assert.equal((await fresh.read()).status, 200);
  assert.equal((await fresh.read()).status, 200);
  const limited = await fresh.read();
  assert.deepEqual([limited.status, limited.body.error.code], [429, "page_rate_limited"]);
});

test("preview pickers leave out an owner without a Discord id, and members see a test channel's name unless the copied server hides it", async () => {
  const OWNER = "pw_1a2b3c4d5e6f7a8b", CATEGORY = "200000000000000040", INSIDE = "200000000000000041", OPENED = "200000000000000042";
  const overwrite = (allow: string[], deny: string[]) => ({ role: G, allow, deny });
  const channel = (id: string, name: string, type: string, overwrites: object[], category: string | null = null) => ({ id, guild: G, name, type, topic: null, category, slowmode: 0, nsfw: false, position: 0, overwrites });
  let everyone: string[] = ["view", "send"], copied = true;
  const copy = () => ({ guild: G, server: { id: G, name: "Copied" }, botRole: null, ownerRoles: null, readAt: 0,
    roles: [{ id: G, name: "@everyone", color: 0, position: 0, hoist: false, mentionable: false, managed: false, permissions: everyone }],
    channels: [channel(C, "general", "text", []), channel(PRIVATE, "staff", "text", [overwrite([], ["view"])]), channel(CATEGORY, "Closed", "category", [overwrite([], ["view"])]),
      channel(INSIDE, "inside", "text", [], CATEGORY), channel(OPENED, "opened", "text", [overwrite(["view"], [])], CATEGORY)] });
  const bots = new Bots({ db: { query: async () => ({ rows: [{ name: "Reviewer", username: null, avatar_url: null }] }) }, admin: { directory: {} },
    copies: { read: async () => ({ copy: copied ? copy() : null }) } } as any);
  (bots as any).worked = async () => ({ previewGeneration: 0 });
  (bots as any).made = async (_bot: string, _generation: number, from?: object) => ({ roles: [], channels: [], ...(from ? { copy: from } : {}) });
  const seen = async () => Object.fromEntries((await bots.previewConfigTargets(OWNER, "bot")).channels.map(entry => [entry.name, entry.everyoneCanView]));
  assert.deepEqual(await seen(), { general: true, staff: false, Closed: false, inside: false, opened: true, try: true, lounge: true, games: true });
  everyone = ["send"];
  assert.deepEqual(await seen(), { general: false, staff: false, Closed: false, inside: false, opened: true, try: true, lounge: true, games: true }, "@everyone without View Channel: only what it is allowed, and the test's own channels");
  everyone = ["administrator"];
  assert.ok(Object.values(await seen()).every(Boolean), "an Administrator @everyone sees all");
  copied = false;
  assert.ok(Object.values(await seen()).every(Boolean), "the made-up server's are everyone's");
  // The route answers for a password account: its people are Alex and Sam, and who sees which stays inside.
  const api = createApi({ publicUrl: "https://example.test", bots, auth: { session: async () => ({ id: "s", user: { id: OWNER, name: "Reviewer", avatarUrl: null } }) } } as any);
  const res = (await api(new Request("https://example.test/api/bots/bot/config/preview-targets")))!;
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.deepEqual(body.members.map((person: { id: string }) => person.id), [PREVIEW_PEOPLE.alex.id, PREVIEW_PEOPLE.sam.id]);
  assert.ok(body.channels.length && body.channels.every((entry: object) => !("everyoneCanView" in entry)));
  // Looking at a preview as its member: names for the channels everyone sees, "No Access" for the rest.
  const { state, read } = serving();
  state.pages = [tree({ t: "Page", c: [message({ data: 0, path: [] })] })];
  state.result = { content: "<#100000000000000002> <#100000000000000003>" };
  assert.deepEqual((await read({ guild: null, preview: true, as: "member" })).body[0].mentions.channels, { "100000000000000002": "general", "100000000000000003": null });
});

test("one call's or fetch's page lookups read the bot's other servers once between them", async () => {
  const fake = await new FakeRest().start();
  try {
    fake.handler = req => /^\/guilds\/\d+\/members\/\d+$/.test(req.path) ? { body: { user: { id: M, username: "alex", global_name: "Alex" }, nick: null, roles: [] } } : undefined;
    const directory = new MemoryBotDirectory();
    await directory.upsertBot({ id: "bot", name: "bot" });
    await directory.bind("bot", G, [C]);
    let releases = 0, servers = 0;
    const db = { query: async (sql: string) => { if (/from bot_public_servers/.test(sql)) servers++; return { rows: [], rowCount: 0 }; } };
    const dispatcher = new Dispatcher({ db, versions: { releasedMetadata: async () => { releases++; return { version: 1, hasOtherServers: true }; } },
      discord: { rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), applicationId: "500000000000000001", directory, limiter: new SendLimiter({ limit: 200 }) } } as any);
    const event = (callId: string) => pageEvent({ bot: "bot", op: "data", name: "messages", args: {}, callId }, { user: { id: U, name: "Owner" }, rights: "manager", guild: { id: G, name: "Test" }, surface: "web", preview: false });
    const one = event("kit3-consent-1");
    for (let i = 0; i < 3; i++) assert.equal(await dispatcher.pageMember(one, {} as any, M), "Alex");
    assert.deepEqual([releases, servers], [1, 1]);
    assert.equal(await dispatcher.pageMember(event("kit3-consent-2"), {} as any, M), "Alex");
    assert.deepEqual([releases, servers], [2, 2], "another call reads them again: never kept across events");
  } finally { await fake.stop(); }
});

// Threads (docs/design/pages.md §10, "Pickers", Threads): the server's channel list has none, and Discord's /settings
// offers them, so a setting can hold one.
const THREAD_IDS = Array.from({ length: 8 }, (_, i) => String(200000000000000100n + BigInt(i)));
const OTHER_G = "100000000000000009";
/** A Discord whose channels are `threads` (id: [type, guild]); any other id is Unknown Channel. The ids read, in order. */
function threadDiscord(fake: FakeRest, threads: Record<string, [number, string]>) {
  fake.handler = req => {
    const id = /^\/channels\/(\d+)$/.exec(req.path)?.[1];
    const found = id ? threads[id] : undefined;
    if (found) return { body: { id, type: found[0], guild_id: found[1], parent_id: C, ...(found[0] === 12 ? { thread_metadata: { archived: true } } : {}) } };
    return { status: 404, body: { code: 10003, message: "Unknown Channel" } };
  };
  return () => fake.requests.filter(req => req.path.startsWith("/channels/")).map(req => req.path.slice("/channels/".length));
}

test("a saved thread passes a page call where the Field takes threads, and the method runs; anything else keeps today's refusal", async t => {
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const [THREAD, ARCHIVED, ELSEWHERE, TEXT, FRESH, FIRST, SECOND, AFTER] = THREAD_IDS as [string, string, string, string, string, string, string, string];
  const MADE_UP = "200000000000000199", MISSING = "200000000000000198";
  // ARCHIVED is a private thread that was archived: Discord still answers for it, so it still passes.
  const reads = threadDiscord(fake, { [THREAD]: [11, G], [ARCHIVED]: [12, G], [ELSEWHERE]: [11, OTHER_G], [TEXT]: [0, G], [FRESH]: [11, G], [FIRST]: [11, G], [SECOND]: [10, G], [AFTER]: [11, G] });
  const real = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), admin: { directory: { bot: async () => ({}) } } } as any);
  const { state, bots, call } = serving();
  Object.assign(bots, { pickerThread: real.pickerThread.bind(real), pickerThreadsKnown: real.pickerThreadsKnown.bind(real) });
  const takes = { channelTypes: { lit: ["text", "thread"] } };
  state.pages = [tree({ t: "Page", c: [form(field("chat", "channel", takes), field("many", "channel", { ...takes, multiple: { lit: true } }),
    field("only", "channel", { channelTypes: { lit: ["thread"] } }), field("plain", "channel"), field("texts", "channel", { channelTypes: { lit: ["text"] } }),
    field("note", "text"))] })];
  state.rights = "manager";
  const wrong = "That channel isn't in this server. Pick another.";
  // A setting that holds a thread saves, also when only another field changed.
  for (const args of [{ chat: THREAD, note: "changed" }, { chat: ARCHIVED }, { only: THREAD }, { many: [C, THREAD] }]) {
    assert.deepEqual(await call(args), { status: 200, body: { ok: true, result: args } }, JSON.stringify(args));
  }
  assert.deepEqual(new Set(reads()), new Set([THREAD, ARCHIVED]), "only ids the list lacks are read");
  // Another server's thread, a channel of another kind the list lacks, an id Discord doesn't know: today's refusal.
  for (const args of [{ chat: ELSEWHERE }, { chat: TEXT }, { chat: MADE_UP }, { many: [ELSEWHERE] }]) {
    const before = state.events.length, answer = await call(args);
    assert.deepEqual([answer.status, answer.body.error.code, answer.body.error.message, answer.body.error.field], [400, "field_invalid", wrong, Object.keys(args)[0]], JSON.stringify(args));
    assert.equal(state.events.length, before, "a refused pick never reaches the method");
  }
  // A Field that doesn't name "thread" refuses a thread, and never asks Discord about it.
  const asked = reads().length;
  for (const args of [{ plain: FRESH }, { texts: FRESH }, { plain: THREAD }]) {
    const answer = await call(args);
    assert.deepEqual([answer.status, answer.body.error.message, answer.body.error.field], [400, wrong, Object.keys(args)[0]], JSON.stringify(args));
  }
  assert.equal(reads().length, asked);
  // A thread found for one field is still refused to another that doesn't take threads.
  assert.equal((await call({ chat: FRESH, plain: FRESH })).body.error?.field, "plain");
  // One id at a time, stopping at the first that isn't a thread of this server.
  const from = reads().length;
  assert.equal((await call({ many: [FIRST, MISSING, AFTER] })).body.error.message, wrong);
  assert.deepEqual(reads().slice(from), [FIRST, MISSING]);
  assert.equal((await call({ many: [SECOND, AFTER] })).status, 200, "an announcement thread is a thread too");
  // Discord not answering (here a rate limit) fails the call, never passes it.
  fake.handler = () => ({ status: 429, body: { message: "You are being rate limited.", retry_after: 10, global: false } });
  const down = await call({ chat: "200000000000000197" });
  assert.deepEqual([down.status, down.body.error.code], [503, "page_unavailable"]);
});

test("a thread check reads one id at most once every few seconds per app and server, whoever asks, its failure too", async t => {
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const [THREAD, FAILING, TEXT] = THREAD_IDS as [string, string, string];
  // A channel of this server that isn't a thread: Discord answers it (a refused id is kept a minute instead: below).
  const reads = threadDiscord(fake, { [THREAD]: [11, G], [TEXT]: [0, G] });
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const own = new DiscordRest({ token: "own-token", baseUrl: fake.url, maxRetries: 0 });
  const bots = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }),
    admin: { directory: { bot: async (id: string) => ({ app: id === "own" ? "own-app" : null }) }, apps: { client: async () => ({ rest: own }) } } } as any);
  let waited = 0;
  const waiting = () => { waited++; };
  const check = (id: string, guild = G, bot = "bot") => bots.pickerThread(guild, bot, id, waiting);
  // The same id, from many calls at once and one after another: Discord is asked once (the call paid before: below).
  assert.deepEqual(await Promise.all(Array.from({ length: 10 }, () => check(TEXT))), Array(10).fill(false));
  for (let i = 0; i < 5; i++) assert.equal(await check(TEXT), false);
  assert.deepEqual(reads(), [TEXT]);
  assert.ok(waited >= 1, "an asker is told before it waits on Discord");
  offset += PICKER_REREAD_MS / 2;
  assert.equal(await check(TEXT), false);
  assert.equal(reads().length, 1, "still within the few seconds");
  offset += PICKER_REREAD_MS;
  assert.equal(await check(TEXT), false);
  assert.deepEqual(reads(), [TEXT, TEXT], "then once more");
  // A thread is this server's only: the answer is per server, and another server's check reads for itself.
  assert.equal(await check(THREAD), true);
  assert.equal(await check(THREAD, OTHER_G), false);
  assert.deepEqual(reads().slice(2), [THREAD, THREAD]);
  // Through the bot's own app, as its channel list is read.
  assert.equal(await check(THREAD, G, "own"), true);
  assert.equal(fake.requests.at(-1)!.headers.authorization, "Bot own-token");
  assert.equal(fake.requests.at(-2)!.headers.authorization, "Bot t");
  // A failure answers the others in that time without asking again, and is a failure, never a pass.
  fake.handler = () => ({ status: 503, body: { message: "Service Unavailable" } });
  const before = fake.requests.length;
  await assert.rejects(check(FAILING), (error: any) => error.status === 502 && error.code === "discord_error");
  await assert.rejects(check(FAILING), (error: any) => error.code === "discord_error");
  assert.equal(fake.requests.length, before + 1);
});

test("a thread check's refusals are the bot's page traffic for the invalid-request guard: a refused id is asked once a minute, and a held check is today's refusal (security review H1)", async t => {
  resetDiscordGuard(); forgetRefusedLookups();
  t.after(() => { resetDiscordGuard(); forgetRefusedLookups(); });
  t.mock.method(console, "log", () => {});
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  // Other servers' channels: Discord refuses each with 403 Missing Access, which counts against the node's address.
  fake.handler = () => ({ status: 403, body: { code: 50001, message: "Missing Access" } });
  const reads = () => fake.requests.filter(req => req.path.startsWith("/channels/")).length;
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const real = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), admin: { directory: { bot: async () => ({}) } } } as any);
  const foreign = Array.from({ length: 20 }, (_, i) => String(300000000000000500n + BigInt(i)));
  const check = (id: string, bot = "pages") => real.pickerThread(G, bot, id);
  // Calls cycling 20 refused ids for most of a minute, past the few seconds a read answers others: each is asked once.
  for (let round = 0; round < 10; round++, offset += PICKER_REREAD_MS + 500) for (const id of foreign) assert.equal(await check(id), false);
  assert.equal(reads(), 20);
  offset += 60_000;
  for (const id of foreign) assert.equal(await check(id), false);
  assert.equal(reads(), 40, "once again a minute later");
  // Those 40 were this bot's page traffic: with the rest of its hold's count, its next check isn't sent.
  for (let i = 40; i < BOT_INVALID_MAX; i++) noteDiscordResponse(403, null, "GET /channels/:id", "pages:page");
  assert.equal(await check("300000000000000599"), false);
  assert.equal(reads(), 40, "held: not sent");
  // The hold is that bot's: another bot's page checks still go.
  assert.equal(await check("300000000000000598", "other"), false);
  assert.equal(reads(), 41);
  // Through the page routes, a held check is today's refusal on its field, and the method doesn't run.
  const { state, bots, call } = serving();
  Object.assign(bots, { pickerThread: real.pickerThread.bind(real), pickerThreadsKnown: real.pickerThreadsKnown.bind(real) });
  state.pages = [tree({ t: "Page", c: [form(field("chat", "channel", { channelTypes: { lit: ["text", "thread"] } }))] })];
  state.rights = "manager";
  const answer = await call({ chat: "300000000000000597" });
  assert.deepEqual([answer.status, answer.body.error.code, answer.body.error.message, answer.body.error.field], [400, "field_invalid", "That channel isn't in this server. Pick another.", "chat"]);
  assert.deepEqual([state.events.length, reads()], [0, 41]);
});

test("a call checks at most 25 ids as threads, each paid for from the viewer's page budget before any is read (security review M1)", async t => {
  t.mock.method(console, "log", () => {});
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const ids = (n: number, from: bigint) => Array.from({ length: n }, (_, i) => String(from + BigInt(i)));
  const threads = ids(26, 200000000000001000n);
  const reads = threadDiscord(fake, Object.fromEntries(threads.map(id => [id, [11, G] as [number, string]])));
  const real = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), admin: { directory: { bot: async () => ({}) } } } as any);
  const serve = () => {
    const served = serving();
    Object.assign(served.bots, { pickerThread: real.pickerThread.bind(real), pickerThreadsKnown: real.pickerThreadsKnown.bind(real) });
    const takes = { channelTypes: { lit: ["text", "thread"] } };
    served.state.pages = [tree({ t: "Page", c: [form(field("many", "channel", { ...takes, multiple: { lit: true } }), field("chat", "channel", takes))] })];
    served.state.rights = "manager";
    return served;
  };
  const wrong = "That channel isn't in this server. Pick another.";
  // 26 ids the list lacks across the call's fields: the field that passes 25 has today's refusal, and nothing is read.
  const { state, call } = serve();
  const over = await call({ many: threads.slice(0, 25), chat: threads[25] });
  assert.deepEqual([over.status, over.body.error.code, over.body.error.message, over.body.error.field], [400, "field_invalid", wrong, "chat"]);
  assert.deepEqual([reads().length, state.events.length], [0, 0]);
  // 25 of them, beside a listed channel, are read and pass.
  assert.equal((await call({ many: threads.slice(0, 25), chat: C })).status, 200);
  assert.equal(reads().length, 25);
  // Paid before reading: a new viewer's 60 hold two calls naming 25 unlisted ids each (each stops at its first miss,
  // one read), but not a third, which is refused before it reads anything.
  const fresh = serve();
  for (const k of [0n, 1n]) assert.equal((await fresh.call({ many: ids(25, 300000000000002000n + k * 100n) })).body.error?.message, wrong);
  assert.equal(reads().length, 27);
  const third = await fresh.call({ many: ids(25, 300000000000002200n) });
  assert.deepEqual([third.status, third.body.error.code], [429, "page_rate_limited"]);
  assert.equal(reads().length, 27);
});

test("the picker's active threads: under a channel the list offers, none archived, a private one only when the app is in it, one kept read per app and server", async t => {
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const FORUM = "200000000000000020", HIDDEN = "200000000000000021", GONE = "200000000000000022";
  const [PLANS, OLD, STAFF, MODS, POST, SECRET, LOST] = THREAD_IDS as [string, string, string, string, string, string, string];
  fake.handler = req => {
    if (req.path === `/guilds/${G}/channels`) return { body: [{ id: C, name: "general", type: 0, permission_overwrites: [] }, { id: FORUM, name: "ideas", type: 15, permission_overwrites: [] },
      { id: HIDDEN, name: "___hidden___", type: 0, flags: 1 << 17 }] };
    if (req.path === `/guilds/${G}/roles`) return { body: [{ id: G, name: "@everyone", permissions: String(Permissions.VIEW_CHANNEL) }] };
    if (req.path === `/guilds/${G}/threads/active`) return { body: { threads: [
      { id: PLANS, name: "plans", type: 11, parent_id: C }, { id: OLD, name: "old", type: 11, parent_id: C, thread_metadata: { archived: true } },
      { id: STAFF, name: "staff", type: 12, parent_id: C }, { id: MODS, name: "mods", type: 12, parent_id: C }, { id: POST, name: "a post", type: 11, parent_id: FORUM },
      { id: SECRET, name: "secret", type: 11, parent_id: HIDDEN }, { id: LOST, name: "lost", type: 11, parent_id: GONE },
    ], members: [{ id: MODS, user_id: "700000000000000001" }] } };
    return { status: 404, body: { code: 10003, message: "Unknown Channel" } };
  };
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const bots = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }),
    admin: { directory: { bot: async () => ({}), guildRemoved: async () => {} } } } as any);
  const active = () => fake.find("GET", `/guilds/${G}/threads/active`).length;
  const expected = [{ id: PLANS, name: "plans", parent: C }, { id: MODS, name: "mods", parent: C }, { id: POST, name: "a post", parent: FORUM }];
  // Many at once share one read; the next ones are answered from the copy for its 30 seconds.
  for (const threads of await Promise.all(Array.from({ length: 5 }, () => bots.configThreads(G, "bot")))) assert.deepEqual(threads, expected);
  assert.equal(active(), 1);
  offset += CONFIG_LABELS_MS / 2;
  await bots.configThreads(G, "bot");
  assert.equal(active(), 1);
  offset += CONFIG_LABELS_MS;
  assert.deepEqual(await bots.configThreads(G, "bot"), expected);
  assert.equal(active(), 2);
  assert.ok(!(await bots.configChannels(G, "bot")).some(channel => [PLANS, MODS, POST].includes(channel.id)), "a setting's channel list still has no threads");
  // Discord refusing the active threads is a failure, as for the channel list. Only that read is refused: the channel
  // list beside it is read again and answers, so the 409 is the threads read's.
  offset += CONFIG_LABELS_MS * 2;
  const answers = fake.handler;
  fake.handler = req => req.path === `/guilds/${G}/threads/active` ? { status: 403, body: { code: 50001, message: "Missing Access" } } : answers(req);
  const listings = () => fake.find("GET", `/guilds/${G}/channels`).length, listed = listings();
  await assert.rejects(bots.configThreads(G, "bot"), (error: any) => error.status === 409 && error.code === "app_not_installed");
  assert.deepEqual((await bots.configChannels(G, "bot")).map(channel => channel.id), [C, FORUM], "the listing answered");
  assert.deepEqual([active(), listings()], [3, listed + 1], "one read of each: the threads refused, the listing shared");
});

test("the threads route keeps a refusal for a few seconds: a server that refuses the bot's own app isn't asked on each request (security review L1)", async t => {
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  // The bot's own app is gone from a server camel still lists: Discord refuses its active threads.
  fake.handler = req => {
    if (req.path === `/guilds/${G}/channels`) return { body: [{ id: C, name: "general", type: 0, permission_overwrites: [] }] };
    if (req.path === `/guilds/${G}/roles`) return { body: [{ id: G, name: "@everyone", permissions: String(Permissions.VIEW_CHANNEL) }] };
    return { status: 403, body: { code: 50001, message: "Missing Access" } };
  };
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const own = new DiscordRest({ token: "own-token", baseUrl: fake.url, maxRetries: 0 });
  const bots = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }),
    admin: { directory: { bot: async () => ({ app: "own-app" }) }, apps: { client: async () => ({ rest: own, botUserId: "700000000000000002" }) } } } as any);
  const active = () => fake.find("GET", `/guilds/${G}/threads/active`).length;
  const refused = (error: any) => error.status === 409 && error.code === "app_not_installed";
  await bots.configChannels(G, "bot");
  await assert.rejects(bots.configThreads(G, "bot"), refused);
  assert.equal(active(), 1);
  // Requests one after another and at once, for a few seconds: the refusal answers them.
  for (let i = 0; i < 10; i++) await assert.rejects(bots.configThreads(G, "bot"), refused);
  await Promise.all(Array.from({ length: 5 }, () => assert.rejects(bots.configThreads(G, "bot"), refused)));
  offset += PICKER_REREAD_MS / 2;
  await assert.rejects(bots.configThreads(G, "bot"), refused);
  assert.equal(active(), 1, "not asked again");
  offset += PICKER_REREAD_MS;
  await assert.rejects(bots.configThreads(G, "bot"), refused);
  assert.equal(active(), 2, "asked again after the few seconds");
  assert.ok(fake.requests.every(request => request.headers.authorization === "Bot own-token"), "through the bot's own app");
});

test("Discord's 403 Missing Access, for another server's channel or a thread under a channel the app can't view, is today's refusal, kept a minute (security review: Discord's real answer)", async t => {
  resetDiscordGuard(); forgetRefusedLookups();
  t.after(() => { resetDiscordGuard(); forgetRefusedLookups(); });
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const [THREAD, FOREIGN, UNSEEN] = THREAD_IDS as [string, string, string];
  // What Discord answers GET /channels/{id} with when the app can't see the channel: in a server it isn't in, or a
  // thread whose channel denies it View Channel.
  fake.handler = req => req.path === `/channels/${THREAD}` ? { body: { id: THREAD, type: 11, guild_id: G, parent_id: C } }
    : { status: 403, body: { code: 50001, message: "Missing Access" } };
  const asked = (id: string) => fake.find("GET", `/channels/${id}`).length;
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const real = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), admin: { directory: { bot: async () => ({}) } } } as any);
  const { state, bots, call } = serving();
  Object.assign(bots, { pickerThread: real.pickerThread.bind(real), pickerThreadsKnown: real.pickerThreadsKnown.bind(real) });
  const takes = { channelTypes: { lit: ["text", "thread"] } };
  state.pages = [tree({ t: "Page", c: [form(field("chat", "channel", takes), field("many", "channel", { ...takes, multiple: { lit: true } }))] })];
  state.rights = "manager";
  const refusal = (field: string) => [400, "field_invalid", "That channel isn't in this server. Pick another.", field];
  const said = (answer: Awaited<ReturnType<typeof call>>) => [answer.status, answer.body.error?.code, answer.body.error?.message, answer.body.error?.field];
  assert.deepEqual(said(await call({ chat: FOREIGN })), refusal("chat"));
  assert.deepEqual(said(await call({ many: [THREAD, UNSEEN] })), refusal("many"));
  assert.equal(state.events.length, 0, "the method never runs");
  // Past the few seconds a read answers others, the 403s are still remembered: Discord isn't asked again for a minute.
  offset += PICKER_REREAD_MS + 1;
  assert.deepEqual(said(await call({ chat: FOREIGN })), refusal("chat"));
  assert.deepEqual(said(await call({ many: [UNSEEN] })), refusal("many"));
  assert.deepEqual([asked(FOREIGN), asked(UNSEEN), asked(THREAD)], [1, 1, 1]);
  offset += 60_000;
  assert.deepEqual(said(await call({ chat: FOREIGN })), refusal("chat"));
  assert.equal(asked(FOREIGN), 2, "then once more");
});

test("a call pays only for the thread ids the check's memory can't answer: a Form with a live preview and 10 saved threads edits for 10 seconds without a 429 (code review M1)", async t => {
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const saved = Array.from({ length: 10 }, (_, i) => String(200000000000003000n + BigInt(i)));
  const reads = threadDiscord(fake, Object.fromEntries(saved.map(id => [id, [11, G] as [number, string]])));
  // The clock moves only as the test says, so the 5 seconds' edges and the budget's refill are exact.
  const base = Date.now();
  let offset = 0;
  t.mock.method(Date, "now", () => base + offset);
  const real = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), admin: { directory: { bot: async () => ({}) } } } as any);
  const { state, bots, call, read } = serving();
  Object.assign(bots, { pickerThread: real.pickerThread.bind(real), pickerThreadsKnown: real.pickerThreadsKnown.bind(real) });
  // The Form's live preview: its fetch gets the Form's field checks (pageLiveMethods), and is read again as people edit.
  const live = { t: "Message", p: { of: { data: 0, path: [] }, live: { lit: true } } } as unknown as PageNode;
  state.pages = [tree({ t: "Page", c: [form(field("chat", "channel", { channelTypes: { lit: ["text", "thread"] }, multiple: { lit: true } }), live)] })];
  state.rights = "manager";
  // Every half second for 10 seconds, then Save: each thread is new to the check's memory once every 5 seconds.
  for (let i = 0; i < 20; i++, offset += 500) {
    const answer = await read({ fetches: [{ name: "messages", args: { chat: saved } }] });
    assert.deepEqual([answer.status, answer.body[0]?.ok], [200, true], `refresh ${i}: ${JSON.stringify(answer.body)}`);
  }
  assert.equal((await call({ chat: saved })).status, 200, "and Save");
  assert.equal(reads().length, saved.length * 3, "Discord was asked about each once in each 5 seconds");
  // What the memory answers: a read of the last few seconds, or a refusal lookupChannel keeps for a minute.
  const MISSING = "200000000000003099";
  assert.equal(await real.pickerThread(G, "pages", MISSING), false);
  offset += PICKER_REREAD_MS + 1;
  assert.deepEqual([...await real.pickerThreadsKnown(G, "pages", [MISSING, saved[0]!])], [MISSING], "a found thread only for a few seconds");
});

test("a guard hold is no answer: it isn't kept for the next asker, and the node's own is the page's busy answer (code review L1)", async t => {
  resetDiscordGuard(); forgetRefusedLookups();
  t.after(() => { resetDiscordGuard(); forgetRefusedLookups(); });
  t.mock.method(console, "log", () => {});
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const [THREAD, OTHER] = THREAD_IDS as [string, string];
  const reads = threadDiscord(fake, { [THREAD]: [11, G], [OTHER]: [11, G] });
  const base = Date.now();
  t.mock.method(Date, "now", () => base);
  const real = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), admin: { directory: { bot: async () => ({}) } } } as any);
  const { state, bots, call } = serving();
  Object.assign(bots, { pickerThread: real.pickerThread.bind(real), pickerThreadsKnown: real.pickerThreadsKnown.bind(real) });
  state.pages = [tree({ t: "Page", c: [form(field("chat", "channel", { channelTypes: { lit: ["text", "thread"] } }))] })];
  state.rights = "manager";
  // The node at its ceiling: nothing is sent, and the call is the page's busy answer, as a member check past the bot's
  // share for pages is.
  for (let i = 0; i < NODE_INVALID_MAX; i++) noteDiscordResponse(403, null, "GET /channels/:id");
  const held = await call({ chat: THREAD });
  assert.deepEqual([held.status, held.body.error.code, held.body.error.message, held.body.error.retryAfter, held.body.error.retryAfterMs],
    [429, "page_calls_queued", "The bot is busy. Try again in a moment.", 5, 5000]);
  assert.deepEqual([reads().length, state.events.length], [0, 0]);
  // The hold ends within the same second: the next call asks Discord, as nothing was kept, and the thread passes.
  resetDiscordGuard();
  assert.equal((await call({ chat: THREAD })).status, 200);
  assert.deepEqual(reads(), [THREAD]);
  // One bot's own hold: the usual refusal for its checks, and another bot on the same app checking the same thread in
  // the same second asks for itself.
  for (let i = 0; i < BOT_INVALID_MAX; i++) noteDiscordResponse(403, null, "GET /channels/:id", "pages:page");
  assert.deepEqual([(await call({ chat: OTHER })).status, reads().length], [400, 1]);
  assert.equal(await real.pickerThread(G, "other", OTHER), true);
  assert.deepEqual(reads(), [THREAD, OTHER]);
});

test("a FieldList's cells count toward a call's 25 thread checks, and their threads are checked as a Field's are (code review)", async t => {
  t.mock.method(console, "log", () => {});
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const threads = Array.from({ length: 26 }, (_, i) => String(200000000000004000n + BigInt(i)));
  const reads = threadDiscord(fake, Object.fromEntries(threads.map(id => [id, [11, G] as [number, string]])));
  const real = new Bots({ db: {}, rest: new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 }), admin: { directory: { bot: async () => ({}) } } } as any);
  const { state, bots, call } = serving();
  Object.assign(bots, { pickerThread: real.pickerThread.bind(real), pickerThreadsKnown: real.pickerThreadsKnown.bind(real) });
  const takes = { channelTypes: { lit: ["text", "thread"] } };
  const rows: PageNode = { t: "FieldList", p: { name: { lit: "rows" } }, c: [field("where", "channel", takes)] };
  state.pages = [tree({ t: "Page", c: [form(field("many", "channel", { ...takes, multiple: { lit: true } }), rows)] })];
  state.rights = "manager";
  // 24 in the Field and one in each of two rows: the cell that passes 25 has today's refusal, and nothing is read.
  const over = await call({ many: threads.slice(0, 24), rows: [{ where: threads[24] }, { where: threads[25] }] });
  assert.deepEqual([over.status, over.body.error.code, over.body.error.message, over.body.error.field], [400, "field_invalid", "That channel isn't in this server. Pick another.", "rows.1.where"]);
  assert.deepEqual([reads().length, state.events.length], [0, 0]);
  // 25 between them pass, each read once, and the method gets the rows as sent.
  const args = { many: threads.slice(0, 23), rows: [{ where: threads[23] }, { where: threads[24] }] };
  assert.deepEqual(await call(args), { status: 200, body: { ok: true, result: args } });
  assert.deepEqual(new Set(reads()), new Set(threads.slice(0, 25)));
  assert.equal(reads().length, 25);
});
