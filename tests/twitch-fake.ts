// Twitch faked at its HTTP boundary (its token endpoint and the Helix calls camel makes), and EventSub's messages
// signed as Twitch signs them: for tests/twitch.test.ts and tests/twitch-node.test.ts.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

export const SECRET = "eventsub-secret-0123456789";
export const CALLBACK = "https://bots.example/webhooks/twitch";

export interface FakeSubscription { id: string; status: string; type: string; condition: { broadcaster_user_id: string }; transport: { method: string; callback: string }; created_at: string }

/** Twitch's token endpoint and the Helix calls Twitch makes, in memory. */
export class FakeTwitch {
  users = new Map<string, { id: string; login: string; display_name: string }>();
  subscriptions: FakeSubscription[] = [];
  calls: string[] = [];
  #next = 1;
  /** Ratelimit-Remaining to answer with. */
  remaining = 790;
  /** Subscriptions past the app's total cost: Twitch's 429. */
  full = false;
  user(login: string, id: string) { this.users.set(login, { id, login, display_name: login.toUpperCase() }); }
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    this.calls.push(`${method} ${url.pathname}${url.search}`);
    const json = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "ratelimit-remaining": String(this.remaining), "ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 30) } });
    if (url.pathname === "/oauth2/token") return json({ access_token: "app-token", expires_in: 5_000_000, token_type: "bearer" });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer app-token");
    assert.equal(new Headers(init?.headers).get("client-id"), "client-id");
    const all = (name: string) => url.searchParams.getAll(name);
    const byId = (id: string) => [...this.users.values()].find(user => user.id === id);
    if (url.pathname === "/helix/users") {
      const found = [...all("login").map(login => this.users.get(login)), ...all("id").map(byId)].filter(Boolean);
      return json({ data: found.map(user => ({ ...user, description: "", profile_image_url: `https://img/${user!.login}.png`, broadcaster_type: "affiliate", created_at: "2020-01-01T00:00:00Z" })) });
    }
    if (url.pathname === "/helix/channels") return json({ data: all("broadcaster_id").map(id => ({ broadcaster_id: id, title: `${byId(id)?.login} streams`, game_name: "Chess", tags: ["en"], broadcaster_language: "en" })) });
    if (url.pathname === "/helix/streams") return json({ data: all("user_id").map(byId).filter(Boolean).map(user => ({ id: "77", user_id: user!.id, user_login: user!.login, user_name: user!.display_name, game_name: "Chess", type: "live", title: "Live!", viewer_count: 42, started_at: "2026-10-29T10:00:00Z", thumbnail_url: "https://thumb/live_user_x-{width}x{height}.jpg", tags: [], language: "en", is_mature: false })) });
    if (url.pathname === "/helix/clips") return json({ data: [{ id: "c1", url: "https://clips.twitch.tv/c1", title: "clutch", creator_name: "ana", view_count: 9, created_at: "2026-10-28T00:00:00Z", thumbnail_url: "https://thumb/c1.jpg", duration: 29.6 }] });
    if (url.pathname === "/helix/videos") return json({ data: [{ id: "v1", url: "https://www.twitch.tv/videos/v1", title: "past", type: "archive", created_at: "2026-10-27T00:00:00Z", duration: "1h2m3s", view_count: 5, thumbnail_url: "https://thumb/v1-%{width}x%{height}.jpg" }] });
    if (url.pathname === "/helix/eventsub/subscriptions" && method === "POST") {
      if (this.full) return json({ message: "subscription cost exceeded" }, 429);
      const body = JSON.parse(String(init!.body));
      assert.equal(body.transport.secret, SECRET);
      if (this.subscriptions.some(sub => sub.type === body.type && sub.condition.broadcaster_user_id === body.condition.broadcaster_user_id && sub.transport.callback === body.transport.callback)) return json({ message: "subscription already exists" }, 409);
      const made: FakeSubscription = { id: `sub-${this.#next++}`, status: "webhook_callback_verification_pending", type: body.type, condition: body.condition, transport: { method: "webhook", callback: body.transport.callback }, created_at: new Date().toISOString() };
      this.subscriptions.push(made);
      return json({ data: [made], total: this.subscriptions.length, total_cost: 0, max_total_cost: 10000 }, 202);
    }
    if (url.pathname === "/helix/eventsub/subscriptions" && method === "DELETE") {
      const before = this.subscriptions.length;
      this.subscriptions = this.subscriptions.filter(sub => sub.id !== url.searchParams.get("id"));
      return json(null, before === this.subscriptions.length ? 404 : 204);
    }
    if (url.pathname === "/helix/eventsub/subscriptions") return json({ data: this.subscriptions, pagination: {} });
    return json({ message: "not found" }, 404);
  };
  wanted(): string[] {
    return this.subscriptions.map(sub => `${sub.type}:${sub.condition.broadcaster_user_id}`).sort();
  }
}

/** A message as Twitch signs it. */
export function signed(type: string, body: unknown, { id = `msg-${Math.random()}`, at = new Date().toISOString(), secret = SECRET, url = CALLBACK } = {}): Request {
  const text = JSON.stringify(body);
  const signature = `sha256=${createHmac("sha256", secret).update(id + at + text).digest("hex")}`;
  return new Request(url, {
    method: "POST", body: text,
    headers: { "twitch-eventsub-message-id": id, "twitch-eventsub-message-timestamp": at, "twitch-eventsub-message-signature": signature, "twitch-eventsub-message-type": type, "content-type": "application/json" },
  });
}
