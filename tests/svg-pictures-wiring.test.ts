import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import sharp from "sharp";
import ts from "typescript";
import { BotImageAssets } from "../src/api/image-assets.ts";
import { PagePictures, type PictureRow } from "../src/api/page-pictures.ts";
import { createNode } from "../src/app/index.ts";
import type { Db } from "../src/db.ts";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { MessageEvent } from "../src/types.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const bot = "cardbot", owner = "card-owner", guild = "100000000000000001", channel = "200000000000000001";
const picture = "pic_aaaaaaaaaaaaaaaaaaaaaaaaaa";

async function checkCard(bytes: Uint8Array) {
  const image = sharp(bytes);
  assert.equal((await image.metadata()).format, "png");
  const { data, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [2, 1]);
  assert.deepEqual([...data.subarray(0, 4)], [255, 0, 0, 255]);
  // JPEG compression can shift a color channel by a few levels.
  const [r, g, b, alpha] = data.subarray(4);
  assert.ok(r < 5 && g < 5 && b > 250 && alpha === 255, `right pixel: ${[r, g, b, alpha]}`);
}

test("the live and preview dispatchers draw the bot's saved image and the event server's picture", { skip, timeout: 60_000 }, async t => {
  const rest = await new FakeRest().start();
  t.after(() => rest.stop());
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const camelRun = await fakeCamelRun();
  t.after(() => camelRun.close());
  const { pool } = await testDatabase();
  const workerd = new LocalWorkerdExec();
  t.after(() => workerd.close());
  const node = await createNode({ node: "cards", database: pool(), objects: new MemoryObjectStore(), port: 0,
    internalSecret: "test-secret", pool: workerd,
    discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1, configureCredits: false },
    web: { publicUrl: "https://bots.example.com", clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters" },
  });
  t.after(() => node.crash());
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).png().toBuffer();
  const jpeg = await sharp({ create: { width: 1, height: 1, channels: 3, background: "blue" } }).jpeg().toBuffer();
  const assetReads: unknown[] = [], pictureReads: unknown[] = [];
  // The test node has no picture bucket. Replace just the stores on this dispatcher.
  const options = node.dispatcher["options"];
  options.imageAssets = {
    async read(bot, name) { assetReads.push([bot, name]); return { bytes: png, contentType: "image/png", width: 1, height: 1 }; },
    async names() { return ["card"]; },
    async sizes() { return new Map([["card", { bytes: png.length, width: 1, height: 1 }]]); },
  };
  options.discord.pictures = {
    async read(scope, id) { pictureReads.push([scope, id]); return { bytes: jpeg, row: { format: "jpg" } as PictureRow }; },
    async sizes() { return new Map([[picture, { bytes: jpeg.length, width: 1, height: 1 }]]); },
  };
  const icon = `https://cdn.discordapp.com/icons/${guild}/abcdef0123456789abcdef0123456789.png?size=256`;
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
    String(url) === icon ? Promise.resolve(new Response(new Uint8Array(png))) : original(url, init));
  const { script, manifest } = await bundleBot({ "bot.ts": `
    export const manifest = {};
    export default { async message(event, ctx) {
      const card = await ctx.images.renderSvg('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1">' +
        '<image href="${icon}" x="0" y="0" width="1" height="1"/>' +
        '<image href="asset:card" x="0" y="0" width="1" height="1"/><image href="${picture}" x="1" y="0" width="1" height="1"/></svg>',
        { name: "card.png" });
      await ctx.reply({ files: [card] });
    } };
  ` }, "bot.ts", { pool: workerd });
  await node.db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
  await node.directory.upsertBot({ id: bot, name: bot, description: "Draws a card" });
  await node.db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
  await node.directory.bind(bot, guild, [channel]);
  await node.release(bot, (await node.versions.create(bot, script, manifest)).version);
  const event = (): MessageEvent => ({ kind: "message", bot, guild, channel, user: { id: "300000000000000001", name: "Ana" },
    at: Date.now(), message: { id: snowflake(), content: "card", mentionsBot: true } });
  const live = await node.dispatcher.dispatch(event());
  assert.ok(live.ran && live.outcome.ok, JSON.stringify(live));
  const [reply] = rest.find("POST", `/channels/${channel}/messages`);
  assert.deepEqual(reply?.files?.map(file => [file.name, file.type]), [["card.png", "image/png"]]);
  await checkCard(reply.files![0].data);
  assert.deepEqual(assetReads, [[bot, "card"]]);
  assert.deepEqual(pictureReads, [[{ bot, guild, preview: false }, picture]]);
  assert.equal(options.outbound.windows(bot)[bot]?.length, 1);

  const preview = await node.dispatcher.preview({ bot, owner, store: bot + "--preview-0", script, manifest, event: event(),
    preview: { generation: 0, code: "saved", actor: "person" } });
  assert.ok(preview.outcome.ok, JSON.stringify(preview));
  const action = preview.actions.find(action => action.type === "reply");
  assert.deepEqual(action?.message.files?.map(file => [file.name, file.contentType]), [["card.png", "image/png"]]);
  const url = new URL(action!.message.files![0].url!);
  const kept = await fetch(new URL(url.pathname + url.search, node.url));
  assert.equal(kept.status, 200);
  await checkCard(new Uint8Array(await kept.arrayBuffer()));
  assert.deepEqual(assetReads, [[bot, "card"], [bot, "card"]]);
  assert.deepEqual(pictureReads, [[{ bot, guild, preview: false }, picture], [{ bot, guild, preview: true }, picture]]);
  assert.equal(options.outbound.windows(bot)[bot]?.length, 2);
});

test("the Worker dispatcher's picture stores use its bindings", async t => {
  // Import here: loading the Worker registers its SVG renderer. The Node test above uses sharp.
  const { createWorkerNode } = await import("../cloudflare-worker/src/worker-node.ts");
  const unused = () => assert.fail("constructing the dispatcher should not read pictures");
  for (const images of [undefined, { input: unused, info: unused }]) {
    const node = createWorkerNode({
      WORKERD: { fetch: async () => new Response("{}") },
      PICTURES: { get: unused, put: unused, delete: unused, list: unused },
      IMAGES: images,
    }, { db: { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Db });
    t.after(() => node.close());
    assert.ok(node.dispatcher);
    const options = node.dispatcher["options"];
    assert.ok(options.imageAssets instanceof BotImageAssets);
    assert.equal(node.bots?.["deps"].imageAssets, options.imageAssets);
    assert.equal(options.discord.pictures instanceof PagePictures, !!images);
  }
});

test("every Dispatcher constructor wires both picture stores, including the Worker's no-store fallback", () => {
  for (const path of ["../cloudflare-worker/src/worker-node.ts", "../src/app/node.ts"]) {
    const source = ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest);
    let count = 0;
    function visit(node: ts.Node) {
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Dispatcher") {
        count++;
        const options = node.arguments?.[0];
        assert.ok(options && ts.isObjectLiteralExpression(options), path);
        assert.ok(options.properties.some(p => p.name?.getText(source) === "imageAssets"), path);
        const discord = options.properties.find(p => p.name?.getText(source) === "discord");
        assert.ok(discord && ts.isPropertyAssignment(discord) && ts.isObjectLiteralExpression(discord.initializer), path);
        assert.ok(discord.initializer.properties.some(p => p.name?.getText(source) === "pictures"), path);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    assert.ok(count > 0, path);
  }
});
