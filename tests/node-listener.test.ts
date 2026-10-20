// Serving a fetch-style handler from node:http (src/discord/http.ts): what the handler's Response says reaches the
// client as it said it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { nodeListener } from "../src/discord/http.ts";

test("every Set-Cookie of a response reaches the client, each on its own, beside the other headers", async () => {
  const server = createServer(nodeListener(async () => {
    const response = new Response(null, { status: 302, headers: { location: "/", "set-cookie": "a=1; Path=/; HttpOnly" } });
    response.headers.append("set-cookie", "b=2; Path=/auth; Max-Age=0");
    return response;
  }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { redirect: "manual" });
  assert.equal(answer.status, 302);
  assert.equal(answer.headers.get("location"), "/");
  assert.deepEqual(answer.headers.getSetCookie(), ["a=1; Path=/; HttpOnly", "b=2; Path=/auth; Max-Age=0"]);
});
