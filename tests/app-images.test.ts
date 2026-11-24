// Images in bots end to end: the draw bot (examples/draw-bot) released on real Postgres, v8-exec and SQLite, with
// Discord faked at its HTTP boundary and camelRun's POST /v1/images faked (tests/fake-agent-runtime.ts). A command's
// image goes up as an attachment its embed shows, a button redraws it in place, an attached photo is edited, and a
// refusal reaches the user in words; each image's cost counts on the bot's day.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createNode } from "../src/app/index.ts";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { fakeAgentRuntime } from "./fake-agent-runtime.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };
const PNG = (n: number) => [137, 80, 78, 71, n];

test("the draw bot: /draw posts an image its embed shows, Redo redraws it, a mention edits a photo", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => (req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined);
  const camelRun = await fakeAgentRuntime();
  const keys = ed25519();
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec();
  const node = await createNode({
    node: "node-a", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: {
      url: camelRun.url, apiKey: "camelrun-key", dailyUsd: 1,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const target = input instanceof Request ? input.url : String(input);
        if (target.startsWith("https://cdn.discordapp.com/attachments/")) {
          return Promise.resolve(new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { "content-type": "image/jpeg" } }));
        }
        return fetch(input, init);
      }) as typeof fetch,
    },
  });
  after(async () => {
    await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), camelRun.close()]);
  });
  const files = { "bot.ts": readFileSync(new URL("../examples/draw-bot/bot.ts", import.meta.url), "utf8") };
  const { script, manifest } = await bundleBot(files, "bot.ts", { pool: v8 });
  await node.directory.upsertBot({ id: "draw", name: "draw", description: "Draws" });
  await node.directory.bind("draw", GUILD, [CHANNEL]);
  await node.release("draw", (await node.versions.create("draw", script, manifest)).version);
  const post = async (interaction: object) => {
    const body = JSON.stringify(interaction);
    const response = await fetch(`${node.url}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    assert.equal(response.status, 200);
    return response.json();
  };
  const original = (token: string) => rest.find("PATCH", `/webhooks/${APP}/${token}/messages/@original`);
  const spent = async () => Number((await node.db.query("select usd from bot_ai_spend where bot = 'draw'")).rows[0]?.usd ?? 0);
  const images = () => camelRun.calls.filter(call => call.path === "/v2/images");

  // /draw: deferred, then the image replaces "thinking…", uploaded as files[0] and shown by its embed.
  const draw = {
    id: snowflake(), application_id: APP, type: 2, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
    data: { id: "600000000000000001", name: "draw", type: 1, options: [{ type: 1, name: "draw", options: [{ name: "prompt", type: 3, value: "a camel at dawn" }, { name: "wide", type: 5, value: true }] }] },
  };
  assert.deepEqual(await post(draw), { type: 5 });
  await until(() => original(draw.token).length === 1, 15_000);
  const [drawn] = original(draw.token);
  assert.equal(images()[0]!.body.prompt, "a camel at dawn");
  assert.equal(images()[0]!.body.size, "1536x1024");
  assert.equal(images()[0]!.headers.authorization, "Bearer camelrun-key");
  assert.deepEqual(drawn!.body.attachments, [{ id: 0, filename: "image-1.png" }]);
  assert.deepEqual(drawn!.body.embeds[0].image, { url: "attachment://image-1.png" });
  assert.deepEqual(drawn!.files!.map(file => [file.field, file.name, file.type, [...file.data]]), [["files[0]", "image-1.png", "image/png", PNG(0)]]);
  assert.equal(await spent(), 0.0133);

  // Redo: the button's message is redrawn in place, its file replaced.
  const redo = {
    id: snowflake(), application_id: APP, type: 3, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
    message: { id: snowflake() }, data: { custom_id: `b:draw:redo:${draw.id}`, component_type: 2 },
  };
  assert.deepEqual(await post(redo), { type: 6 });
  await until(() => original(redo.token).length === 1, 15_000);
  const [redrawn] = original(redo.token);
  assert.deepEqual([redrawn!.body.attachments, redrawn!.files!.length, images()[1]!.body.prompt], [[{ id: 0, filename: "image-1.png" }], 1, "a camel at dawn"]);

  // A mention with a photo: camelRun fetches the attachment's URL to edit it, and the result is the reply's file.
  const url = `https://cdn.discordapp.com/attachments/${CHANNEL}/1/cat.jpg?ex=1`;
  const message = (content: string): MessageEvent => ({
    kind: "message", bot: "draw", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "Ana" }, at: Date.now(),
    message: { id: snowflake(), content, mentionsBot: true, attachments: [{ id: "1", name: "cat.jpg", url, contentType: "image/jpeg", size: 2_048 }] },
  });
  const edit = await node.dispatcher.dispatch(message("draw, put it on a beach"));
  assert.ok(edit.ran && edit.outcome.ok, JSON.stringify(edit));
  assert.equal(images()[2]!.body.prompt, "draw, put it on a beach");
  assert.equal(images()[2]!.body.images?.length, 1);
  const reply = rest.find("POST", `/channels/${CHANNEL}/messages`).at(-1)!;
  assert.deepEqual([reply.body.attachments, reply.files!.map(file => [file.name, [...file.data]])], [[{ id: 0, filename: "edited.png" }], [["edited.png", PNG(1)]]]);
  assert.ok(Math.abs(await spent() - 0.0133 * 3) < 1e-9);

  // camelRun's refusal reaches the user in words, and costs nothing.
  camelRun.state.image = { status: 400, body: { type: "error", error: "OpenAI's safety system refused this request (violence)", code: "IMAGE_REFUSED", stage: "input", categories: ["violence"] } };
  const errors = console.error;
  console.error = () => {};
  try {
    const refused = await node.dispatcher.dispatch(message("something violent"));
    assert.ok(refused.ran && refused.outcome.ok, JSON.stringify(refused));
  } finally { console.error = errors; }
  assert.equal(rest.find("POST", `/channels/${CHANNEL}/messages`).at(-1)!.body.content,
    "I couldn't draw that: The image was refused: OpenAI's safety system refused this request (violence)");
  assert.ok(Math.abs(await spent() - 0.0133 * 3) < 1e-9);
});
