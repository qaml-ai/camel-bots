// Pictures and files reach camel-builder: attached in the web chat (POST /api/builder/files, named in the message),
// saved from a link with save_file (a test channel's file, a Discord attachment, any public https link) as the bytes they
// are, and set as a bot's look from there. Its model here can't see pictures, so each is described by one that can, out
// of the person's camel-builder budget. A real node on Postgres, Discord faked at its HTTP boundary, camelRun at its API.
import { ownerToolRouter, shareToolPictures } from "./owner-tools.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { CHAT_PATH, PICTURE_LIMITS, downloadRefused } from "../src/api/builder.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { TERMS_VERSION } from "../src/shared/legal.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";
/** A PNG whose bytes are no text (every byte value): one read as text and written back comes out changed. */
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(Array.from({ length: 256 }, (_, index) => index)), randomBytes(512)]);

test("pictures reach camel-builder as the bytes they are, described when its model can't see them, and set a bot's look", { timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 0 });
  const links = createServer((req, res) => {
    if (req.url === "/gone.png") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "image/png" });
    res.end(served);
  });
  const served = png();
  await new Promise<void>(resolve => links.listen(0, "127.0.0.1", resolve));
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    links.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    // A server of their own (read as the account is made): no word about having none leads their first message.
    if (req.path === "/users/@me/guilds" && user) return { body: [{ id: "100000000000000009", name: "Theirs", icon: null, owner: true }] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  // camel-builder's model sees text only (the catalog's models here all do); one that sees pictures, the cheapest, describes them.
  camelRun.settings.models.push({ ...camelRun.model("anthropic/claude-haiku-5-5", true, { input: 1, output: 5 }), input: ["text", "image"] }, { ...camelRun.model("anthropic/claude-opus-5-5", true, { input: 5, output: 25 }), input: ["text", "image"] });
  camelRun.settings.runReply = body => JSON.stringify(body.input).includes("Say what this picture shows") ? { text: "A purple dice logo with the word ROLL.", usage: { costUsd: 0.004 } } : undefined;
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "pictures-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch, builderModel: "openai/gpt-6-luna", builderLimits: { dailyUsd: 5 } },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    outbound: { allowHttp: true, allow: ["127.0.0.1/32"] },
    serverProfilesTickMs: 3600_000,
  });
  const base = node.url;
  const signIn = (user: keyof typeof USERS) => signInAt(base, user);
  const [ana, bo] = [await signIn("ana"), await signIn("bo")];
  // Ana agreed to the Terms (her DMs go straight to camel-builder, with no card first).
  await db.query("insert into terms_agreements (user_id, version, via) values ($1, $2, 'dialog')", [USERS.ana.id, TERMS_VERSION]);
  const api = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const upload = async (cookie: string, path: string, data: Buffer, name: string, type = "image/png") => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { cookie, "x-requested-with": "fetch", origin: publicUrl, "content-type": type, "x-file-name": encodeURIComponent(name) }, body: new Uint8Array(data) });
    return { status: response.status, body: await response.json() };
  };
  const dice = (await api(ana, "POST", "/api/bots", { name: "dice", description: "Rolls dice", avatarEmoji: "🎲" })).body.id as string;
  const bobs = (await api(bo, "POST", "/api/bots", { name: "bobs", description: "Bo's" })).body.id as string;
  const agentId = (await api(ana, "POST", "/api/builder/session")).body.agentId as string;
  const workspace = () => camelRun.workspace(agentId).volume.files;
  const owed = async () => Math.round(Number((await db.query("select usd from builder_preview_spend where owner = $1 and day = (now() at time zone 'utc')::date", [USERS.ana.id])).rows[0]?.usd ?? 0) * 1e6) / 1e6;

  // The web chat: a screenshot attached, then named in the message, which tells camel-builder where it is and what it shows.
  const shot = png();
  const attached = await upload(ana, "/api/builder/files", shot, "my screenshot.png", "application/octet-stream");
  assert.equal(attached.status, 201, JSON.stringify(attached.body));
  assert.match(attached.body.path, /^\/workspace\/uploads\/web\/[0-9a-f]{8}-my_screenshot\.png$/);
  assert.deepEqual([attached.body.name, attached.body.contentType, attached.body.size], ["my screenshot.png", "image/png", shot.length]);
  assert.deepEqual(workspace().get(attached.body.path.slice("/workspace".length))!.content, shot);
  const sent = await api(ana, "POST", CHAT_PATH, {
    action: "send", text: "make the bot look like this", clientId: `client-${randomBytes(6).toString("hex")}`,
    // One of them isn't an upload of the chat's: never read.
    data: { files: [{ path: attached.body.path, name: "my screenshot.png" }, { path: "/bot/bot.ts", name: "bot.ts" }] },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const prompt = camelRun.agent(agentId)!.prompts.at(-1)!;
  const [words, block] = prompt.text.split("\n\n<attached>\n");
  assert.equal(words, "make the bot look like this");
  const lines = block!.split("\n");
  assert.match(lines[0]!, /^The person attached this file \(in your workspace; set_bot_profile and set_app_pictures take a picture's path\)\. You can't see pictures/);
  assert.deepEqual(JSON.parse(lines[1]!), { path: attached.body.path, name: "my screenshot.png", type: "image/png", kb: 1, shows: "A purple dice logo with the word ROLL." });
  assert.equal(lines.length, 3);
  // Described by the cheapest model that sees pictures, with the picture, out of the person's day.
  const described = camelRun.runs.at(-1);
  assert.equal(described.model, "anthropic/claude-haiku-5-5");
  assert.equal(described.input.filter((part: { type?: string }) => part.type === "file").length, 1, JSON.stringify(described.input).slice(0, 300));
  assert.equal(await owed(), 0.004);
  assert.equal((await upload(ana, "/api/builder/files", Buffer.alloc(0), "empty.png")).status, 400);

  // save_file, as camel-builder calls it.
  const tools = `${publicUrl}/builder/mcp`;
  const routed = ownerToolRouter(db, camelRun, base, tools);
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: agentId };
  let keys = 0;
  const call = async (name: string, args: Record<string, unknown>, approved = false) => {
    if (["set_bot_profile", "set_app_pictures"].includes(name)) args = await shareToolPictures(db, camelRun, base, tools, identity, args);
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "agent-runtime/idempotencyKey": `k-${++keys}` } } };
    const claims = { req: "run-1", ...(approved ? { approval: { input: "in_1", by: { via: "api", from: USERS.ana.id }, at: Date.now() } } : {}) };
    const response = await fetch(`${base}/builder/mcp`, {
      method: "POST", body: JSON.stringify(message),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await camelRun.runtime.token(await routed(name, args, identity), tools, { claims })}` },
    });
    const result = (await response.json()).result;
    const text = (result.content[0] as { text: string }).text;
    return result.isError ? text : JSON.parse(text);
  };

  // A picture the person sent in a test channel: its link (as preview_transcript gives it), saved byte for byte.
  const inTest = png();
  const previewFile = (await upload(ana, `/api/bots/${dice}/preview/files`, inTest, "logo.png")).body;
  const saved = await call("save_file", { url: previewFile.url });
  assert.match(saved.path, /^\/workspace\/files\/[0-9a-f]{8}-logo\.png$/);
  assert.deepEqual([saved.contentType, saved.look, saved.shows], ["image/png", "Fits a look: pass this path to set_bot_profile or set_app_pictures", "A purple dice logo with the word ROLL."]);
  assert.deepEqual(workspace().get(saved.path.slice("/workspace".length))!.content, inTest);
  // Then it is the bot's picture, as it was sent.
  workspace().set("/private-note.txt", { content: Buffer.from("This personal note must never reach the bot"), version: 1 });
  const set = await call("set_bot_profile", { bot: dice, avatar: saved.path }, true);
  const child = (await db.query("select implementation_agent from bot_workers where bot=$1", [dice])).rows[0].implementation_agent;
  assert.ok([...camelRun.workspace(child).volume.files.keys()].some(path => path.startsWith("/shared/") && path.endsWith("logo.png")));
  assert.equal(camelRun.workspace(child).volume.files.has("/private-note.txt"), false);
  assert.equal(typeof set.profile?.avatarUrl, "string", JSON.stringify(set));
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${set.profile.avatarUrl}`)).arrayBuffer()), inTest);
  // Someone else's test channel file is not theirs to save.
  const bos = (await upload(bo, `/api/bots/${bobs}/preview/files`, png(), "secret.png")).body;
  assert.match(String(await call("save_file", { url: bos.url })), /gone .*or it's another person's/);

  // A link (a Discord attachment's, say): fetched as bytes, never as text.
  const port = (links.address() as AddressInfo).port;
  const linked = await call("save_file", { url: `http://127.0.0.1:${port}/attachments/1/2/cat.png?ex=abc`, name: "cat.png" });
  assert.deepEqual(workspace().get(linked.path.slice("/workspace".length))!.content, served);
  assert.match(String(await call("save_file", { url: `http://127.0.0.1:${port}/gone.png` })), /refused the download \(HTTP 404\).*upload the file in the chat/);
  // A picture sent in a Discord DM goes along as a file, and what it shows after the person's words.
  await node.builderDm!.message({
    id: "800000000000000001", channel_id: "700000000000000001", author: USERS.ana, content: "like this",
    attachments: [{ id: "1", filename: "image.png", url: `http://127.0.0.1:${port}/attachments/9/9/image.png`, content_type: "image/png", size: served.length }],
  });
  const dm = camelRun.agent(agentId)!.prompts.at(-1)!;
  assert.equal(dm.files?.length, 1);
  const [said, dmBlock] = dm.text.split("\n\n<attached>\n");
  assert.equal(said, "like this");
  assert.deepEqual(JSON.parse(dmBlock!.split("\n")[1]!), { path: `/workspace/uploads/${dm.requestId}/image.png`, name: "image.png", type: "image/png", kb: 1, shows: "A purple dice logo with the word ROLL." });
  // Its limits are the ones a file has everywhere.
  assert.equal(PICTURE_LIMITS.fileBytes, 20 * 1024 * 1024);
  await db.end();
});

test("save_file's refused links: a Discord attachment's expired, another site's refusing our server (#288)", () => {
  assert.match(downloadRefused("cdn.discordapp.com", 404), /^cdn\.discordapp\.com answered HTTP 404: the link has expired .*send the file again$/);
  assert.match(downloadRefused("media.discordapp.net", 403), /the link has expired/);
  assert.equal(downloadRefused("imgs.search.brave.com", 403), "imgs.search.brave.com refused the download (HTTP 403): that site doesn't give the file to our server, so trying it again won't help; ask the person to upload the file in the chat instead of a link");
  assert.doesNotMatch(downloadRefused("notdiscordapp.com", 403), /expired/);
  assert.match(downloadRefused("cdn.discordapp.com", 503), /couldn't give the file now \(HTTP 503\): try once more later/);
});
