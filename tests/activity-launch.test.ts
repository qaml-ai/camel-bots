import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, beforeEach, test } from "node:test";
import { createActivityLaunch } from "../src/discord/activity-launch.ts";
import { InteractionType, type RawInteraction } from "../src/discord/api.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { nodeListener } from "../src/discord/http.ts";
import { APP_NOT_READY, NOT_OURS, createAppInteractionHandler, createInteractionHandler } from "../src/discord/interactions.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeRest, ed25519, signRequest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const SHARED = "500000000000000001", OWN = "500000000000000002";
const GUILD = "100000000000000001", CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana" };
const OWNER = { id: "300000000000000002", username: "bo" };
const EDITOR = { id: "300000000000000003", username: "cam" };
const mochi = { id: "mochi1", name: "mochi" };
const rex = { id: "rex1", name: "rex", app: OWN };
const ownApp = { id: OWN, bot: rex };
const keys = ed25519(), ownKeys = ed25519();
const db = (await testDatabase()).pool();
await db.query("insert into users (id, name) values ($1, $2), ($3, $4)", [OWNER.id, OWNER.username, EDITOR.id, EDITOR.username]);
await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status)
  values ($1, $2, $1, 'rex', $3, 't', 'ready')`, [OWN, OWNER.id, ownKeys.publicKeyHex]);
await db.query("insert into discord_bots (bot, name, app) values ($1, $2, null), ($3, $4, $5)", [mochi.id, mochi.name, rex.id, rex.name, OWN]);
await db.query("insert into app_bots (bot, owner) values ($1, $2)", [rex.id, OWNER.id]);
await db.query("insert into bot_shares (bot) values ($1)", [rex.id]);
await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [rex.id, EDITOR.id]);

const directory = new MemoryBotDirectory();
await directory.createBot(mochi);
await directory.createBot(rex);
await directory.bind(mochi.id, GUILD, [CHANNEL]);
const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url });
const commandsPath = `/applications/${SHARED}/commands`;
const commands = (types: number[]) => {
  fake.handler = req => req.method === "GET" && req.path === commandsPath
    ? { body: types.map(type => ({ type })) } : { status: 404 };
};
let activity: ReturnType<typeof createActivityLaunch>;
beforeEach(async () => {
  await db.query("delete from activity_launches");
  await db.query("update discord_apps set entry_point_command = 'launch' where application_id = $1", [OWN]);
  fake.requests.length = 0;
  commands([4]);
  activity = createActivityLaunch({ db, rest, directory, sharedApp: SHARED, publicUrl: "https://bots.example/" });
});

const press = (id: string, extra: Partial<RawInteraction> = {}): RawInteraction => ({
  id: snowflake(), application_id: SHARED, type: InteractionType.MESSAGE_COMPONENT, token: "t",
  guild_id: GUILD, channel_id: CHANNEL, member: { user: USER }, message: { id: snowflake() },
  data: { component_type: 2, custom_id: id }, ...extra,
});
const first = `act:${mochi.id}:`, bracket = first + "bracket", ownButton = `act:${rex.id}:scores`;
const launches = async () => (await db.query("select app, guild, channel, user_id, bot, page from activity_launches order by app, page nulls last")).rows;
const expected = (app: string, bot: string, page: string | null) => ({ app, guild: GUILD, channel: CHANNEL, user_id: USER.id, bot, page });
async function launched(response: Response | null) {
  assert.ok(response);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { type: 12 });
}
async function refused(response: Response | null, content: string) {
  assert.ok(response);
  assert.deepEqual(await response.json(), { type: 4, data: { content, flags: 64 } });
}

test("the shared app records the page and the person before opening, and logs only the app, bot and source", async t => {
  const logged = t.mock.method(console, "log", () => {});
  // The app comes from the verified endpoint. Discord can put the channel and user in either place.
  const response = await activity.shared(press(bracket, { application_id: OWN, channel_id: undefined, channel: { id: CHANNEL }, member: undefined, user: USER }));
  await launched(response);
  assert.deepEqual(await launches(), [expected(SHARED, mochi.id, "bracket")]);
  const lines = logged.mock.calls.map(call => JSON.parse(String(call.arguments[0]))).filter(line => line.type === "activity_launch");
  assert.deepEqual(lines, [{ type: "activity_launch", app: SHARED, bot: mochi.id, source: "button" }]);

  await launched(await activity.shared(press(first)));
  assert.deepEqual(await launches(), [expected(SHARED, mochi.id, "bracket"), expected(SHARED, mochi.id, null)]);
});

test("only Activity button presses in a server where the bot is available can launch", async () => {
  const gone = "This button isn't available here any more.";
  for (const [button, handle] of [
    [first, activity.shared],
    [ownButton, (interaction: RawInteraction) => activity.own(interaction, ownApp)],
  ] as const) {
    assert.equal(await handle(press("b:mochi1:act:other:bracket")), null);
    assert.equal(await handle(press(button, { type: InteractionType.APPLICATION_COMMAND })), null);
    await refused(await handle(press("act:bad", { guild_id: undefined })), gone);
    await refused(await handle(press(button, { guild_id: undefined })), "This opens in a server.");
    await refused(await handle(press(button, { channel_id: undefined })), gone);
    await refused(await handle(press(button, { member: undefined })), gone);
  }
  await refused(await activity.shared(press(first, { guild_id: "100000000000000002" })), gone);
  await refused(await activity.own(press(first), ownApp), NOT_OURS);
  commands([1]);
  await activity.refresh();
  await refused(await activity.shared(press(bracket)), "This screen can't open in Discord yet.");
  assert.deepEqual(await launches(), []);
});

test("sharedKnown never waits: false while unknown, and it starts the read that answers it", async t => {
  t.mock.method(console, "log", () => {});
  assert.equal(activity.sharedKnown(), false);
  assert.equal(await activity.sharedOn(), true);
  assert.equal(fake.find("GET", commandsPath).length, 1);
  assert.equal(activity.sharedKnown(), true);
});

test("after a failed read, sharedKnown asks Discord again only once a minute has passed", async t => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  fake.handler = () => ({ status: 403 });
  const get = t.mock.method(rest, "get");
  assert.equal(activity.sharedKnown(), false);
  await activity.refresh(); // the read sharedKnown started
  assert.equal(get.mock.callCount(), 1);
  t.mock.timers.tick(59_000);
  assert.equal(activity.sharedKnown(), false);
  assert.equal(get.mock.callCount(), 1);
  t.mock.timers.tick(1_000);
  assert.equal(activity.sharedKnown(), false);
  assert.equal(get.mock.callCount(), 2);
  await activity.refresh();
});

test("the first sharedOn waits for one read, refresh keeps the last answer on failure and logs changes once", async t => {
  const log = t.mock.method(console, "log", () => {});
  const errors = t.mock.method(console, "error", () => {});
  assert.deepEqual(await Promise.all([activity.sharedOn(), activity.sharedOn()]), [true, true]);
  assert.equal(fake.find("GET", commandsPath).length, 1);
  fake.handler = () => ({ status: 403 });
  await activity.refresh();
  assert.equal(await activity.sharedOn(), true);
  const error = JSON.parse(String(errors.mock.calls[0]!.arguments[0]));
  assert.equal(error.type, "activity_entry_point_failed");
  assert.ok(error.error);
  commands([1]);
  await activity.refresh();
  assert.equal(await activity.sharedOn(), false);
  await activity.refresh();
  assert.deepEqual(log.mock.calls.map(call => JSON.parse(String(call.arguments[0]))), [
    { type: "activity_entry_point", on: true }, { type: "activity_entry_point", on: false },
  ]);
});

test("an unknown shared entry point stays closed after a failed read and the next press can read it again", async t => {
  t.mock.method(console, "error", () => {});
  fake.handler = () => ({ status: 403 });
  await refused(await activity.shared(press(first)), "This screen can't open in Discord yet.");
  assert.deepEqual(await launches(), []);
  commands([4]);
  await launched(await activity.shared(press(first)));
});

test("an own app uses its entry point and gives setup instructions only to the bot's owner and editors", async () => {
  const open = (user = USER) => activity.own(press(ownButton, { member: { user } }), ownApp);
  await launched(await open());
  const saved = [expected(OWN, rex.id, "scores")];
  assert.deepEqual(await launches(), saved);
  await db.query("update discord_apps set entry_point_command = null where application_id = $1", [OWN]);
  await refused(await open(), "This screen can't open in Discord yet.");
  for (const person of [OWNER, EDITOR]) {
    await refused(await open(person), `Turn on Activities for this bot's app first. [Set it up on camelBots](<https://bots.example/bots/${rex.id}?tab=dashboard&setup=discord>)`);
  }
  await refused(await activity.own(press(bracket), ownApp), NOT_OURS);
  assert.deepEqual(await launches(), saved);
  assert.equal(fake.requests.length, 0);
});

test("signed presses on both HTTP endpoints open the Activity without dispatching to bot code", async t => {
  const dispatch = t.mock.fn();
  const shared = createInteractionHandler({ publicKey: keys.publicKeyHex, applicationId: SHARED, directory, rest, dispatch, camel: interaction => activity.shared(interaction) });
  let ready = true;
  const own = createAppInteractionHandler({
    directory, rest, dispatch, activity: activity.own,
    app: async id => id === OWN ? { publicKey: ownKeys.publicKeyHex, ready, bot: await directory.appBot(id) } : null,
  });
  const server = createServer(nodeListener(request => new URL(request.url).pathname === "/interactions" ? shared(request) : own(request, OWN)));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/interactions`;
  async function post(path: string, interaction: RawInteraction, signer: typeof keys) {
    const body = JSON.stringify(interaction);
    return fetch(url + path, { method: "POST", body, headers: { "content-type": "application/json", ...signRequest(signer.privateKey, body) } });
  }
  const ownPress = press(ownButton, { application_id: OWN });
  assert.equal((await post("/" + OWN, ownPress, keys)).status, 401);
  await launched(await post("", press(bracket), keys));
  await launched(await post("/" + OWN, ownPress, ownKeys));
  ready = false;
  await refused(await post("/" + OWN, ownPress, ownKeys), APP_NOT_READY);
  assert.deepEqual(await launches(), [expected(SHARED, mochi.id, "bracket"), expected(OWN, rex.id, "scores")]);
  assert.equal(dispatch.mock.callCount(), 0);
});
