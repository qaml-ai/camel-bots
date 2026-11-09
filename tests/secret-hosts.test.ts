import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Outbound } from "../src/app/outbound.ts";
import { EventSecrets } from "../src/runtime/secrets.ts";
import { normalizeSecretHosts } from "../src/shared/secret-hosts.ts";

test("secret hosts validate and normalize", () => {
  assert.deepEqual(normalizeSecretHosts([" API.Stripe.COM. ", "api.stripe.com", "*.example.com"]), ["api.stripe.com", "*.example.com"]);
  assert.deepEqual(normalizeSecretHosts(["8.8.8.8", "[2001:4860:4860::8888]"]), ["8.8.8.8", "[2001:4860:4860::8888]"]);
  for (const invalid of [["*"], ["https://api.stripe.com"], ["api.stripe.com:443"], ["a..com"], ["foo.*.com"], [""], ["com"], ["*.com"], ["co.uk"], ["*.co.uk"], ["localhost"], ["127.0.0.1"], ["127.1"], ["0x7f.1"], ["[::1]"], ["[fc00::1]"], ["[fe80::1]"], ["[::ffff:127.0.0.1]"], ["[2002:7f00:1::]"]]) assert.throws(() => normalizeSecretHosts(invalid));
});

test("secrets check every request, including Basic credentials and wildcard boundaries", async () => {
  let opened = 0;
  const event = new EventSecrets({ names: async () => ["STRIPE_KEY"], values: async () => ({}), load: async () => (opened++, { STRIPE_KEY: { value: "test-private-key", hosts: ["api.stripe.com", "*.example.com"], inBody: true, shared: false } }) });
  const { STRIPE_KEY: key } = await event.load();
  for (const host of ["evil.com", "example.com", "badexample.com", "api.stripe.com.evil.com"]) {
    await assert.rejects(event.fill({ url: `https://${host}`, headers: { authorization: `Basic ${Buffer.from(`id:${key}`).toString("base64")}` } }), /secret STRIPE_KEY is only for api.stripe.com/);
  }
  assert.equal(opened, 4);
  for (const host of ["api.stripe.com", "sub.example.com", "a.b.example.com"]) assert.equal((await event.fill({ url: `https://${host}/?key=${key}`, body: key })).body, "test-private-key");
  assert.equal(opened, 7);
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
  const event = new EventSecrets({ names: async () => ["KEY"], values: async () => ({}), load: async () => ({ KEY: { value: "private-key", hosts: ["api.example"], inBody: false, shared: false } }) });
  const { KEY } = await event.load();
  try {
    const request = await event.fill({ url: `http://api.example:${(server.address() as { port: number }).port}/`, headers: { authorization: KEY! } });
    const response = await outbound.fetch("bot", request.url, { headers: request.headers });
    assert.equal(response.status, 302);
    assert.equal(heard.length, 1);
    await assert.rejects(event.fill({ url: response.headers.location!, headers: { authorization: KEY! } }), /only for api.example/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});


test("legacy secrets only fetch without collaborators; explicit non-fetch secrets never fetch", async () => {
  const policy = { value: "private-key", hosts: null as string[] | null, inBody: false, shared: false };
  const event = new EventSecrets({ names: async () => ["KEY"], values: async () => ({ KEY: policy.value }), load: async () => ({ KEY: { ...policy } }) });
  const { KEY } = await event.load();
  assert.equal((await event.fill({ url: "https://api.example/", headers: { key: KEY! } })).headers!.key, policy.value);
  policy.shared = true;
  await assert.rejects(event.fill({ url: "https://api.example/", headers: { key: KEY! } }), /owner must add its hosts in Settings → Secrets.*shared bot/);
  assert.equal(await event.key(KEY!), policy.value); // HMAC does not send the key anywhere.
  policy.shared = false;
  policy.hosts = [];
  await assert.rejects(event.fill({ url: "https://api.example/", headers: { key: KEY! } }), /has no hosts/);
});

test("body substitution is opt-in and every fetch reads current value and policy", async () => {
  const policy = { value: "private-key", hosts: ["api.example"], inBody: false, shared: false };
  let reads = 0;
  const event = new EventSecrets({ names: async () => ["KEY"], values: async () => ({}), load: async () => (reads++, { KEY: { ...policy } }) });
  const { KEY } = await event.load();
  await assert.rejects(event.fill({ url: "https://api.example/", body: KEY }), /not allowed in the request body/);
  assert.equal((await event.fill({ url: `https://api.example/${KEY}?key=${KEY}`, headers: { key: KEY! } })).headers!.key, "private-key");
  policy.inBody = true;
  policy.value = "rotated-key";
  assert.equal((await event.fill({ url: "https://api.example/", body: KEY })).body, "rotated-key");
  policy.hosts = ["other.example"];
  await assert.rejects(event.fill({ url: "https://api.example/", body: KEY }), /only for other.example/);
  assert.equal(reads, 4);
  assert.equal(event.hide("private-key rotated-key"), "[hidden: secret KEY] [hidden: secret KEY]");
});

test("secrets cannot alter URL authority or fragments", async () => {
  const policy = { value: "safe@evil", hosts: [] as string[], inBody: false, shared: false };
  const event = new EventSecrets({ names: async () => ["KEY"], values: async () => ({}), load: async () => ({ KEY: policy }) });
  const { KEY } = await event.load();
  const url = `https://${KEY}.example.com/path`;
  policy.hosts = [new URL(url).hostname];
  await assert.rejects(event.fill({ url }), /only in URL paths or queries/);
  await assert.rejects(event.fill({ url: `https://api.example/#${KEY}` }), /only in URL paths or queries/);
});
