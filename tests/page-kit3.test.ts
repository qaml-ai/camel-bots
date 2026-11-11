import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi } from "../src/api/api.ts";
import { Bots, PREVIEW_PEOPLE, previewPagePeople } from "../src/api/bots.ts";
import { ApiError } from "../src/api/http.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import { Dispatcher } from "../src/app/dispatcher.ts";
import { pageEvent } from "../src/app/page-calls.ts";
import { Permissions } from "../src/discord/api.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { HostError, SendLimiter } from "../src/discord/host.ts";
import { DiscordApiError, DiscordRest, DiscordTimeoutError } from "../src/discord/rest.ts";
import { FakeRest } from "./discord/fakes.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";

const G = "100000000000000001", C = "200000000000000001", PRIVATE = "200000000000000002", UNKNOWN = "200000000000000003";
const U = "300000000000000001", M = "300000000000000002", R = "800000000000000001";
const field = (name: string, type: string, extra: object = {}): PageNode => ({ t: "Field", p: { name: { lit: name }, type: { lit: type }, ...extra } });
const message = (of: object): PageNode => ({ t: "Message", p: { of } } as unknown as PageNode);
const tree = (root: PageNode): PageTree => ({ v: 1, kit: 3, id: "index", title: { lit: "Test" }, access: "member", refresh: "off", data: [{ name: "messages", args: {} }], methods: ["save"], configKeys: [], sourceHash: "test", root });

function serving() {
  const state = { rights: "owner" as "owner" | "manager" | "member", pages: [] as PageTree[], result: null as unknown, events: [] as any[], lookups: [] as string[], listCalls: [] as string[], failure: "", conflict: "", searches: [] as string[] };
  const channels = [{ id: C, name: "general", kind: "text" as const, category: null, everyoneCanView: true },
    { id: PRIVATE, name: "staff", kind: "voice" as const, category: null, everyoneCanView: false },
    { id: UNKNOWN, name: "unknown", kind: "text" as const, category: null }];
  const roles = [{ id: R, name: "Helpers", color: 0x123456 }];
  const session = { id: "test-session", user: { id: U, name: "Owner", avatarUrl: null } };
  const manifest = { ui: { data: { messages: { access: "member", input: { type: "object" } } }, methods: { save: { access: "member", input: { type: "object" } } } } };
  const bots = {
    setPageAuthorizer() {}, worked: async () => {},
    pageBuild: async () => ({ version: 1, generation: 0, savedHash: null, manifest, pages: state.pages, config: {}, guild: { id: G, name: "Test" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: any) => { state.events.push(event); return { ok: true, result: event.op === "method" ? event.args : state.result }; },
    pageMember: async (_event: unknown, _manifest: unknown, id: string): Promise<string | null> => { state.lookups.push(id); if (state.failure === "member") throw new Error("Discord failed"); return id === M ? "Alex" : null; },
    configChannels: async () => { state.listCalls.push("channels"); if (state.failure === "channels") throw new ApiError(503, "discord_unavailable", "Couldn't reach Discord."); if (state.conflict) throw new ApiError(409, state.conflict, "camel bots is not in that server anymore: install it again"); return channels; },
    configRoles: async () => { state.listCalls.push("roles"); if (state.failure === "roles") throw new ApiError(503, "discord_unavailable", "Couldn't reach Discord."); if (state.conflict) throw new ApiError(409, state.conflict, "camel bots is not in that server anymore: install it again"); return roles; },
    previewConfigTargets: async () => ({ channels: [{ id: "100000000000000002", name: "general", kind: "text" as const, category: null }], roles: [{ id: "100000000000000010", name: "Moderator", color: 0 }], members: previewPagePeople(session.user) }),
  };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: state.rights, guild: { id: G, name: "Test" } }),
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

test("HTTP calls check picker fields in the full build before running the method", async () => {
  const { state, call } = serving();
  state.pages = [{ ...tree({ t: "Page", c: [
    { t: "Form", p: { action: { lit: "save" } }, c: [field("channel", "channel", { channelTypes: { lit: ["text"] } }), field("date", "date"), field("time", "datetime"), field("old", "number")] },
    { t: "Window", row: { t: "List", row: { t: "Button", p: { action: { lit: "save" } }, c: [field("role", "role"), field("person", "member"),
      field("many", "member", { multiple: { lit: true }, max: { lit: 2 } }), field("select", "select", { multiple: { lit: true }, choices: { lit: [{ label: "A", value: "a" }] } })] } } },
  ] }), access: "owner" }];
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
  for (const [failure, args] of [["channels", { channel: C }], ["roles", { role: R }], ["member", { person: U }]] as const) {
    state.failure = failure;
    const before: number = state.events.length, answer = await call(args);
    assert.equal(answer.status, 503);
    assert.equal(answer.body.error.code, failure === "member" ? "page_unavailable" : "discord_unavailable");
    if (failure === "member") assert.equal(answer.body.error.message, "Couldn't check that. Try again shortly.");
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
  state.pages[0].root.c = [{ t: "Text", c: [{ data: 0, path: ["rows"] }] }];
  const before = [...state.listCalls], lookups = [...state.lookups];
  assert.ok(!("mentions" in (await read()).body[0]));
  assert.deepEqual(state.listCalls, before); assert.deepEqual(state.lookups, lookups);
  // Dynamic titles still receive the value, not the new envelope around it.
  state.pages[0].title = { data: 0, path: ["title"] };
  assert.equal((await request(`?guild=${G}`)).body[0].title, "Welcome");
  state.pages[0].root.c = [message({ data: 0, path: [] })];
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
  const read = () => routes.data(session, "bot", { guild: G, preview: false, version: 1, fetches: [{ name: "messages", args: {} }] });
  state.result = { people: ids.slice(0, 80).map(id => ({ id })), message: ids.slice(70).map(id => `<@${id}><@&${id}><#${id}>`).join(" ") };
  const first = (await read())[0];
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

const form = (...fields: PageNode[]): PageNode => ({ t: "Form", p: { action: { lit: "save" } }, c: fields });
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

test("a page's member lookups fill at most half of the bot's action window, and its own events keep the rest", async () => {
  const fake = await new FakeRest().start();
  try {
    fake.handler = req => /^\/guilds\/\d+\/members\/\d+$/.test(req.path) ? { body: { user: { id: M, username: "alex", global_name: "Alex" }, nick: null, roles: [] } } : undefined;
    const directory = new MemoryBotDirectory();
    await directory.upsertBot({ id: "bot", name: "bot" });
    await directory.bind("bot", G, [C]);
    const limiter = new SendLimiter({ limit: 4 });
    const dispatcher = new Dispatcher({ db: {}, versions: { releasedMetadata: async () => null },
      discord: { rest: new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 }), applicationId: "500000000000000001", directory, limiter } } as any);
    const event = pageEvent({ bot: "bot", op: "data", name: "messages", args: {}, callId: "kit3-share-1" }, { user: { id: U, name: "Owner" }, rights: "manager", guild: { id: G, name: "Test" }, surface: "web", preview: false });
    for (let i = 0; i < 2; i++) assert.equal(await dispatcher.pageMember(event, {} as any, M), "Alex");
    await assert.rejects(dispatcher.pageMember(event, {} as any, M), (error: unknown) => error instanceof HostError && /own Discord actions come first/.test(error.message));
    assert.equal(fake.requests.length, 2, "the refused lookup never reached Discord");
    for (let i = 0; i < 2; i++) assert.ok(limiter.tryTake("bot"), "the bot's own actions still have their half");
    assert.equal(limiter.tryTake("bot"), false);
  } finally { await fake.stop(); }
});
