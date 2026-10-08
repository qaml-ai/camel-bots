// The fake camelRun (tests/camelrun.ts) answers as the SDK and the agent handler expect, and keeps the camelRun rules
// camel-bots relies on: what an upsert can't change, the mount limit, the system prompt limit, and human inputs (who may
// answer, and a new message superseding them).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime } from "@camelai/run";
import { createAgentHandler } from "@camelai/run/server";
import { fakeCamelRun } from "./camelrun.ts";

const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const runtime = new AgentRuntime({ url: camelRun.url, apiKey: camelRun.apiKey });
const refusal = (status: number) => (error: { status?: number }) => error.status === status;

test("definitions: an upsert by key, a new revision only when it changes; a system prompt of at most 32,000 characters", async () => {
  const first = await runtime.upsertDefinition("fake-def", { name: "d", systemPrompt: "You help." });
  assert.equal(first.revision, 1);
  assert.equal((await runtime.upsertDefinition("fake-def", { name: "d", systemPrompt: "You help." })).revision, 1);
  const changed = await runtime.upsertDefinition("fake-def", { name: "d", systemPrompt: "You help more." });
  assert.deepEqual([changed.id, changed.revision], [first.id, 2]);
  assert.equal((await runtime.definition(first.id)).systemPrompt, "You help more.");
  await assert.rejects(runtime.upsertDefinition("fake-def", { name: "d", systemPrompt: "x".repeat(32_001) }), refusal(400));
});

test("agents: keyed, with a workspace; subject, context, definition and mounts are fixed; at most 16 mounts", async () => {
  const { session } = await runtime.upsertAgent("fake-agent", { subject: "u1", context: { builder: "user" }, name: "a" });
  assert.equal((await runtime.agentCredentials("fake-agent")).id, session.id);
  assert.equal((await runtime.agentCredentials(session.id)).id, session.id);
  const [workspace] = await runtime.mounts(session.id);
  assert.equal(workspace.path, "/workspace");
  await runtime.setMounts(session.id, [{ volumeId: "vol_000000000000000000000001", path: "/bot", mode: "rw" }, workspace]);
  // An upsert without mounts keeps them; one that changes what is fixed is refused.
  await runtime.upsertAgent("fake-agent", { subject: "u1", context: { builder: "user" }, name: "renamed" });
  assert.deepEqual((await runtime.mounts(session.id)).map(mount => mount.path), ["/bot", "/workspace"]);
  assert.equal(camelRun.agent(session.id)!.body.name, "renamed");
  await assert.rejects(runtime.upsertAgent("fake-agent", { subject: "u2", context: { builder: "user" } }), refusal(409));
  await assert.rejects(runtime.upsertAgent("fake-agent", { subject: "u1", context: { bot: "b1" } }), refusal(409));
  await assert.rejects(runtime.upsertAgent("fake-agent", { subject: "u1", context: { builder: "user" }, mounts: [workspace] }), refusal(409));
  const many = Array.from({ length: 17 }, (_, index) => ({ volumeId: `vol_${String(index).padStart(24, "0")}`, path: `/m${index}`, mode: "rw" as const }));
  await assert.rejects(runtime.setMounts(session.id, many), refusal(400));
  await assert.rejects(runtime.mounts("client_nope"), refusal(404));
});

test("inputs: listed and answered with the API key, by their audience only; a new message supersedes those pending", async () => {
  const handler = createAgentHandler({
    apiKey: camelRun.apiKey, url: camelRun.url,
    authorize: () => ({ userId: "u1", name: "Ana", agentKey: "fake-chat", subject: "u1" }),
    agent: { name: "chat" },
  });
  const post = (body: unknown) => handler(new Request("https://app.example/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  assert.equal((await post({ action: "send", text: "hello", clientId: "client-0001" })).status, 200);
  const agent = camelRun.agents.get("fake-chat")!;
  assert.deepEqual(agent.prompts.map(prompt => [prompt.text, prompt.from?.id]), [["hello", "u1"]]);

  const api = (path: string, body?: unknown) => fetch(`${camelRun.url}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${camelRun.apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const link = camelRun.ask(agent.id, { kind: "url", message: "Add the token", detail: { url: "https://bots.example/connect/r1" }, audience: ["u1"] });
  const other = camelRun.ask(agent.id, { kind: "question", message: "Which bot?", detail: { questions: [] }, audience: ["u1"] });
  assert.deepEqual((await (await api(`/v1/agents/${agent.id}/inputs?state=pending`)).json()).map((input: { id: string }) => input.id), [other.id, link.id]);
  assert.equal((await fetch(`${camelRun.url}/v1/agents/${agent.id}/inputs`)).status, 401);

  assert.equal((await api(`/v1/agents/${agent.id}/inputs/${link.id}`, { action: "accept", from: { id: "u2" } })).status, 403);
  assert.equal((await api(`/v1/agents/${agent.id}/inputs/${link.id}`, { action: "accept" })).status, 400);
  const answered = await api(`/v1/agents/${agent.id}/inputs/${link.id}`, { action: "accept", from: { id: "u1" } });
  assert.equal(answered.status, 202);
  assert.equal((await answered.json()).input.state, "answered");
  assert.equal((await api(`/v1/agents/${agent.id}/inputs/${link.id}`, { action: "accept", from: { id: "u1" } })).status, 200, "the same answer again");
  assert.equal((await api(`/v1/agents/${agent.id}/inputs/${link.id}`, { action: "decline", from: { id: "u1" } })).status, 409);

  // The chat's answers go the same way, as the signed-in user.
  const approval = camelRun.ask(agent.id, { kind: "approval", message: "Publish?", detail: { tool: "bot__publish_bot", arguments: {} }, audience: ["u1"] });
  assert.equal((await post({ action: "answer", inputId: approval.id, answer: { action: "decline" } })).status, 200);
  assert.deepEqual([approval.state, approval.answer?.by.from], ["declined", { id: "u1", name: "Ana" }]);
  await post({ action: "send", text: "never mind", clientId: "client-0002" });
  assert.deepEqual([other.state, other.answer?.by], ["superseded", { system: "superseded" }]);
  assert.equal(link.state, "answered");
  await handler.close();
});
