import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ChatGptLinks, type OwnerSession } from "./chatgpt-links.ts";
import {
  consentScopes,
  newLinkChallenge,
  type ChatGptOAuthProvider,
  type ChatGptScope,
  type LinkChallenge,
  type VerifiedIdentity,
} from "./chatgpt-oauth.ts";

const cookieName = "__Host-chatgpt-link";
type Flow = {
  owner: string;
  sessionId: string;
  expires: number;
  scopes: ChatGptScope[];
  challenge?: LinkChallenge;
  identity?: VerifiedIdentity;
};
const fail = (message: string, statusCode: number) =>
  Object.assign(Error(message), { statusCode });
const cookie = (req: FastifyRequest) =>
  req.headers.cookie
    ?.split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(cookieName + "="))
    ?.slice(cookieName.length + 1);
const html = (title: string, body: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><main><h1>${title}</h1>${body}<p id="status" role="status"></p></main><script src="/chatgpt/connect.js" defer></script></html>`;
const script = `
const status = document.querySelector('#status');
async function post(path, payload) {
  const s = await fetch('/api/session').then(r => {
    if (!r.ok) throw Error('Sign in to Camel Bots and retry');
    return r.json();
  });
  const r = await fetch(path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': s.csrf },
    body: JSON.stringify(payload) });
  const v = await r.json();
  if (!r.ok) throw Error(v.error || 'Account linking failed');
  return v;
}
async function connections() {
  const list = document.querySelector('#connections');
  if (!list) return;
  const r = await fetch('/api/chatgpt/connections');
  if (!r.ok) throw Error('Unable to load connections');
  const data = await r.json(); list.replaceChildren();
  for (const c of data.connections) {
    const li = document.createElement('li');
    li.textContent = c.scopes.join(', ') + ' — ' + (c.active ? 'active' : 'disconnected');
    if (c.active) {
      const b = document.createElement('button'); b.textContent = 'Disconnect';
      b.addEventListener('click', async () => {
        b.disabled = true;
        try { await post('/api/chatgpt/connections/' + encodeURIComponent(c.id) + '/revoke', {}); await connections(); }
        catch (e) { status.textContent = e.message; b.disabled = false; }
      }); li.append(b);
    }
    list.append(li);
  }
}
connections().catch(e => { status.textContent = e.message; });
const form = document.querySelector('form');
if (form) form.addEventListener('submit', async e => {
  e.preventDefault(); const button = form.querySelector('button'); button.disabled = true;
  try {
    const state = new URL(location.href).searchParams.get('state');
    const scopes = [...form.querySelectorAll('input[name=scope]:checked')].map(i => i.value);
    const payload = state ? { state, acknowledgeAccountWide: true,
      confirmDeployment: form.confirmDeployment?.checked === true } : { scopes };
    const v = await post(state ? '/api/chatgpt/link/consent' : '/api/chatgpt/link/start', payload);
    if (v.authorizationUrl) location.assign(v.authorizationUrl);
    else { form.remove(); status.textContent = 'Account linked. Authorize a fresh connection in ChatGPT. This link expires in 30 days.'; }
  } catch (e) { status.textContent = e.message; button.disabled = false; }
});
`;

export function registerChatGptConsent(
  app: FastifyInstance,
  options: {
    origin: string;
    provider: ChatGptOAuthProvider;
    links: ChatGptLinks;
    authorize: (req: FastifyRequest, mutation?: boolean) => OwnerSession;
    listingUrl?: string;
  },
) {
  const { origin, provider, links, authorize } = options,
    db = links.store.db;
  const protect = (req: FastifyRequest, mutation = false) => {
    if (
      req.headers.host !== new URL(origin).host ||
      (mutation && req.headers.origin !== origin) ||
      (req.headers.origin !== undefined && req.headers.origin !== origin)
    )
      throw fail("Invalid account-link origin", 403);
  };
  const consume = (state: string, req: FastifyRequest) => {
    if (cookie(req) !== state) throw fail("Account-link browser changed", 403);
    const row = db
      .prepare("SELECT json FROM chatgpt_link_flows WHERE id=? AND expires>?")
      .get(state, Date.now()) as { json: string } | undefined;
    if (!row) throw fail("Account-link request expired; restart linking", 400);
    db.prepare("DELETE FROM chatgpt_link_flows WHERE id=?").run(state);
    const flow = JSON.parse(row.json) as Flow;
    links.assertSession(flow);
    return flow;
  };
  const save = (state: string, flow: Flow) =>
    db
      .prepare("INSERT INTO chatgpt_link_flows VALUES(?,?,?,?,?)")
      .run(
        state,
        flow.owner,
        flow.sessionId,
        JSON.stringify(flow),
        flow.expires,
      );
  app.get("/chatgpt/connect.js", async (_req, reply) =>
    reply.type("text/javascript").send(script),
  );
  app.get("/chatgpt/connect", async (req, reply) => {
    protect(req);
    authorize(req);
    const listing = options.listingUrl
      ? `<p><a href="${options.listingUrl}" rel="noopener noreferrer">Open in ChatGPT</a></p>`
      : "";
    return reply
      .type("text/html")
      .send(
        html(
          "Connect Camel Bots to ChatGPT",
          `<p>First prove your authorization-provider identity, then consent to account-wide access to this signed-in Camel account. Source, tests and hosting remain subject to Camel quotas. No paid coding inference is included.</p>${listing}<form><label><input type="checkbox" name="scope" value="read" checked>Read bots, source and connected bot profile metadata</label><br><label><input type="checkbox" name="scope" value="write" checked>Write source and run bounded tests</label><br><label><input type="checkbox" name="scope" value="deploy">Publish, stop and reconcile existing authorized hosting</label><p><button>Choose provider account</button></p></form><h2>Connections</h2><ul id="connections"></ul>`,
        ),
      );
  });
  app.post("/api/chatgpt/link/start", async (req, reply) => {
    protect(req, true);
    const signed = authorize(req, true);
    links.assertSession(signed);
    const { scopes } = z
      .object({ scopes: consentScopes })
      .strict()
      .parse(req.body);
    db.prepare("DELETE FROM chatgpt_link_flows WHERE expires<=?").run(
      Date.now(),
    );
    const count = db
      .prepare("SELECT count(*) n FROM chatgpt_link_flows WHERE owner=?")
      .get(signed.owner) as { n: number };
    const total = db
      .prepare("SELECT count(*) n FROM chatgpt_link_flows")
      .get() as { n: number };
    if (count.n >= 5 || total.n >= 1000)
      throw fail("Too many pending account links", 429);
    const challenge = newLinkChallenge(),
      state = challenge.state;
    save(state, { ...signed, scopes, challenge, expires: Date.now() + 600000 });
    try {
      const authorizationUrl = await provider.begin(challenge);
      links.assertSession(signed);
      if (new URL(authorizationUrl).protocol !== "https:") throw Error();
      // Dedicated Lax flow cookie supports the provider redirect without changing sign-in cookies.
      reply.header(
        "Set-Cookie",
        `${cookieName}=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`,
      );
      return { authorizationUrl };
    } catch {
      db.prepare("DELETE FROM chatgpt_link_flows WHERE id=?").run(state);
      throw fail("Account-link provider unavailable", 503);
    }
  });
  app.get("/api/chatgpt/link/callback", async (req, reply) => {
    protect(req);
    try {
      const url = new URL(req.url, origin);
      if (url.searchParams.getAll("state").length !== 1) throw Error();
      const state = z
        .string()
        .regex(/^[A-Za-z0-9_-]{20,128}$/)
        .parse(url.searchParams.get("state"));
      const flow = consume(state, req);
      if (!flow.challenge || flow.identity) throw Error();
      // Keep a processing marker so revocation during provider I/O also cancels
      // this flow. A replay cannot exchange the same code twice.
      save(state, { ...flow, challenge: undefined });
      const identity = await provider.finish(url, flow.challenge);
      if (
        identity.issuer !== provider.issuer ||
        !identity.subject ||
        identity.subject.length > 1024
      )
        throw Error();
      links.assertSession(flow);
      const updated = db
        .prepare(
          "UPDATE chatgpt_link_flows SET json=? WHERE id=? AND expires>?",
        )
        .run(
          JSON.stringify({ ...flow, challenge: undefined, identity }),
          state,
          Date.now(),
        );
      if (updated.changes !== 1) throw Error();
      // Same-origin script restores Strict browser session cookies for explicit consent POST.
      const deploy = flow.scopes.includes("deploy");
      return reply
        .type("text/html")
        .send(
          html(
            "Confirm account-wide access",
            `<p>This provider account will access all bots owned by your currently signed-in Camel account. Selected permissions: ${flow.scopes.join(", ")}.</p><p>Disconnect prevents future calls; accepted work may finish. Signing out of the website keeps this independent connection active.</p><form>${deploy ? '<label><input type="checkbox" name="confirmDeployment" required>I permit publication, stopping and reconciliation on existing authorized hosting.</label>' : ""}<p><button>Allow account-wide access</button></p></form>`,
          ),
        );
    } catch {
      throw fail("Account-link verification failed; restart linking", 400);
    }
  });
  app.post("/api/chatgpt/link/consent", async (req, reply) => {
    protect(req, true);
    const signed = authorize(req, true);
    const input = z
      .object({
        state: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/),
        acknowledgeAccountWide: z.literal(true),
        confirmDeployment: z.boolean().optional(),
      })
      .strict()
      .parse(req.body);
    const flow = consume(input.state, req);
    if (
      !flow.identity ||
      flow.owner !== signed.owner ||
      flow.sessionId !== signed.sessionId
    )
      throw fail("Account-link session changed", 403);
    if (flow.scopes.includes("deploy") && input.confirmDeployment !== true)
      throw fail("Deployment permission requires separate consent", 403);
    const link = links.consent(signed, flow.identity, flow.scopes);
    reply.header(
      "Set-Cookie",
      `${cookieName}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
    );
    return { id: link.id, scopes: flow.scopes, expiresAt: link.expires };
  });
  app.get("/api/chatgpt/connections", async (req) => {
    protect(req);
    return { connections: links.list(authorize(req).owner) };
  });
  app.post("/api/chatgpt/connections/:id/revoke", async (req) => {
    protect(req, true);
    const signed = authorize(req, true);
    z.object({}).strict().parse(req.body);
    links.revoke(
      signed.owner,
      z
        .string()
        .uuid()
        .parse((req.params as { id: string }).id),
    );
    return { ok: true };
  });
}
