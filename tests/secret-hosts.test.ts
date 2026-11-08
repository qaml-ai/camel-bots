import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Outbound } from "../src/app/outbound.ts";
import { EventSecrets } from "../src/runtime/secrets.ts";
import { normalizeSecretHosts } from "../src/shared/secret-hosts.ts";

test("secret hosts validate and normalize", () => {
  assert.deepEqual(normalizeSecretHosts([" API.Stripe.COM. ", "api.stripe.com", "*.example.com"]), ["api.stripe.com", "*.example.com"]);
  for (const invalid of [[], ["*"], ["https://api.stripe.com"], ["api.stripe.com:443"], ["a..com"], ["foo.*.com"], [""]]) assert.throws(() => normalizeSecretHosts(invalid));
});

test("secrets check every request before opening, including Basic credentials and wildcard boundaries", async () => {
  let opened = 0;
  const event = new EventSecrets({ names: async () => ["STRIPE_KEY"], values: async () => (opened++, { STRIPE_KEY: "test-private-key" }), hosts: async () => ({ STRIPE_KEY: ["api.stripe.com", "*.example.com"] }) });
  const { STRIPE_KEY: key } = await event.load();
  for (const host of ["evil.com", "example.com", "badexample.com", "api.stripe.com.evil.com"]) {
    await assert.rejects(event.fill({ url: `https://${host}`, headers: { authorization: `Basic ${Buffer.from(`id:${key}`).toString("base64")}` } }), /secret STRIPE_KEY is only for api.stripe.com/);
  }
  assert.equal(opened, 0);
  for (const host of ["api.stripe.com", "sub.example.com", "a.b.example.com"]) assert.equal((await event.fill({ url: `https://${host}/?key=${key}`, body: key })).body, "test-private-key");
  assert.equal(opened, 1);
  await assert.rejects(event.fill({ url: "https://evil.com", body: key }), /only for/);
  assert.equal((await event.fill({ url: "https://evil.com", body: "no placeholder" })).body, "no placeholder");
});

test("a filled secret cannot follow a redirect to another host", async () => {
  const heard: string[] = [];
  const server = createServer((req, res) => {
    heard.push(req.headers.host!);
    res.writeHead(302, { location: `http://evil.example:${(server.address() as { port: number }).port}/collect` });
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const outbound = new Outbound({ allowHttp: true, allow: ["127.0.0.1/32"], resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
  const event = new EventSecrets({ names: async () => ["KEY"], values: async () => ({ KEY: "private-key" }), hosts: async () => ({ KEY: ["api.example"] }) });
  const { KEY } = await event.load();
  try {
    const request = await event.fill({ url: `http://api.example:${(server.address() as { port: number }).port}/`, headers: { authorization: KEY! } });
    const response = await outbound.fetch("bot", request.url, { headers: request.headers });
    assert.equal(response.status, 302);
    assert.equal(heard.length, 1);
    await assert.rejects(event.fill({ url: response.headers.location!, headers: { authorization: KEY! } }), /only for api.example/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
