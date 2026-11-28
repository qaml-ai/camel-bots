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
  const requests = new Map<string, { state: "running" | "completed"; text?: string; outcome?: unknown; stopped?: string; status?: string }>();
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
  let serverUrl = "";
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBuf = Buffer.concat(chunks);
    const text = rawBuf.toString("utf8");
    const ct = String(req.headers["content-type"] ?? "");
    const body = text && (!ct || ct.includes("json")) ? (() => { try { return JSON.parse(text); } catch { return undefined; } })() : undefined;
    const url = new URL(req.url!, "http://fake");
    const path = url.pathname;
    calls.push({ method: req.method!, path, body: body ?? (ct.includes("multipart/form-data") ? { multipart: text } : undefined), headers: req.headers });
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (path.endsWith("/.well-known/jwks.json") || path.startsWith("/.well-known/")) {
      const answer = await rt.fetch(new URL("/v2/.well-known/jwks.json", serverUrl));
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
    const fileAt = path.startsWith("/signed/") ? path.slice("/signed".length) : /^\/v[12]\/agents\/[^/]+\/files(\/.*)$/.exec(path)?.[1];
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
    if (req.method === "POST" && (path === "/v1/runs" || path === "/v2/runs/text")) {
      return send(200, { id: `run_${randomBytes(4).toString("hex")}`, status: "completed", text: "OK", output: null, error: null, usage: { costUsd: 0.0001 }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null, ...state.runReply?.(body) });
    }
    if (req.method === "POST" && (path === "/v1/transcriptions" || path === "/v2/transcriptions")) {
      if (state.transcription) return send(state.transcription.status, state.transcription.body);
      const fromUrl = typeof body?.url === "string" ? new URL(body.url).pathname.split("/").at(-1) : undefined;
      const fromMultipart = /filename="([^"]+)"/.exec(text)?.[1];
      const name = fromUrl ?? fromMultipart ?? "audio.ogg";
      return send(200, { text: `What ${name} said.`, language: "en", durationSeconds: 8, model: "openai/gpt-transcribe", costUsd: 0.0006 });
    }
    const v2RepoWrite = /^\/v2\/repos\/([^/]+)\/write$/.exec(path);
    if (req.method === "POST" && v2RepoWrite) {
      for (const put of (body?.puts ?? []) as Array<{ path: string; content?: string; base64?: string }>) {
        const clean = String(put.path).replace(/^\/+/, "");
        const buf = typeof put.base64 === "string" ? Buffer.from(put.base64, "base64") : Buffer.from(String(put.content ?? ""), "utf8");
        state.files.set(`/workspace/${clean}`, buf);
      }
      return send(200, { commit: `c_${calls.length}`, tree: "t_1", changed: [], totalBytes: 0 });
    }
    const v2RepoFiles = /^\/v2\/repos\/([^/]+)\/files$/.exec(path);
    if (req.method === "GET" && v2RepoFiles) {
      const rel = String(url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      const buf = state.files.get(`/workspace/${rel}`) ?? state.files.get(`/${rel}`);
      if (!buf) return send(404, { error: "No such file" });
      return send(200, { path: rel, size: buf.length, binary: true, content: null, base64: buf.toString("base64"), commit: "c_1" });
    }
    if (req.method === "POST" && (path === "/v1/images" || path === "/v2/images")) {
      if (state.image) return send(state.image.status, state.image.body);
      const [width, height] = String(body.size ?? "1024x1024").split("x").map(Number);
      const bytes = Buffer.from([137, 80, 78, 71, body.images?.length ?? 0]);
      const id = `img_${randomBytes(4).toString("hex")}`;
      state.files.set(`/v2-images/${id}`, bytes);
      return send(200, {
        id,
        images: [{ id, contentType: "image/png", width, height, data: bytes.toString("base64"), url: `/v2/images/${id}` }],
        model: "openai/gpt-image-2.5-flare",
        usage: { inputTokens: 16, outputTokens: 439, costUsd: 0.0133 },
        costUsd: 0.0133,
      });
    }
    const v2ImgMatch = /^\/v2\/images\/([^/]+)$/.exec(path);
    if (req.method === "GET" && v2ImgMatch) {
      const bytes = state.files.get(`/v2-images/${decodeURIComponent(v2ImgMatch[1]!)}`);
      if (!bytes) return send(404, { error: "No such image" });
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(bytes);
    }
    if (req.method === "PUT" && /^\/v2\/agents\/([^/]+)$/.test(path)) {
      const key = decodeURIComponent(path.slice("/v2/agents/".length));
      if (body.model === "nobody/unknown") return send(400, { error: "Unknown model nobody/unknown" });
      const normalized = { ...body, ...(body.toolIdentity ? { subject: body.toolIdentity.subject, context: body.toolIdentity.context } : {}) };
      let agent = agents.get(key);
      if (!agent || agent.deleted) {
        agent = { id: `agt_${agents.size + 1}`, key, body: normalized, deleted: false };
        agents.set(key, agent);
      } else agent.body = normalized;
      return send(200, { id: agent.id, key: agent.key, agentToken: `agent-token-${agent.id}` });
    }
    const v2AgentMatch = /^\/v2\/agents\/([^/]+)(\/.*)?$/.exec(path);
    if (v2AgentMatch) {
      const ref = decodeURIComponent(v2AgentMatch[1]!);
      const rest = v2AgentMatch[2] ?? "";
      const agent = [...agents.values()].find(entry => (entry.id === ref || entry.key === ref) && !entry.deleted);
      if (!agent) return send(404, { error: "Unknown agent", code: "NOT_FOUND" });
      const v2RunOf = (requestId: string) => {
        const record = requests.get(requestId);
        if (!record) return null;
        const resObj = (record.outcome as any)?.result;
        const stopped = record.stopped ?? resObj?.stopped;
        const status = record.state === "running" ? "running"
          : stopped === "cancelled" || resObj?.code === "aborted" ? "cancelled"
            : resObj?.error || stopped ? "failed" : "completed";
        const errCode = resObj?.code ?? (stopped === "spend_limit" ? "spend_limit" : stopped === "turn_limit" ? "turn_limit" : "failed");
        const errMessage = resObj?.error ?? (stopped === "spend_limit" ? "Spend limit reached" : stopped === "turn_limit" ? "Turn limit reached" : undefined);
        return {
          id: requestId, agentId: agent.id, idempotencyKey: requestId, startedAt: Date.now(), status,
          text: resObj?.reply ?? record.text ?? "", output: null, batchedInto: null, inputs: [],
          usage: resObj?.usage ?? { costUsd: 0 },
          error: (resObj?.error || stopped) ? { code: errCode, message: errMessage ?? errCode } : null,
        };
      };
      if (req.method === "DELETE" && !rest) { agent.deleted = true; wake(); return send(200, { deleted: true }); }
      if (req.method === "GET" && !rest) {
        const agentRuns = turns.filter(t => t.agent === agent).map(t => v2RunOf(t.requestId)).filter((r): r is NonNullable<typeof r> => r !== null);
        const active = agentRuns.find(r => r.status === "running") ?? null;
        const lastRun = agentRuns.at(-1) ?? null;
        return send(200, { id: agent.id, key: agent.key, repoId: `repo_${agent.id}`, branch: "main", activeRunId: active?.id ?? null, lastRun });
      }
      if (req.method === "PUT" && rest === "/repo") {
        return send(200, { repoId: `repo_${agent.id}` });
      }
      if (req.method === "POST" && (rest === "/abort" || /^\/runs\/[^/]+\/cancel$/.test(rest))) {
        for (const turn of turns) if (turn.agent === agent && requests.get(turn.requestId)?.state === "running") turn.aborted = true;
        wake();
        return send(200, { aborted: true, cancelled: true });
      }
      if (req.method === "POST" && rest === "/runs") {
        if (body?.speak && state.refuseSpeak) return send(state.refuseSpeak.status, { error: "refused", code: state.refuseSpeak.code });
        if (state.refusePrompt) return send(state.refusePrompt, { error: state.refuseError, code: state.refuseCode || (state.refusePrompt === 402 ? "SPEND_LIMIT" : "RATE_LIMITED") });
        const v2Files = Array.isArray(body?.files) && body.files.every((f: any) => f && typeof f === "object" && typeof f.path === "string" && typeof f.commit === "string");
        const promptBody = { ...body, text: body?.text ?? body?.prompt ?? body?.input ?? "", ...(v2Files ? { files: undefined } : {}) };
        const refused = promptRefusal(promptBody);
        if (refused) return send(refused.status, { error: refused.error, code: refused.code });
        const requestId = body.idempotencyKey ?? body.requestId ?? `run_${randomBytes(4).toString("hex")}`;
        if (!requests.has(requestId)) {
          requests.set(requestId, { state: "running" });
          void run(agent, requestId, { ...body, text: promptBody.text });
        }
        return send(202, { id: requestId, runId: requestId, idempotencyKey: requestId, status: "running", startedAt: Date.now() });
      }
      const runMatch = /^\/runs\/([^/]+)$/.exec(rest);
      if (runMatch && req.method === "GET") {
        const requestId = decodeURIComponent(runMatch[1]!);
        await wait(Number(url.searchParams.get("wait") ?? 0) * 1000, () => requests.get(requestId)?.state !== "running" || agent.deleted);
        if (agent.deleted) return send(404, { error: "Unknown agent", code: "NOT_FOUND" });
        const runObj = v2RunOf(requestId);
        if (!runObj) return send(404, { error: "No such run", code: "run_not_found" });
        return send(200, runObj);
      }
      if (rest === "/events" && req.method === "GET") {
        const afterParam = url.searchParams.get("after");
        const follow = url.searchParams.get("follow") === "1";
        const toV2Events = (list: Array<{ id: number; data: unknown }>) => list.map(entry => {
          const d = entry.data as Record<string, any>;
          if (d.type === "event") {
            const ev = d.event as Record<string, any>;
            if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") {
              return { seq: entry.id, runId: d.requestId, type: "text_delta", data: { delta: ev.assistantMessageEvent.delta }, createdAt: Date.now() };
            }
            if (ev?.type === "tool_execution_start") {
              return { seq: entry.id, runId: d.requestId, type: "tool_call_start", data: { callId: ev.toolCallId, name: ev.toolName, args: ev.args }, createdAt: Date.now() };
            }
            if (ev?.type === "tool_execution_end") {
              return { seq: entry.id, runId: d.requestId, type: "tool_call_end", data: { callId: ev.toolCallId, name: ev.toolName, ok: !ev.isError }, createdAt: Date.now() };
            }
            return { seq: entry.id, runId: d.requestId, type: ev?.type ?? "event", data: ev ?? {}, createdAt: Date.now() };
          }
          if (d.type === "response") {
            const resObj = d.outcome?.result;
            const kind = resObj?.code === "aborted" ? "run_cancelled" : resObj?.error ? "run_failed" : "run_completed";
            return {
              seq: entry.id, runId: d.id, type: kind,
              data: {
                ...(resObj?.usage ? { usage: resObj.usage } : {}),
                ...(resObj?.error ? { error: { code: resObj.code ?? "failed", message: resObj.error } } : {}),
              },
              createdAt: Date.now(),
            };
          }
          return { seq: entry.id, runId: null, type: String(d.type ?? "event"), data: d, createdAt: Date.now() };
        });
        const all = events.get(agent.id) ?? [];
        if (afterParam === "latest") {
          return send(200, { events: [], nextAfter: all.at(-1)?.id ?? 0 });
        }
        const after = Number(afterParam ?? req.headers["last-event-id"] ?? 0);
        const pending = () => (events.get(agent.id) ?? []).filter(event => event.id > after);
        if (follow) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.flushHeaders();
          let sentCursor = after;
          const flush = () => {
            const fresh = (events.get(agent.id) ?? []).filter(e => e.id > sentCursor);
            for (const v2ev of toV2Events(fresh)) {
              res.write(`data: ${JSON.stringify(v2ev)}\n\n`);
              sentCursor = Math.max(sentCursor, v2ev.seq);
            }
            if (agent.deleted) { res.end(); return true; }
            return false;
          };
          if (!flush()) {
            const listener = () => { if (flush()) { waiters.delete(listener); } };
            waiters.add(listener);
            req.on("close", () => { waiters.delete(listener); });
          }
          return;
        }
        await wait(Number(url.searchParams.get("wait") ?? 0) * 1000, () => pending().length > 0 || agent.deleted);
        if (agent.deleted) return send(404, { error: "Unknown agent", code: "NOT_FOUND" });
        const list = pending();
        return send(200, { cursor: String(list.at(-1)?.id ?? after), nextAfter: list.at(-1)?.id ?? after, events: toV2Events(list) });
      }
      return send(404, { error: `fake camelRun has no ${req.method} ${path}` });
    }
    if (req.method === "POST" && /^\/v2\/voice\/sessions\/[^/]+\/speak$/.test(path)) return send(202, { speechId: `sp_${calls.length}` });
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
  serverUrl = url;
  rt = await testRuntime({ url: `${url}/v2` });

  async function run(agent: FakeAgent, requestId: string, body: Record<string, any>) {
    const emit = (event: Record<string, unknown>) => publish(agent.id, { type: "event", requestId, event });
    const turn: FakeTurn = {
      agent, requestId, text: body.text, body, emit, aborted: false,
      async say(text, chunks = 3) {
        const rec = requests.get(requestId);
        emit({ type: "message_start", message: { role: "assistant", content: [] } });
        const size = Math.ceil(text.length / chunks);
        let acc = "";
        for (let i = 0; i < text.length; i += size) {
          const piece = text.slice(i, i + size);
          acc += piece;
          if (rec) rec.text = acc;
          emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: piece } });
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
