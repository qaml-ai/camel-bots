// A fake camelRun for bots' agents (src/app/agents.ts, turns.ts): definitions, keyed agents, prompts that run a
// scripted turn (events to long-poll, tool calls to the bots' MCP endpoint with identity tokens it signs, an outcome
// to read), abort and delete. Its keys are testRuntime()'s, served at /.well-known so the node verifies its tokens.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { testRuntime } from "@camelai/run/testing";
import { promptRefusal } from "./camelrun.ts";

export interface FakeTurn {
  agent: FakeAgent;
  requestId: string;
  text: string;
  body: Record<string, any>;
  /** Publish one of the turn's events (as the stream carries it). */
  emit(event: Record<string, unknown>): void;
  /** Stream text as one assistant message: start, deltas, end. */
  say(text: string, chunks?: number): Promise<void>;
  /** Call a bot tool through its MCP endpoint, as the runtime does: an identity token for this agent. */
  callTool(name: string, args: Record<string, unknown>, overrides?: { context?: Record<string, unknown>; subject?: string; tenant?: string }): Promise<{ status: number; result?: any }>;
  /** Whether the agent was stopped while this ran. */
  aborted: boolean;
}

export interface FakeAgent { id: string; key: string; body: Record<string, any>; deleted: boolean }

type Script = (turn: FakeTurn) => Promise<{ reply?: string; costUsd?: number; imageCostUsd?: number; stopped?: string; code?: string; error?: string } | void>;

export async function fakeAgentRuntime() {
  const calls: Array<{ method: string; path: string; body: any; headers: IncomingMessage["headers"] }> = [];
  const definitions = new Map<string, { id: string; revision: number; body: any; updatedAt?: number }>();
  const agents = new Map<string, FakeAgent>();
  const events = new Map<string, Array<{ id: number; data: unknown }>>();
  const requests = new Map<string, { state: "running" | "completed"; outcome?: unknown; stopped?: string; status?: string }>();
  const waiters = new Set<() => void>();
  const turns: FakeTurn[] = [];
  let nextEvent = 1;
  const state = {
    /** What each turn does; by default it answers "ok". */
    script: (async turn => { await turn.say("ok"); return { reply: "ok", costUsd: 0.001 }; }) as Script,
    /** Answer prompts with this status instead (402, 429…), and these words ("refused" by default). */
    refusePrompt: 0,
    refuseError: "refused",
    /** And this code (by default SPEND_LIMIT for a 402, RATE_LIMITED otherwise): END_USER_CREDIT, an end user's credit. */
    refuseCode: "",
    /** The most definitions the tenant may have (camelRun's MAX_DEFINITIONS); 0: no limit. */
    definitionLimit: 0,
    /** Refuse a prompt's `speak` (its voice session) with this, before the run, as camelRun's pre-checks do. */
    refuseSpeak: null as null | { status: number; code: string },
    /** What POST /v1/runs answers instead of "OK" (fields of the run: `status`, `error`, `text`...). */
    runReply: undefined as undefined | ((body: any) => Record<string, unknown>),
    /** POST /v1/transcriptions answers this status and body (a transcript of the URL by default). */
    transcription: null as null | { status: number; body: unknown },
    /** POST /v1/images answers this status and body (a 4-byte "PNG" of the asked size by default). */
    image: null as null | { status: number; body: unknown },
    /** Files the agents have, by path: served at a signed link (`/signed<path>`) and at /v1/agents/:id/files<path>. */
    files: new Map<string, Buffer>(),
    /** Where the bots' MCP endpoint is, and the public URL its tokens are for. */
    toolsUrl: "", publicUrl: "",
    /** The tenant's end-user credit settings, as PUT /v1/end-user-settings left them. */
    endUserSettings: { enabled: false, allowances: {}, dailyLimit: null, markupBps: 0, lowBalance: null, updatedAt: null } as Record<string, unknown>,
  };
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  const wait = (ms: number, done: () => boolean) => new Promise<void>(resolve => {
    if (done() || ms <= 0) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() { clearTimeout(timer); waiters.delete(check); resolve(); }
    function check() { if (done()) finish(); }
    waiters.add(check);
  });
  const publish = (agentId: string, data: unknown) => {
    const list = events.get(agentId) ?? [];
    list.push({ id: nextEvent++, data });
    events.set(agentId, list);
    wake();
  };

  let rt!: Awaited<ReturnType<typeof testRuntime>>;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const url = new URL(req.url!, "http://fake");
    const path = url.pathname;
    calls.push({ method: req.method!, path, body, headers: req.headers });
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (path.startsWith("/.well-known/")) {
      const answer = await rt.fetch(new URL(path, rt.url));
      res.writeHead(answer.status, { "content-type": "application/json" });
      return res.end(await answer.text());
    }
    if (path === "/v1/me") return send(200, { tenant: "test", via: "key" });
    // End-user credits, as a node configures them when it starts (src/app/credits.ts): kept, never metered here.
    if (path === "/v1/end-user-settings") {
      if (req.method === "PUT") Object.assign(state.endUserSettings, body, { updatedAt: Date.now() });
      return send(200, state.endUserSettings);
    }
    if (req.method === "PATCH" && /^\/v1\/end-users\/[^/]+$/.test(path)) return send(200, { id: decodeURIComponent(path.split("/").at(-1)!), ...body });
    const fileAt = path.startsWith("/signed/") ? path.slice("/signed".length) : /^\/v1\/agents\/[^/]+\/files(\/.*)$/.exec(path)?.[1];
    if (req.method === "GET" && fileAt !== undefined) {
      const file = state.files.get(decodeURIComponent(fileAt));
      if (!file) return send(404, { error: "No such file" });
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(file);
    }
    // A link signed now to one of an agent's files, by the path it sees (an operator's call): at /signed<path>.
    if (req.method === "POST" && /^\/v1\/agents\/[^/]+\/links$/.test(path)) {
      if (!state.files.has(String(body?.path))) return send(404, { error: "No such file" });
      return send(201, { url: `/signed${String(body.path).split("/").map(encodeURIComponent).join("/")}`, method: "GET", path: body.path, expiresAt: Date.now() + 900_000 });
    }
    // A stateless run (ctx.ai): answered at once, "OK" unless `runReply` says otherwise.
    if (req.method === "POST" && path === "/v1/runs") {
      return send(200, { id: `run_${randomBytes(4).toString("hex")}`, status: "completed", text: "OK", output: null, error: null, usage: { costUsd: 0.0001 }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null, ...state.runReply?.(body) });
    }
    if (req.method === "POST" && path === "/v1/transcriptions") {
      if (state.transcription) return send(state.transcription.status, state.transcription.body);
      return send(200, { text: `What ${new URL(body.url).pathname.split("/").at(-1)} said.`, language: "en", durationSeconds: 8, model: "openai/gpt-transcribe", costUsd: 0.0006 });
    }
    if (req.method === "POST" && path === "/v1/images") {
      if (state.image) return send(state.image.status, state.image.body);
      const [width, height] = String(body.size ?? "1024x1024").split("x").map(Number);
      return send(200, { images: [{ contentType: "image/png", width, height, data: Buffer.from([137, 80, 78, 71, body.images?.length ?? 0]).toString("base64") }], model: "openai/gpt-image-2.5-flare", usage: { inputTokens: 16, outputTokens: 439 }, costUsd: 0.0133 });
    }
    if (req.method === "POST" && path === "/v1/definitions") {
      const key = String(req.headers["idempotency-key"]);
      const known = definitions.get(key);
      if (body.model === "nobody/unknown") return send(400, { error: "Unknown model nobody/unknown" });
      // As camelRun answers since qaml-ai/run#187 (a 400 in the same words before).
      if (!known && state.definitionLimit && definitions.size >= state.definitionLimit) {
        return send(409, { error: `A tenant can have at most ${state.definitionLimit} definitions: delete ones no agent uses (GET /v1/definitions?unused=true lists them), or ask for a higher limit`, code: "DEFINITIONS_LIMIT", limit: state.definitionLimit });
      }
      const changed = !known || JSON.stringify(known.body) !== JSON.stringify(body);
      const definition = { id: known?.id ?? `def_${definitions.size + 1}`, revision: (known?.revision ?? 0) + (changed ? 1 : 0), body, updatedAt: changed ? Date.now() : known!.updatedAt };
      definitions.set(key, definition);
      return send(200, { id: definition.id, revision: definition.revision, createdAt: 0, updatedAt: Date.now(), ...body });
    }
    if (req.method === "GET" && path === "/v1/definitions") {
      return send(200, [...definitions.values()].map(definition => ({ id: definition.id, revision: definition.revision, createdAt: 0, updatedAt: definition.updatedAt ?? 0, ...definition.body })));
    }
    let match = /^\/v1\/definitions\/([^/]+)$/.exec(path);
    if (match && req.method === "PATCH") {
      const applied = [...agents.values()].filter(agent => agent.body.definition === match![1] && !agent.deleted).map(agent => ({ agent: agent.id, requestId: "r", status: "updated" }));
      return send(200, { id: match[1], revision: body.revision, applied });
    }
    if (match && req.method === "DELETE") {
      for (const [key, definition] of definitions) if (definition.id === match[1]) definitions.delete(key);
      return send(200, { deleted: true });
    }
    if (req.method === "POST" && path === "/v1/agents") {
      const key = String(req.headers["idempotency-key"]);
      if (body.model === "nobody/unknown") return send(400, { error: "Unknown model nobody/unknown" });
      let agent = agents.get(key);
      if (!agent || agent.deleted) {
        agent = { id: `client_${agents.size + 1}`, key, body, deleted: false };
        agents.set(key, agent);
      } else agent.body = body;
      return send(200, { id: agent.id, token: `token-${agent.id}`, expiresAt: null });
    }
    match = /^\/v1\/agents\/([^/]+)(\/.*)?$/.exec(path);
    const agent = match && [...agents.values()].find(entry => entry.id === match![1] && !entry.deleted);
    if (match && !agent) return send(404, { error: "Unknown agent", code: "NOT_FOUND" });
    if (agent && req.method === "DELETE" && !match![2]) { agent.deleted = true; wake(); return send(200, { deleted: true }); }
    if (agent && req.method === "PATCH" && match![2] === "/configuration") { Object.assign(agent.body, body); return send(200, { id: agent.id }); }
    if (agent && req.method === "POST" && match![2] === "/abort") {
      for (const turn of turns) if (turn.agent === agent && requests.get(turn.requestId)?.state === "running") turn.aborted = true;
      wake();
      return send(200, { aborted: true, cancelled: [] });
    }
    if (agent && req.method === "POST" && match![2] === "/prompt") {
      if (body?.speak && state.refuseSpeak) return send(state.refuseSpeak.status, { error: "refused", code: state.refuseSpeak.code });
      if (state.refusePrompt) return send(state.refusePrompt, { error: state.refuseError, code: state.refuseCode || (state.refusePrompt === 402 ? "SPEND_LIMIT" : "RATE_LIMITED") });
      // What camelRun refuses of a prompt: text (but for audio it transcribes), its files' shapes and inline bytes.
      const refused = promptRefusal(body);
      if (refused) return send(refused.status, { error: refused.error, code: refused.code });
      const requestId = body.requestId;
      if (!requests.has(requestId)) {
        requests.set(requestId, { state: "running" });
        void run(agent, requestId, body);
      }
      return send(202, { id: requestId, method: "prompt", state: "running" });
    }
    const request = agent && match![2]?.startsWith("/requests/") ? match![2].slice("/requests/".length) : null;
    if (agent && request && req.method === "GET") {
      await wait(Number(url.searchParams.get("wait") ?? 0) * 1000, () => requests.get(request)?.state !== "running" || agent.deleted);
      // Deleted while asked: camelRun no longer knows it.
      if (agent.deleted) return send(404, { error: "Unknown agent", code: "NOT_FOUND" });
      const record = requests.get(request);
      if (!record) return send(404, { error: "No such request" });
      return send(200, { id: request, method: "prompt", ...record });
    }
    if (agent && match![2] === "/events" && req.method === "GET") {
      const after = Number(req.headers["last-event-id"] ?? 0);
      const pending = () => (events.get(agent.id) ?? []).filter(event => event.id > after);
      await wait(Number(url.searchParams.get("wait") ?? 0) * 1000, () => pending().length > 0 || agent.deleted);
      if (agent.deleted) return send(404, { error: "Unknown agent", code: "NOT_FOUND" });
      const list = pending();
      return send(200, { cursor: String(list.at(-1)?.id ?? after), events: list });
    }
    // A voice session's speech (src/app/voice.ts): taken, as camelRun's 202.
    if (req.method === "POST" && /^\/v1\/voice\/sessions\/[^/]+\/speak$/.test(path)) return send(202, { speechId: `sp_${calls.length}` });
    send(404, { error: `fake camelRun has no ${req.method} ${path}` });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  rt = await testRuntime({ url });

  async function run(agent: FakeAgent, requestId: string, body: Record<string, any>) {
    const emit = (event: Record<string, unknown>) => publish(agent.id, { type: "event", requestId, event });
    const turn: FakeTurn = {
      agent, requestId, text: body.text, body, emit, aborted: false,
      async say(text, chunks = 3) {
        emit({ type: "message_start", message: { role: "assistant", content: [] } });
        const size = Math.ceil(text.length / chunks);
        for (let i = 0; i < text.length; i += size) {
          emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text.slice(i, i + size) } });
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
      },
      async callTool(name, args, overrides = {}) {
        const bot = agent.body.context?.bot;
        const audience = new URL(`/agents/mcp/${bot}`, state.publicUrl).toString();
        const token = await rt.token({
          subject: overrides.subject ?? agent.body.subject, agent: agent.id, definition: agent.body.definition,
          context: overrides.context ?? agent.body.context, tenant: overrides.tenant ?? "test",
        }, audience);
        emit({ type: "tool_execution_start", toolCallId: `call-${name}`, toolName: `bot__${name}`, args });
        const response = await fetch(new URL(`/agents/mcp/${bot}`, state.toolsUrl), {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "agent-runtime/idempotencyKey": `idem-${requestId}-${name}` } } }),
        });
        const answer = response.status === 200 ? await response.json() as any : undefined;
        emit({ type: "tool_execution_end", toolCallId: `call-${name}`, toolName: `bot__${name}`, result: answer?.result ?? null, isError: !!answer?.result?.isError });
        return { status: response.status, ...(answer ? { result: answer.result } : {}) };
      },
    };
    turns.push(turn);
    let result: Awaited<ReturnType<Script>>;
    try { result = await state.script(turn); }
    catch (error) { result = { error: (error as Error).message, code: "failed" }; }
    const outcome = turn.aborted
      ? { result: { error: "aborted", code: "aborted", usage: { costUsd: 0 } } }
      : { result: { reply: result?.reply, ...(result?.stopped ? { stopped: result.stopped, code: result.stopped } : {}), ...(result?.code ? { code: result.code } : {}), ...(result?.error ? { error: result.error } : {}), usage: { costUsd: result?.costUsd ?? 0, ...(result?.imageCostUsd ? { imageCostUsd: result.imageCostUsd } : {}) } } };
    requests.set(requestId, { state: "completed", outcome, ...(result?.stopped ? { stopped: result.stopped } : {}) });
    publish(agent.id, { type: "response", id: requestId, outcome });
  }

  return {
    url, calls, definitions, agents, turns, requests, state, rt,
    /** The turn for a request id, once it started. */
    turn: (requestId: string) => turns.find(turn => turn.requestId === requestId),
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
