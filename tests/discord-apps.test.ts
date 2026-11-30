// Bring-your-own Discord apps (src/discord/apps.ts, vault.ts): sealed tokens, checking a token with Discord, connecting
// and replacing tokens, the per-app REST clients, and a 401 marking only the token that got it.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DecryptCommand, EncryptCommand } from "@aws-sdk/client-kms";
import { AppError, AppUnavailable, DiscordApps, KmsTokenVault, LEGACY_MADE_WITH_LINES, LocalTokenVault, MADE_WITH_LINE, MAX_APPS_PER_OWNER, VaultError, appIntents, checkImage, checkPresence, presencePayload, containsToken, normalizeToken, redactTokens, vaultFromEnv } from "../src/discord/index.ts";
import { CommandType, Intents } from "../src/discord/api.ts";
import { FakeApps, FakeRest } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
const rest = await new FakeRest().start();
const fakes = new FakeApps();
rest.handler = req => fakes.handle(req);
after(async () => { await rest.stop(); await pg?.close(); });

const SHARED = "500000000000000001";
const ANA = "300000000000000001";
const BO = "300000000000000002";
const vault = new LocalTokenVault(randomBytes(32));
const apps = () => new DiscordApps({ db: pg!.db, vault, publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });

beforeEach(async () => {
  rest.requests.length = 0;
  if (!pg) return;
  await pg.db.query("delete from discord_bots");
  await pg.db.query("delete from discord_apps");
  await pg.db.query("insert into users (id, name) values ($1, 'Ana'), ($2, 'Bo') on conflict do nothing", [ANA, BO]);
});

test("a local vault seals tokens bound to their application", async () => {
  const sealed = await vault.seal("700000000000000001", "secret-token");
  assert.match(sealed, /^aes:/);
  assert.ok(!sealed.includes("secret-token"));
  assert.equal(await vault.open("700000000000000001", sealed), "secret-token");
  await assert.rejects(vault.open("700000000000000002", sealed), VaultError, "another app's row doesn't open it");
  await assert.rejects(new LocalTokenVault(randomBytes(32)).open("700000000000000001", sealed), VaultError);
  await assert.rejects(vault.open("700000000000000001", "kms:abc"), /another kind of vault/);
  assert.throws(() => new LocalTokenVault("short"), VaultError);
  assert.equal(await new LocalTokenVault("ab".repeat(32)).open("1", await new LocalTokenVault(Buffer.alloc(32, 0xab)).seal("1", "t")), "t");
});

test("a KMS vault encrypts under its key with the application as encryption context", async () => {
  const calls: any[] = [];
  const client = {
    async send(command: any) {
      calls.push(command);
      if (command instanceof EncryptCommand) return { CiphertextBlob: Buffer.concat([Buffer.from("enc:"), Buffer.from(command.input.Plaintext!)]) };
      if (command instanceof DecryptCommand) return { Plaintext: Buffer.from(command.input.CiphertextBlob!).subarray(4) };
      throw new Error("unexpected");
    },
  };
  const kms = new KmsTokenVault({ keyId: "alias/camel-bots-app-tokens", client: client as any });
  const sealed = await kms.seal("700000000000000001", "secret-token");
  assert.match(sealed, /^kms:/);
  assert.equal(await kms.open("700000000000000001", sealed), "secret-token");
  assert.deepEqual(calls.map(call => [call.input.KeyId, call.input.EncryptionContext]), [
    ["alias/camel-bots-app-tokens", { purpose: "camel-bots app token", application: "700000000000000001" }],
    ["alias/camel-bots-app-tokens", { purpose: "camel-bots app token", application: "700000000000000001" }],
  ]);
  await assert.rejects(kms.open("700000000000000001", "aes:x"), /another kind of vault/);
  assert.ok(vaultFromEnv({ TOKEN_KMS_KEY_ID: "alias/x" }) instanceof KmsTokenVault);
  assert.ok(vaultFromEnv({ TOKEN_ENCRYPTION_KEY: "ab".repeat(32) }) instanceof LocalTokenVault);
  assert.equal(vaultFromEnv({}), undefined);
});

test("tokens, intents and images are checked before Discord sees them", () => {
  const token = `${"M".repeat(26)}.GaBcDe.${"x".repeat(38)}`;
  assert.equal(normalizeToken(`  Bot ${token}\n`), token);
  assert.equal(normalizeToken("hello"), null);
  assert.equal(normalizeToken(`${token}.extra`), null);
  assert.equal(appIntents(0) & Intents.MESSAGE_CONTENT, 0);
  assert.equal(appIntents(1 << 19) & Intents.MESSAGE_CONTENT, Intents.MESSAGE_CONTENT);
  assert.equal(appIntents(1 << 18) & Intents.MESSAGE_CONTENT, Intents.MESSAGE_CONTENT);
  assert.equal(checkImage("data:image/png;base64,iVBORw0KGgo=", "avatar"), "data:image/png;base64,iVBORw0KGgo=");
  assert.throws(() => checkImage("data:image/svg+xml;base64,PHN2Zz4=", "avatar"), AppError);
  assert.throws(() => checkImage("https://example.com/a.png", "avatar"), AppError);
  assert.throws(() => checkImage(`data:image/png;base64,${Buffer.alloc(800 * 1024).toString("base64")}`, "avatar"), /at most 700 KB/);
});

test("bot tokens are found in text (to keep them from the model, emails and public places), and JWTs and ids are not", () => {
  const id = (snowflake: string) => Buffer.from(snowflake).toString("base64").replace(/=+$/, "");
  const token = `${id("1558342476270538905")}.GAbcde.${"k".repeat(38)}`;
  const older = `${id("235148962103951360")}.Xr8bTw.${"Q".repeat(27)}`;
  for (const text of [token, `Bot ${token}`, `my token: ${token}, thanks`, `TOKEN="${older}"`, `line one\n${token}\n`]) assert.ok(containsToken(text), text);
  for (const text of [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    `${Buffer.from("not a snowflake!!!").toString("base64")}.GAbcde.${"k".repeat(38)}`,
    "1558342476270538905", "a.b.c", "https://bots.camelai.com/connect/abc.def",
  ]) assert.ok(!containsToken(text), text);
  assert.equal(redactTokens(`a ${token} b ${older}`), "a [token removed] b [token removed]");
  assert.equal(redactTokens("nothing here"), "nothing here");
});

test("a token is never made public: an app's description or status holding one is refused before Discord sees it", { skip }, async () => {
  const d = apps();
  const app = fakes.add({ owner: ANA });
  await d.connect(ANA, app.token);
  const before = rest.requests.length;
  for (const input of [{ description: `Token: ${app.token}` }, { activity: app.token }, { activityType: "streaming" as const, activityUrl: `https://twitch.tv/${app.token}` }]) {
    await assert.rejects(d.updateProfile(ANA, app.id, input), (error: unknown) => error instanceof AppError && error.code === "token_in_text" && error.status === 400);
  }
  assert.equal(rest.requests.length, before);
});

test("the presence payload: a custom status, another activity type with its text as the name, a stream's link, and a status", () => {
  assert.deepEqual(presencePayload({ activity: null }), { since: null, status: "online", afk: false, activities: [] });
  assert.deepEqual(presencePayload({ activity: "Napping" }).activities, [{ name: "Custom Status", type: 4, state: "Napping" }]);
  const types = { playing: 0, listening: 2, watching: 3, competing: 5 } as const;
  for (const [type, number] of Object.entries(types)) {
    assert.deepEqual(presencePayload({ activity: "42 members", type: type as keyof typeof types, url: "https://twitch.tv/kit" }).activities, [{ name: "42 members", type: number }], type);
  }
  assert.deepEqual(presencePayload({ activity: "Speedruns", type: "streaming", url: "https://twitch.tv/kit", status: "idle" }),
    { since: null, status: "idle", afk: false, activities: [{ name: "Speedruns", type: 1, url: "https://twitch.tv/kit" }] });
  assert.deepEqual(presencePayload({ activity: "", type: "watching", status: "invisible" }), { since: null, status: "invisible", afk: false, activities: [] });
});

test("presence checks: known statuses and types, and an https link", () => {
  for (const status of ["online", "idle", "dnd", "invisible", undefined]) checkPresence(status, undefined, undefined);
  for (const type of ["custom", "playing", "streaming", "listening", "watching", "competing"]) checkPresence(undefined, type, "https://youtube.com/@kit");
  const refused = (fn: () => void, pattern: RegExp) => assert.throws(fn, (error: unknown) => error instanceof AppError && error.status === 400 && pattern.test(error.message));
  refused(() => checkPresence("away", undefined, undefined), /status must be one of online, idle, dnd, invisible/);
  refused(() => checkPresence(undefined, "toString", undefined), /activity type/);
  refused(() => checkPresence(undefined, undefined, "http://twitch.tv/kit"), /https/);
  refused(() => checkPresence(undefined, undefined, "twitch.tv/kit"), /https/);
  refused(() => checkPresence(undefined, undefined, `https://twitch.tv/${"k".repeat(600)}`), /512/);
});

test("updateProfile saves the presence: a stream needs its link, a link only a stream, and another type drops it", { skip }, async () => {
  const d = apps();
  const app = fakes.add({ owner: ANA });
  await d.connect(ANA, app.token);
  const fresh = await d.owned(ANA, app.id);
  assert.deepEqual([fresh.presenceStatus, fresh.activityType, fresh.activityUrl], ["online", "custom", null]);
  const before = rest.requests.length;
  const refused = (input: Parameters<typeof d.updateProfile>[2], pattern: RegExp) =>
    assert.rejects(d.updateProfile(ANA, app.id, input), (error: unknown) => error instanceof AppError && error.status === 400 && pattern.test(error.message));
  await refused({ activityType: "streaming" }, /needs its stream's link/);
  await refused({ activityUrl: "https://twitch.tv/kit" }, /Only a streaming activity/);
  await refused({ activityType: "playing", activityUrl: "https://twitch.tv/kit" }, /Only a streaming activity/);
  await refused({ presenceStatus: "away" as never }, /status must be/);
  let saved = await d.updateProfile(ANA, app.id, { presenceStatus: "dnd", activityType: "streaming", activity: "Speedruns", activityUrl: " https://twitch.tv/kit " });
  assert.deepEqual([saved.presenceStatus, saved.activityType, saved.activity, saved.activityUrl], ["dnd", "streaming", "Speedruns", "https://twitch.tv/kit"]);
  saved = await d.updateProfile(ANA, app.id, { activity: "More speedruns" });
  assert.deepEqual([saved.presenceStatus, saved.activityType, saved.activityUrl], ["dnd", "streaming", "https://twitch.tv/kit"], "the rest stays");
  await refused({ activityUrl: null }, /needs its stream's link/);
  saved = await d.updateProfile(ANA, app.id, { activityType: "watching" });
  assert.deepEqual([saved.activityType, saved.activity, saved.activityUrl], ["watching", "More speedruns", null]);
  saved = await d.updateProfile(ANA, app.id, { activity: null, presenceStatus: "invisible" });
  assert.deepEqual([saved.presenceStatus, saved.activityType, saved.activity], ["invisible", "watching", null]);
  assert.equal(rest.requests.length, before, "the presence goes by the gateway, not REST");
});

test("inspect: what the token belongs to, and only for its owner or team", { skip }, async () => {
  const own = fakes.add({ owner: ANA, username: "mochi", description: "A cat", flags: 0, endpoint: "https://elsewhere.example.com/i" });
  const found = await apps().inspect(ANA, own.token);
  assert.equal(found.applicationId, own.id);
  assert.equal(found.name, "mochi");
  assert.equal(found.publicKey, own.keys.publicKeyHex);
  assert.equal(found.messageContent, false);
  assert.equal(found.interactionsEndpointUrl, "https://elsewhere.example.com/i");
  await assert.rejects(apps().inspect(BO, own.token), (error: AppError) => error.code === "not_owner" && error.status === 403);

  const team = fakes.add({ team: { owner_user_id: "300000000000000009", members: [
    { membership_state: 2, role: "developer", user: { id: BO } }, { membership_state: 1, role: "admin", user: { id: ANA } },
  ] } });
  assert.equal((await apps().inspect(BO, team.token)).applicationId, team.id, "an accepted developer on the team");
  await assert.rejects(apps().inspect(ANA, team.token), (error: AppError) => error.code === "not_owner", "an invite not yet accepted");

  const before = rest.requests.length;
  await assert.rejects(apps().inspect(ANA, "not a token"), (error: AppError) => error.code === "invalid_token");
  assert.equal(rest.requests.length, before, "never sent to Discord");
  await assert.rejects(apps().inspect(ANA, `${"Q".repeat(26)}.GaBcDe.${"z".repeat(38)}`), (error: AppError) => error.code === "invalid_token" && /reset/.test(error.message));
  const shared = fakes.add({ id: SHARED, owner: ANA });
  await assert.rejects(apps().inspect(ANA, shared.token), (error: AppError) => error.code === "reserved");
});

test("connect: seals the token, points the interactions endpoint at us, and a new token bumps the generation", { skip }, async () => {
  const app = fakes.add({ owner: ANA, username: "mochi" });
  const connected = await apps().connect(ANA, `Bot ${app.token}`);
  assert.equal(connected.applicationId, app.id);
  assert.equal(connected.status, "ready");
  assert.equal(connected.generation, 1);
  assert.equal(connected.bot, null);
  assert.equal(app.endpoint, `https://bots.example.com/interactions/${app.id}`);
  const { rows: [row] } = await pg!.db.query("select token from discord_apps where application_id = $1", [app.id]);
  assert.ok(!row.token.includes(app.token), "the token is sealed");
  assert.equal(await vault.open(app.id, row.token), app.token);

  // Someone else can't take it over, even with its token.
  await assert.rejects(apps().connect(BO, app.token), (error: AppError) => error.code === "not_owner");
  const transferable = () => apps().onTransferTeam(pg!.db, app.id, ANA, BO, "transfer-bot");
  assert.equal(await transferable(), false);
  app.team = { owner_user_id: ANA, members: [{ user: { id: BO }, membership_state: 1, role: "admin" }] };
  assert.equal(await transferable(), false);
  app.team.members[0]!.membership_state = 2;
  assert.equal(await transferable(), true);
  app.team.members[0]!.role = "read_only";
  assert.equal(await transferable(), false);
  app.team = { owner_user_id: BO, members: [] };
  assert.equal(await transferable(), true);
  await assert.rejects(apps().connect(BO, app.token), (error: AppError) => error.code === "taken" && error.status === 409);
  delete app.team;
  const previousHandler = rest.handler;
  try {
    rest.handler = () => ({ status: 503, body: { message: "Unavailable" } });
    await assert.rejects(transferable(), { status: 503 });
  } finally { rest.handler = previousHandler; }

  // The token is reset in the portal: the old one stops working, the new one bumps the generation.
  fakes.apps.delete(app.token);
  app.token = `${app.token.slice(0, -1)}9`;
  fakes.apps.set(app.token, app);
  const other = fakes.add({ owner: ANA });
  await assert.rejects(apps().connect(ANA, other.token, app.id), /different application/);
  const replaced = await apps().connect(ANA, app.token, app.id);
  assert.equal(replaced.generation, 2);
  assert.equal(rest.find("PATCH", "/applications/@me").length, 1, "the endpoint was already ours");
  assert.deepEqual((await apps().list(ANA)).map(entry => entry.applicationId), [app.id]);
  assert.equal(await apps().get(BO, app.id), null);
});

test("connect: at most MAX_APPS_PER_OWNER apps per owner, and an endpoint Discord refuses leaves nothing behind", { skip }, async () => {
  const made = [];
  for (let i = 0; i < MAX_APPS_PER_OWNER; i++) made.push(await apps().connect(ANA, fakes.add({ owner: ANA }).token));
  await assert.rejects(apps().connect(ANA, fakes.add({ owner: ANA }).token), (error: AppError) => error.code === "limit");
  // Reconnecting one it already has is not one more.
  assert.equal((await apps().connect(ANA, fakes.byId(made[0].applicationId)!.token)).generation, 2);

  const refused = fakes.add({ owner: BO });
  const handler = rest.handler;
  rest.handler = req => req.method === "PATCH" && req.path === "/applications/@me"
    ? { status: 400, body: { code: 50035, message: "Invalid Form Body", errors: { interactions_endpoint_url: { _errors: [{ code: "X", message: "The specified interactions endpoint url could not be verified." }] } } } }
    : handler(req);
  try {
    await assert.rejects(apps().connect(BO, refused.token), (error: AppError) => error.code === "endpoint" && /could not be verified/.test(error.message));
  } finally { rest.handler = handler; }
  assert.equal(await apps().find(refused.id), null);
});

test("client: one REST client per token generation; a 401 marks only the generation that got it", { skip }, async () => {
  const app = fakes.add({ owner: ANA });
  const d = apps();
  await d.connect(ANA, app.token);
  const first = await d.client(app.id);
  assert.equal(await d.client(app.id), first, "the same client while the token is the same");
  await first.rest.get("/users/@me");
  assert.equal(rest.requests.at(-1)!.headers.authorization, `Bot ${app.token}`);

  // A new token: the next call gets a client with it.
  fakes.apps.delete(app.token);
  const old = app.token;
  app.token = `${app.token.slice(0, -1)}7`;
  fakes.apps.set(app.token, app);
  await d.connect(ANA, app.token, app.id);
  const second = await d.client(app.id);
  assert.notEqual(second, first);
  assert.equal(second.generation, 2);

  // The old client's 401 doesn't mark the new token.
  await assert.rejects(first.rest.get("/users/@me"), { status: 401 });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await d.find(app.id))!.status, "ready");
  assert.notEqual(old, app.token);

  // The current one's does; then the app is unavailable until a new token.
  fakes.apps.delete(app.token);
  await assert.rejects(second.rest.get("/users/@me"), { status: 401 });
  for (let i = 0; i < 200 && (await d.find(app.id))!.status === "ready"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const marked = (await d.find(app.id))!;
  assert.equal(marked.status, "needs_token");
  assert.match(marked.statusDetail!, /stopped accepting/);
  // When the token was added and when it was refused are kept, for the bot's page to tell a quick reset.
  const { rows: [times] } = await pg!.db.query("select token_at is not null as added, token_refused_at >= token_at as refused from discord_apps where application_id = $1", [app.id]);
  assert.deepEqual(times, { added: true, refused: true });
  await assert.rejects(d.client(app.id), AppUnavailable);
  // Interaction webhooks (no bot token) answering 401 say nothing about the token.
  fakes.apps.set(app.token, app);
  await d.connect(ANA, app.token, app.id);
  const third = await d.client(app.id);
  rest.handler = req => req.path.startsWith("/webhooks/") ? { status: 401, body: { code: 50027, message: "Invalid Webhook Token" } } : fakes.handle(req);
  try { await assert.rejects(third.rest.patch(`/webhooks/${app.id}/tok/messages/@original`, { auth: false, body: {} }), { status: 401 }); }
  finally { rest.handler = req => fakes.handle(req); }
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await d.find(app.id))!.status, "ready");
});

test("a REST invalid token checks promptly whether the app was deleted", { skip }, async () => {
  const d = apps();
  const app = fakes.add({ owner: ANA });
  await d.connect(ANA, app.token);
  const client = await d.client(app.id);
  fakes.deleteApp(app);
  await assert.rejects(client.rest.get("/users/@me"), { status: 401 });
  for (let i = 0; i < 200 && (await d.find(app.id))!.status !== "deleted"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await d.find(app.id))!.status, "deleted");
});

test("checkGone: deleted on Discord takes a refused token and Unknown Application; a token reset stays needs_token", { skip }, async () => {
  const d = apps();
  const status = async (id: string) => (await d.find(id))!.status;
  // Deleted in the portal: its token is refused and the lookup doesn't know it. A ready app (no bot, so no gateway
  // checked its token) is found out by asking with its token.
  const gone = fakes.add({ owner: ANA });
  await d.connect(ANA, gone.token);
  fakes.deleteApp(gone);
  assert.equal(await d.checkGone(gone.id), "deleted");
  const marked = (await d.find(gone.id))!;
  assert.equal(marked.status, "deleted");
  assert.match(marked.statusDetail!, /deleted on Discord/);
  await assert.rejects(d.client(gone.id), (error: Error) => error instanceof AppUnavailable && /was deleted on Discord/.test(error.message));
  assert.ok(rest.requests.some(request => request.path === `/applications/${gone.id}/rpc` && !request.headers.authorization), "the lookup goes without a token");

  // Reset Token: refused too, but the app is still there. It stays needs_token, for a new token.
  const reset = fakes.add({ owner: ANA });
  await d.connect(ANA, reset.token);
  const before = (await d.client(reset.id)).rest;
  fakes.resetToken(reset);
  await assert.rejects(before.get("/users/@me"), { status: 401 });
  for (let i = 0; i < 200 && (await status(reset.id)) === "ready"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await status(reset.id), "needs_token");
  assert.equal(await d.checkGone(reset.id), "exists");
  assert.equal(await status(reset.id), "needs_token");

  // A ready app whose token works: Unknown Application alone is not enough (Discord contradicting itself).
  const working = fakes.add({ owner: ANA });
  await d.connect(ANA, working.token);
  fakes.deleted.add(working.id);
  assert.equal(await d.checkGone(working.id), "unsure");
  assert.equal(await status(working.id), "ready");
  fakes.deleted.delete(working.id);

  // Unclear answers change nothing, even with the token refused: a 404 without 10002, a 5xx, a 429, no JSON.
  const unclear = fakes.add({ owner: ANA });
  await d.connect(ANA, unclear.token);
  fakes.deleteApp(unclear);
  await pg!.db.query("update discord_apps set status = 'needs_token' where application_id = $1", [unclear.id]);
  const handler = rest.handler;
  try {
    for (const answer of [{ status: 404, body: { message: "404: Not Found", code: 0 } }, { status: 500, body: { message: "oops" } }, { status: 429, body: { retry_after: 1 } }, { status: 404, body: null }]) {
      rest.handler = req => req.path.endsWith("/rpc") ? answer : handler(req);
      assert.equal(await d.checkGone(unclear.id), "unsure", JSON.stringify(answer));
      assert.equal(await status(unclear.id), "needs_token");
    }
  } finally { rest.handler = handler; }
  assert.equal(await d.checkGone(unclear.id), "deleted");

  // A deleted app the lookup finds again goes back to needs_token (nothing was removed meanwhile).
  fakes.deleted.delete(gone.id);
  assert.equal(await d.checkGone(gone.id), "exists");
  assert.equal(await status(gone.id), "needs_token");
  assert.ok(await d.find(gone.id));
});

test("the limit counts only apps not deleted on Discord; at the limit, connecting checks the owner's apps first", { skip }, async () => {
  const d = apps();
  const made = [];
  for (let i = 0; i < MAX_APPS_PER_OWNER; i++) made.push(fakes.add({ owner: ANA }));
  for (const app of made) await d.connect(ANA, app.token);
  const extra = fakes.add({ owner: ANA });
  await assert.rejects(d.connect(ANA, extra.token), (error: AppError) => error.code === "limit" && /deleted on Discord doesn't count/.test(error.message));
  // One is deleted on Discord, though nothing has noticed yet: the extra one connects all the same.
  fakes.deleteApp(made[2]!);
  const connected = await d.connect(ANA, extra.token);
  assert.equal(connected.status, "ready");
  assert.equal((await d.find(made[2]!.id))!.status, "deleted");
  assert.equal(await d.counted(ANA), MAX_APPS_PER_OWNER);
  assert.equal((await d.list(ANA)).length, MAX_APPS_PER_OWNER + 1);
  // Full again: another is refused, and removing the deleted one doesn't make room (it didn't count).
  await assert.rejects(d.connect(ANA, fakes.add({ owner: ANA }).token), (error: AppError) => error.code === "limit");
  await d.remove(ANA, made[2]!.id);
  assert.equal(await d.find(made[2]!.id), null);
  await assert.rejects(d.connect(ANA, fakes.add({ owner: ANA }).token), (error: AppError) => error.code === "limit");
  // Removing one that counted does.
  await d.remove(ANA, made[0]!.id);
  assert.equal((await d.connect(ANA, fakes.add({ owner: ANA }).token)).status, "ready");
});

for (const at of [
  null, "2026-10-23T22:42:00Z", "2026-10-23T23:59:59Z", "2026-10-24T00:00:01Z",
  "2026-10-25T00:00:01Z", "2026-10-26T00:00:01Z",
]) {
  test(`checkDue: apps whose token was refused and ready ones with no bot, each once per interval; deleted ones found, then looked up daily${at ? ` at ${at}` : ""}`, { skip }, async (t) => {
    if (at) {
      t.mock.timers.enable({ apis: ["Date"], now: new Date(at) });
      // checkDue and its writes use Postgres's now(), not JS time. Freeze those explicit calls too.
      const query = pg!.db.query.bind(pg!.db);
      t.mock.method(pg!.db, "query", (sql: string, values?: unknown[]) =>
        query(sql.replaceAll("now()", `'${new Date().toISOString()}'::timestamptz`), values));
    }
    const d = apps();
    const served = fakes.add({ owner: ANA });
    const idle = fakes.add({ owner: ANA });
    const refused = fakes.add({ owner: ANA });
    for (const app of [served, idle, refused]) await d.connect(ANA, app.token);
    await pg!.db.query("insert into discord_bots (bot, name, app) values ('mochi', 'mochi', $1)", [served.id]);
    await pg!.db.query("update discord_apps set status = 'needs_token' where application_id = $1", [refused.id]);
    for (const app of [served, idle, refused]) fakes.deleteApp(app);
    const looked = () => rest.requests.filter(request => request.path.endsWith("/rpc")).map(request => request.path.split("/")[2]).sort();
    rest.requests.length = 0;
    assert.equal(await d.checkDue({ everyMs: 60_000, limit: 10 }), 2);
    assert.deepEqual(looked(), [idle.id, refused.id].sort(), "a ready app that runs a bot is its gateway's to check");
    assert.deepEqual([(await d.find(idle.id))!.status, (await d.find(refused.id))!.status, (await d.find(served.id))!.status], ["deleted", "deleted", "ready"]);
    // Deleted ones are looked at again only after the interval.
    rest.requests.length = 0;
    assert.equal(await d.checkDue({ everyMs: 60_000, limit: 10 }), 0);
    if (at) t.mock.timers.setTime(Date.parse(at) + 2 * 60_000);
    else await pg!.db.query("update discord_apps set gone_checked_at = now() - interval '2 minutes'");
    assert.equal(await d.checkDue({ everyMs: 60_000, limit: 10 }), 0, "a deleted app is looked up again once a day, not every interval");
    // With a fixed clock, advance across UTC midnight without editing the last-check timestamps.
    if (at) t.mock.timers.setTime(Date.parse(at) + 25 * 3_600_000);
    else await pg!.db.query("update discord_apps set gone_checked_at = now() - interval '25 hours'");
    assert.equal(await d.checkDue({ everyMs: 60_000, limit: 1 }), 1, "at most `limit` at a time");
    // Its token refused (the gateway's check): due at once.
    await pg!.db.query("update discord_apps set gone_checked_at = now()");
    assert.equal(await d.markNeedsToken(served.id, 1, "refused"), true);
    rest.requests.length = 0;
    assert.equal(await d.checkDue({ everyMs: 60_000, limit: 10 }), 1);
    assert.deepEqual(looked(), [served.id]);
    assert.equal((await d.find(served.id))!.status, "deleted");
  });
}

// A 401's background marking can finish after the explicit deletion check has already ended.
test("checkDue: a late token-refusal callback does not look up a deleted app twice", { skip }, async (t) => {
  const d = apps();
  const app = fakes.add({ owner: ANA });
  await d.connect(ANA, app.token);
  fakes.deleteApp(app);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const marking = d.markNeedsToken.bind(d);
  const pending: Promise<boolean>[] = [];
  t.mock.method(d, "markNeedsToken", (...args: Parameters<typeof marking>) => {
    const result = marking(...args).then(async marked => { await held; return marked; });
    pending.push(result);
    return result;
  });
  const lookup = t.mock.method(d, "checkGone");
  rest.requests.length = 0;
  try {
    assert.equal(await d.checkDue({ everyMs: 60_000, limit: 10 }), 1);
  } finally {
    release();
    await Promise.all(pending);
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all(lookup.mock.calls.map(call => call.result));
  }
  assert.equal(lookup.mock.callCount(), 1, "the explicit check owns the 401; no background recheck");
  assert.equal(rest.requests.filter(request => request.path === `/applications/${app.id}/rpc`).length, 1);
  assert.equal((await d.find(app.id))!.status, "deleted");
});

test("checkDue: a token refused in the last minutes is looked up every minute, since Discord may still find a just-deleted app", { skip }, async () => {
  const d = apps();
  const app = fakes.add({ owner: ANA });
  await d.connect(ANA, app.token);
  await pg!.db.query("insert into discord_bots (bot, name, app) values ('mochi', 'mochi', $1)", [app.id]);
  assert.equal(await d.markNeedsToken(app.id, 1, "refused"), true);
  // Its lookup still finds it: needs_token, and asked again a minute later, not after the 15-minute interval.
  assert.equal(await d.checkDue({ everyMs: 900_000, limit: 10 }), 1);
  assert.equal((await d.find(app.id))!.status, "needs_token");
  assert.equal(await d.checkDue({ everyMs: 900_000, limit: 10 }), 0);
  await pg!.db.query("update discord_apps set gone_checked_at = now() - interval '61 seconds'");
  fakes.deleteApp(app);
  assert.equal(await d.checkDue({ everyMs: 900_000, limit: 10 }), 1);
  assert.equal((await d.find(app.id))!.status, "deleted");
  // Refused long ago: back to the interval.
  await pg!.db.query("update discord_apps set status = 'needs_token', token_refused_at = now() - interval '1 hour', gone_checked_at = now() - interval '2 minutes'");
  assert.equal(await d.checkDue({ everyMs: 900_000, limit: 10 }), 0);
});

test("remove: only an app that serves no bot; its commands and endpoint are cleared", { skip }, async () => {
  const app = fakes.add({ owner: ANA });
  const d = apps();
  await d.connect(ANA, app.token);
  app.commands = [{ id: "1", name: "roll", description: "Roll" }];
  await pg!.db.query("insert into discord_bots (bot, name, app) values ('mochi', 'mochi', $1)", [app.id]);
  await assert.rejects(d.remove(ANA, app.id), (error: AppError) => error.code === "attached");
  await pg!.db.query("update discord_bots set app = null");
  await assert.rejects(d.remove(BO, app.id), (error: AppError) => error.code === "not_found");
  await d.remove(ANA, app.id);
  assert.equal(await d.find(app.id), null);
  assert.deepEqual(app.commands, []);
  assert.equal(app.endpoint, null);
});

test("an own app's About me: Discord gets it with the made-with line, it's read back without it, and one too long for it is never cut", { skip }, async () => {
  const d = apps();
  const app = fakes.add({ owner: ANA, description: "A cat" });
  assert.equal((await d.connect(ANA, app.token)).description, "A cat");
  assert.equal(app.description, "A cat", "connecting alone changes nothing on Discord");
  const descriptions = (of: typeof app) =>
    rest.requests.filter(req => req.method === "PATCH" && req.path === "/applications/@me" && req.body.description !== undefined && req.headers.authorization === `Bot ${of.token}`).length;

  // Saved: Discord gets the text and the line; read back, the text alone, so saving it again never doubles it.
  let saved = await d.updateProfile(ANA, app.id, { description: "  Purrs on command.  " });
  assert.equal(app.description, `Purrs on command.\n\n${MADE_WITH_LINE}`);
  assert.equal(saved.description, "Purrs on command.");
  saved = await d.updateProfile(ANA, app.id, { description: saved.description });
  assert.equal(app.description, `Purrs on command.\n\n${MADE_WITH_LINE}`);
  // Read from Discord again (Update from Discord, a new token): still the text alone.
  assert.equal((await d.refresh(ANA, app.id)).description, "Purrs on command.");
  assert.equal((await d.connect(ANA, app.token, app.id)).description, "Purrs on command.");
  // No text: the line alone.
  await d.updateProfile(ANA, app.id, { description: "" });
  assert.equal(app.description, MADE_WITH_LINE);
  assert.equal((await d.refresh(ANA, app.id)).description, "");
  // 360 characters, so the line fits in Discord's 400 (the room is 40: the first line's, 2 longer than this one).
  await d.updateProfile(ANA, app.id, { description: "x".repeat(360) });
  assert.equal([...app.description].length, 398);
  await assert.rejects(d.updateProfile(ANA, app.id, { description: "x".repeat(361) }),
    (error: AppError) => error.status === 400 && error.message === `About me fits 360 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 361: cut 1.`);

  // Connected before the line: a change to its name or picture adds it (once), the owner's text kept. Its presence
  // alone goes by the gateway, with no call to Discord.
  const before = fakes.add({ owner: ANA, description: "Old text" });
  await d.connect(ANA, before.token);
  await d.updateProfile(ANA, before.id, { activity: "Napping" });
  assert.equal(before.description, "Old text");
  await d.updateProfile(ANA, before.id, { name: "napper" });
  assert.equal(before.description, `Old text\n\n${MADE_WITH_LINE}`);
  await d.updateProfile(ANA, before.id, { name: "napper-two" });
  assert.equal(descriptions(before), 1, "nothing to send once it's there");
  assert.equal((await d.owned(ANA, before.id)).description, "Old text");
  // Removed from camel: the line goes, the owner's text stays.
  assert.deepEqual(await d.remove(ANA, before.id), { madeWith: "removed" });
  assert.equal(before.description, "Old text");

  // Too long for the line (379 characters, from Discord's developer portal): it's the owner's, so never cut. A bot
  // made under the app, or a new name, leaves it as it is, without the line; it comes once they save one that fits.
  const long = "x ".repeat(190).trim();
  const old = fakes.add({ owner: ANA, description: long });
  assert.equal((await d.connect(ANA, old.token)).description, long);
  assert.equal(await d.addMadeWith(old.id), false);
  await d.updateProfile(ANA, old.id, { name: "olden" });
  assert.deepEqual([old.description, (await d.owned(ANA, old.id)).description, descriptions(old)], [long, long, 0]);
  await assert.rejects(d.updateProfile(ANA, old.id, { description: long }), /fits 360 characters, plus the line Camel adds at the end/);
  await d.updateProfile(ANA, old.id, { description: long.slice(0, 360) });
  assert.equal(old.description, `${long.slice(0, 360).trim()}\n\n${MADE_WITH_LINE}`);
  // The line typed by the owner is taken off first: it doesn't count, nor show twice.
  await d.updateProfile(ANA, old.id, { description: `  ${"y".repeat(360)}\n\n${MADE_WITH_LINE}` });
  assert.deepEqual([old.description, (await d.owned(ANA, old.id)).description], [`${"y".repeat(360)}\n\n${MADE_WITH_LINE}`, "y".repeat(360)]);
  // Changed in the developer portal: Discord's is taken, without the line.
  old.description = `New from the portal\n\n${MADE_WITH_LINE}`;
  assert.equal((await d.refresh(ANA, old.id)).description, "New from the portal");
  // Removed while Discord doesn't take its token: the line can't be taken off, and the answer says so (its owner is told).
  await d.updateProfile(ANA, old.id, { description: "Short now" });
  await pg!.db.query("update discord_apps set status = 'needs_token' where application_id = $1", [old.id]);
  assert.deepEqual(await d.remove(ANA, old.id), { madeWith: "unreachable" });
  assert.equal(old.description, `Short now\n\n${MADE_WITH_LINE}`);
  assert.equal(await d.find(old.id), null, "removed all the same");
});

test("an own app with the line from before (camelBots) gets the new one at its next save, never in a batch; while a node of a release from before runs, the old one", { skip }, async () => {
  const d = apps();
  const OLD = LEGACY_MADE_WITH_LINES[0]!;
  const descriptions = (of: { token: string }) =>
    rest.requests.filter(req => req.method === "PATCH" && req.path === "/applications/@me" && req.body.description !== undefined && req.headers.authorization === `Bot ${of.token}`).length;
  const node = async (name: string, detail: Record<string, unknown> | null, live = true) => {
    await pg!.db.query("insert into nodes (node, session, expires_at) values ($1, 's', now() + make_interval(secs => $2))", [name, live ? 60 : -60]);
    if (detail) await pg!.db.query("insert into ops_events (kind, node, detail) values ('node_started', $1, $2)", [name, JSON.stringify(detail)]);
  };
  try {
    // As a release before the change left it on Discord. Read back (connect, refresh, a record), it's the text alone.
    const app = fakes.add({ owner: ANA, description: `Purrs on command.\n\n${OLD}` });
    assert.equal((await d.connect(ANA, app.token)).description, "Purrs on command.");
    assert.equal((await d.refresh(ANA, app.id)).description, "Purrs on command.");
    // Saved by a release before as it read it back (the line in the text): read as the text alone all the same.
    await pg!.db.query("update discord_apps set description = $2 where application_id = $1", [app.id, `Purrs on command.\n\n${OLD}`]);
    assert.equal((await d.owned(ANA, app.id)).description, "Purrs on command.");
    // Nothing changes on Discord until its owner saves: not on connecting, nor its presence alone.
    await d.updateProfile(ANA, app.id, { activity: "Napping" });
    assert.deepEqual([app.description, descriptions(app)], [`Purrs on command.\n\n${OLD}`, 0]);
    // A new name: the old line goes, the new one comes, once.
    await d.updateProfile(ANA, app.id, { name: "purr" });
    assert.equal(app.description, `Purrs on command.\n\n${MADE_WITH_LINE}`);
    await d.updateProfile(ANA, app.id, { name: "purr-two" });
    assert.equal(descriptions(app), 1);
    // A camel bot moving onto one that has the old line alone: the new one.
    const moved = fakes.add({ owner: ANA, description: OLD });
    await d.connect(ANA, moved.token);
    assert.equal(await d.addMadeWith(moved.id), true);
    assert.equal(moved.description, MADE_WITH_LINE);
    // Its About me saved, the old line typed or pasted with it: one line, the new one.
    const typed = fakes.add({ owner: ANA, description: `Old\n\n${OLD}` });
    await d.connect(ANA, typed.token);
    const saved = await d.updateProfile(ANA, typed.id, { description: `Rolls dice.\n\n${OLD}\n${MADE_WITH_LINE}` });
    assert.deepEqual([typed.description, saved.description], [`Rolls dice.\n\n${MADE_WITH_LINE}`, "Rolls dice."]);
    // Doubled by a release before (its line after the new one): read as the text alone, and the next save mends it.
    typed.description = `Rolls dice.\n\n${MADE_WITH_LINE}\n\n${OLD}`;
    assert.equal((await d.refresh(ANA, typed.id)).description, "Rolls dice.");
    await d.updateProfile(ANA, typed.id, { name: "dicey" });
    assert.equal(typed.description, `Rolls dice.\n\n${MADE_WITH_LINE}`);

    // A live node of a release from before the change (its start says no line, or another): saves send the old line,
    // which that release takes off when it reads one back, and the first save after it has stopped, the new one. A
    // node that says this line, one that hasn't said yet, and one that has stopped don't hold it back.
    await node("new-node", { sha: "new", madeWith: MADE_WITH_LINE });
    await node("starting-node", null);
    await node("gone-node", { sha: "older" }, false);
    await d.updateProfile(ANA, typed.id, { description: "Rolls two dice." });
    assert.equal(typed.description, `Rolls two dice.\n\n${MADE_WITH_LINE}`);
    await node("old-node", { sha: "before" });
    const later = fakes.add({ owner: ANA, description: "Later" });
    await d.connect(ANA, later.token);
    const logged: string[] = [];
    const log = console.log;
    console.log = (line: string) => { logged.push(line); };
    try {
      await d.updateProfile(ANA, typed.id, { description: "Rolls three dice." });
      assert.equal(typed.description, `Rolls three dice.\n\n${OLD}`);
      assert.equal((await d.owned(ANA, typed.id)).description, "Rolls three dice.");
      assert.equal(await d.addMadeWith(later.id), true);
      assert.equal(later.description, `Later\n\n${OLD}`);
      // An app with the old line already is left as it is meanwhile: no call for it.
      await d.updateProfile(ANA, typed.id, { name: "dicey-two" });
      assert.equal(descriptions(typed), 4);
      // A node that says another line (a release after this one changed it again) holds it back too.
      await pg!.db.query(`update ops_events set detail = jsonb_set(detail, '{madeWith}', '"Made with something else"') where node = 'old-node'`);
      await d.updateProfile(ANA, typed.id, { description: "Rolls four dice." });
      assert.equal(typed.description, `Rolls four dice.\n\n${OLD}`);
    } finally {
      console.log = log;
    }
    assert.ok(logged.some(line => /"type":"app_made_with_previous_line"/.test(line)), logged.join("\n"));
    // It stopped (its drain leaves the cluster): the next save sends the new line.
    await pg!.db.query("delete from nodes where node = 'old-node'");
    await d.updateProfile(ANA, typed.id, { name: "dicey-three" });
    assert.equal(typed.description, `Rolls four dice.\n\n${MADE_WITH_LINE}`);
    // Removed from camel: the line goes, whichever it is; the owner's text stays.
    assert.deepEqual(await d.remove(ANA, later.id), { madeWith: "removed" });
    assert.equal(later.description, "Later");
  } finally {
    await pg!.db.query("delete from nodes");
    await pg!.db.query("delete from ops_events where kind = 'node_started'");
  }
});

test("a live node counts by its latest start, by time: a name used again (a hostname reused) holds the line back only when it last started on a release before", { skip }, async () => {
  const d = apps();
  const OLD = LEGACY_MADE_WITH_LINES[0]!;
  const start = (detail: Record<string, unknown>, minutesAgo: number) =>
    pg!.db.query("insert into ops_events (kind, node, detail, at) values ('node_started', 'reused-node', $1, now() - make_interval(mins => $2))", [JSON.stringify(detail), minutesAgo]);
  try {
    await pg!.db.query("insert into nodes (node, session, expires_at) values ('reused-node', 's', now() + interval '1 minute')");
    const app = fakes.add({ owner: ANA, description: "Hi" });
    await d.connect(ANA, app.token);
    // Started on a release before, then on this one: this line.
    await start({ sha: "before" }, 60);
    await start({ sha: "new", madeWith: MADE_WITH_LINE }, 30);
    await d.updateProfile(ANA, app.id, { description: "One" });
    assert.equal(app.description, `One\n\n${MADE_WITH_LINE}`);
    // Then on a release before again (written first, so by id it would look older): the line before.
    await pg!.db.query("delete from ops_events where kind = 'node_started'");
    await start({ sha: "before" }, 1);
    await start({ sha: "new", madeWith: MADE_WITH_LINE }, 30);
    await d.updateProfile(ANA, app.id, { description: "Two" });
    assert.equal(app.description, `Two\n\n${OLD}`);
    // And the reverse: its latest start, on this release, written before an older one.
    await pg!.db.query("delete from ops_events where kind = 'node_started'");
    await start({ sha: "new", madeWith: MADE_WITH_LINE }, 1);
    await start({ sha: "before" }, 30);
    await d.updateProfile(ANA, app.id, { description: "Three" });
    assert.equal(app.description, `Three\n\n${MADE_WITH_LINE}`);
  } finally {
    await pg!.db.query("delete from nodes");
    await pg!.db.query("delete from ops_events where kind = 'node_started'");
  }
});

test("a line pasted from a preview (non-breaking spaces around its \"·\") is the line: an own app's About me never gets it twice", { skip }, async () => {
  const d = apps();
  const pasted = (line: string) => line.replace(" · ", "\u00a0·\u00a0");
  const app = fakes.add({ owner: ANA, description: `Rolls dice.\n\n${pasted(MADE_WITH_LINE)}` });
  // Read back (connect, refresh): the text alone.
  assert.equal((await d.connect(ANA, app.token)).description, "Rolls dice.");
  assert.equal((await d.refresh(ANA, app.id)).description, "Rolls dice.");
  // Saved with either line pasted after it: one line, the current one, and the text alone kept.
  for (const line of [MADE_WITH_LINE, ...LEGACY_MADE_WITH_LINES]) {
    const saved = await d.updateProfile(ANA, app.id, { description: `Rolls dice.\n\n${pasted(line)}` });
    assert.deepEqual([app.description, saved.description], [`Rolls dice.\n\n${MADE_WITH_LINE}`, "Rolls dice."]);
  }
  // As Discord has it with the pasted one (from before this fix): a name saved mends it.
  app.description = `Rolls dice.\n\n${pasted(MADE_WITH_LINE)}`;
  await d.updateProfile(ANA, app.id, { name: "dicey" });
  assert.equal(app.description, `Rolls dice.\n\n${MADE_WITH_LINE}`);
});

const savedRedirect = async (id: string) => (await pg!.db.query("select oauth_redirect from discord_apps where application_id = $1", [id])).rows[0].oauth_redirect;
const callback = "https://bots.example.com/auth/install/callback";
const otherRedirect = "https://example.org/callback";

test("refresh reads the Activity entry point and redirects without changing Discord's commands", { skip }, async t => {
  const app = fakes.add({ owner: ANA });
  const d = apps();
  await d.connect(ANA, app.token);
  const path = `/applications/${app.id}/commands`;
  const entry = { type: CommandType.PRIMARY_ENTRY_POINT, name: "Launch" };
  app.commands = [{ type: CommandType.CHAT_INPUT, name: "play" }, entry];
  rest.requests.length = 0;
  assert.equal(await savedRedirect(app.id), null);
  assert.equal((await d.refresh(ANA, app.id)).entryPoint, "Launch");
  assert.equal(await savedRedirect(app.id), "none");

  app.redirects = [otherRedirect, callback];
  app.commands.pop();
  assert.equal((await d.refresh(ANA, app.id)).entryPoint, null);
  assert.equal(await savedRedirect(app.id), "ours");
  app.redirects = [otherRedirect];
  app.commands.push(entry);
  assert.equal((await d.refresh(ANA, app.id)).entryPoint, "Launch");
  assert.equal(await savedRedirect(app.id), "other");

  // Discord omits the redirects and refuses the command read. The profile still refreshes.
  delete app.redirects;
  app.username = "renamed";
  const handler = rest.handler;
  rest.handler = req => req.path === path ? { status: 403 } : handler(req);
  t.after(() => { rest.handler = handler; });
  const errors = t.mock.method(console, "error", () => {});
  const refreshed = await d.refresh(ANA, app.id);
  assert.equal(refreshed.name, "renamed");
  assert.equal(refreshed.entryPoint, "Launch");
  assert.equal(await savedRedirect(app.id), "other");
  assert.ok(errors.mock.calls.some(call => JSON.parse(String(call.arguments[0])).type === "app_entry_point_read_failed"));
  assert.equal(rest.find("GET", path).length, 4);
  assert.equal(rest.find("GET", "/applications/@me").length, 4);
  assert.ok(rest.requests.every(req => req.method === "GET"));
});

test("hasRedirect checks the requested URI and records whether our install callback is present", { skip }, async t => {
  const app = fakes.add({ owner: ANA, redirects: [otherRedirect] });
  const d = apps();
  await d.connect(ANA, app.token);
  assert.equal(await d.hasRedirect(app.id, otherRedirect), true);
  assert.equal(await savedRedirect(app.id), "other");
  app.redirects = [callback];
  assert.equal(await d.hasRedirect(app.id, otherRedirect), false);
  assert.equal(await savedRedirect(app.id), "ours");
  delete app.redirects;
  assert.equal(await d.hasRedirect(app.id, callback), false);
  assert.equal(await savedRedirect(app.id), "ours");

  const handler = rest.handler;
  rest.handler = req => req.path === "/applications/@me" ? { status: 403 } : handler(req);
  t.after(() => { rest.handler = handler; });
  assert.equal(await d.hasRedirect(app.id, callback), false);
  assert.equal(await savedRedirect(app.id), "ours");
});

test("refresh reads the portal's changes; a refused intent switch says what to do instead", { skip }, async () => {
  const app = fakes.add({ owner: ANA, flags: 0 });
  const d = apps();
  await d.connect(ANA, app.token);
  app.username = "renamed";
  app.flags = 1 << 18;
  const refreshed = await d.refresh(ANA, app.id);
  assert.equal(refreshed.name, "renamed");
  assert.equal(refreshed.flags, 1 << 18);
  await assert.rejects(d.refresh(BO, app.id), (error: AppError) => error.code === "not_found");

  app.flags = 0;
  const handler = rest.handler;
  rest.handler = req => req.method === "PATCH" && req.path === "/applications/@me"
    ? { status: 400, body: { code: 50035, message: "Invalid Form Body", errors: { flags: { _errors: [{ code: "X", message: "Cannot update flags" }] } } } }
    : handler(req);
  try {
    await assert.rejects(d.enableMessageContent(ANA, app.id), (error: AppError) => /Cannot update flags.*Bot page/.test(error.message));
  } finally { rest.handler = handler; }
  assert.equal((await d.enableMessageContent(ANA, app.id)).flags, 1 << 19);
  // Server Members the same way: its limited flag, kept beside Message Content's; refused, the portal's switch named.
  assert.equal((await d.enableServerMembers(ANA, app.id)).flags, (1 << 19) | (1 << 15));
  app.flags = 0;
  rest.handler = req => req.method === "PATCH" && req.path === "/applications/@me"
    ? { status: 400, body: { code: 50035, message: "Invalid Form Body", errors: { flags: { _errors: [{ code: "X", message: "Cannot update flags" }] } } } }
    : handler(req);
  try {
    await assert.rejects(d.enableServerMembers(ANA, app.id), (error: AppError) => /Cannot update flags.*Server Members Intent on the application's Bot page/.test(error.message));
  } finally { rest.handler = handler; }
  // Not refused (Discord is limiting it, or didn't answer): try again, not the Bot page.
  app.flags = 0;
  rest.handler = req => req.method === "PATCH" && req.path === "/applications/@me"
    ? { status: 429, headers: { "retry-after": "60" }, body: { message: "You are being rate limited.", retry_after: 60, global: false } }
    : handler(req);
  try {
    await assert.rejects(d.enableMessageContent(ANA, app.id), (error: AppError) => error.status === 502 && error.message === "Discord is rate limiting this; try again in 60 s.");
  } finally { rest.handler = handler; }
  await pg!.db.query("update discord_apps set status = 'needs_token'");
  await assert.rejects(d.updateProfile(ANA, app.id, { name: "x2" }), /needs a new bot token/);
});

test("checkDue: a ready app that runs no bot loses the commands a bot that left it had, its Activity entry point kept (#378)", { skip }, async () => {
  const d = apps();
  const old = fakes.add({ owner: ANA });
  const served = fakes.add({ owner: ANA });
  for (const app of [old, served]) await d.connect(ANA, app.token);
  // The bot moved to `served` while `old`'s token didn't work: its commands stayed on `old`.
  old.commands = [{ id: "1", type: 1, name: "ticketpanel", description: "Open" }, { id: "2", type: 4, name: "launch", description: "Activity", handler: 2 }];
  served.commands = [{ id: "3", type: 1, name: "ticketpanel", description: "Open" }];
  await pg!.db.query("insert into discord_bots (bot, name, app) values ('fam', 'fam', $1)", [served.id]);
  assert.equal(await d.checkDue({ everyMs: 60_000, limit: 10 }), 1);
  assert.deepEqual(old.commands.map((command: any) => command.name), ["launch"]);
  assert.deepEqual(served.commands.map((command: any) => command.name), ["ticketpanel"], "an app that runs a bot keeps its commands");
  // Nothing to clear: only a read.
  await pg!.db.query("update discord_apps set gone_checked_at = now() - interval '2 minutes'");
  rest.requests.length = 0;
  assert.equal(await d.checkDue({ everyMs: 60_000, limit: 10 }), 1);
  assert.deepEqual(rest.requests.filter(request => request.path.endsWith("/commands")).map(request => request.method), ["GET"]);
});

test("setClientSecret refuses mid-flight ownership transfer and failed connect cleanup does not delete a newer generation", { skip }, async () => {
  const d = apps();
  const app = fakes.add({ owner: ANA });
  await d.connect(ANA, app.token);

  // 1) Mid-flight transfer during setClientSecret: transfer ownership while Discord validates the secret.
  const prevHandler = rest.handler;
  rest.handler = req => {
    if (req.method === "POST" && req.path === "/oauth2/token") {
      // Simulate ownership changing to BO before the final DB UPDATE runs.
      void pg!.db.query("update discord_apps set owner = $2, client_secret = 'new-owners-secret' where application_id = $1", [app.id, BO]);
      return { status: 200, body: { access_token: "tok", token_type: "Bearer", expires_in: 3600 } };
    }
    return prevHandler(req);
  };
  try {
    // Wait a tick inside a custom vault.seal so the ownership update above has committed before setClientSecret's UPDATE.
    const raced = new DiscordApps({
      db: pg!.db,
      publicUrl: "https://bots.example",
      sharedApplicationId: SHARED,
      apiBase: rest.url,
      vault: {
        open: async (_ctx, v) => v,
        seal: async (_ctx, v) => {
          await pg!.db.query("update discord_apps set owner = $2, client_secret = 'new-owners-secret' where application_id = $1", [app.id, BO]);
          return `sealed:${v}`;
        },
      },
    });
    await assert.rejects(
      raced.setClientSecret(ANA, app.id, "ValidClientSecret123456"),
      (error: AppError) => error.code === "not_found" && error.status === 404,
    );
    const { rows: [row] } = await pg!.db.query("select owner, client_secret from discord_apps where application_id = $1", [app.id]);
    assert.equal(row.owner, BO);
    assert.equal(row.client_secret, "new-owners-secret", "outgoing owner must not overwrite new owner's client_secret");
  } finally {
    rest.handler = prevHandler;
  }

  // 2) Concurrent connect cleanup: if first connect's PATCH /applications/@me fails AFTER a second connect bumped token_generation,
  //    the failed connect MUST NOT delete the newer row.
  const app2 = fakes.add({ owner: ANA });
  let patchCount = 0;
  let releaseFirstPatch!: () => void;
  const firstPatchGate = new Promise<void>(resolve => { releaseFirstPatch = resolve; });
  rest.handler = async req => {
    if (req.method === "PATCH" && req.path === "/applications/@me") {
      patchCount++;
      if (patchCount === 1) {
        await firstPatchGate;
        return { status: 400, body: { message: "endpoint check failed" } };
      }
      app2.endpoint = `https://bots.example.com/interactions/${app2.id}`;
      return { status: 200, body: { id: app2.id, interactions_endpoint_url: app2.endpoint } };
    }
    return prevHandler(req);
  };
  try {
    const firstAttempt = d.connect(ANA, app2.token);
    // Wait until the first connect has inserted generation 1 and reached PATCH.
    while (patchCount < 1) await new Promise(r => setTimeout(r, 5));
    // Second concurrent connect succeeds and bumps token_generation to 2.
    const secondResult = await d.connect(ANA, app2.token);
    assert.equal(secondResult.generation, 2);
    // Now release the first connect's failing PATCH.
    releaseFirstPatch();
    await assert.rejects(firstAttempt, (error: AppError) => error.code === "endpoint");
    // The newer generation-2 row must still exist!
    const kept = await d.get(ANA, app2.id);
    assert.ok(kept, "failed first connect must not delete newer concurrent successful connect");
    assert.equal(kept.generation, 2);
  } finally {
    rest.handler = prevHandler;
  }
});
