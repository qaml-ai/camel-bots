// GET and PUT /api/bots/:id/preview/server (docs/test-server-copy.md): which server a test channel copies, and picking
// one. The API alone, with Discord's list of servers and ServerCopies faked: no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { notFound } from "../src/api/http.ts";
import type { CopyChoice, CopySource, ServerCopies } from "../src/app/server-copy.ts";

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

function api(serverCopies?: ServerCopies) {
  const state: { session: { user: { id: string; name: string } } | null } = { session: { user: { id: OWNER, name: "ana" } } };
  const handle = createApi({
    auth: {
      session: async () => state.session,
      accessToken: async (session: unknown) => { assert.equal(session, state.session); return "test-access"; },
      discord: async (token: string, path: string) => {
        assert.equal(token, "test-access");
        assert.equal(path, "/users/@me/guilds");
        return GUILDS;
      },
    },
    bots: { owned: async (user: string, id: string) => { if (user !== OWNER || id !== BOT) throw notFound("No such bot"); } },
    ideas: {}, directory: {}, publicUrl: "https://bots.example",
    discord: { clientId: "400000000000000001", clientSecret: "test-secret" }, serverCopies,
  } as unknown as ApiConfig);
  const request = async (method: "GET" | "PUT", body: unknown = { guild: null }) => {
    const response = await handle(new Request(`https://bots.example/api/bots/${BOT}/preview/server`, {
      method, ...(method === "PUT" ? {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-requested-with": "fetch", origin: "https://bots.example" },
      } : {}),
    }));
    assert.ok(response);
    return response;
  };
  return { state, request };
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
  const { request } = api(copies);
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
    copies.current = { kind: "made-up", chosen, problem };
    const madeUp = await request("GET");
    assert.equal(madeUp.status, 200);
    assert.deepEqual(await madeUp.json(), { copying: null, problem, madeUpChosen: chosen, choices: copies.choiceValues });
  }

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
});
