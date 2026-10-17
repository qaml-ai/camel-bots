// The pool abandons a dead database in seconds: connections that can't be made, ones that stop answering, and ones
// whose backend is terminated (a failover) fail fast, are dropped rather than reused, and never crash the process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, connect, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { connectionLost, createPool, transaction } from "../src/db.ts";

const DATABASE = process.env.TEST_DATABASE_URL;
const skip = DATABASE ? false : "TEST_DATABASE_URL is not set";

/** A TCP relay to Postgres that can go dark: it keeps every connection open and drops what either side sends. */
async function relay(target: URL) {
  let dark = false;
  let accepted = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer(client => {
    accepted++;
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const socket of [client, upstream]) { sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket)); }
    client.on("data", chunk => { if (!dark) upstream.write(chunk); });
    upstream.on("data", chunk => { if (!dark) client.write(chunk); });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.toString(),
    get accepted() { return accepted; },
    dark(on: boolean) { dark = on; },
    async close() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); },
  };
}

async function elapsed<T>(work: Promise<T>): Promise<{ ms: number; error?: unknown }> {
  const started = Date.now();
  try { await work; return { ms: Date.now() - started }; }
  catch (error) { return { ms: Date.now() - started, error }; }
}

test("the pool's defaults: 5 s to connect, keepalive, a client-side bound past the server's statement timeout", () => {
  const options = (createPool("postgres://u:p@127.0.0.1:1/db") as unknown as { options: Record<string, unknown> }).options;
  assert.equal(options.connectionTimeoutMillis, 5_000);
  assert.equal(options.keepAlive, true);
  assert.equal(options.statement_timeout, 30_000);
  assert.equal(options.query_timeout, 35_000);
});

test("connectionLost: network and server-going-away errors, not a statement's own", () => {
  const coded = (code: string, message = "x") => Object.assign(new Error(message), { code });
  for (const error of [coded("ECONNREFUSED"), coded("ETIMEDOUT"), coded("ECONNRESET"), coded("57P01", "terminating connection due to administrator command"),
    coded("08006"), new Error("Connection terminated unexpectedly"), new Error("Query read timeout"), new Error("timeout exceeded when trying to connect"),
    new AggregateError([coded("ETIMEDOUT")], "")]) {
    assert.equal(connectionLost(error), true, String((error as Error).message || (error as { code?: string }).code));
  }
  for (const error of [coded("23505", "duplicate key"), coded("57014", "canceling statement due to statement timeout"), coded("40001"), new Error("nope"), "text", null]) {
    assert.equal(connectionLost(error), false, String(error));
  }
});

test("a database that accepts connections and never answers fails the query in about the connect timeout", async () => {
  const sockets: Socket[] = [];
  const server = createServer(socket => { sockets.push(socket); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const db = createPool(`postgres://u:p@127.0.0.1:${(server.address() as AddressInfo).port}/db`, { connectionTimeoutMillis: 300 });
  try {
    const { ms, error } = await elapsed(db.query("select 1"));
    assert.ok(error, "the query failed");
    assert.equal(connectionLost(error), true, (error as Error).message);
    assert.ok(ms < 2_000, `failed after ${ms} ms`);
  } finally {
    await db.end();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test("a connection that goes dark mid-transaction fails it within the query timeout, and the pool connects again", { skip }, async () => {
  const proxy = await relay(new URL(DATABASE!));
  const db = createPool(proxy.url, { max: 1, query_timeout: 500 });
  try {
    assert.equal((await db.query("select 1 as one")).rows[0].one, 1);
    proxy.dark(true);
    const { ms, error } = await elapsed(transaction(db, sql => sql.query("select 2")));
    assert.ok(error, "the transaction failed");
    assert.equal(connectionLost(error), true, (error as Error).message);
    // One query timeout for `begin`, and none for a rollback on a connection already known lost.
    assert.ok(ms < 1_500, `failed after ${ms} ms`);
    proxy.dark(false);
    // With one connection allowed, a dark client handed out again would hang this until the test times out.
    const { ms: again, error: stillFailing } = await elapsed(db.query("select 3 as three"));
    assert.equal(stillFailing, undefined);
    assert.ok(again < 1_000, `answered after ${again} ms`);
    assert.equal(proxy.accepted, 2, "a new connection, not the dark one");
  } finally {
    await db.end().catch(() => {});
    await proxy.close();
  }
});

test("a backend terminated between a transaction's statements (a failover) fails it without crashing, and the next query works", { skip }, async () => {
  const db = createPool(DATABASE!, { max: 1 });
  const admin = new pg.Client({ connectionString: DATABASE });
  await admin.connect();
  try {
    const { error } = await elapsed(transaction(db, async sql => {
      const pid = (await sql.query("select pg_backend_pid() as pid")).rows[0].pid;
      await admin.query("select pg_terminate_backend($1)", [pid]);
      // The connection's 'error' arrives while no query is running: unheard, it would crash the process.
      await new Promise(resolve => setTimeout(resolve, 200));
      await sql.query("select 1");
    }));
    assert.ok(error, "the transaction failed");
    assert.equal(connectionLost(error), true, (error as Error).message);
    assert.equal((await db.query("select 4 as four")).rows[0].four, 4);
  } finally {
    await admin.end();
    await db.end();
  }
});
