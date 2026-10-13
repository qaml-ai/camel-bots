// camel-builder draws a bot's picture or banner (generate_image) and sets it: on the camel app with set_bot_profile, under
// the bot's own Discord app with set_app_pictures, each behind the person's approval. A drawn PNG is larger than a
// look takes (700 KB), so it is made smaller to fit (src/api/pictures.ts). A real node on Postgres, Discord faked at
// its HTTP boundary, camelRun at its API (tests/camelrun.ts), where the drawn file sits in the agent's workspace.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { decodePng, shrinkPng } from "../src/api/pictures.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";
const LIMIT = 700 * 1024;

/** A PNG of `channels` (1 grey, 2 grey and alpha, 3 RGB, 4 RGBA) with each pixel from `pixel`, as an image model writes one. */
function png(width: number, height: number, channels: number, pixel: (x: number, y: number) => number[]): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * (stride + 1) + 1 + x * channels);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = { 1: 0, 2: 4, 3: 2, 4: 6 }[channels]!;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** A drawing-sized PNG: shaded, with grain, so it doesn't compress to nothing (about 3 MB at 1,024 px). */
const drawing = (width: number, height: number, seed = 1) => {
  let state = seed;
  const grain = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648 * 60;
  return png(width, height, 3, (x, y) => [(x / 6 + grain()) | 0, (y / 6 + grain()) | 0, ((x + y) / 12 + grain()) | 0]);
};
const sizeOf = (bytes: Uint8Array) => { const image = decodePng(bytes)!; return [image.width, image.height]; };
const fromDataUri = (uri: string) => Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");

test("a PNG over a look's limit is halved until it fits: each pixel the average of four, transparency kept", () => {
  const small = png(4, 4, 3, () => [1, 2, 3]);
  assert.equal(shrinkPng(small, LIMIT), small, "one that fits is as it was");

  const big = drawing(1024, 1024);
  assert.ok(big.length > LIMIT, `${big.length} bytes`);
  const shrunk = shrinkPng(big, LIMIT)!;
  assert.ok(shrunk.length <= LIMIT, `${shrunk.length} bytes`);
  assert.deepEqual(sizeOf(shrunk), [512, 512]);
  // Each pixel is its block's average.
  const before = decodePng(big)!, after = decodePng(shrunk)!;
  for (const [x, y] of [[0, 0], [100, 37], [511, 511]] as const) {
    for (let k = 0; k < 3; k++) {
      const at = (px: number, py: number) => before.data[(py * 1024 + px) * 3 + k]!;
      const mean = (at(2 * x, 2 * y) + at(2 * x + 1, 2 * y) + at(2 * x, 2 * y + 1) + at(2 * x + 1, 2 * y + 1) + 2) >> 2;
      assert.equal(after.data[(y * 512 + x) * 3 + k], mean);
    }
  }

  // RGBA: a block half transparent keeps its colour (no dark fringe), at half the alpha.
  const sticker = png(512, 512, 4, (x, y) => (x + y) % 2 ? [0, 0, 0, 0] : [250, 20, 10, 255]);
  const halved = decodePng(shrinkPng(sticker, 1024)!)!;
  assert.deepEqual([halved.width, halved.channels, [...halved.data.subarray(0, 4)]], [256, 4, [250, 20, 10, 128]]);

  // What can't be read here, or won't fit even at 128 px a side: null.
  assert.equal(shrinkPng(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), randomBytes(LIMIT)]), LIMIT), null);
  assert.equal(shrinkPng(png(256, 256, 3, () => [...randomBytes(3)]), 1024), null);
});

test("camel-builder draws a bot's look: generate_image is its own, and a drawn picture goes straight to set_bot_profile or, under the bot's own app, set_app_pictures (approved)", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 1 });
  const apps = new FakeApps();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) return { body: [] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  node = await createNode({
    node: "draws-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    serverProfilesTickMs: 3600_000,
  });
  const base = node.url;
  const signIn = async (user: keyof typeof USERS) => {
    const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
    return (await fetch(`${base}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
  };
  const ana = await signIn("ana");
  const api = async (method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie: ana, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };

  const dice = (await api("POST", "/api/bots", { name: "dice", description: "Rolls dice", avatarEmoji: "🎲" })).body.id as string;
  const own = apps.add({ username: "Pebble" });
  const appId = (await api("POST", "/api/apps", { token: own.token })).body.id as string;
  const pebble = (await api("POST", "/api/bots", { appId, description: "Own app" })).body.id as string;

  const agent = (await api("POST", "/api/builder/session")).body.agentId as string;
  // It draws: generate_image is among its builtins, beside ask_user.
  assert.deepEqual([...camelRun.definitions.values()].find(definition => definition.fields.name === "camel-builder")!.fields.builtins, ["ask_user", "generate_image"]);

  const tools = `${publicUrl}/builder/mcp`;
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent };
  const call = async (name: string, args: Record<string, unknown>, options: { key?: string; approvedBy?: Record<string, unknown> } = {}) => {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}) } };
    const request = options.approvedBy
      ? new Request(tools, {
        method: "POST", body: JSON.stringify(message),
        headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream",
          authorization: `Bearer ${await camelRun.runtime.token(identity, tools, { claims: { approval: { input: `in_${randomBytes(4).toString("hex")}`, by: options.approvedBy, at: Date.now() } } })}`,
        },
      })
      : await camelRun.runtime.request(tools, message, identity);
    const result = (await (await fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit)).json()).result;
    if (result.resultType === "input_required") return { asked: true, value: null as any };
    const text = (result.content[0] as { text: string }).text;
    return { asked: false, value: result.isError ? text : JSON.parse(text) };
  };
  const ok = { approvedBy: { via: "api", from: USERS.ana.id } };
  let keys = 0;
  const approved = (name: string, args: Record<string, unknown>) => call(name, args, { key: `k-${++keys}`, ...ok });

  // What it drew is in its workspace, at the path generate_image answered with (tool-outputs/generate_image/<call>/).
  const workspace = camelRun.workspace(agent);
  const avatar = drawing(1024, 1024);
  const banner = drawing(1536, 1024, 7);
  workspace.put("/tool-outputs/generate_image/call_a1/dice.png", avatar);
  workspace.put("/tool-outputs/generate_image/call_b1/pebble-banner.png", banner);
  const drawnAvatar = "/workspace/tool-outputs/generate_image/call_a1/dice.png";
  const drawnBanner = "/workspace/tool-outputs/generate_image/call_b1/pebble-banner.png";

  // The camel app: set_bot_profile takes the drawing as it is, made smaller to fit.
  const set = (await approved("set_bot_profile", { bot: dice, avatar: drawnAvatar })).value;
  assert.equal(typeof set.profile?.avatarUrl, "string", JSON.stringify(set));
  const served = Buffer.from(await (await fetch(`${base}${set.profile.avatarUrl}`)).arrayBuffer());
  assert.ok(served.length <= LIMIT, `${served.length} bytes`);
  assert.deepEqual(sizeOf(served), [512, 512]);

  // Its own app: set_app_pictures asks first, and only the person's own approval sets anything.
  assert.equal((await call("set_app_pictures", { bot: pebble, avatar: drawnAvatar }, { key: "a-1" })).asked, true);
  assert.match(String((await call("set_app_pictures", { bot: pebble, avatar: drawnAvatar }, { key: "a-1", approvedBy: { via: "api", from: USERS.bo.id } })).value), /needs the person's own approval/);
  assert.equal(discord.find("PATCH", "/users/@me").length, 0);
  // A bot by its id; one on the camel app has no app look to change; something to change.
  assert.match(String((await approved("set_app_pictures", { bot: "pebble", avatar: drawnAvatar })).value), /Pass the bot's id/);
  assert.match(String((await approved("set_app_pictures", { bot: dice, avatar: drawnAvatar })).value), /dice runs on the camel app, whose picture is camel's own: set_bot_profile/);
  assert.match(String((await approved("set_app_pictures", { bot: pebble })).value), /Nothing to change: pass avatar or banner/);

  const changed = (await approved("set_app_pictures", { bot: pebble, avatar: drawnAvatar, banner: drawnBanner })).value;
  assert.deepEqual([changed.bot, changed.changed, typeof changed.app.avatarUrl, typeof changed.app.bannerUrl], [{ id: pebble, name: "pebble" }, ["avatar", "banner"], "string", "string"]);
  const [patch] = discord.find("PATCH", "/users/@me");
  assert.equal(patch!.headers.authorization, `Bot ${own.token}`);
  const sent = { avatar: fromDataUri(patch!.body.avatar), banner: fromDataUri(patch!.body.banner) };
  assert.match(patch!.body.avatar, /^data:image\/png;base64,/);
  assert.ok(sent.avatar.length <= LIMIT && sent.banner.length <= LIMIT, `${sent.avatar.length}, ${sent.banner.length} bytes`);
  // Halved as often as it takes (this grainy test drawing compresses worse than a real one), its shape kept.
  const [width, height] = sizeOf(sent.banner);
  assert.deepEqual([sizeOf(sent.avatar), width! <= 768 && width! * 2 === height! * 3], [[512, 512], true]);

  // By the app's id too; a WebP the person attached is taken as it is; "none" removes one.
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), randomBytes(100)]);
  workspace.put("/uploads/r1/banner.webp", webp);
  assert.deepEqual((await approved("set_app_pictures", { app: appId, banner: "/workspace/uploads/r1/banner.webp", avatar: "none" })).value.changed, ["avatar", "banner"]);
  const second = discord.find("PATCH", "/users/@me")[1]!.body;
  assert.deepEqual([second.avatar, fromDataUri(second.banner).equals(webp), second.banner.startsWith("data:image/webp;base64,")], [null, true, true]);
  // A JPEG over the limit can't be made smaller here: it says what to use instead.
  workspace.put("/uploads/r1/huge.jpg", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(LIMIT + 10)]));
  assert.match(String((await approved("set_app_pictures", { bot: pebble, avatar: "/workspace/uploads/r1/huge.jpg" })).value),
    /huge\.jpg is 701 KB, over the 700 KB a picture can be, and couldn't be made smaller: use a PNG \(generate_image draws one\) or a smaller file/);
  assert.match(String((await approved("set_bot_profile", { bot: dice, avatar: "/workspace/uploads/r1/banner.webp" })).value), /a PNG, JPEG or GIF image/);
  assert.equal(discord.find("PATCH", "/users/@me").length, 2);
});
