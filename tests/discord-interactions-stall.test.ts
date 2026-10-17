// Interactions while the database stalls (a failover): bring-your-own apps' endpoint and `/camel`'s autocomplete still
// answer Discord within the budget, signatures are still checked, and routing finishes behind the ack.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { CommandEvent, InteractionEvent } from "../src/types.ts";
import { InteractionType, OptionType, ResponseType } from "../src/discord/api.ts";
import { createCamelHandler, CAMEL } from "../src/discord/camel/index.ts";
import { MemoryBotDirectory, type BotProfile } from "../src/discord/directory.ts";
import { APP_NOT_READY, createAppInteractionHandler, createInteractionHandler } from "../src/discord/interactions.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";

const APP = "700000000000000001";
const NEW_APP = "700000000000000002";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };
const BUDGET = 200;

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url });
const keys = ed25519();
const directory = new MemoryBotDirectory();
const mochi: BotProfile = { id: "mochi1", name: "mochi" };
await directory.upsertBot(mochi);
await directory.setManifest("mochi1", { commands: [{ name: "roll", description: "Roll" }] });

/** The app lookup, as the database answers it: at once, after `stallMs`, never (`Infinity`), or with an error. */
let stallMs = 0;
let fail = false;
let ready = true;
const pending: Array<() => void> = [];
const lookups: string[] = [];
const app = (id: string) => {
  lookups.push(id);
  const answer = () => {
    if (fail) throw new Error("connect ETIMEDOUT 10.78.41.172:5432");
    return id === APP || id === NEW_APP ? { publicKey: keys.publicKeyHex, ready, bot: mochi } : null;
  };
  if (!stallMs) return Promise.resolve().then(answer);
  return new Promise<ReturnType<typeof answer>>((resolve, reject) => {
    const settle = () => { try { resolve(answer()); } catch (error) { reject(error); } };
    pending.push(settle);
    if (Number.isFinite(stallMs)) setTimeout(settle, stallMs);
  });
};
/** Let every stalled lookup answer now. */
const recover = () => { for (const settle of pending.splice(0)) settle(); };

let dispatched: Array<CommandEvent | InteractionEvent> = [];
let reported: Array<Record<string, unknown>> = [];
let preload: () => Promise<Array<[string, string]>> = async () => [];
const handler = () => createAppInteractionHandler({
  directory, rest, dispatch: event => { dispatched.push(event); }, onError: () => {}, report: line => reported.push(line),
  routeBudgetMs: BUDGET, app, publicKeys: () => preload(),
});

beforeEach(() => {
  stallMs = 0; fail = false; ready = true; dispatched = []; reported = []; lookups.length = 0; fake.requests.length = 0;
  preload = async () => [];
  recover();
});

const roll = (id = APP) => ({ id: snowflake(), application_id: id, token: `tok-${snowflake()}`, type: InteractionType.APPLICATION_COMMAND, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER }, data: { id: "1", name: "roll", type: 1 } });
async function post(handle: ReturnType<typeof handler>, interaction: ReturnType<typeof roll> | Record<string, unknown>, id = APP, signer = keys) {
  const body = JSON.stringify(interaction);
  const started = Date.now();
  const response = await handle(new Request(`http://node/interactions/${id}`, { method: "POST", body, headers: { "content-type": "application/json", ...signRequest(signer.privateKey, body) } }), id);
  return { ms: Date.now() - started, status: response.status, body: response.headers.get("content-type")?.includes("json") ? await response.json() : await response.text() };
}

test("a stalled lookup of a known app: verified with its last key, acked within the budget, the bot run once the database answers", async () => {
  const handle = handler();
  assert.deepEqual((await post(handle, roll())).body, { type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE }, "in time, as before");
  assert.equal(dispatched.length, 1);

  stallMs = Infinity;
  const answered = await post(handle, roll());
  assert.deepEqual(answered.body, { type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
  assert.ok(answered.ms < BUDGET + 150, `acked in ${answered.ms} ms`);
  assert.equal(dispatched.length, 1, "nothing runs before the database says which bot");
  const late = reported.find(line => line.type === "interaction_late");
  assert.ok(late && typeof late.lookupMs === "number" && late.lookupMs >= BUDGET - 5, "the slow lookup is said");
  assert.ok((late!.ackMs as number) >= BUDGET - 5, "ackMs counts from arrival, the lookup included");

  // A bad signature is refused even so, and so is a PING's.
  assert.equal((await post(handle, roll(), APP, ed25519())).status, 401);
  assert.equal((await post(handle, { id: snowflake(), type: InteractionType.PING }, APP, ed25519())).status, 401);
  assert.deepEqual((await post(handle, { id: snowflake(), type: InteractionType.PING })).body, { type: ResponseType.PONG });

  recover();
  await until(() => dispatched.length === 2);
  assert.deepEqual([dispatched[1]!.kind, dispatched[1]!.bot, (dispatched[1] as CommandEvent).name], ["command", "mochi1", "roll"]);
  assert.equal((dispatched[1] as CommandEvent).interaction.ephemeral, false, "the ack was public");
});

test("a stalled lookup that ends with the app not ready, or failing: the user is told through the ack's message", async () => {
  const handle = handler();
  await post(handle, roll());
  stallMs = Infinity;
  ready = false;
  assert.equal((await post(handle, roll())).body.type, ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
  recover();
  await until(() => fake.requests.length === 1);
  assert.equal(fake.requests[0]!.method, "PATCH");
  assert.match(fake.requests[0]!.path, new RegExp(`^/webhooks/${APP}/tok-\\d+/messages/@original$`));
  assert.equal(fake.requests[0]!.body.content, APP_NOT_READY);

  ready = true;
  fail = true;
  stallMs = 0;
  // A lookup that fails at once, for an app this node knows: verified with its last key and told so, privately.
  const failed = await post(handle, roll());
  assert.equal(failed.body.type, ResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
  assert.match(failed.body.data.content, /went wrong/);
  assert.equal((await post(handle, roll(), APP, ed25519())).status, 401);
  // One that stalls, then fails: acked, and the user told through the ack's message.
  stallMs = Infinity;
  assert.equal((await post(handle, roll())).body.type, ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
  recover();
  await until(() => fake.requests.length === 2);
  assert.match(fake.requests[1]!.body.content, /went wrong/);
  assert.equal(dispatched.length, 1, "only the first, found in time");
});

test("an app this node has never seen: a quick 503 while the database stalls; its key read at start serves instead", async () => {
  stallMs = Infinity;
  const cold = handler();
  const answered = await post(cold, roll(NEW_APP), NEW_APP);
  assert.equal(answered.status, 503);
  assert.ok(answered.ms < BUDGET + 150, `answered in ${answered.ms} ms`);

  preload = async () => [[NEW_APP, keys.publicKeyHex]];
  const warm = handler();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await post(warm, roll(NEW_APP), NEW_APP)).body.type, ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
  assert.equal((await post(warm, roll(NEW_APP), NEW_APP, ed25519())).status, 401, "still verified");
  recover();
  await until(() => dispatched.length === 1);
});

test("a lookup that answers within the budget: an unknown app is a 404, and forgotten", async () => {
  const handle = handler();
  assert.equal((await post(handle, roll("700000000000000999"), "700000000000000999")).status, 404);
  assert.equal((await post(handle, roll(), "nope")).status, 404);
  // Slower than usual but in time: answered with what it found, and the bot runs at once.
  stallMs = BUDGET / 4;
  assert.equal((await post(handle, roll())).body.type, ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
  assert.equal(dispatched.length, 1);
});

test("/camel autocomplete: no choices within the budget when its lookup stalls", async () => {
  const camel = createCamelHandler({
    rest, budgetMs: BUDGET, onError: () => {},
    subcommands: [{
      def: { type: OptionType.SUB_COMMAND, name: "add", description: "Add", options: [{ type: OptionType.STRING, name: "bot", description: "Bot", autocomplete: true }] },
      run: async () => "ok",
      autocomplete: () => new Promise(() => {}),
    }],
  });
  const shared = createInteractionHandler({ publicKey: keys.publicKeyHex, applicationId: APP, directory, rest, dispatch: () => {}, camel, onError: () => {}, report: () => {} });
  const interaction = { id: snowflake(), application_id: APP, token: "t", type: InteractionType.AUTOCOMPLETE, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER, permissions: "8" }, data: { id: "1", name: CAMEL, type: 1, options: [{ type: OptionType.SUB_COMMAND, name: "add", options: [{ type: OptionType.STRING, name: "bot", value: "mo", focused: true }] }] } };
  const body = JSON.stringify(interaction);
  const started = Date.now();
  const response = await shared(new Request("http://node/interactions", { method: "POST", body, headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) } }));
  const ms = Date.now() - started;
  assert.deepEqual(await response.json(), { type: ResponseType.AUTOCOMPLETE_RESULT, data: { choices: [] } });
  assert.ok(ms < BUDGET + 150, `answered in ${ms} ms`);
});
