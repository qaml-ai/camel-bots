import assert from "node:assert/strict";
import { after, test } from "node:test";
import { agentToolsHandler } from "../src/api/agent-tools.ts";
import { toolsAudience } from "../src/app/agents.ts";
import type { Versions } from "../src/app/versions.ts";
import type { ToolEvent } from "../src/types.ts";
import { fakeAgentRuntime } from "./fake-agent-runtime.ts";

const BOT = "voicebot";
const GUILD = "100000000000000001";
const PUBLIC_URL = "https://bots.example.test";

test("agent-tools: live voice tool call with signed requestId succeeds via voice_calls while non-voice unresolved requestId fails closed", async () => {
  const runtime = await fakeAgentRuntime();
  after(() => runtime.close());

  type TurnRow = { id: string; state: string; guild: string | null; channel: string | null; user_id: string | null; user_name: string | null };
  let turns: TurnRow[] = [];
  let liveVoiceGuild: string | null = GUILD;
  let v2LookupCalls = 0;

  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("from (select $1::text as bot)")) {
        return { rows: [{ owner: `bot:${BOT}`, paused: false, known: true }], rowCount: 1 };
      }
      if (sql.includes("select state as _turn_state") && sql.includes("from bot_agent_turns")) {
        const [, id] = params as [string, string];
        const found = turns.find(t => t.id === id);
        return { rows: found ? [{ _turn_state: found.state, ...found }] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes("select 1 from bot_agent_turns") && sql.includes("state = 'running'")) {
        const anyRunning = turns.some(t => t.state === "running");
        return { rows: anyRunning ? [{ "?column?": 1 }] : [], rowCount: anyRunning ? 1 : 0 };
      }
      if (sql.includes("select 1 from bot_agent_turns") && sql.includes("id = $2")) {
        const [, id] = params as [string, string];
        const found = turns.some(t => t.id === id);
        return { rows: found ? [{ "?column?": 1 }] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes("select 1 from bot_agent_turns where agent_id = $1 limit 1")) {
        return { rows: turns.length > 0 ? [{ "?column?": 1 }] : [], rowCount: turns.length > 0 ? 1 : 0 };
      }
      if (sql.includes("from bot_agent_turns") && sql.includes("id = $2") && sql.includes("state = 'running'")) {
        const [, id] = params as [string, string];
        const found = turns.find(t => t.id === id && t.state === "running");
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes("from bot_agent_turns") && sql.includes("order by created_at")) {
        const found = turns.find(t => t.state === "running");
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes("from voice_calls")) {
        return { rows: liveVoiceGuild ? [{ guild: liveVoiceGuild }] : [], rowCount: liveVoiceGuild ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const events: ToolEvent[] = [];
  const customFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/agents/voice-agt/runs/")) {
      v2LookupCalls++;
      if (url.endsWith("/run_v2_500")) return new Response("upstream error", { status: 502 });
      if (url.endsWith("/run_v2_matched")) return Response.json({ id: "run_v2_matched", idempotencyKey: "turn_text" });
      if (url.endsWith("/run_v2_completed_dm")) return Response.json({ id: "run_v2_completed_dm", idempotencyKey: "turn_dm_done" });
      return new Response(null, { status: 404 });
    }
    return fetch(input, init);
  };

  const handler = agentToolsHandler({
    db: db as any,
    versions: { releasedManifest: async () => ({ manifest: { tools: [{ name: "lookup", input: {} }] } }) } as unknown as Versions,
    v2Tenant: { tenantId: "test", apiKey: "v2-key", url: `${runtime.url}/v2` },
    publicUrl: PUBLIC_URL,
    fetch: customFetch,
    dispatch: async event => {
      events.push(event);
      return { ran: true, node: "n1", outcome: { ok: true, result: { ok: true }, wallMs: 1, logs: [] } };
    },
  });

  const invoke = async (req?: string) => {
    const token = await runtime.rt.token(
      { subject: `bot:${BOT}`, agent: "voice-agt", context: { bot: BOT, agent: "helper", key: `voice-${GUILD}` }, tenant: "test" },
      toolsAudience("test", BOT, PUBLIC_URL),
      req ? { claims: { req } } : undefined,
    );
    const response = await handler(new Request(`${PUBLIC_URL}/agents/mcp/${BOT}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: {} } }),
    }), BOT);
    assert.equal(response.status, 200);
    return (await response.json()) as { result: { isError?: boolean; content: Array<{ type: string; text: string }> } };
  };

  // 1) Live voice tool call WITH signed requestId and NO bot_agent_turns row SUCCEEDS via voice_calls (no wasted v2 lookup).
  const voiceRes = await invoke("vc_live_req_1");
  assert.equal(voiceRes.result.isError, undefined, "live voice tool call with signed requestId must succeed");
  assert.equal(events.length, 1);
  assert.equal(events[0]!.guild, GUILD);
  assert.equal(events[0]!.call.turn, null);
  assert.equal(v2LookupCalls, 0, "live voice call with 0 running turns should not need a v2 /runs lookup");

  // 2) If a running text turn ALSO exists on the same agent, an unresolvable requestId fails closed (does NOT fall back to voice or the running turn).
  turns = [{ id: "turn_text", state: "running", guild: null, channel: "200000000000000001", user_id: "300000000000000001", user_name: "Ana" }];
  const conflict500 = await invoke("run_v2_500");
  assert.equal(conflict500.result.isError, true, "5xx lookup with running text turn must fail closed even when voice_calls is live");
  assert.match(conflict500.result.content[0]!.text, /retry/i);
  assert.equal(events.length, 1);

  const conflict404 = await invoke("run_v2_unknown");
  assert.equal(conflict404.result.isError, true, "404 lookup with running text turn must fail closed even when voice_calls is live");
  assert.equal(events.length, 1);

  // 3) Matching v2 runId resolves to the running DM text turn (guild: null, not voice guild).
  const matched = await invoke("run_v2_matched");
  assert.equal(matched.result.isError, undefined);
  assert.equal(events.length, 2);
  assert.equal(events[1]!.guild, null);
  assert.equal(events[1]!.call.turn, "turn_text");

  // 4) Non-voice call (no live voice_calls row) with unresolvable requestId fails closed both with and without a running turn.
  liveVoiceGuild = null;
  const nonVoiceWithRunning = await invoke("run_v2_unknown");
  assert.equal(nonVoiceWithRunning.result.isError, true, "non-voice unresolvable requestId with running turn must fail closed");
  assert.equal(events.length, 2);

  turns = [];
  const nonVoiceNoRunning = await invoke("run_v2_unknown");
  assert.equal(nonVoiceNoRunning.result.isError, true, "non-voice unresolvable requestId with 0 running turns must fail closed");
  assert.equal(events.length, 2);

  // 5) Late tool call from a completed DM turn MUST NOT fall back to a live voice_calls guild on the same agent.
  liveVoiceGuild = GUILD;
  turns = [{ id: "turn_dm_done", state: "delivered", guild: null, channel: "200000000000000002", user_id: "300000000000000001", user_name: "Ana" }];
  const lookupsBeforeLateDm = v2LookupCalls;
  const lateDm = await invoke("run_v2_completed_dm");
  assert.equal(lateDm.result.isError, true, "late completed DM turn must fail closed instead of inheriting voice guild");
  assert.equal(events.length, 2);
  assert.equal(v2LookupCalls, lookupsBeforeLateDm + 1);

  // Subsequent retry of the same late DM runId hits the cache without calling v2 again and still fails closed.
  const lateDmRetry = await invoke("run_v2_completed_dm");
  assert.equal(lateDmRetry.result.isError, true);
  assert.equal(v2LookupCalls, lookupsBeforeLateDm + 1);
  assert.equal(events.length, 2);

  // Indeterminate v2 lookup error (502) while a completed turn and live voice call both exist must fail closed.
  const lateDm500 = await invoke("run_v2_500");
  assert.equal(lateDm500.result.isError, true);
  assert.equal(events.length, 2);

  // A genuine live voice call requestId (v2 returns 404 / not a text turn) still succeeds via voice_calls even when completed turns exist.
  const voiceWithHistory = await invoke("vc_live_req_2");
  assert.equal(voiceWithHistory.result.isError, undefined, "live voice call must still succeed when unrelated completed turns exist");
  assert.equal(events.length, 3);
  assert.equal(events[2]!.guild, GUILD);
  assert.equal(events[2]!.call.turn, null);
});

test("agent-tools: previewCall forwards collaborator's turn.preview.owner rather than app_bots.owner", async () => {
  const runtime = await fakeAgentRuntime();
  after(() => runtime.close());

  const OWNER = "owner-user-1";
  const COLLAB = "collab-user-2";
  const receivedPreviews: Array<{ owner: string; generation: number; code: string; actor: string }> = [];

  const db = {
    async query(sql: string) {
      if (sql.includes("select owner from app_bots")) {
        return { rows: [{ owner: OWNER }], rowCount: 1 };
      }
      if (sql.includes("select tools from preview_agents")) {
        return { rows: [{ tools: [{ name: "lookup", input: {} }] }], rowCount: 1 };
      }
      if (sql.includes("select state as _turn_state") && sql.includes("from bot_agent_turns")) {
        return {
          rows: [{
            _turn_state: "running",
            id: "prev-turn-1",
            preview: { owner: COLLAB, generation: 3, code: "draft", run: 7, actor: "person" },
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const handler = agentToolsHandler({
    db: db as any,
    versions: { releasedManifest: async () => null } as unknown as Versions,
    v2Tenant: { tenantId: "test", apiKey: "v2-key", url: `${runtime.url}/v2` },
    publicUrl: PUBLIC_URL,
    dispatch: async () => { throw new Error("not used for preview"); },
    previewTool: async input => {
      receivedPreviews.push(input.preview);
      return { seq: 8, bot: BOT, owner: input.preview.owner, actor: input.preview.actor, code: input.preview.code, kind: "run", request: { kind: "tool" }, actions: [], outcome: { ok: true, result: { ok: true }, wallMs: 1, logs: [] }, createdAt: new Date().toISOString() } as any;
    },
  });

  const token = await runtime.rt.token(
    { subject: OWNER, agent: "prev-agt-1", context: { bot: BOT, agent: "helper", key: "k1", preview: 3, code: "draft" }, tenant: "test" },
    toolsAudience("test", BOT, PUBLIC_URL),
    { claims: { req: "prev-turn-1" } },
  );
  const response = await handler(new Request(`${PUBLIC_URL}/agents/mcp/${BOT}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: {} } }),
  }), BOT);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { result: { isError?: boolean } };
  assert.equal(body.result.isError, undefined);
  assert.equal(receivedPreviews.length, 1);
  assert.equal(receivedPreviews[0]!.owner, COLLAB, "collaborator preview tool must bill/run as collaborator, not bot owner");
});
