import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer as tcpServer } from "node:net";
import { createServer as httpServer } from "node:http";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { Games, GAME_LIMITS, gameQuery } from "../src/games/status.ts";
import { MAGIC, SourcePackets, frame, varint, parseMinecraft, parseBedrock, parseSource, parseSourcePlayers, parseFivem, rawFields } from "../src/games/protocols.ts";
import { Outbound } from "../src/app/outbound.ts";

const fixture = (name: string) => Buffer.from(readFileSync(new URL(`./fixtures/games/${name}.hex`, import.meta.url), "utf8").trim(), "hex");
const local = () => new Outbound({ allow: ["127.0.0.1/32"] });
const query = { kind: "minecraft" as const, host: "127.0.0.1" };
const split = (b: Buffer, index: number) => Buffer.concat([Buffer.from("feffffff0100000002", "hex"), Buffer.from([index]), Buffer.from([0, 4]), b]);

test("byte fixtures: Java fragmented framing, chat MOTD and player sample", () => {
  const b = fixture("minecraft");
  for (let n = 0; n < b.length; n++) assert.equal(parseMinecraft(b.subarray(0, n)), undefined);
  const result = parseMinecraft(b)!;
  assert.equal(result.motd, "Hello world"); assert.equal(result.players.online, 2); assert.equal(result.players.sample![0].name, "Alex");
  assert.throws(() => parseMinecraft(Buffer.from("ffffffff7f", "hex")), /VarInt/);
  assert.throws(() => parseMinecraft(Buffer.concat([varint(100000), Buffer.from([0])])), /size/);
  assert.throws(() => parseMinecraft(Buffer.from([2, 0, 100])), /length/);
});
test("byte fixtures: Bedrock pong identity, bounds and MOTD", () => {
  const b = fixture("bedrock"), result = parseBedrock(b, Buffer.from("12345678"));
  assert.equal(result.name, "Bedrock Server"); assert.equal(result.players.max, 10); assert.equal(result.map, "World");
  assert.throws(() => parseBedrock(b, Buffer.alloc(8)), /pong/);
  for (let n = 0; n < b.length; n++) assert.throws(() => parseBedrock(b.subarray(0, n)));
  const bad = Buffer.from(b); bad[17] ^= 1; assert.throws(() => parseBedrock(bad), /pong/);
});
test("byte fixtures: Source INFO, player names, split order and duplicates", () => {
  const b = fixture("source"), result = parseSource(b);
  assert.equal(result.name, "Game Server"); assert.equal(result.map, "de_dust2"); assert.equal(result.raw!.port, 27015);
  assert.deepEqual(parseSourcePlayers(fixture("players")), [{ name: "Alex" }]);
  for (let n = 0; n < b.length - 3; n++) assert.throws(() => parseSource(b.subarray(0, n)));
  const packets = new SourcePackets(), mid = Math.floor(b.length / 2);
  assert.equal(packets.add(split(b.subarray(mid), 1)), undefined);
  assert.equal(packets.add(split(b.subarray(mid), 1)), undefined);
  assert.deepEqual(packets.add(split(b.subarray(0, mid), 0)), b);
  const compressed = split(b, 0); compressed[7] = 128;
  assert.throws(() => new SourcePackets().add(compressed), /Compressed/);
});
test("FiveM normalization excludes identifiers, and raw fields stay bounded", () => {
  const result = parseFivem({ server: "FXServer", vars: { sv_projectName: "Roleplay", sv_maxClients: "64", secret: "excluded" }, resources: ["chat"] }, [{ name: "Alex", identifiers: ["license:excluded"], endpoint: "private" }]);
  assert.equal(result.name, "Roleplay"); assert.equal(result.players.max, 64);
  assert.doesNotMatch(JSON.stringify(result), /excluded|endpoint/);
  const raw = rawFields(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [String(i), "x".repeat(10000)])));
  assert.ok(Buffer.byteLength(JSON.stringify(raw)) <= 8192);
});
test("refuses all fetch-private IP families and mixed DNS answers before any connect", async () => {
  for (const host of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "172.16.1.1", "192.168.0.1", "100.64.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2002:7f00:1::"]) {
    await assert.rejects(new Games().status("bot", "owner", { ...query, host }), /refuses/);
  }
  const games = new Games({ resolve: async () => [{ address: "1.1.1.1", family: 4 }, { address: "10.0.0.1", family: 4 }] });
  await assert.rejects(games.status("b", "o", { ...query, host: "mixed.example", port: 25565 }), /refuses/);
});
test("invalid query shapes cannot choose URLs, arbitrary protocols or invalid ports", () => {
  for (const input of [null, {}, { ...query, kind: "constructor" }, { ...query, host: "http://example.com" }, { ...query, host: "example.com:80" }, { ...query, host: "127.1" , port: 0 }, { ...query, port: 65536 }, { ...query, port: 1.1 }, { ...query, port: 22 }, { ...query, port: 1023 }]) assert.throws(() => gameQuery(input));
  assert.equal(gameQuery({ ...query, port: 1024 }).port, 1024);
});
test("Minecraft TCP, pinned DNS, shared cache, expiry and independent returned values", async t => {
  let connections = 0, resolutions = 0, clock = 0;
  const server = tcpServer(socket => { connections++; socket.once("data", () => { socket.write(fixture("minecraft").subarray(0, 2)); socket.end(fixture("minecraft").subarray(2)); }); });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const port = (server.address() as any).port;
  const games = new Games({ policy: local(), now: () => clock, resolve: async () => { resolutions++; return [{ address: "127.0.0.1", family: 4 }]; } });
  const q = { ...query, host: "game.example", port };
  const [a, b] = await Promise.all([games.status("a", "o", q), games.status("b", "p", q)]);
  assert.equal(a.online, true); assert.equal(b.online, true); assert.equal(connections, 1); assert.equal(resolutions, 1);
  a.players.online = 999; assert.equal((await games.status("c", "o", q)).players.online, 2);
  clock += GAME_LIMITS.cacheMs + 1; await games.status("a", "o", q); assert.equal(connections, 2);
});
test("Minecraft SRV pinning, private target refusal, explicit port bypass", async t => {
  const server = tcpServer(s => s.once("data", () => s.end(fixture("minecraft"))));
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const port = (server.address() as any).port;
  let lookups = 0;
  const games = new Games({ policy: local(), resolve: async () => [{ address: "127.0.0.1", family: 4 }], srv: async name => { assert.equal(name, "_minecraft._tcp.game.example"); lookups++; return [{ name: "target.example", port, priority: 0, weight: 1 }]; } });
  assert.equal((await games.status("b", "o", { ...query, host: "game.example" })).online, true);
  assert.equal((await games.status("b", "o", { ...query, host: "game.example", port })).online, true); assert.equal(lookups, 1);
  const denied = new Games({ resolve: async host => [{ address: host === "private.example" ? "10.0.0.1" : "1.1.1.1", family: 4 }], srv: async () => [{ name: "private.example", port: 25565, priority: 0, weight: 1 }] });
  await assert.rejects(denied.status("b", "o", { ...query, host: "game.example" }), /refuses/);
  // An SRV answer can't send the query to a service port either.
  let resolved = 0;
  const lowPort = new Games({ policy: local(), resolve: async () => (resolved++, [{ address: "127.0.0.1", family: 4 }]), srv: async () => [{ name: "target.example", port: 22, priority: 0, weight: 1 }] });
  assert.equal((await lowPort.status("b", "o", { ...query, host: "game.example" })).online, false); assert.equal(resolved, 0);
});
test("Bedrock UDP sends the RakNet ping and verifies its echoed nonce", async t => {
  const server = createSocket("udp4"); server.bind(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  server.on("message", (b, peer) => {
    assert.equal(b[0], 1); assert.deepEqual(b.subarray(9, 25), MAGIC);
    const reply = fixture("bedrock"); b.copy(reply, 1, 1, 9); server.send(reply, peer.port, peer.address);
  });
  assert.equal((await new Games({ policy: local() }).status("b", "o", { kind: "bedrock", host: "127.0.0.1", port: server.address().port })).online, true);
});
test("Source challenges INFO and PLAYER, assembles split packets", async t => {
  const server = createSocket("udp4"); server.bind(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  let requests = 0;
  server.on("message", (b, peer) => {
    requests++;
    if (!b.subarray(-4).equals(Buffer.from("01020304", "hex"))) server.send(Buffer.from("ffffffff4101020304", "hex"), peer.port, peer.address);
    else if (b[4] === 0x54) { const f = fixture("source"); server.send(split(f.subarray(20), 1), peer.port, peer.address); server.send(split(f.subarray(0, 20), 0), peer.port, peer.address); }
    else { assert.equal(b.length, 9); server.send(fixture("players"), peer.port, peer.address); }
  });
  const result = await new Games({ policy: local() }).status("b", "o", { kind: "source", host: "127.0.0.1", port: server.address().port });
  assert.equal(result.online, true); assert.equal(result.players.sample![0].name, "Alex"); assert.equal(requests, 4);
});
test("FiveM fixed HTTP paths, no redirects, bounded bodies", async t => {
  let large = false, redirect = false; const paths: string[] = [];
  const server = httpServer((req, res) => { paths.push(req.url!); if (redirect) { res.writeHead(302, { location: "http://169.254.169.254/" }); res.end(); } else res.end(large ? "x".repeat(70000) : JSON.stringify(req.url === "/info.json" ? { server: "FXServer", vars: { sv_projectName: "City", sv_maxClients: "32" } } : [{ name: "Sam" }])); });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const q = { kind: "fivem", host: "127.0.0.1", port: (server.address() as any).port };
  assert.equal((await new Games({ policy: local() }).status("b", "o", q)).online, true);
  assert.deepEqual(paths.sort(), ["/info.json", "/players.json"]);
  large = true; assert.equal((await new Games({ policy: local() }).status("b", "o", q)).online, false);
  large = false; redirect = true; assert.equal((await new Games({ policy: local() }).status("b", "o", q)).online, false);
  assert.ok(paths.every(p => p === "/info.json" || p === "/players.json"));
});
test("DNS and sockets share deadline; offline cache and per-bot/owner/global limits", async () => {
  let resolved = 0;
  const games = new Games({ timeoutMs: 10, resolve: async () => { resolved++; return new Promise(() => {}); } });
  const q = { ...query, host: "silent.example", port: 25565 };
  assert.equal((await games.status("b", "o", q)).online, false);
  for (let i = 1; i < 60; i++) await games.status("b", "o", q);
  await assert.rejects(games.status("b", "o", q), /rate limit/); assert.equal(resolved, 1);
  // Refused calls count nowhere: the bot over its limit above spent none of its owner's or the node's.
  for (let i = 0; i < 240; i++) await games.status(`b${i}`, "o", q);
  await assert.rejects(games.status("another", "o", q), /rate limit/);
  for (let i = 0; i < 700; i++) await games.status(`other${i}`, `o${i}`, q);
  await assert.rejects(games.status("last", "last", q), /rate limit/);
});

test("captured public Java response remains parseable without network access", () => {
  const result = parseMinecraft(fixture("minecraft-live"));
  assert.equal(result?.online, true);
  assert.equal(result?.version, "Requires MC 1.8 / 1.21");
  assert.ok(result!.players.max > 0);
});

test("node limits bound uncached DNS work and concurrent queries", async () => {
  let clock = 0, starts = 0;
  const games = new Games({ now: () => clock, timeoutMs: 20, resolve: async () => { starts++; return new Promise(() => {}); } });
  const pending = Array.from({ length: 32 }, (_, i) => games.status(`b${i}`, `o${i}`, { ...query, host: `h${i}.example`, port: 25565 }));
  await assert.rejects(games.status("extra", "extra", { ...query, host: "extra.example", port: 25565 }), /busy/);
  await Promise.all(pending); assert.equal(starts, 32);
  for (let i = 32; i < 300; i++) {
    const result = await games.status(`b${i}`, `o${i}`, { ...query, host: `h${i}.example`, port: 25565 });
    assert.equal(result.online, false);
  }
  await assert.rejects(games.status("last", "last", { ...query, host: "last.example", port: 25565 }), /rate limit/);
  clock = 60_001;
  assert.equal((await games.status("last", "last", { ...query, host: "last.example", port: 25565 })).online, false);
});

test("captured public Bedrock pong remains parseable without network access", () => {
  const status = parseBedrock(fixture("bedrock-live"));
  assert.equal(status.online, true);
  assert.ok(status.players.max > 0);
  assert.ok(status.motd);
});

test("default and explicit default ports share a cache except Java's SRV mode", async () => {
  let resolutions = 0;
  const games = new Games({ timeoutMs: 5, resolve: async () => { resolutions++; throw new Error("No DNS record"); } });
  for (const kind of ["bedrock", "source", "fivem"] as const) {
    const port = { bedrock: 19132, source: 27015, fivem: 30120 }[kind];
    await games.status("b", "o", { kind, host: "game.example" });
    await games.status("b", "o", { kind, host: "GAME.EXAMPLE.", port });
  }
  assert.equal(resolutions, 3);
});
