// ER:LC's API (src/app/erlc.ts): one read for everything, shared for 5 s; PRC's rate limits and refusals; the feed's
// cursor over log entries. PRC faked at fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Erlc, KEY_REST_MS, newEntries, serverIdOf, type ErlcEntry } from "../src/app/erlc.ts";

const KEY = "privatePartAbc123-ServerIdXyz789";
const SERVER = {
  Name: "Tampa RP", OwnerId: 1, CoOwnerIds: [2], CurrentPlayers: 2, MaxPlayers: 40, JoinKey: "tampa", AccVerifiedReq: "Disabled", TeamBalance: true,
  Players: [{ Player: "Ana:10", Team: "Police", Callsign: "1A-01", Permission: "Server Moderator", WantedStars: 0, Location: { LocationX: 1, LocationZ: 2, PostalCode: "218", StreetName: "Park Street", BuildingNumber: "20" } }],
  Staff: { Admins: { 1: "Owner" }, Mods: { 10: "Ana" }, Helpers: {} },
  Queue: [30],
  JoinLogs: [{ Join: true, Timestamp: 100, Player: "Ana:10" }, { Join: false, Timestamp: 105, Player: "Ben:11" }],
  KillLogs: [{ Killer: "Ana:10", Killed: "Ben:11", Timestamp: 102 }],
  CommandLogs: [{ Player: "Ana:10", Command: ":h hi", Timestamp: 103 }],
  ModCalls: [{ Caller: "Ben:11", Moderator: null, Timestamp: 104 }],
  EmergencyCalls: [{ Team: "Police", Caller: 11, Players: [10], Position: [1, 2], StartedAt: 101, CallNumber: 7, Description: "robbery", PositionDescriptor: "Park Street" }],
  Vehicles: [{ Name: "Falcon", Owner: "Ana", Plate: "ABC", Texture: "", ColorHex: "#fff", ColorName: "White" }],
};

function prc(answer: (request: { method: string; path: string; headers: Headers; body: string }) => { status?: number; body?: unknown; headers?: Record<string, string> }) {
  const requests: Array<{ method: string; path: string; headers: Headers; body: string }> = [];
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const request = { method: init.method ?? "GET", path: url.pathname + url.search, headers: new Headers(init.headers), body: String(init.body ?? "") };
    requests.push(request);
    const reply = answer(request);
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: reply.headers ?? {} });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

test("a read asks once for everything, and gives the server, players, staff, queue, vehicles and its logs in order", async () => {
  let now = 0;
  const fake = prc(() => ({ body: SERVER }));
  const erlc = new Erlc({ base: "https://prc.test", fetch: fake.fetch, now: () => now, apiKey: "app-key" });
  const [a, b] = await Promise.all([erlc.snapshot(KEY, "ERLC_SERVER_KEY"), erlc.snapshot(KEY, "ERLC_SERVER_KEY")]);
  assert.equal(a, b);
  assert.equal(fake.requests.length, 1);
  assert.match(fake.requests[0]!.path, /^\/v2\/server\?Players=true&Staff=true&JoinLogs=true&Queue=true&KillLogs=true&CommandLogs=true&ModCalls=true&EmergencyCalls=true&Vehicles=true$/);
  assert.equal(fake.requests[0]!.headers.get("server-key"), KEY);
  assert.equal(fake.requests[0]!.headers.get("authorization"), "app-key");
  assert.equal(a.id, "ServerIdXyz789");
  assert.deepEqual(a.server, { name: "Tampa RP", ownerId: 1, coOwnerIds: [2], players: 2, maxPlayers: 40, joinKey: "tampa", accountVerification: "Disabled", teamBalance: true });
  assert.deepEqual(a.players[0], { name: "Ana", id: 10, team: "Police", permission: "Server Moderator", callsign: "1A-01", wantedStars: 0, location: { x: 1, z: 2, postal: "218", street: "Park Street", building: "20" } });
  assert.deepEqual(a.staff.mods, [{ id: 10, name: "Ana" }]);
  assert.deepEqual(a.queue, [30]);
  assert.deepEqual(a.logs.map(entry => entry.type), ["join", "emergency", "kill", "command", "modcall", "leave"]);
  assert.deepEqual(a.logs[0], { type: "join", at: 100_000, player: { name: "Ana", id: 10 } });
  now += 6_000;
  await erlc.snapshot(KEY, "ERLC_SERVER_KEY");
  assert.equal(fake.requests.length, 2, "asked again after 5 s");
  assert.equal(serverIdOf("nope"), null);
  await assert.rejects(erlc.snapshot("nope", "ERLC_SERVER_KEY"), /ERLC_SERVER_KEY doesn't hold an ER:LC server key/);
});

test("PRC's limits: a 429 stops the bucket for its whole Retry-After; a spent window waits for its reset; a key refused 3 times rests", async () => {
  let now = 1_000_000;
  let reply: { status?: number; body?: unknown; headers?: Record<string, string> } = { status: 429, body: { code: 4001, retry_after: 30 }, headers: { "retry-after": "30", "x-ratelimit-bucket": "command" } };
  const fake = prc(() => reply);
  const erlc = new Erlc({ base: "https://prc.test", fetch: fake.fetch, now: () => now });
  await assert.rejects(erlc.command(KEY, "K", ":h hi"), /rate limit for commands on this server is used up: try again in 30 s/);
  await assert.rejects(erlc.command(KEY, "K", ":h hi"), /try again in 30 s/);
  assert.equal(fake.requests.length, 1, "not asked again inside Retry-After");
  // Reads aren't in the command bucket.
  reply = { body: SERVER, headers: { "x-ratelimit-bucket": "unauthenticated-global", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 20) } };
  await erlc.snapshot(KEY, "K");
  now += 6_000;
  await assert.rejects(erlc.snapshot(KEY, "K"), /rate limit for ER:LC reads is used up: try again in 14 s/);
  now += 31_000;
  reply = { status: 403, body: { code: 2002, message: "Invalid server-key" } };
  for (let n = 0; n < 3; n++) await assert.rejects(erlc.snapshot(KEY, "ERLC_SERVER_KEY"), /PRC refused the ER:LC server key in ERLC_SERVER_KEY: it is wrong or was regenerated/);
  const asked = fake.requests.length;
  await assert.rejects(erlc.snapshot(KEY, "ERLC_SERVER_KEY"), /camel stopped using it for 10 min/);
  assert.equal(fake.requests.length, asked);
  // A new key for the server is tried at once; the old one after its rest.
  reply = { body: SERVER };
  await erlc.snapshot("newPrivatePart1-ServerIdXyz789", "ERLC_SERVER_KEY");
  now += KEY_REST_MS;
  await assert.rejects(erlc.command(KEY, "K", "h hi"), /starting with ":"/);
  assert.deepEqual(await erlc.command(KEY, "K", ":h hi"), { message: "Success" });
  assert.deepEqual(JSON.parse(fake.requests.at(-1)!.body), { command: ":h hi" });
  reply = { status: 422, body: { code: 3002 } };
  await assert.rejects(erlc.command(KEY, "K", ":h hi"), /the ER:LC server is offline/);
});

test("the feed's cursor: a first read delivers nothing; then only new entries, those of the same second told apart", () => {
  const join = (at: number, name: string): ErlcEntry => ({ type: "join", at, player: { name, id: at } });
  const first = newEntries([join(1000, "a"), join(2000, "b")], null);
  assert.deepEqual(first.entries, []);
  assert.equal(first.cursor.at, 2000);
  const second = newEntries([join(1000, "a"), join(2000, "b"), join(2000, "c"), join(3000, "d")], first.cursor);
  assert.deepEqual(second.entries.map(entry => entry.type === "join" && entry.player.name), ["c", "d"]);
  const third = newEntries([join(2000, "c"), join(3000, "d")], second.cursor);
  assert.deepEqual(third.entries, []);
  assert.deepEqual(third.cursor, second.cursor);
});
