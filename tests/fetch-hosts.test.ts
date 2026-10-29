import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { FetchHosts, fetchDomain, fetchHosts, pruneFetchHosts } from "../src/ops/fetch-hosts.ts";
import { Outbound } from "../src/app/outbound.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { testDatabase } from "./storage-helpers.ts";

test("domains keep only eTLD+1, normalize IDNs, and handle blocked IPs and local hosts", () => {
  for (const [url, domain] of [
    ["https://API.Example.CO.UK./private?token=secret", "example.co.uk"],
    ["https://a.b.github.io/x", "b.github.io"],
    ["https://食狮.com.cn/x", "xn--85x722f.com.cn"],
    ["https://127.0.0.1/x", "127.0.0.1"], ["https://[::1]/x", "::1"],
    ["https://localhost/x", "localhost"], ["bad url", null],
  ]) assert.equal(fetchDomain(url!), domain);
});

test("outbound counts completed responses, JSON HTML and blocked/DNS/network failures once", async () => {
  const counts = new FetchHosts();
  const server = createServer((req, res) => {
    if (req.url === "/disconnect") return req.socket.destroy();
    res.writeHead(Number(req.url!.slice(1)), { "content-type": "text/html; charset=utf-8" });
    res.end("<html>not json</html>");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const outbound = new Outbound({ allowHttp: true, allow: ["127.0.0.1/32"], fetchHosts: counts,
    resolve: async host => { if (host === "missing.example.com") throw new Error("DNS"); return [{ address: "127.0.0.1", family: 4 }]; } });
  try {
    for (const status of [200, 302, 401, 403, 429, 500, 404]) await outbound.fetch("bot", `http://api.example.com:${port}/${status}`, { headers: { Accept: "application/json" } });
    await outbound.fetch("bot", `http://api.example.com:${port}/200`);
    await assert.rejects(outbound.fetch("bot", `http://missing.example.com:${port}/200`));
    await assert.rejects(outbound.fetch("bot", `http://api.example.com:${port}/disconnect`));
    await assert.rejects(outbound.fetch("bot", "ftp://api.example.com/private"));
    await outbound.fetchBytes("builder:owner", `http://api.example.com:${port}/200`);
    const [row] = counts.snapshot();
    assert.equal(row.domain, "example.com");
    assert.equal(row.calls, 11);
    assert.equal(row.ok, 3);
    assert.equal(row.auth, 2);
    assert.equal(row.rate_limited, 1);
    assert.equal(row.server_error, 1);
    assert.equal(row.network_error, 3);
    assert.equal(row.html_for_json, 7);
    assert.equal(counts.snapshot().length, 1);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("UTC buckets flush additively across nodes, survive failure, exclude team, expire and cascade", async () => {
  const db = (await testDatabase()).pool();
  await db.query("insert into users(id, name) values ('owner', 'Owner'), ('team', 'Team'), ('pw_test', 'Operator')");
  await db.query("insert into app_bots(bot, owner) values ('bot', 'owner'), ('team-bot', 'team'), ('operator-bot', 'pw_test')");
  const a = new FetchHosts(), b = new FetchHosts();
  const yesterday = new Date(); yesterday.setUTCDate(yesterday.getUTCDate() - 1); yesterday.setUTCHours(23, 59, 59, 0);
  a.record("bot", "https://api.example.com/a?secret=hidden", { status: 200 }, yesterday);
  a.record("bot", "https://api.example.com", { status: 401 });
  b.record("bot", "https://example.com", { status: 429 });
  b.record("team-bot", "https://example.com", { status: 500 });
  b.record("operator-bot", "https://example.com", { status: 500 });
  await assert.rejects(a.flush({ query: async () => { throw new Error("unavailable"); } } as any));
  await Promise.all([a.flush(db), b.flush(db)]);
  await a.flush(db);
  const tool = opsTools(db, ["team"]).find(t => t.name === "fetch_hosts")!;
  assert.ok(tool, "fetch_hosts is an ops MCP tool");
  const { rows } = await tool.run(tool.input.parse({ days: 7 }));
  assert.equal((rows as any[]).length, 1);
  const row = (rows as any[])[0];
  assert.equal(row.calls, 3); assert.equal(row.bots, 1); assert.equal(row.owners, 1);
  assert.equal(row.auth_rate, 1 / 3); assert.equal(row.rate_limited_rate, 1 / 3);
  assert.equal(row.failure_rate, 2 / 3); assert.equal(row.first_seen, yesterday.toISOString());
  assert.equal((await fetchHosts(db, ["team"], 1))[0].calls, 2);
  assert.equal((await db.query("select count(*)::int n from bot_fetch_hosts where bot_id='bot'")).rows[0].n, 2);
  a.record("bot", "https://old.example.org", { status: 200 }, new Date(Date.now() - 31 * 86400_000));
  await a.flush(db); await pruneFetchHosts(db);
  assert.equal((await fetchHosts(db, [], 30)).some(r => r.domain === "example.org"), false);
  assert.equal((await db.query("select count(*)::int n from bot_fetch_hosts where domain='example.org'")).rows[0].n, 0);
  await db.query("delete from app_bots where bot='bot'");
  a.record("bot", "https://example.com", { status: 200 });
  await a.flush(db);
  assert.equal((await fetchHosts(db, ["team"], 30)).length, 0);
});

test("a flush in flight keeps new calls separate; a failed flush merges them back", async () => {
  const counts = new FetchHosts();
  const writes: Array<Array<{ calls: number }>> = [];
  let release!: () => void;
  const db = { query: async (_sql: string, values: string[]) => {
    writes.push(JSON.parse(values[0]));
    if (writes.length === 1) await new Promise<void>(resolve => { release = resolve; });
  } } as any;
  counts.record("bot", "https://api.example.com", { status: 200 });
  const first = counts.flush(db);
  counts.record("bot", "https://api.example.com", { status: 401 });
  const second = counts.flush(db);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(writes.map(rows => rows[0].calls), [1, 1]);
  assert.deepEqual(counts.snapshot(), []);
  counts.record("bot", "https://api.example.com", { status: 200 });
  await assert.rejects(counts.flush({ query: async () => {
    counts.record("bot", "https://api.example.com", { status: 500 });
    throw new Error("failed write");
  } } as any));
  assert.equal(counts.snapshot()[0].calls, 2);
  assert.equal(counts.snapshot()[0].ok, 1);
  assert.equal(counts.snapshot()[0].server_error, 1);
});
