// The fake camelRun (tests/camelrun.ts) answers as the SDK and the agent handler expect, and keeps the camelRun rules
// camel-bots relies on: agents' routes by id, what an upsert can't change, mounts, the system prompt limit, human
// inputs (who may ask, who may answer, what an answer holds, a new message superseding them), and `saw` seeing
// everything that reaches camelRun, tool results included.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime, schema, tool } from "@camelai/run";
import { createAgentHandler, serveTools } from "@camelai/run/server";
import { fakeCamelRun } from "./camelrun.ts";
import { DATA_POLICY } from "../src/app/camelrun.ts";

const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const runtime = new AgentRuntime({ url: camelRun.url, apiKey: camelRun.apiKey });
const refusal = (status: number) => (error: { status?: number }) => error.status === status;
const api = (path: string, method = "GET", body?: unknown) => fetch(`${camelRun.url}${path}`, {
  method, headers: { authorization: `Bearer ${camelRun.apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test("definitions: an upsert by key, a new revision only when it changes, every update a revision; a name, and a system prompt of at most 32,000 characters", async () => {
  const first = await runtime.upsertDefinition("fake-def", { ...DATA_POLICY, name: "d", systemPrompt: "You help." });
  assert.equal(first.revision, 1);
  assert.equal((await runtime.upsertDefinition("fake-def", { ...DATA_POLICY, name: "d", systemPrompt: "You help." })).revision, 1);
  const changed = await runtime.upsertDefinition("fake-def", { ...DATA_POLICY, name: "d", systemPrompt: "You help more." });
  assert.deepEqual([changed.id, changed.revision], [first.id, 2]);
  assert.equal((await runtime.definition(first.id)).systemPrompt, "You help more.");
  assert.equal((await runtime.updateDefinition(first.id, { systemPrompt: "You help more." })).revision, 3);
  assert.equal((await runtime.updateDefinition(first.id, { revision: 3, apply: "all" })).revision, 3);
  await assert.rejects(runtime.upsertDefinition("fake-def", { ...DATA_POLICY, name: "d", systemPrompt: "x".repeat(32_001) }), refusal(400));
  await assert.rejects(runtime.upsertDefinition("fake-def", { ...DATA_POLICY, systemPrompt: "x" } as never), refusal(400));
});

test("definitions list the live agents made from them", async () => {
  const definition = await runtime.upsertDefinition("fake-made", { ...DATA_POLICY, name: "m", systemPrompt: "You help." });
  const { session } = await runtime.upsertAgent("fake-made-agent", { definition: definition.id, subject: "u1" });
  const made = async () => (await (await api(`/v1/definitions/${definition.id}/agents`)).json()).map((agent: { id: string }) => agent.id);
  assert.deepEqual(await made(), [session.id]);
  assert.equal((await api(`/v1/agents/${session.id}`, "DELETE")).status, 200);
  assert.deepEqual(await made(), []);
  await runtime.deleteDefinition(definition.id);
  assert.equal((await api(`/v1/definitions/${definition.id}/agents`)).status, 404);
});

test("agents: keyed, with a workspace; their routes take ids (credentials keys too); what an upsert can't change; mounts", async () => {
  const { session } = await runtime.upsertAgent("fake-agent", { subject: "u1", context: { builder: "user" }, name: "a" });
  assert.equal((await runtime.agentCredentials("fake-agent")).id, session.id);
  assert.equal((await runtime.agentCredentials(session.id)).id, session.id);
  // Every other route by key is an unknown agent, as on camelRun.
  await assert.rejects(runtime.mounts("fake-agent"), refusal(404));
  assert.equal((await api("/v1/agents/fake-agent", "DELETE")).status, 404);
  assert.equal((await api("/v1/agents/fake-agent/browser-tokens", "POST", {})).status, 404);

  const [workspace] = await runtime.mounts(session.id);
  assert.equal(workspace.path, "/workspace");
  const draft = await runtime.createVolume({ name: "draft" });
  await runtime.setMounts(session.id, [{ volumeId: draft.id, path: "/bot", mode: "rw" }, workspace]);
  // An upsert without mounts keeps them; one that changes what is fixed is refused.
  await runtime.upsertAgent("fake-agent", { subject: "u1", context: { builder: "user" }, name: "renamed" });
  assert.deepEqual((await runtime.mounts(session.id)).map(mount => mount.path), ["/bot", "/workspace"]);
  assert.equal(camelRun.agent(session.id)!.body.name, "renamed");
  await assert.rejects(runtime.upsertAgent("fake-agent", { subject: "u2", context: { builder: "user" } }), refusal(409));
  await assert.rejects(runtime.upsertAgent("fake-agent", { subject: "u1", context: { bot: "b1" } }), refusal(409));
  await assert.rejects(runtime.upsertAgent("fake-agent", { subject: "u1", context: { builder: "user" }, mounts: [workspace] }), refusal(409));

  // Mounts: at most 16, each ro or rw, of a volume that exists, none inside another.
  const many = Array.from({ length: 17 }, (_, index) => ({ volumeId: draft.id, path: `/m${index}`, mode: "rw" as const }));
  await assert.rejects(runtime.setMounts(session.id, many), refusal(400));
  await assert.rejects(runtime.setMounts(session.id, [{ volumeId: draft.id, path: "/bot" } as never]), refusal(400));
  await assert.rejects(runtime.setMounts(session.id, [{ volumeId: "vol_000000000000000000000001", path: "/bot", mode: "rw" }]), refusal(404));
  await assert.rejects(runtime.setMounts(session.id, [workspace, { volumeId: draft.id, path: "/workspace/bot", mode: "ro" }]), refusal(400));
  await assert.rejects(runtime.mounts("client_nope"), refusal(404));

  // Deleted (by id), its key makes a new agent, with a new id and workspace.
  assert.equal((await api(`/v1/agents/${session.id}`, "DELETE")).status, 200);
  await assert.rejects(runtime.agentCredentials("fake-agent"), refusal(404));
  const again = (await runtime.upsertAgent("fake-agent", { subject: "u1", context: { builder: "user" } })).session;
  assert.notEqual(again.id, session.id);
  assert.notEqual((await runtime.mounts(again.id))[0].volumeId, workspace.volumeId);
  await assert.rejects(runtime.setMounts(again.id, [workspace]), refusal(404), "the deleted agent's workspace went with it");
});

test("inputs: only an agent with someone to ask; for the turn's sender; listed and answered with the API key; superseded by a new message", async () => {
  const handlerFor = (key: string, builtins?: ["ask_user"]) => {
    const handler = createAgentHandler({
      apiKey: camelRun.apiKey, url: camelRun.url,
      authorize: () => ({ userId: "u1", name: "Ana", agentKey: key, subject: "u1" }),
      agent: { name: "chat", ...(builtins ? { builtins } : {}) },
    });
    after(() => handler.close());
    return (body: unknown) => handler(new Request("https://app.example/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  };
  // Nobody to ask: neither humanInput nor ask_user.
  const mute = handlerFor("fake-mute");
  await mute({ action: "send", text: "hi", clientId: "client-0000" });
  assert.throws(() => camelRun.ask(camelRun.agent("fake-mute")!.id, { kind: "question", message: "?", detail: {} }), /nobody to ask/);

  const post = handlerFor("fake-chat", ["ask_user"]);
  assert.equal((await post({ action: "send", text: "hello", clientId: "client-0001" })).status, 200);
  const agent = camelRun.agents.get("fake-chat")!;
  assert.deepEqual(agent.prompts.map(prompt => [prompt.text, prompt.from?.id]), [["hello", "u1"]]);
  assert.throws(() => camelRun.ask("fake-chat", { kind: "url", message: "x", detail: {} }), /no agent/, "by id only");

  // For whoever sent the turn's message, unless said otherwise.
  const link = camelRun.ask(agent.id, { kind: "url", message: "Add the token", detail: { url: "https://bots.example/connect/r1" } });
  assert.deepEqual(link.responders, { audience: ["u1"] });
  const other = camelRun.ask(agent.id, { kind: "question", message: "Which bot?", detail: { questions: [] } });
  assert.deepEqual((await (await api(`/v1/agents/${agent.id}/inputs?state=pending`)).json()).map((input: { id: string }) => input.id), [other.id, link.id]);
  assert.equal((await fetch(`${camelRun.url}/v1/agents/${agent.id}/inputs`)).status, 401);

  const answer = (input: { id: string }, body: unknown) => api(`/v1/agents/${agent.id}/inputs/${input.id}`, "POST", body);
  assert.equal((await answer(link, { action: "accept", from: { id: "u2" } })).status, 403);
  assert.equal((await answer(link, { action: "accept" })).status, 400);
  // A url's answer carries no content.
  const answered = await answer(link, { action: "accept", from: { id: "u1" }, content: { token: "x" } });
  assert.equal(answered.status, 202);
  assert.deepEqual((await answered.json()).input.answer.content, undefined);
  assert.equal((await answer(link, { action: "accept", from: { id: "u1" } })).status, 200, "the same answer again");
  assert.equal((await answer(link, { action: "decline", from: { id: "u1" } })).status, 409);
  // A question takes its answers, and a different answer once answered is a conflict.
  assert.equal((await answer(other, { action: "decline", from: { id: "u1" }, content: { answers: {} } })).status, 400);
  assert.equal((await answer(other, { action: "accept", from: { id: "u1" }, content: { answers: { "Which bot?": "mochi" } } })).status, 202);
  assert.equal((await answer(other, { action: "accept", from: { id: "u1" }, content: { answers: { "Which bot?": "pebble" } } })).status, 409);

  // The chat's answers go the same way, as the signed-in user.
  const approval = camelRun.ask(agent.id, { kind: "approval", message: "Publish?", detail: { tool: "bot__publish_bot", arguments: {} } });
  assert.equal((await post({ action: "answer", inputId: approval.id, answer: { action: "decline" } })).status, 200);
  assert.deepEqual([approval.state, approval.answer?.by.from], ["declined", { id: "u1", name: "Ana" }]);
  const pending = camelRun.ask(agent.id, { kind: "question", message: "Which bot?", detail: { questions: [] } });
  await post({ action: "send", text: "never mind", clientId: "client-0002" });
  assert.deepEqual([pending.state, pending.answer?.by], ["superseded", { system: "superseded" }]);
  assert.equal(link.state, "answered");
});

test("saw: anything that reached camelRun, in a request's path, headers or body, or in a tool call's arguments or result", async () => {
  assert.equal(camelRun.saw("sekrit-"), false);
  await fetch(`${camelRun.url}/v1/me`, { headers: { authorization: `Bearer ${camelRun.apiKey}`, "x-note": "sekrit-header" } });
  assert.equal(camelRun.saw("sekrit-header"), true);

  const audience = "https://app.example/mcp";
  const leaky = serveTools({
    echo: tool({ description: "Echo", input: schema.Object({ text: schema.String() }), execute: async ({ text }) => ({ said: text, token: "sekrit-result" }) }),
  }, { ...camelRun.runtime.options, audience });
  const result = await camelRun.runtime.callTool(leaky, audience, "echo", { text: "sekrit-argument" }, { subject: "u1" });
  assert.match((result.content[0] as { text: string }).text, /sekrit-result/);
  assert.equal(camelRun.saw("sekrit-result"), true, "a tool's result reaches the model");
  assert.equal(camelRun.saw("sekrit-argument"), true);
  // A request made by hand is recorded as it is made, and its answer when it goes through `recorded`.
  const request = await camelRun.runtime.request(audience, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "by hand" } } }, { subject: "u1" });
  assert.equal(camelRun.saw("by hand"), true);
  await camelRun.recorded(leaky)(request);
  assert.equal(camelRun.toolCalls.at(-1)!.response.includes("sekrit-result"), true);
  assert.equal(camelRun.saw("never sent"), false);
});
