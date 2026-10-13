// GitHub faked at its REST API, for the triage tools (src/ops/triage-github.ts): a `fetch` that answers what a GitHub
// App installation may call about one repository's issues, and nothing else. It follows GitHub's rules where the tools
// rely on them:
// - POST /app/installations/:id/access_tokens takes the App's JWT (RS256, signed with its private key, `iss` its id,
//   not expired, at most ten minutes long) and answers a token good for an hour; every other call takes that token;
// - an issue's `labels` on create or PATCH replace its labels whole; a label that does not exist is made;
// - GET /issues filters by label, state and `since`, 100 a page; a closed issue has a `state_reason`;
// - errors are `{ message }`.
// Every request is recorded (`calls`), with what it carried as authorization (`bearers`), so tests can say what was
// written and that no token reached a log or an answer.
import { createVerify, generateKeyPairSync, randomBytes } from "node:crypto";

export interface FakeIssue {
  number: number; state: "open" | "closed"; state_reason: string | null; title: string; body: string; labels: string[];
  comments: string[]; created_at: string; updated_at: string;
}
export interface FakeGitHubCall { method: string; path: string; body: any }

export function fakeGitHub(options: { appId?: string; installationId?: string; repo?: string } = {}) {
  const appId = options.appId ?? "123456";
  const installationId = options.installationId ?? "7654321";
  const repo = options.repo ?? "qaml-ai/camel-bots";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  // PKCS#1, as GitHub's downloaded .pem is.
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
  const issues = new Map<number, FakeIssue>();
  const labels = new Set<string>();
  const calls: FakeGitHubCall[] = [];
  const bearers: string[] = [];
  const tokens = new Map<string, number>();
  const given: string[] = [];
  const tokenRequests: any[] = [];
  const faults: Array<{ method: string; path: RegExp; status: number; headers?: Record<string, string> }> = [];
  let next = 1;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const view = (issue: FakeIssue) => ({
    number: issue.number, state: issue.state, state_reason: issue.state_reason, title: issue.title, body: issue.body,
    labels: issue.labels.map(name => ({ name })), html_url: `https://github.com/${repo}/issues/${issue.number}`, created_at: issue.created_at, updated_at: issue.updated_at,
  });
  const appJwt = (jwt: string) => {
    const [header, payload, signature] = jwt.split(".");
    if (!header || !payload || !signature) return false;
    if (!createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, "base64url"))) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const now = Math.floor(Date.now() / 1000);
    return claims.iss === appId && claims.exp > now && claims.exp - claims.iat <= 600 && claims.iat <= now;
  };

  const fetcher: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const bearer = /^Bearer (.+)$/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1] ?? "";
    bearers.push(bearer);
    calls.push({ method, path: `${path}${url.search}`, body });
    const fault = faults.findIndex(entry => entry.method === method && entry.path.test(path));
    if (fault >= 0) {
      const { status, headers } = faults.splice(fault, 1)[0]!;
      return json(status, { message: status === 403 ? "You have exceeded a secondary rate limit" : "Server Error" }, headers);
    }
    if (method === "POST" && path === `/app/installations/${installationId}/access_tokens`) {
      if (!appJwt(bearer)) return json(401, { message: "A JSON web token could not be decoded" });
      tokenRequests.push(body);
      const token = `ghs_${randomBytes(18).toString("hex")}`;
      tokens.set(token, Date.now() + 3600_000);
      given.push(token);
      return json(201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: body?.permissions ?? {} });
    }
    const prefix = `/repos/${repo}`;
    if (!path.startsWith(`${prefix}/`)) return json(404, { message: "Not Found" });
    if (!((tokens.get(bearer) ?? 0) > Date.now())) return json(401, { message: "Bad credentials" });
    const rest = path.slice(prefix.length);
    const now = new Date().toISOString();
    const withLabels = (names: unknown): string[] => {
      const list = (Array.isArray(names) ? names : []).map(String);
      for (const name of list) labels.add(name);
      return list;
    };
    if (rest === "/labels" && method === "GET") return json(200, [...labels].map(name => ({ name })));
    if (rest === "/labels" && method === "POST") {
      if (labels.has(body.name)) return json(422, { message: "Validation Failed" });
      labels.add(body.name);
      return json(201, { name: body.name });
    }
    if (rest === "/issues" && method === "GET") {
      const label = url.searchParams.get("labels");
      const state = url.searchParams.get("state") ?? "open";
      const since = Date.parse(url.searchParams.get("since") ?? "1970-01-01");
      const page = Number(url.searchParams.get("page") ?? 1);
      const found = [...issues.values()].filter(issue => (!label || issue.labels.includes(label)) && (state === "all" || issue.state === state) && Date.parse(issue.updated_at) >= since);
      return json(200, found.slice((page - 1) * 100, page * 100).map(view));
    }
    if (rest === "/issues" && method === "POST") {
      if (typeof body?.title !== "string" || !body.title) return json(422, { message: "Validation Failed" });
      const issue: FakeIssue = { number: next++, state: "open", state_reason: null, title: body.title, body: body.body ?? "", labels: withLabels(body.labels), comments: [], created_at: now, updated_at: now };
      issues.set(issue.number, issue);
      return json(201, view(issue));
    }
    const one = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
    const issue = one && issues.get(Number(one[1]));
    if (one && !issue) return json(404, { message: "Not Found" });
    if (issue && one![2] && method === "POST") {
      issue.comments.push(String(body.body));
      issue.updated_at = now;
      return json(201, { id: issue.comments.length, body: body.body });
    }
    if (issue && !one![2] && method === "GET") return json(200, view(issue));
    if (issue && !one![2] && method === "PATCH") {
      if (body.title !== undefined) issue.title = body.title;
      if (body.body !== undefined) issue.body = body.body;
      if (body.labels !== undefined) issue.labels = withLabels(body.labels);
      if (body.state !== undefined) { issue.state = body.state; issue.state_reason = body.state === "closed" ? body.state_reason ?? "completed" : null; }
      issue.updated_at = now;
      return json(200, view(issue));
    }
    return json(404, { message: "Not Found" });
  };

  return {
    appId, installationId, repo, privateKey: pem, fetch: fetcher, issues, labels, calls, bearers, tokens, tokenRequests,
    /** The config src/ops/triage-github.ts takes. */
    config: { appId, installationId, privateKey: pem, repo, apiBase: "https://api.github.test", fetch: fetcher },
    /** Answer the next request of `method` to a path matching `path` with `status`. */
    fail: (method: string, path: RegExp, status: number, headers?: Record<string, string>) => { faults.push({ method, path, status, ...(headers ? { headers } : {}) }); },
    heal: () => { faults.length = 0; },
    /** The writes so far: every call but GETs and token requests. */
    writes: () => calls.filter(call => call.method !== "GET" && !call.path.startsWith("/app/")),
    /** What a person does on github.com. */
    closeByHand: (number: number, reason = "completed") => { const issue = issues.get(number)!; issue.state = "closed"; issue.state_reason = reason; issue.updated_at = new Date().toISOString(); },
    /** Every installation token it ever gave: none may appear in a log or an answer. */
    secrets: () => [...given, pem],
  };
}
export type FakeGitHub = ReturnType<typeof fakeGitHub>;
