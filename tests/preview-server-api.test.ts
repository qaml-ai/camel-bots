// GET and PUT /api/bots/:id/preview/server (docs/test-server-copy.md): which server a test channel copies, and picking
// one. The API alone, with Discord's list of servers and ServerCopies faked: no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { ApiError, notFound } from "../src/api/http.ts";
import type { CopyChoice, CopySource, ServerCopies } from "../src/app/server-copy.ts";
import { TEST_SERVER_EVENTS_PER_MINUTE, type TestServerCounter } from "../src/app/test-server-counts.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { DiscordApiError } from "../src/discord/rest.ts";

const OWNER = "100000000000000001", BOT = "200000000000000001";
const OWNED = "300000000000000001", ADMIN = "300000000000000002", UNMANAGED = "300000000000000003";
const GUILDS = [
  { id: OWNED, name: "Cozy Corner", icon: "cozy-icon", owner: true, permissions: "0" },
  { id: ADMIN, name: "Clubhouse", icon: null, owner: false, permissions: "8" },
  { id: UNMANAGED, name: "Visitors", icon: null, owner: false, permissions: "0" },
];
const COPYING = { guild: OWNED, name: "Cozy Corner", iconUrl: "https://cdn.example/cozy.png", chosen: false };

class FakeServerCopies implements ServerCopies {
  current: CopySource = { kind: "copy", ...COPYING };
  chosen: CopySource = { kind: "made-up", chosen: true };
  choiceValues: CopyChoice[] = [
    { guild: OWNED, name: "Cozy Corner", iconUrl: COPYING.iconUrl, ready: true },
    { guild: ADMIN, name: "Clubhouse", iconUrl: null, ready: false, addUrl: "https://discord.com/oauth2/authorize?guild_id=" + ADMIN },
  ];
  chooseCalls: Parameters<ServerCopies["choose"]>[] = [];
  choicesCalls: Parameters<ServerCopies["choices"]>[] = [];
  async source() { return this.current; }
  async read(): ReturnType<ServerCopies["read"]> { throw new Error("Unexpected read"); }
  async known(): Promise<CopyChoice[]> { throw new Error("Unexpected known"); }
  async choose(...args: Parameters<ServerCopies["choose"]>) {
    this.chooseCalls.push(args);
    return this.chosen;
  }
  async choices(...args: Parameters<ServerCopies["choices"]>) {
    this.choicesCalls.push(args);
    return this.choiceValues;
  }
}

function api(serverCopies?: ServerCopies, counting = true) {
  const counts: Parameters<TestServerCounter["add"]>[] = [];
  const testServers: TestServerCounter = { add: (...args) => { counts.push(args); } };
  const state: { session: { user: { id: string; name: string } } | null; tokenError?: Error; discordError?: Error } = { session: { user: { id: OWNER, name: "ana" } } };
  const handle = createApi({
    auth: {
      session: async () => state.session,
      accessToken: async (session: unknown) => { assert.equal(session, state.session); if (state.tokenError) throw state.tokenError; return "test-access"; },
      discord: async (token: string, path: string) => {
        assert.equal(token, "test-access");
        assert.equal(path, "/users/@me/guilds");
        if (state.discordError) throw state.discordError;
        return GUILDS;
      },
    },
    // Its owner's, or a shared bot's collaborator's (worked): here only its owner works on it.
    bots: Object.fromEntries(["owned", "worked"].map(name => [name, async (user: string, id: string) => { if (user !== OWNER || ![BOT, "200000000000000002"].includes(id)) throw notFound("No such bot"); return { bot: id, owner: user }; }])),
    ideas: {}, directory: {}, publicUrl: "https://bots.example",
    discord: { clientId: "400000000000000001", clientSecret: "test-secret" }, serverCopies, ...(counting ? { testServers } : {}),
  } as unknown as ApiConfig);
  const request = async (method: "GET" | "PUT" | "POST", body: unknown = { guild: null }, bot = BOT) => {
    const response = await handle(new Request(`https://bots.example/api/bots/${bot}/preview/server${method === "POST" ? "/events" : ""}`, {
      method, ...(method !== "GET" ? {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-requested-with": "fetch", origin: "https://bots.example" },
      } : {}),
    }));
    assert.ok(response);
    return response;
  };
  return { state, request, counts };
}

test("the test channel's server: 503 while copies are off, else the bot's owner only", async () => {
  const unavailable = api();
  const copies = new FakeServerCopies();
  const { state, request } = api(copies);
  for (const method of ["GET", "PUT"] as const) {
    const response = await unavailable.request(method);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "server_copies_unavailable");
    state.session = null;
    const signedOut = await request(method);
    assert.equal(signedOut.status, 401);
    assert.equal((await signedOut.json()).error.code, "unauthenticated");
    state.session = { user: { id: "100000000000000002", name: "ben" } };
    const otherOwner = await request(method);
    assert.equal(otherOwner.status, 404);
    assert.equal((await otherOwner.json()).error.code, "not_found");
  }
  assert.deepEqual(copies.choicesCalls, []);
  assert.deepEqual(copies.chooseCalls, []);
});

test("the test channel's server: what it copies, the servers they manage, and picking a ready one or the made-up server", async () => {
  const copies = new FakeServerCopies();
  const { request, counts } = api(copies);
  const response = await request("GET");
  assert.equal(response.status, 200);
  // The view has no problem or add link for a ready server.
  assert.deepEqual(await response.json(), { copying: COPYING, madeUpChosen: false, choices: copies.choiceValues });
  assert.deepEqual(copies.choicesCalls, [[OWNER, BOT, [
    { id: OWNED, name: "Cozy Corner", icon: "cozy-icon" },
    { id: ADMIN, name: "Clubhouse", icon: null },
  ]]]);
  const problem = "The bot isn't in Cozy Corner anymore";
  for (const chosen of [false, true]) {
    const tried = { name: "Cozy Corner", app: "camelBot", gone: true };
    copies.current = { kind: "made-up", chosen, problem, tried };
    const madeUp = await request("GET");
    assert.equal(madeUp.status, 200);
    assert.deepEqual(await madeUp.json(), { copying: null, problem, tried, madeUpChosen: false, choices: copies.choiceValues });
  }
  const notManager = { name: "Cozy Corner", app: "camelBot", gone: false, notManager: true as const };
  copies.current = { kind: "made-up", chosen: true, problem: "You don't manage Cozy Corner anymore", tried: notManager };
  assert.deepEqual(await (await request("GET")).json(), {
    copying: null, problem: copies.current.problem, tried: notManager, madeUpChosen: false, choices: copies.choiceValues,
  });

  // PUT uses the source returned by choose, rather than the earlier source.
  copies.chosen = { kind: "copy", ...COPYING, chosen: true };
  const selected = await request("PUT", { guild: OWNED });
  assert.equal(selected.status, 200);
  assert.deepEqual(copies.chooseCalls, [[OWNER, BOT, OWNED]]);
  assert.deepEqual(await selected.json(), { copying: { ...COPYING, chosen: true }, madeUpChosen: false, choices: copies.choiceValues });
  copies.chosen = { kind: "made-up", chosen: true };
  const madeUp = await request("PUT", { guild: null });
  assert.equal(madeUp.status, 200);
  assert.deepEqual(copies.chooseCalls, [[OWNER, BOT, OWNED], [OWNER, BOT, null]]);
  assert.deepEqual(await madeUp.json(), { copying: null, madeUpChosen: true, choices: copies.choiceValues });

  // Refused requests never choose a server.
  for (const [guild, status, code] of [[UNMANAGED, 403, "not_a_manager"], [ADMIN, 409, "not_added"], ["abc", 400, "invalid_request"]] as const) {
    const refused = await request("PUT", { guild });
    assert.equal(refused.status, status);
    const { error } = await refused.json();
    assert.equal(error.code, code);
    if (status === 409) assert.equal(error.addUrl, copies.choiceValues[1].addUrl);
    assert.deepEqual(copies.chooseCalls, [[OWNER, BOT, OWNED], [OWNER, BOT, null]]);
  }
  assert.deepEqual(counts, [
    ["picker_server", { owner: OWNER, bot: BOT, actor: "" }],
    ["picker_made_up", { owner: OWNER, bot: BOT, actor: "" }],
  ]);
});

test("GET keeps the source when managed servers fail; PUT still checks them", async t => {
  t.mock.method(console, "error", () => {});
  for (const status of [403, 429, 500]) {
    const copies = new FakeServerCopies();
    const { state, request } = api(copies);
    if (status === 403) state.tokenError = new ApiError(403, "discord_required", "Sign in with Discord");
    else state.discordError = new DiscordApiError("GET", "/users/@me/guilds", status, {});
    const response = await request("GET");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { copying: COPYING, madeUpChosen: false, choices: [] });
    copies.current = { kind: "made-up", chosen: true, problem: "You don't manage Cozy Corner anymore", tried: { name: "Cozy Corner", app: "camelBot", gone: false, notManager: true } };
    const failed = await request("GET");
    assert.equal(failed.status, 200);
    assert.deepEqual(await failed.json(), { copying: null, problem: copies.current.problem, tried: copies.current.tried, madeUpChosen: false, choices: [] });
    assert.deepEqual(copies.choicesCalls, []);
    const refused = await request("PUT", { guild: OWNED });
    assert.ok(refused.status >= 400);
    if (status === 403) assert.equal((await refused.json()).error.code, "discord_required");
    assert.deepEqual(copies.chooseCalls, []);
  }
});


test("picker events: the owner only, two kinds, and counting works without server copies", async () => {
  const { state, request, counts } = api();
  for (const kind of ["picker_opened", "picker_add_clicked"]) {
    const response = await request("POST", { kind });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
  }
  const expected = ["picker_opened", "picker_add_clicked"].map(kind => [kind, { owner: OWNER, bot: BOT, actor: "" }]);
  assert.deepEqual(counts, expected);
  const invalid = await request("POST", { kind: "picker_server" });
  assert.equal(invalid.status, 400);
  state.session = { user: { id: "100000000000000002", name: "ben" } };
  assert.equal((await request("POST", { kind: "picker_opened" })).status, 404);
  assert.equal((await request("POST", {})).status, 404, "ownership is checked before the body");
  state.session = null;
  assert.equal((await request("POST", {})).status, 401);
  assert.deepEqual(counts, expected);
  const off = api(undefined, false);
  assert.equal((await off.request("POST", { kind: "picker_opened" })).status, 204);
  assert.deepEqual(off.counts, []);
});

test("picker events limit a person's events across bots and record limitHit", async t => {
  const minute = 1_800_000_000_000;
  const now = t.mock.method(Date, "now", () => minute);
  t.mock.method(console, "log", () => {});
  takeLimitHits();
  const { request, counts } = api();
  for (let i = 0; i < TEST_SERVER_EVENTS_PER_MINUTE; i++) {
    assert.equal((await request("POST", { kind: "picker_opened" })).status, 204);
  }
  const response = await request("POST", { kind: "picker_add_clicked" }, "200000000000000002");
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "60");
  assert.deepEqual((await response.json()).error, { code: "rate_limited", message: "Too many at once. Try again in a minute.", retryAfter: 60 });
  assert.equal(counts.length, TEST_SERVER_EVENTS_PER_MINUTE);
  assert.deepEqual(takeLimitHits(), [{ limit: "test_server_events", bot: "200000000000000002", owner: OWNER, value: TEST_SERVER_EVENTS_PER_MINUTE, n: 1 }]);
  now.mock.mockImplementation(() => minute + 60_000);
  assert.equal((await request("POST", { kind: "picker_opened" })).status, 204);
});
