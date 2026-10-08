// camelRun faked at its HTTP API, for tests: what camel-bots calls with its API key, as the SDK (AgentRuntime, volume
// handles) and @camelai/run/server's agent handler call it. Definitions (keyed, with revisions), keyed agents (their
// mounts, prompts and human inputs), browser tokens and volumes; every request recorded. Identity tokens for the
// builder's tools are signed by the SDK's testRuntime, whose keys `fetch` serves at /.well-known/.
//
// It follows camelRun's rules where camel-bots relies on them (camelai-run src/client-sessions.ts, src/inputs.ts,
// src/api-schemas.ts): an existing agent's subject, context, definition and mounts can't change through an upsert (409),
// an upsert without mounts keeps them, an agent has at most 16 mounts, a system prompt is at most 32,000 characters, a
// new message supersedes the agent's pending inputs, and only an input's audience may answer it.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { testRuntime } from "@camelai/run/testing";

export interface FakeCall { method: string; path: string; body: any; text: string; headers: IncomingMessage["headers"] }
export interface FakeMount { volumeId: string; path: string; mode?: string }
export interface FakeDefinition { id: string; key: string; revision: number; createdAt: number; updatedAt: number; fields: Record<string, any> }
export interface FakeInput {
  id: string; agent: string; tenant: string; requestId: string; toolCallId: string;
  kind: "question" | "approval" | "form" | "url"; message: string; detail: Record<string, unknown>;
  responders: { audience?: string[] };
  state: "pending" | "answered" | "declined" | "cancelled" | "expired" | "superseded";
  answer?: { action: "accept" | "decline" | "cancel"; content?: unknown; by: Record<string, unknown>; at: number };
  createdAt: number; expiresAt: number;
}
export interface FakePrompt { text: string; requestId: string; from?: { id: string; name?: string }; metadata?: Record<string, string>; whileRunning?: string }
export interface FakeAgent {
  id: string; key: string;
  /** What its latest upsert asked for (POST /v1/agents). */
  body: any;
  mounts: FakeMount[];
  prompts: FakePrompt[];
  /** Oldest first. */
  inputs: FakeInput[];
}
export interface FakeVolume { seq: number; files: Map<string, { content: Buffer; version: number }> }

const TENANT = "test";
const MAX_MOUNTS = 16;
const MAX_SYSTEM_PROMPT = 32_000;
const FINAL = { accept: "answered", decline: "declined", cancel: "cancelled" } as const;
const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");
const canonical = (value: unknown): string => JSON.stringify(value, (_key, inner) =>
  inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a < b ? -1 : 1)) : inner);
const sameMounts = (a: FakeMount[], b: FakeMount[]) =>
  isDeepStrictEqual(a.map(({ volumeId, path, mode }) => ({ volumeId, path, mode: mode ?? "rw" })), b.map(({ volumeId, path, mode }) => ({ volumeId, path, mode: mode ?? "rw" })));

export type FakeCamelRun = Awaited<ReturnType<typeof fakeCamelRun>>;

export async function fakeCamelRun(options: { apiKey?: string } = {}) {
  const apiKey = options.apiKey ?? "camelrun-key";
  const calls: FakeCall[] = [];
  /** By key (the upsert's Idempotency-Key). */
  const definitions = new Map<string, FakeDefinition>();
  /** By key (the upsert's Idempotency-Key). */
  const agents = new Map<string, FakeAgent>();
  const volumes = new Map<string, FakeVolume>();
  const agentById = (id: string) => [...agents.values()].find(agent => agent.id === id);
  /** An agent by its id or the key it was made with, as camelRun's agent routes take either. */
  const agentOf = (ref: string) => agents.get(ref) ?? agentById(ref);
  const definitionView = (definition: FakeDefinition) => ({ ...definition.fields, id: definition.id, revision: definition.revision, createdAt: definition.createdAt, updatedAt: definition.updatedAt });

  class Refused extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
  }
  const refuse = (status: number, code: string, message: string): never => { throw new Refused(status, code, message); };
  const checkDefinition = (fields: Record<string, any>) => {
    const prompt = fields.systemPrompt;
    if (prompt !== undefined && prompt !== null && (typeof prompt !== "string" || !prompt.trim() || prompt.trim().length > MAX_SYSTEM_PROMPT)) {
      refuse(400, "invalid_request", `systemPrompt: at most ${MAX_SYSTEM_PROMPT} characters`);
    }
  };
  const checkMounts = (mounts: FakeMount[]) => {
    if (mounts.length > MAX_MOUNTS) refuse(400, "invalid_request", `An agent has at most ${MAX_MOUNTS} mounts`);
    if (new Set(mounts.map(mount => mount.path)).size !== mounts.length) refuse(400, "invalid_request", "Two mounts at one path");
  };
  /** The agent's pending inputs close when a new message comes, as camelRun's do (state superseded). */
  const supersede = (agent: FakeAgent) => {
    for (const input of agent.inputs) {
      if (input.state === "pending") Object.assign(input, { state: "superseded", answer: { action: "cancel", by: { system: "superseded" }, at: Date.now() } });
    }
  };

  /** The answer to one request: a status and its JSON, or a volume file's content. */
  async function route(req: IncomingMessage, raw: Buffer, body: any): Promise<[number, unknown] | { content: Buffer; version: number }> {
    const path = req.url!.split("?")[0];
    const query = new URLSearchParams(req.url!.split("?")[1] ?? "");
    const method = req.method!;
    // Every call camel-bots makes is an operator's, with the API key.
    if (req.headers.authorization !== `Bearer ${apiKey}`) refuse(401, "unauthorized", "an operator's call needs the API key");
    if (path === "/v1/me") return [200, { tenant: TENANT, via: "key", defaultModel: "anthropic/claude-sonnet-5" }];

    // Definitions: an upsert by key makes one, or a new revision when what it is given differs.
    if (path === "/v1/definitions" && method === "GET") return [200, [...definitions.values()].map(definitionView)];
    if (path === "/v1/definitions" && method === "POST") {
      checkDefinition(body);
      const key = String(req.headers["idempotency-key"] ?? randomBytes(8).toString("hex"));
      const now = Date.now();
      const known = definitions.get(key);
      if (!known) definitions.set(key, { id: `def_${sha1(key).slice(0, 16)}`, key, revision: 1, createdAt: now, updatedAt: now, fields: body });
      else if (canonical(known.fields) !== canonical(body)) Object.assign(known, { revision: known.revision + 1, updatedAt: now, fields: body });
      return [200, definitionView(definitions.get(key)!)];
    }
    const definitionPath = /^\/v1\/definitions\/([^/]+)$/.exec(path);
    if (definitionPath) {
      const definition = [...definitions.values()].find(entry => entry.id === decodeURIComponent(definitionPath[1]));
      if (!definition) return refuse(404, "not_found", "No such definition");
      if (method === "GET") return [200, definitionView(definition)];
      if (method === "DELETE") {
        definitions.delete(definition.key);
        return [200, { deleted: true }];
      }
      if (method === "PATCH") {
        const { revision, apply, ...changes } = body ?? {};
        if (revision !== undefined && revision !== definition.revision) refuse(409, "conflict", `The definition is at revision ${definition.revision}`);
        const fields = { ...definition.fields };
        for (const [name, value] of Object.entries(changes)) if (value === null) delete fields[name]; else fields[name] = value;
        checkDefinition(fields);
        if (canonical(fields) !== canonical(definition.fields)) Object.assign(definition, { revision: definition.revision + 1, updatedAt: Date.now(), fields });
        const made = [...agents.values()].filter(agent => agent.body?.definition === definition.id);
        return [200, { ...definitionView(definition), ...(apply === "all" ? { applied: made.map(agent => ({ agent: agent.id, requestId: `configure_${randomBytes(4).toString("hex")}`, status: "updated" })) } : {}) }];
      }
    }

    // Agents: an upsert by key (the Idempotency-Key) makes one with a workspace of its own, unless given mounts.
    if (path === "/v1/agents" && method === "GET") return [200, [...agents.values()].map(agent => ({ id: agent.id, key: agent.key, name: agent.body?.name ?? null }))];
    if (path === "/v1/agents" && method === "POST") {
      const key = String(req.headers["idempotency-key"]);
      const known = agents.get(key);
      if (known) {
        const fixed = [
          ...canonical(known.body.subject ?? null) !== canonical(body.subject ?? null) ? ["subject"] : [],
          ...canonical(known.body.context ?? null) !== canonical(body.context ?? null) ? ["context"] : [],
          ...(known.body.definition ?? null) !== (body.definition ?? null) ? ["definition"] : [],
          ...body.mounts !== undefined && !sameMounts(known.mounts, body.mounts) ? ["mounts"] : [],
        ];
        if (fixed.length) refuse(409, "conflict", `An existing agent's ${fixed.join(", ")} cannot change; delete it (DELETE /v1/agents/${known.id}) or use another idempotency key`);
        known.body = body;
        return [200, { id: known.id, token: `agent-token-${known.id}`, expiresAt: null }];
      }
      const mounts: FakeMount[] = body.mounts ?? [{ volumeId: `vol_${sha1(key).slice(0, 24)}`, path: "/workspace", mode: "rw" }];
      checkMounts(mounts);
      const agent: FakeAgent = { id: `client_${sha1(key)}`, key, body, mounts, prompts: [], inputs: [] };
      agents.set(key, agent);
      return [200, { id: agent.id, token: `agent-token-${agent.id}`, expiresAt: null }];
    }
    const agentPath = /^\/v1\/agents\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (agentPath) {
      const agent = agentOf(decodeURIComponent(agentPath[1]));
      const rest = agentPath[2];
      if (!agent) return refuse(404, "not_found", "No such agent");
      if (rest === "credentials" && method === "GET") return [200, { id: agent.id, token: `agent-token-${agent.id}`, expiresAt: null }];
      if (rest === undefined && method === "DELETE") {
        agents.delete(agent.key);
        return [200, { deleted: true }];
      }
      if (rest === "mounts" && method === "GET") return [200, agent.mounts];
      if (rest === "mounts" && method === "PUT") {
        checkMounts(body.mounts);
        return [200, agent.mounts = body.mounts];
      }
      if (rest === "browser-tokens" && method === "POST") return [200, { token: `browser-${agent.id}`, expiresAt: Date.now() + 900_000, agentId: agent.id, url: "http://camelrun.test" }];
      if (rest === "prompt" && method === "POST") {
        const known = agent.prompts.find(prompt => prompt.requestId === body.requestId);
        if (known) return [200, { id: known.requestId, state: "running" }];
        supersede(agent);
        agent.prompts.push(body);
        return [202, { id: body.requestId, state: "running" }];
      }
      if (rest === "inputs" && method === "GET") {
        const state = query.get("state");
        return [200, agent.inputs.filter(input => !state || input.state === state).reverse()];
      }
      const answered = rest && /^inputs\/([^/]+)$/.exec(rest);
      if (answered && method === "POST") {
        const input = agent.inputs.find(entry => entry.id === decodeURIComponent(answered[1]));
        if (!input) return refuse(404, "not_found", "No such input");
        const action = body?.action as keyof typeof FINAL;
        if (!(action in FINAL)) refuse(400, "invalid_request", "action is accept, decline or cancel");
        const who = body.from?.id ?? body.actor;
        const audience = input.responders.audience ?? [];
        if (audience.length && who === undefined) refuse(400, "invalid_request", `This input is for ${audience.join(", ")}: answer with from or actor naming who answers`);
        if (audience.length && !audience.includes(who)) refuse(403, "forbidden", "Not one of the input's responders");
        if (input.state !== "pending") {
          if (input.answer?.action === action && input.state === FINAL[action]) return [200, { input, request: null }];
          refuse(409, "conflict", `The input is ${input.state}`);
        }
        Object.assign(input, {
          state: FINAL[action],
          answer: { action, ...(body.content !== undefined ? { content: body.content } : {}), by: { via: "api", ...(body.from ? { from: body.from } : {}), ...(body.actor ? { actor: body.actor } : {}) }, at: Date.now() },
        });
        return [202, { input, request: null }];
      }
    }

    // Volumes: files by path, each write a new change number.
    if (method === "POST" && path === "/v1/volumes") {
      const id = `vol_${randomBytes(12).toString("hex")}`;
      volumes.set(id, { seq: 0, files: new Map() });
      return [200, { id, name: body?.name ?? "", createdAt: Date.now(), seq: 0, files: 0, bytes: 0 }];
    }
    const [, id, file] = /^\/v1\/volumes\/(vol_[0-9a-f]{24})(?:\/files(\/.*)?)?$/.exec(path) ?? [];
    const volume = id ? volumes.get(id) : undefined;
    if (!volume) return refuse(404, "not_found", `fake camelRun has no ${method} ${path}`);
    const entry = (name: string, value: { content: Buffer; version: number }) => ({ path: name, version: value.version, size: value.content.length, updatedAt: 0, contentType: "text/plain" });
    if (file === undefined && path.endsWith("/files")) return [200, { files: [...volume.files].sort(([a], [b]) => a < b ? -1 : 1).map(([name, value]) => entry(name, value)) }];
    if (file === undefined && method === "GET") return [200, { id, name: "", createdAt: 0, seq: volume.seq, files: volume.files.size, bytes: 0 }];
    if (file === undefined && method === "DELETE") { volumes.delete(id); return [200, { deleted: true }]; }
    const name = decodeURIComponent(file!);
    if (method === "PUT") {
      volume.files.set(name, { content: raw, version: ++volume.seq });
      return [200, entry(name, volume.files.get(name)!)];
    }
    const found = volume.files.get(name);
    if (!found) return refuse(404, "not_found", `${name} does not exist`);
    if (method === "DELETE") { volume.files.delete(name); return [200, { path: name, deleted: true, seq: ++volume.seq }]; }
    return found;
  }

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const json = String(req.headers["content-type"] ?? "").startsWith("application/json");
    const body = json && raw.length ? JSON.parse(raw.toString()) : null;
    calls.push({ method: req.method!, path: req.url!, body, text: raw.toString(), headers: req.headers });
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    try {
      const answer = await route(req, raw, body);
      if (Array.isArray(answer)) return send(...answer);
      res.writeHead(200, { "content-type": "text/plain", "x-file-version": String(answer.version) });
      res.end(answer.content);
    } catch (error) {
      // camelRun's error body: { error: <message>, code }.
      if (error instanceof Refused) return send(error.status, { error: error.message, code: error.code });
      send(500, { error: (error as Error).message, code: "runtime_error" });
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Signs identity tokens for tool calls; its keys are served at /.well-known/ through `fetch`.
  const runtime = await testRuntime({ url });
  const fetchVia = ((input: RequestInfo | URL, init?: RequestInit) =>
    new URL(input instanceof Request ? input.url : String(input)).pathname.startsWith("/.well-known/") ? runtime.fetch(input as never, init) : fetch(input, init)) as typeof fetch;

  return {
    url, apiKey, calls, definitions, agents, volumes, runtime,
    /** The fetch camel-bots is given: camelRun's API here, its signing keys from `runtime`. */
    fetch: fetchVia,
    /** An agent by its id or key. */
    agent: agentOf,
    /**
     * What a tool's `requireUrl` or `ask`, or ask_user, leaves waiting: a pending input on the agent, for the person
     * whose message started the turn (`audience`), as camelRun records it.
     */
    ask(agentRef: string, input: Pick<FakeInput, "kind" | "message" | "detail"> & { audience?: string[]; toolCallId?: string; requestId?: string; expiresInSeconds?: number }): FakeInput {
      const agent = agentOf(agentRef);
      if (!agent) throw new Error(`fake camelRun has no agent ${agentRef}`);
      const now = Date.now();
      const asked: FakeInput = {
        id: `in_${randomBytes(8).toString("hex")}`, agent: agent.id, tenant: TENANT,
        requestId: input.requestId ?? agent.prompts.at(-1)?.requestId ?? `req_${randomBytes(4).toString("hex")}`,
        toolCallId: input.toolCallId ?? `call_${randomBytes(4).toString("hex")}`,
        kind: input.kind, message: input.message, detail: input.detail,
        responders: input.audience ? { audience: input.audience } : {},
        state: "pending", createdAt: now, expiresAt: now + (input.expiresInSeconds ?? 7 * 86_400) * 1000,
      };
      agent.inputs.push(asked);
      return asked;
    },
    /** Whether any request camelRun got carried `text` (in its body or URL). */
    saw: (text: string) => calls.some(call => call.text.includes(text) || call.path.includes(text)),
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}
