import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ToolContext } from "@camelai/run";
import sharp from "sharp";
import { botHistory } from "../src/api/bot-changes.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { Builder } from "../src/api/builder.ts";
import { BotImageAssets } from "../src/api/image-assets.ts";
import { opsHandler } from "../src/ops/api.ts";
import { MemoryObjectStore } from "../src/storage/object-store.ts";
import { FakeRest } from "./discord/fakes.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const db = (await testDatabase()).pool();
const png = await sharp({ create: { width: 8, height: 6, channels: 4, background: "#abcd" } }).png().toBuffer();
const redraw = async (bytes: Uint8Array) => ({ bytes, width: 8, height: 6, format: "png" as const });

async function fixture(bot: string, draw = redraw) {
  const owner = bot + "-owner";
  await db.query("insert into users (id, name) values ($1, $1)", [owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, $2)", [bot, bot + "-bot"]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
  const objects = new MemoryObjectStore();
  const assets = new BotImageAssets({ db, objects, redraw: draw, camelRun: { moderateImage: async () => pictureModeration() } });
  return { owner, assets, objects };
}

test("save_image_asset gives the manager's brief in the workspace picture's coordinates", async () => {
  const bot = "brief", agent = "builder-brief", path = "/workspace/uploads/template.png";
  const resized = await sharp(png).resize(4, 3).png().toBuffer();
  let resize = false;
  const { owner, assets } = await fixture(bot, async bytes => resize
    ? { bytes: resized, width: 4, height: 3, format: "png" } : redraw(bytes));
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, $2, '', 'v2', $2)", [owner, agent]);
  const builder = new Builder({
    db, bots: new Bots({ db } as BotsDeps), imageAssets: assets, auth: {} as never, credits: {} as never,
    templates: false, publicUrl: "https://bots.example",
    v2Tenant: { tenantId: "test", apiKey: "test", url: "https://camelrun.example/v2" },
    camelRun: { url: "https://camelrun.example", apiKey: "test", fetch: async input => {
      const url = new URL(String(input));
      if (url.pathname === "/v2/agents/" + agent) return Response.json({ repoId: "workspace", branch: "main" });
      assert.equal(url.pathname, "/v2/repos/workspace/files");
      assert.equal(url.searchParams.get("path"), "uploads/template.png");
      return Response.json({ size: png.length, base64: png.toString("base64"), commit: "first" });
    } },
  });
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected user input"); };
  const context: ToolContext = {
    identity: { tenant: "test", subject: owner, user: owner, agent, context: { builder: "user" } },
    signal: new AbortController().signal, idempotencyKey: "key", callId: "call", progress: () => {},
    confirm: unexpected, ask: unexpected, requireUrl: unexpected,
  };
  const tools = builder.toolset();
  const save = () => tools.save_image_asset.execute({ bot, name: "card", path }, context);
  const list = () => tools.list_image_assets.execute({ bot }, context);
  const expected = {
    bot: { id: bot, name: bot + "-bot" }, name: "card", reference: "asset:card", width: 8, height: 6,
    next: "The bot's manager can't see this picture. For a card template, view_image /workspace/uploads/template.png and put in the work_on_bot brief: asset:card, its size (8 by 6: draw it at that size), and each field's box in those pixels: x, y, width, height, align (start, middle or end) and font-size; an avatar's circle as cx, cy and r. When the manager answers, preview, view_image the card and send fixes the same way.",
  };
  const listed = (sizeBytes: number) => ({ bot: expected.bot, assets: [{ name: "card", reference: "asset:card", width: 8, height: 6, sizeBytes }], used: 1, max: 50 });
  assert.deepEqual(await save(), { ...expected, sizeBytes: png.length });
  assert.deepEqual(await list(), listed(png.length));
  resize = true;
  assert.deepEqual(await save(), { ...expected, sizeBytes: resized.length, replaced: true,
    note: "Stored at 4 by 3 to stay under 3 MB. Cards still draw it at 8 by 6." });
  assert.deepEqual(await list(), listed(resized.length));
});

test("only operators can list saved-image metadata and take down a banned bot's image", async () => {
  const bot = "ops-cards", { assets, objects, owner } = await fixture(bot);
  await assets.save(bot, owner, "logo", png);
  await assets.save(bot, owner, "badge", png);
  const { rows: [badge] } = await db.query("select object_key from bot_image_assets where bot_id = $1 and name = 'badge'", [bot]);
  await db.query("update app_bots set banned_at = now() where bot = $1", [bot]);
  await db.query("insert into discord_bots (bot, name) values ('other-1', 'other'), ('other-2', 'other')");
  const handle = opsHandler({ db, token: "test-operator", operator: tokenOperator("test-operator"), imageAssets: assets });
  const request = (path: string, body?: unknown, token = "test-operator") => new Request("https://bots.example/ops/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const call = async (path: string, body?: unknown, token?: string) => {
    const response = await handle(request(path, body, token));
    assert.ok(response);
    return { status: response.status, body: await response.json() };
  };
  const remove = { bot, name: "badge" };
  assert.equal((await call("images?bot=" + bot, undefined, "wrong")).status, 401);
  assert.equal((await call("image/remove", remove, "wrong")).status, 401);
  assert.equal((await call("images", {})).status, 405);
  assert.equal((await call("image/remove")).status, 405);
  assert.equal((await call("image/unknown", remove)).status, 404);
  assert.equal((await call("images?bot=%20")).status, 400);
  for (const body of [null, {}, { ...remove, bot: 123 }, { ...remove, bot: " " }, { ...remove, name: "../badge" },
    { ...remove, name: "A" }, { ...remove, name: "a".repeat(41) }, { ...remove, reason: 1 }, { ...remove, reason: "a".repeat(1001) },
    { ...remove, author: " " }, { ...remove, author: "a".repeat(101) }]) {
    assert.equal((await call("image/remove", body)).status, 400);
  }
  for (const target of ["missing", "other"]) {
    for (const result of [await call("images?bot=" + target), await call("image/remove", { ...remove, bot: target })]) {
      if (target === "missing") assert.deepEqual(result, { status: 404, body: { error: "no bot missing" } });
      else {
        assert.equal(result.status, 409);
        assert.deepEqual(result.body.matches.sort(), ["other-1", "other-2"]);
      }
    }
  }
  const unavailable = await opsHandler({ db, token: "test-operator", operator: tokenOperator("test-operator") })(request("image/remove", remove));
  assert.equal(unavailable?.status, 503);
  assert.deepEqual(await unavailable.json(), { error: "saved images unavailable" });
  const listed = await call("images?bot=ops-cards-bot");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.bot, bot);
  assert.deepEqual(listed.body.images.map((row: { name: string }) => row.name), ["badge", "logo"]);
  const first = listed.body.images[0];
  assert.deepEqual(first, { name: "badge", content_type: "image/png", width: 8, height: 6, size_bytes: png.length,
    created_by: owner, created_at: new Date(first.created_at).toISOString(), moderation_id: pictureModeration().id, moderation_sexual: "0.01" });
  const reason = "Requested removal. ".repeat(55).slice(0, 1000);
  assert.deepEqual(await call("image/remove", { ...remove, bot: "ops-cards-bot", reason, author: "Team member" }), {
    status: 200, body: { bot, name: "badge", removed: true },
  });
  assert.deepEqual(await assets.names(bot), ["logo"]);
  assert.equal(await objects.get(badge.object_key), undefined);
  assert.equal((await call("image/remove", remove)).status, 404);
  const { rows } = await db.query("select person, detail from bot_changes where bot = $1 and kind = 'image_asset_removed'", [bot]);
  assert.deepEqual(rows, [{ person: "Team member", detail: { name: "badge", reason, team: true } }]);
  const history = await botHistory(db, owner, { bot, owner, role: "owner" });
  assert.deepEqual(history.items[0].detail, { name: "badge", team: true });
  assert.equal((await call("image/remove", { bot, name: "logo" })).status, 200);
  const { rows: [last] } = await db.query("select person, detail from bot_changes where bot = $1 order by id desc limit 1", [bot]);
  assert.deepEqual(last, { person: "operator", detail: { name: "logo", team: true } });
});

test("ops CLI lists saved images and removes one with the named author and reason", async t => {
  const bot = "cli-cards", { assets, owner } = await fixture(bot);
  await assets.save(bot, owner, "badge", png);
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  const handle = opsHandler({ db, token: "test-operator", operator: tokenOperator("test-operator"), imageAssets: assets });
  fake.handler = async req => {
    const response = await handle(new Request("https://bots.example" + req.path, { method: req.method,
      headers: { authorization: String(req.headers.authorization), "content-type": "application/json" },
      ...(req.method === "GET" ? {} : { body: JSON.stringify(req.body) }),
    }));
    return { status: response?.status ?? 404, body: response ? await response.json() : {} };
  };
  const testHome = tempDir();
  const config = join(testHome, ".config", "camel-bots");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "ops-token"), "test-operator", { mode: 0o600 });
  const preload = join(testHome, "home.cjs");
  await writeFile(preload, 'require("node:os").homedir = () => process.env.IMAGE_OPS_TEST_HOME; require("node:module").syncBuiltinESMExports();');
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, ["--require", preload, "--experimental-strip-types",
    "--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../scripts/ops.ts", import.meta.url)), ...args],
    { env: { ...process.env, IMAGE_OPS_TEST_HOME: testHome, OPS_URL: fake.url, CAMEL_BOTS_OPS_OAUTH_TOKEN: "test-operator" } })).stdout;
  assert.match(await cli("images", bot), /badge/);
  assert.equal(JSON.parse(await cli("images", bot + "-bot", "--json")).images[0].name, "badge");
  await assert.rejects(cli("image", "remove", bot), /usage:/);
  assert.equal((await cli("image", "remove", bot + "-bot", "badge", "Please", "remove", "--as", "Illiana")).trim(), "Removed badge from cli-cards.");
  const { rows } = await db.query("select person, detail from bot_changes where bot = $1 and kind = 'image_asset_removed'", [bot]);
  assert.deepEqual(rows, [{ person: "Illiana", detail: { name: "badge", reason: "Please remove", team: true } }]);
});
