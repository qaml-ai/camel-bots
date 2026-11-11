import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi } from "../src/api/api.ts";
import { Bots, PREVIEW_PEOPLE, previewPagePeople } from "../src/api/bots.ts";
import { ApiError } from "../src/api/http.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import { DiscordApiError, DiscordTimeoutError } from "../src/discord/rest.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";

const G = "100000000000000001", C = "200000000000000001", PRIVATE = "200000000000000002", UNKNOWN = "200000000000000003";
const U = "300000000000000001", M = "300000000000000002", R = "800000000000000001";
const field = (name: string, type: string, extra: object = {}): PageNode => ({ t: "Field", p: { name: { lit: name }, type: { lit: type }, ...extra } });
const message = (of: object): PageNode => ({ t: "Message", p: { of } } as unknown as PageNode);
const tree = (root: PageNode): PageTree => ({ v: 1, kit: 3, id: "index", title: { lit: "Test" }, access: "member", refresh: "off", data: [{ name: "messages", args: {} }], methods: ["save"], configKeys: [], sourceHash: "test", root });

function serving() {
  const state = { rights: "owner" as "owner" | "manager" | "member", pages: [] as PageTree[], result: null as unknown, events: [] as any[], lookups: [] as string[], listCalls: [] as string[], failure: "" };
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
    configChannels: async () => { state.listCalls.push("channels"); if (state.failure === "channels") throw new ApiError(503, "discord_unavailable", "Couldn't reach Discord."); return channels; },
    configRoles: async () => { state.listCalls.push("roles"); if (state.failure === "roles") throw new ApiError(503, "discord_unavailable", "Couldn't reach Discord."); return roles; },
    previewConfigTargets: async () => ({ channels: [{ id: "100000000000000002", name: "general", kind: "text" as const, category: null }], roles: [{ id: "100000000000000010", name: "Moderator", color: 0 }], members: previewPagePeople(session.user) }),
  };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: state.rights, guild: { id: G, name: "Test" } }) };
  const api = createApi({ publicUrl: "https://example.test", bots, auth: { session: async () => session }, guildAccess: access } as any);
  const request = async (path: string, input?: object) => {
    const res = (await api(new Request(`https://example.test/api/bots/pages/pages${path}`, input ? { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "fetch" }, body: JSON.stringify(input) } : {})))!;
    return { status: res.status, body: await res.json() as any };
  };
  let sequence = 0;
  const call = (args: object, scope: object = {}) => request("/call", { guild: G, preview: false, version: 1, id: `kit3-call-${++sequence}`, method: "save", args, ...scope });
  const read = (scope: object = {}) => request("/data", { guild: G, preview: false, version: 1, fetches: [{ name: "messages", args: {} }], ...scope });
  return { state, bots, access, session, call, read, request };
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
  for (const [failure, args] of [["channels", { channel: C }], ["roles", { role: R }], ["member", { person: M }]] as const) {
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
      requests.push(path); if (path.endsWith("/channels")) return [];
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
  const searched = new URL(requests[1], "https://discord.test");
  assert.equal(searched.pathname, `/guilds/${G}/members/search`);
  assert.equal(searched.searchParams.get("query"), "Al & S"); assert.equal(searched.searchParams.get("limit"), "25");
  // A Discord id answers that one member, or nobody when they are not in the server.
  const byId: string[] = [];
  const one = new Bots({ db: {}, admin: { directory: { bot: async () => ({ app: "own-app" }) }, apps: { client: async () => ({ rest: { get: async (path: string) => {
    byId.push(path); if (path.endsWith("/channels")) return [];
    if (path.endsWith(`/members/${U}`)) return { nick: null, user: { id: U, username: "one", global_name: "One", avatar: null } };
    throw new DiscordApiError("GET", path, 404, { code: 10007, message: "Unknown Member" });
  } } }) } } } as any);
  assert.deepEqual(await one.configMembers(G, "bot", U), [{ id: U, name: "One", username: "one", avatar: null }]);
  assert.deepEqual(await one.configMembers(G, "bot", M), []);
  assert.ok(byId.every(path => !path.includes("/members/search")), "an id is looked up, not searched");
  error = new DiscordTimeoutError("search", 1000);
  await assert.rejects(actual.configMembers(G, "bot", "a"), (error: any) => error.status === 503 && error.code === "discord_unavailable");
});
