// GitHub faked at its REST API, for the triage tools (src/ops/triage-github.ts): a `fetch` that answers what a GitHub
// App installation may call about one repository's issues, and nothing else. It follows GitHub's rules where the tools
// rely on them:
// - POST /app/installations/:id/access_tokens takes the App's JWT (RS256, signed with its private key, `iss` its id,
//   not expired, at most ten minutes long) and answers a token good for an hour; every other call takes that token;
// - an issue's `labels` on create or PATCH replace its labels whole; a label that does not exist is made, unless
//   `lockLabels()` was called: then the App may not make labels (POST /labels is a 403, "Resource not accessible by
//   integration", as GitHub answers a missing permission) and an issue naming one that does not exist is a 422;
// - GET /issues filters by label, state and `since`, 100 a page; a closed issue has a `state_reason` and `closed_at`;
// - POST /issues/:n/labels adds labels to the issue's;
// - GET /pulls (state=closed, sort=updated, direction=desc) pages the pull requests the test merged (`merge`);
// - errors are `{ message }`.
// Every request is recorded (`calls`), with what it carried as authorization (`bearers`), so tests can say what was
// written and that no token reached a log or an answer.
import { createVerify, generateKeyPairSync, randomBytes } from "node:crypto";

export interface FakeIssue {
  number: number; state: "open" | "closed"; state_reason: string | null; closed_at: string | null; title: string; body: string; labels: string[];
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
  const pulls: Array<{ number: number; title: string; body: string | null; merged_at: string | null; updated_at: string }> = [];
  const labels = new Set<string>();
  const calls: FakeGitHubCall[] = [];
  const bearers: string[] = [];
  const tokens = new Map<string, number>();
  const given: string[] = [];
  const tokenRequests: any[] = [];
  const faults: Array<{ method: string; path: RegExp; status: number; headers?: Record<string, string> }> = [];
  let next = 1;
  let locked = false;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const view = (issue: FakeIssue) => ({
    number: issue.number, state: issue.state, state_reason: issue.state_reason, closed_at: issue.closed_at, title: issue.title, body: issue.body,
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
    const unknownLabel = (names: unknown) => locked && Array.isArray(names) && names.some(name => !labels.has(String(name)));
    if (rest === "/labels" && method === "GET") {
      const page = Number(url.searchParams.get("page") ?? 1), per = Number(url.searchParams.get("per_page") ?? 30);
      return json(200, [...labels].slice((page - 1) * per, page * per).map(name => ({ name })));
    }
    if (rest === "/labels" && method === "POST" && locked) return json(403, { message: "Resource not accessible by integration" });
    if (rest === "/labels" && method === "POST") {
      if (labels.has(body.name)) return json(422, { message: "Validation Failed" });
      labels.add(body.name);
      return json(201, { name: body.name });
    }
    if (rest === "/pulls" && method === "GET") {
      const page = Number(url.searchParams.get("page") ?? 1), per = Number(url.searchParams.get("per_page") ?? 30);
      const sorted = [...pulls].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
      return json(200, sorted.slice((page - 1) * per, page * per));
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
      if (typeof body?.title !== "string" || !body.title || unknownLabel(body.labels)) return json(422, { message: "Validation Failed" });
      const issue: FakeIssue = { number: next++, state: "open", state_reason: null, closed_at: null, title: body.title, body: body.body ?? "", labels: withLabels(body.labels), comments: [], created_at: now, updated_at: now };
      issues.set(issue.number, issue);
      return json(201, view(issue));
    }
    const labelled = /^\/issues\/(\d+)\/labels$/.exec(rest);
    if (labelled && method === "POST") {
      const issue = issues.get(Number(labelled[1]));
      if (!issue) return json(404, { message: "Not Found" });
      if (unknownLabel(body.labels)) return json(422, { message: "Validation Failed" });
      issue.labels = [...new Set([...issue.labels, ...withLabels(body.labels)])];
      issue.updated_at = now;
      return json(200, issue.labels.map(name => ({ name })));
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
    if (issue && !one![2] && method === "PATCH" && unknownLabel(body.labels)) return json(422, { message: "Validation Failed" });
    if (issue && !one![2] && method === "PATCH") {
      if (body.title !== undefined) issue.title = body.title;
      if (body.body !== undefined) issue.body = body.body;
      if (body.labels !== undefined) issue.labels = withLabels(body.labels);
      if (body.state !== undefined && body.state !== issue.state) {
        issue.state = body.state;
        issue.state_reason = body.state === "closed" ? body.state_reason ?? "completed" : null;
        issue.closed_at = body.state === "closed" ? now : null;
      }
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
    /** The App may no longer make labels (an installation without the permission); `false` lets it again. */
    lockLabels: (on = true) => { locked = on; },
    /** The writes so far: every call but GETs and token requests. */
    writes: () => calls.filter(call => call.method !== "GET" && !call.path.startsWith("/app/")),
    /** What a person does on github.com. */
    closeByHand: (number: number, reason = "completed", at = new Date()) => { const issue = issues.get(number)!; issue.state = "closed"; issue.state_reason = reason; issue.closed_at = at.toISOString(); issue.updated_at = new Date().toISOString(); },
    reopenByHand: (number: number) => { const issue = issues.get(number)!; issue.state = "open"; issue.state_reason = null; issue.closed_at = null; issue.updated_at = new Date().toISOString(); },
    editByHand: (number: number, edit: { title?: string; body?: string }) => { const issue = issues.get(number)!; Object.assign(issue, edit); issue.updated_at = new Date().toISOString(); },
    labelByHand: (number: number, add: string[], remove: string[] = []) => {
      const issue = issues.get(number)!;
      for (const name of add) labels.add(name);
      issue.labels = [...new Set([...issue.labels.filter(name => !remove.includes(name)), ...add])];
      issue.updated_at = new Date().toISOString();
    },
    /** A pull request merged on github.com (its number after the issues'), `hoursAgo`. */
    merge: (pull: { title: string; body?: string; hoursAgo?: number }) => {
      const at = new Date(Date.now() - (pull.hoursAgo ?? 0) * 3_600_000).toISOString();
      const number = next++;
      pulls.push({ number, title: pull.title, body: pull.body ?? null, merged_at: at, updated_at: at });
      return number;
    },
    /** Every installation token it ever gave: none may appear in a log or an answer. */
    secrets: () => [...given, pem],
  };
}
export type FakeGitHub = ReturnType<typeof fakeGitHub>;

// GitHub's hosted MCP server (https://api.githubcopilot.com/mcp/, github/github-mcp-server docs/remote-server.md),
// faked as far as the triage agent's definition relies on it:
// - a bearer token, or 401; the token decides which repositories answer (a fine-grained token's);
// - `/mcp/readonly`, or the X-MCP-Readonly header, leaves only the read tools: a write tool is not listed and not callable;
// - X-MCP-Tools (comma separated) leaves only those tools; an unknown name there is an error, as GitHub's is;
// - stateless JSON-RPC over POST: initialize, tools/list, tools/call.
// Its files and pull requests are the test's. `callAs` plays camelRun: it sends what a definition's server entry says
// (its URL, sealed token and headers) and offers only the entry's allowTools, as camelRun does.
const GITHUB_READ_TOOLS = ["get_file_contents", "search_code", "list_commits", "get_commit", "list_pull_requests", "search_pull_requests", "pull_request_read", "get_me", "issue_read", "list_issues", "search_repositories"];
const GITHUB_WRITE_TOOLS = ["create_or_update_file", "push_files", "create_pull_request", "merge_pull_request", "delete_file", "create_branch", "issue_write", "add_issue_comment"];

export function fakeGitHubMcp(options: { token: string; repos: string[]; files: Record<string, string>; pulls: Array<{ number: number; title: string; body: string; merged_at: string | null; files: string[] }> }) {
  const calls: Array<{ path: string; tool?: string; args?: any; headers: Record<string, string> }> = [];
  const result = (id: unknown, value: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result: value }), { headers: { "content-type": "application/json" } });
  const failure = (id: unknown, message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message } }), { headers: { "content-type": "application/json" } });
  const text = (value: unknown) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const headers = Object.fromEntries([...request.headers]);
    if (!url.pathname.startsWith("/mcp")) return new Response("not found", { status: 404 });
    if (request.headers.get("authorization") !== `Bearer ${options.token}`) return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401, headers: { "www-authenticate": "Bearer" } });
    const message = await request.json() as { id?: unknown; method: string; params?: any };
    const truthy = (value: string | null) => value !== null && !["", "false", "f", "no", "n", "0", "off"].includes(value.trim().toLowerCase());
    const readonly = /\/readonly(\/|$)/.test(url.pathname) || truthy(request.headers.get("x-mcp-readonly"));
    const only = request.headers.get("x-mcp-tools")?.split(",").map(name => name.trim()).filter(Boolean);
    const every = [...GITHUB_READ_TOOLS, ...GITHUB_WRITE_TOOLS];
    const unknown = only?.find(name => !every.includes(name));
    if (unknown) return failure(message.id, `unknown tool ${unknown}`);
    const tools = (only ?? every).filter(name => !readonly || GITHUB_READ_TOOLS.includes(name));
    calls.push({ path: url.pathname, ...(message.method === "tools/call" ? { tool: message.params?.name, args: message.params?.arguments } : {}), headers });
    if (message.method === "initialize") return result(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "github-mcp-server", version: "fake" } });
    if (message.method === "tools/list") return result(message.id, { tools: tools.map(name => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: GITHUB_READ_TOOLS.includes(name) } })) });
    if (message.method !== "tools/call") return failure(message.id, "Method not found");
    const { name, arguments: args = {} } = message.params ?? {};
    if (!tools.includes(name)) return failure(message.id, `unknown tool ${name}`);
    const repo = `${args.owner}/${args.repo}`;
    if (["get_file_contents", "list_commits", "get_commit", "list_pull_requests", "pull_request_read"].includes(name) && !options.repos.includes(repo)) return result(message.id, { ...text("404 Not Found"), isError: true });
    if (name === "get_file_contents") {
      const found = options.files[`${repo}:${String(args.path).replace(/^\/+/, "")}`];
      return result(message.id, found === undefined ? { ...text("404 Not Found"), isError: true } : text(found));
    }
    if (name === "search_code") {
      const words = String(args.query ?? "").split(/\s+/).filter(word => word && !word.includes(":"));
      return result(message.id, text({ items: Object.entries(options.files).filter(([, body]) => words.every(word => body.includes(word))).map(([key]) => ({ repository: key.split(":")[0], path: key.split(":")[1] })) }));
    }
    if (name === "search_pull_requests" || name === "list_pull_requests") {
      const words = String(args.query ?? "").toLowerCase().split(/\s+/).filter(word => word && !word.includes(":"));
      const merged = /is:merged/.test(String(args.query ?? ""));
      return result(message.id, text({ items: options.pulls.filter(pull => (!merged || pull.merged_at) && words.every(word => `${pull.title} ${pull.body}`.toLowerCase().includes(word))).map(({ files: _, ...pull }) => pull) }));
    }
    if (name === "pull_request_read") {
      const pull = options.pulls.find(entry => entry.number === Number(args.pullNumber));
      if (!pull) return result(message.id, { ...text("404 Not Found"), isError: true });
      return result(message.id, text(args.method === "get_files" ? pull.files.map(filename => ({ filename })) : pull));
    }
    return result(message.id, text({}));
  };
  /** One request as camelRun makes it for a definition's server entry (`server`): its URL, bearer and headers. */
  const send = async (server: { url: string; auth?: { token?: string }; headers?: Record<string, string> }, method: string, params: unknown = {}) => {
    const response = await handler(new Request(server.url, {
      method: "POST", headers: { "content-type": "application/json", ...(server.auth?.token ? { authorization: `Bearer ${server.auth.token}` } : {}), ...server.headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }));
    return { status: response.status, body: response.status === 200 ? await response.json() as { result?: any; error?: { message: string } } : null };
  };
  return {
    handler, calls, send,
    /** The tools camelRun would offer the model for `server`: what the server lists, of its allowTools. */
    offered: async (server: Parameters<typeof send>[0] & { allowTools?: string[] }) => {
      const listed = await send(server, "tools/list");
      return ((listed.body?.result?.tools ?? []) as Array<{ name: string }>).map(tool => tool.name).filter(name => !server.allowTools || server.allowTools.includes(name));
    },
    /** A tool call the model makes through camelRun: refused there when the tool is not one of allowTools. */
    callAs: async (server: Parameters<typeof send>[0] & { allowTools?: string[] }, name: string, args: Record<string, unknown>) => {
      if (server.allowTools && !server.allowTools.includes(name)) return { ok: false, text: `No tool ${name}` };
      const answer = await send(server, "tools/call", { name, arguments: args });
      if (!answer.body?.result) return { ok: false, text: answer.body?.error?.message ?? `HTTP ${answer.status}` };
      return { ok: !answer.body.result.isError, text: String(answer.body.result.content?.[0]?.text ?? "") };
    },
  };
}
