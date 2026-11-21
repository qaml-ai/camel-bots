import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DiscordApiError, DiscordRest, QueueFullError, RateLimitedError, globalAllowance, routeOf, type RequestOptions } from "../src/discord/rest.ts";
import { FakeRest } from "./discord/fakes.ts";

const fake = await new FakeRest().start();
after(() => fake.stop());
beforeEach(() => {
  fake.requests.length = 0;
  fake.handler = () => undefined;
});

const rest = (options: Partial<ConstructorParameters<typeof DiscordRest>[0]> = {}) => new DiscordRest({ token: "test-token", baseUrl: fake.url, ...options });
const C1 = "200000000000000001";
const C2 = "200000000000000002";
type ObservedCall = Parameters<NonNullable<RequestOptions["observe"]>>[0];

test("a request Discord is slow to answer fails by sendBy, not at the attempt's timeout; past it, none is sent", async () => {
  fake.handler = async () => { await new Promise(resolve => setTimeout(resolve, 2_000)); return { body: {} }; };
  const started = Date.now();
  await assert.rejects(rest().within({ sendBy: () => started + 200 }).delete(`/channels/${C1}`), /timed out after/);
  assert.ok(Date.now() - started < 1_500, `${Date.now() - started} ms`);
  const sent = fake.requests.length;
  await assert.rejects(rest().within({ sendBy: () => Date.now() - 1 }).delete(`/channels/${C2}`), RateLimitedError);
  assert.equal(fake.requests.length, sent);
});

test("routes keep the major parameter and collapse other ids and reaction emoji", () => {
  assert.deepEqual(routeOf("POST", `/channels/${C1}/messages`), { route: `POST /channels/${C1}/messages`, major: C1, interaction: false });
  assert.equal(routeOf("PATCH", `/channels/${C1}/messages/123456789012345678`).route, `PATCH /channels/${C1}/messages/:id`);
  assert.equal(routeOf("PUT", `/channels/${C1}/messages/123456789012345678/reactions/%F0%9F%91%8D/@me`).route, `PUT /channels/${C1}/messages/:id/reactions/:emoji`);
  assert.equal(routeOf("GET", "/applications/1234/guilds/5678/commands").route, "GET /applications/:id/guilds/5678/commands");
  for (const instance of ["i-abc", "i-def"]) {
    assert.deepEqual(routeOf("GET", `/applications/123/activity-instances/${instance}`),
      { route: "GET /applications/:id/activity-instances/:instance", major: "", interaction: false });
  }
  const hook = routeOf("PATCH", "/webhooks/1234/tok-en/messages/@original");
  assert.deepEqual(hook, { route: "PATCH /webhooks/1234/:token/messages/@original", major: "1234/tok-en", interaction: true });
});

test("sends the bot token, JSON and a user agent; returns the parsed body", async () => {
  fake.handler = () => ({ body: { id: "1", ok: true } });
  const out = await rest().post(`/channels/${C1}/messages`, { body: { content: "hi" } });
  assert.deepEqual(out, { id: "1", ok: true });
  const [req] = fake.requests;
  assert.equal(req!.headers.authorization, "Bot test-token");
  assert.match(String(req!.headers["user-agent"]), /^DiscordBot \(/);
  assert.deepEqual(req!.body, { content: "hi" });
});

test("a request is observed once on success or failure, with its route and time spent being sent", async () => {
  const calls: ObservedCall[] = [];
  const observe = (call: ObservedCall) => { calls.push(call); };
  const client = rest();
  fake.handler = () => ({ delayMs: 40, body: { id: "1" } });
  assert.deepEqual(await client.post(`/channels/${C1}/messages`, { body: {}, observe }), { id: "1" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.route, `POST /channels/${C1}/messages`);
  assert.ok(calls[0]!.sentMs >= 35);
  assert.ok(calls[0]!.ms >= calls[0]!.sentMs);

  fake.handler = () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } });
  await assert.rejects(client.get(`/channels/${C1}`, { observe }), DiscordApiError);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.route, `GET /channels/${C1}`);
  assert.ok(calls[1]!.sentMs > 0);
  assert.ok(calls[1]!.ms >= calls[1]!.sentMs);
});

test("within applies an observer and webhook routes hide their token, query and body", async () => {
  const calls: ObservedCall[] = [];
  const client = rest().within({ observe: call => { calls.push(call); } });
  await client.post("/webhooks/1234/private-token", { auth: false, query: { wait: true }, body: { content: "private content" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.route, "POST /webhooks/1234/:token");
  assert.doesNotMatch(JSON.stringify(calls), /private-token|private content|wait=true/);
});

test("a throwing observer changes neither the answer nor the failure", async () => {
  let observed = 0;
  const client = rest().within({ observe: () => { observed++; throw new Error("observer"); } });
  fake.handler = () => ({ body: { id: "1" } });
  assert.deepEqual(await client.get(`/channels/${C1}`), { id: "1" });
  fake.handler = () => ({ status: 403, body: {} });
  await assert.rejects(client.get(`/channels/${C1}`), DiscordApiError);
  assert.equal(observed, 2);
  assert.equal(client.pending, 0);
});

test("a per-route 429 waits retry_after, then retries", async () => {
  let n = 0;
  const calls: ObservedCall[] = [];
  fake.handler = () => (n++ === 0 ? { delayMs: 30, status: 429, headers: { "x-ratelimit-bucket": "b1", "x-ratelimit-scope": "user" }, body: { message: "slow", retry_after: 0.25, global: false } } : { delayMs: 30 });
  const started = Date.now();
  await rest().post(`/channels/${C1}/messages`, { body: {}, observe: call => { calls.push(call); } });
  assert.equal(fake.requests.length, 2);
  assert.ok(fake.requests[1]!.at - fake.requests[0]!.at >= 240, "waited for retry_after");
  assert.ok(Date.now() - started < 2000);
  assert.equal(calls.length, 1, "one observation for both attempts");
  assert.ok(calls[0]!.sentMs >= 55, "both attempts counted");
  assert.ok(calls[0]!.ms - calls[0]!.sentMs >= 240, "the retry wait wasn't time being sent");
});

test("an observed request's time apart from being sent includes its exhausted bucket's wait", async () => {
  fake.handler = () => ({ headers: { "x-ratelimit-bucket": "msg", "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "0.3" }, body: { id: "1" } });
  const client = rest();
  const calls: ObservedCall[] = [];
  await client.post(`/channels/${C1}/messages`, { body: {} });
  await client.post(`/channels/${C1}/messages`, { body: {}, observe: call => { calls.push(call); } });
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.ms - calls[0]!.sentMs >= 250, "the bucket's wait counted");
});

test("an exhausted bucket delays the next request in that route only", async () => {
  fake.handler = (r) => (r.path.includes(C1) ? { headers: { "x-ratelimit-bucket": "msg", "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "0.3" }, body: { id: "1" } } : undefined);
  const client = rest();
  await client.post(`/channels/${C1}/messages`, { body: {} });
  const t0 = Date.now();
  await client.post(`/channels/${C2}/messages`, { body: {} });
  assert.ok(Date.now() - t0 < 200, "another channel (major parameter) isn't held");
  await client.post(`/channels/${C1}/messages`, { body: {} });
  assert.ok(Date.now() - t0 >= 280, "the same channel waits for the reset");
});

test("requests in one route are sent one at a time", async () => {
  let inFlight = 0;
  let max = 0;
  fake.handler = async () => {
    max = Math.max(max, ++inFlight);
    await new Promise((r) => setTimeout(r, 30));
    inFlight--;
    return undefined;
  };
  const client = rest();
  await Promise.all(Array.from({ length: 4 }, () => client.post(`/channels/${C1}/messages`, { body: {} })));
  assert.equal(max, 1);
  max = 0;
  await Promise.all([C1, C2].map((c) => client.post(`/channels/${c}/messages`, { body: {} })));
  assert.equal(max, 2, "different routes run in parallel");
});

test("a global 429 holds every route", async () => {
  let first = true;
  fake.handler = (r) => {
    if (first && r.path.includes(C1)) {
      first = false;
      return { status: 429, headers: { "x-ratelimit-global": "true", "retry-after": "1" }, body: { message: "global", retry_after: 0.3, global: true } };
    }
    return undefined;
  };
  const client = rest();
  const a = client.post(`/channels/${C1}/messages`, { body: {} });
  await new Promise((r) => setTimeout(r, 50));
  const t0 = Date.now();
  await client.post(`/channels/${C2}/messages`, { body: {} });
  assert.ok(Date.now() - t0 >= 200, "the other route waited for the global reset");
  await a;
  assert.equal(fake.requests.length, 3);
});

test("interaction webhooks skip the global limit and send no bot token", async () => {
  let first = true;
  fake.handler = () => {
    if (first) {
      first = false;
      return { status: 429, body: { retry_after: 1, global: true } };
    }
    return undefined;
  };
  const client = rest({ maxRetries: 0 });
  await assert.rejects(client.get(`/channels/${C1}`), RateLimitedError);
  const t0 = Date.now();
  await client.patch("/webhooks/1234/some-token/messages/@original", { auth: false, body: { content: "x" } });
  assert.ok(Date.now() - t0 < 300);
  assert.equal(fake.requests.at(-1)!.headers.authorization, undefined);
});

test("the proactive global limit spaces bursts to N per second", async () => {
  const client = rest({ globalPerSecond: 5 });
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 7 }, (_, i) => client.get(`/channels/${2000000000000000 + i}`)));
  assert.ok(Date.now() - t0 >= 900, "the 6th and 7th requests waited for the window");
});

test("the global limit is shared: a process sends what its allowance says now (at least 1, at most the limit)", async () => {
  let allowance = 5;
  const client = rest({ globalPerSecond: 10, globalAllowance: () => allowance });
  assert.equal(client.globalPerSecond, 5);
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 7 }, (_, i) => client.get(`/channels/${2000000000000100 + i}`)));
  assert.ok(Date.now() - t0 >= 900, "the 6th and 7th requests waited: this process's allowance is 5 a second");
  assert.equal(client.globalSent, 7, "each counted, for the rate it publishes");
  allowance = 2.7;
  assert.equal(client.globalPerSecond, 2, "follows the allowance as it changes");
  allowance = 0;
  assert.equal(client.globalPerSecond, 1);
  allowance = 80;
  assert.equal(client.globalPerSecond, 10, "never past the limit");
  allowance = Number.NaN;
  assert.equal(client.globalPerSecond, 10, "an allowance that isn't a number leaves it whole");
});

test("globalAllowance: borrow what the others leave, less headroom; an even split among senders when all are busy", () => {
  assert.equal(globalAllowance(50, []), 50, "alone: all of it");
  assert.equal(globalAllowance(50, [0, 0, 0]), 40, "idle peers (gateways with quiet bots) take nothing; a fifth kept for them to grow into");
  assert.equal(globalAllowance(50, [5, 0.2]), 34.8, "what a busy peer uses is left to it");
  assert.equal(globalAllowance(50, [30, 20]), 50 / 3, "near the limit: an even split among the three sending");
  assert.equal(globalAllowance(50, [60]), 25, "peers over their part still leave this one its half");
});

test("gives up after maxRetries 429s", async () => {
  fake.handler = () => ({ status: 429, body: { retry_after: 0.01, global: false } });
  await assert.rejects(rest({ maxRetries: 2 }).get(`/channels/${C1}`), (e: unknown) => e instanceof RateLimitedError);
  assert.equal(fake.requests.length, 3);
});

test("fails fast instead of waiting past the deadline", async () => {
  fake.handler = () => ({ status: 429, body: { retry_after: 30, global: false } });
  const t0 = Date.now();
  await assert.rejects(rest({ deadlineMs: 500 }).get(`/channels/${C1}`), (e: unknown) => e instanceof RateLimitedError && e.retryAfterMs > 1000);
  assert.ok(Date.now() - t0 < 400);
});

test("a rate limit says whether it is Discord's global one (every request of the token) or one route's", async () => {
  fake.handler = () => ({ status: 429, body: { retry_after: 30, global: true } });
  const client = rest({ deadlineMs: 500, maxRetries: 0 });
  await assert.rejects(client.get(`/channels/${C1}`), (e: unknown) => e instanceof RateLimitedError && e.global);
  // Waiting it out would pass the deadline, on any route: global too.
  await assert.rejects(client.get(`/channels/${C2}`), (e: unknown) => e instanceof RateLimitedError && e.global);
  assert.equal(fake.requests.length, 1);
  fake.handler = () => ({ status: 429, body: { retry_after: 30, global: false } });
  const other = rest({ deadlineMs: 500, maxRetries: 0 });
  await assert.rejects(other.get(`/channels/${C1}`), (e: unknown) => e instanceof RateLimitedError && !e.global);
  await assert.rejects(other.get(`/channels/${C1}`), (e: unknown) => e instanceof RateLimitedError && !e.global);
});

test("times out a request Discord never answers", async () => {
  fake.handler = () => ({ hang: true });
  const calls: ObservedCall[] = [];
  const t0 = Date.now();
  await assert.rejects(rest({ timeoutMs: 200 }).get(`/channels/${C1}`, { observe: call => { calls.push(call); } }), /timed out after 200 ms/);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.route, `GET /channels/${C1}`);
  assert.ok(calls[0]!.sentMs >= 180, "the timed-out attempt counted");
});

test("the queue is bounded", async () => {
  fake.handler = () => ({ delayMs: 100 });
  const calls: ObservedCall[] = [];
  const client = rest({ maxQueue: 2 }).within({ observe: call => { calls.push(call); } });
  const a = client.get(`/channels/${C1}`);
  const b = client.get(`/channels/${C2}`);
  await assert.rejects(client.get(`/channels/${C1}`), QueueFullError);
  assert.equal(calls.length, 0, "a request refused at the queue isn't observed");
  assert.equal(client.pending, 2);
  await Promise.all([a, b]);
  assert.equal(calls.length, 2);
  assert.equal(client.pending, 0);
  await client.get(`/channels/${C1}`);
});

test("errors carry Discord's code; 5xx is retried for non-POST requests only", async () => {
  fake.handler = () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } });
  await assert.rejects(rest().post(`/channels/${C1}/messages`, { body: {} }), (e: unknown) => e instanceof DiscordApiError && e.status === 403 && e.code === 50013 && /Missing Permissions/.test(e.message));

  fake.requests.length = 0;
  let n = 0;
  fake.handler = () => (n++ < 1 ? { status: 502, body: {} } : undefined);
  await rest().get(`/channels/${C1}`);
  assert.equal(fake.requests.length, 2);

  fake.requests.length = 0;
  fake.handler = () => ({ status: 502, body: {} });
  await assert.rejects(rest().post(`/channels/${C1}/messages`, { body: {} }), DiscordApiError);
  assert.equal(fake.requests.length, 1, "a POST isn't retried: it may have been applied");
});

test("an interaction webhook Discord doesn't know yet (Unknown Webhook right after the ack) is tried again; others aren't", async () => {
  const unknown = { status: 404, body: { code: 10015, message: "Unknown Webhook" } };
  let n = 0;
  fake.handler = () => (n++ < 2 ? unknown : { body: { id: "9" } });
  const started = Date.now();
  assert.deepEqual(await rest().patch("/webhooks/1234/tok-en/messages/@original", { auth: false, body: { content: "hi" } }), { id: "9" });
  assert.equal(fake.requests.length, 3);
  assert.ok(Date.now() - started >= 700, "250 then 500 ms apart");

  fake.requests.length = 0;
  fake.handler = () => unknown;
  await assert.rejects(rest().post("/webhooks/1234/tok-en", { auth: false, body: { content: "hi" } }), (e: unknown) => e instanceof DiscordApiError && e.code === 10015);
  assert.equal(fake.requests.length, 4, "an expired token: three more tries, then its error");

  fake.requests.length = 0;
  fake.handler = () => ({ status: 404, body: { code: 10015, message: "Unknown Webhook" } });
  await assert.rejects(rest().post("/webhooks/1234", { body: {} }), DiscordApiError);
  assert.equal(fake.requests.length, 1, "not an interaction's webhook");
  fake.handler = () => ({ status: 404, body: { code: 10008, message: "Unknown Message" } });
  fake.requests.length = 0;
  await assert.rejects(rest().patch("/webhooks/1234/tok-en/messages/@original", { auth: false, body: {} }), DiscordApiError);
  assert.equal(fake.requests.length, 1, "another 404");
});

test("a patient client fails at once on a rate-limit wait longer than it may wait now, asked again as it waits", async () => {
  let patience = Infinity;
  const client = rest();
  const patient = client.patient(() => patience);
  assert.ok(patient instanceof DiscordRest);
  assert.equal(patient.pending, 0, "the rest of the client reads through");
  fake.handler = (r) => ({ headers: { "x-ratelimit-bucket": "msg", "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": r.path.includes(C1) ? "3" : "0.8" }, body: { id: "1" } });
  await patient.post(`/channels/${C1}/messages`, { body: {} });
  patience = 1_000;
  const t0 = Date.now();
  await assert.rejects(patient.post(`/channels/${C1}/messages`, { body: {} }),
    (e: unknown) => e instanceof RateLimitedError && e.impatient && /rate limited for \d+ ms: not waited for, as the bot's other events are waiting/.test(e.message));
  assert.ok(Date.now() - t0 < 200, "failed at once");
  assert.equal(fake.requests.length, 1, "never sent");
  // Patient enough: it waits, as the client always did.
  await patient.post(`/channels/${C2}/messages`, { body: {} });
  patience = Infinity;
  const t1 = Date.now();
  const waiting = patient.post(`/channels/${C2}/messages`, { body: {} });
  // Its patience runs out partway (its bot became backlogged): it stops waiting then.
  setTimeout(() => { patience = 100; }, 300);
  await assert.rejects(waiting, (e: unknown) => e instanceof RateLimitedError && e.impatient);
  assert.ok(Date.now() - t1 < 700, "stopped before the bucket reset");
  // The client itself, and a request that says otherwise, wait as before.
  await client.post(`/channels/${C2}/messages`, { body: {} });
  assert.ok(Date.now() - t1 >= 750, "waited for the reset");
});

test("a request's waits end by its waitBy: a rate limit or the requests ahead past it fail at once, saying the event would end first", async () => {
  fake.handler = () => ({ headers: { "x-ratelimit-bucket": "msg", "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "3" }, body: { id: "1" } });
  const client = rest();
  const bounded = client.within({ waitBy: Date.now() + 1_000 });
  await bounded.post(`/channels/${C1}/messages`, { body: {} });
  const t0 = Date.now();
  await assert.rejects(bounded.post(`/channels/${C1}/messages`, { body: {} }),
    (e: unknown) => e instanceof RateLimitedError && e.impatient && /rate limited for \d+ ms: not waited for, as the event would end first/.test(e.message));
  assert.ok(Date.now() - t0 < 200, "failed at once");
  assert.equal(fake.requests.length, 1, "never sent");
  // A request that says otherwise waits.
  const t1 = Date.now();
  await bounded.post(`/channels/${C1}/messages`, { body: {}, waitBy: undefined });
  assert.ok(Date.now() - t1 >= 2_500, "waited for the reset");

  // Behind a request that hangs in its route: it gives up at its waitBy, and the route keeps its order.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  fake.requests.length = 0;
  fake.handler = async (r) => {
    if ((r.body as { n: number }).n === 1) await held;
    return { body: {} };
  };
  const first = client.post(`/channels/${C2}/messages`, { body: { n: 1 } });
  const t2 = Date.now();
  const second = client.within({ waitBy: Date.now() + 300 }).post(`/channels/${C2}/messages`, { body: { n: 2 } });
  await assert.rejects(second, (e: unknown) => e instanceof RateLimitedError && /the event would end first/.test((e as Error).message));
  const took = Date.now() - t2;
  assert.ok(took >= 250 && took < 800, `${took} ms`);
  release();
  await first;
  assert.deepEqual(fake.requests.map(r => (r.body as { n: number }).n), [1]);
});

test("a patient request behind others in its route gives up past its patience, and the route keeps its order", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  fake.handler = async (r) => {
    if ((r.body as { n: number }).n === 1) await held;
    return { body: {} };
  };
  const client = rest();
  const first = client.post(`/channels/${C1}/messages`, { body: { n: 1 } });
  const second = client.patient(() => 200).post(`/channels/${C1}/messages`, { body: { n: 2 } });
  const third = client.post(`/channels/${C1}/messages`, { body: { n: 3 } });
  await assert.rejects(second, (e: unknown) => e instanceof RateLimitedError && e.impatient);
  assert.equal(fake.requests.length, 1, "the third still waits for the first");
  release();
  await Promise.all([first, third]);
  assert.deepEqual(fake.requests.map(r => (r.body as { n: number }).n), [1, 3]);
});
