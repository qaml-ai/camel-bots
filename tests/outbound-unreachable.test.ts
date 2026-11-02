import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { Outbound } from "../src/app/outbound.ts";

test("a host whose address can't be routed fails that fetch, and doesn't stop the node", { timeout: 20_000 }, async () => {
  const outbound = new Outbound({ timeoutMs: 5_000, resolve: async () => [{ address: "2606:4700::6810:e684", family: 6 }] });
  await assert.rejects(outbound.fetch("bot", "https://example.test/"), /fetch failed|No (complete )?response/);
});

test("a host with both address families is reached over IPv4", { timeout: 20_000 }, async t => {
  const server = createServer((_request, response) => response.end("ok")).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const outbound = new Outbound({ allowHttp: true, allow: ["127.0.0.1/32"], resolve: async () => [{ address: "2606:4700::6810:e684", family: 6 }, { address: "127.0.0.1", family: 4 }] });
  const answer = await outbound.fetch("bot", `http://example.test:${port}/`);
  assert.equal(answer.status, 200);
});
