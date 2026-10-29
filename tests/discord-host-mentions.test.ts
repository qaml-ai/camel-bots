// Who a bot's messages ping (src/discord/host.ts `#pings`): users only, unless the manifest opts in to roles
// (`mentionRoles`) or @everyone and @here (`mentionEveryone`), the latter at most MANAGE_LIMITS.everyonePingsPerHour
// messages per channel, the rest sent without that ping and said in the bot's logs. Discord faked at its HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, MessageEvent } from "../src/types.ts";
import { Permissions } from "../src/discord/api.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, SendLimiter, pingLimiter } from "../src/discord/host.ts";
import { BOT_PERMISSIONS, botPermissions, permissionNames } from "../src/discord/install.ts";
import { MANAGE_LIMITS } from "../src/discord/manage.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const BOUND = "200000000000000001";
const OTHER = "200000000000000002";
const ANA = "300000000000000001";
const STAFF = "400000000000000001";

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
beforeEach(() => { fake.requests.length = 0; });

const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "news1", name: "news" });
await directory.bind("news1", GUILD, [BOUND, OTHER]);

const messageEvent = (fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot: "news1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "!announce", mentionsBot: true }, ...fields,
});
const host = (capabilities: Record<string, boolean>, options: { pings?: SendLimiter; logs?: string[]; event?: BotEvent } = {}) =>
  new DiscordBotHost({
    rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: options.event ?? messageEvent(), maxActionsPerEvent: 100,
    capabilities, pingLimiter: options.pings ?? pingLimiter(), ...(options.logs ? { log: (message: string) => options.logs!.push(message) } : {}),
  });
const sent = () => fake.requests.filter((r) => r.method === "POST" && /\/messages$/.test(r.path)).map((r) => r.body.allowed_mentions.parse);
const ANNOUNCE = `@everyone the server is moving, <@&${STAFF}> read this`;

test("without an opt-in a bot pings users only: @everyone, @here and roles show as text", async () => {
  const h = host({});
  await h.send(BOUND, ANNOUNCE);
  await h.send(BOUND, { layout: [{ type: "text", content: "@here look" }] });
  await h.reply(messageEvent(), ANNOUNCE);
  assert.deepEqual(sent(), [["users"], ["users"], ["users"]]);
});

test("mentionRoles pings the roles a message names; mentionEveryone pings @everyone and @here, in sends, replies and layouts", async () => {
  await host({ mentionRoles: true }).send(BOUND, ANNOUNCE);
  const everyone = host({ mentionEveryone: true });
  await everyone.send(BOUND, "@here standup in 5");
  await everyone.reply(messageEvent(), ANNOUNCE);
  await everyone.send(OTHER, { layout: [{ type: "text", content: "@everyone patch notes" }] });
  await host({ mentionEveryone: true, mentionRoles: true }).send(BOUND, ANNOUNCE);
  assert.deepEqual(sent(), [["users", "roles"], ["users", "everyone"], ["users", "everyone"], ["users", "everyone"], ["users", "roles", "everyone"]]);
});

test("past its pings per channel an hour, a message goes without the @everyone ping, said in the logs; other channels and plain messages are unaffected", async () => {
  const pings = pingLimiter(), logs: string[] = [];
  const h = host({ mentionEveryone: true }, { pings, logs });
  for (let n = 0; n < 10; n++) await h.send(BOUND, "no ping here");
  for (let n = 0; n < MANAGE_LIMITS.everyonePingsPerHour; n++) await h.send(BOUND, `@everyone update ${n}`);
  await h.send(BOUND, "@everyone one too many");
  await host({ mentionEveryone: true }, { pings }).send(OTHER, "@everyone elsewhere");
  const parses = sent();
  assert.equal(parses.filter((parse) => parse.includes("everyone")).length, MANAGE_LIMITS.everyonePingsPerHour + 1);
  assert.deepEqual(parses.at(-2), ["users"], "the one past the limit is sent, without the ping");
  assert.deepEqual(parses.at(-1), ["users", "everyone"], "another channel has its own count");
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, new RegExp(`channel ${BOUND} went without its @everyone/@here ping: a bot pings everyone in ${MANAGE_LIMITS.everyonePingsPerHour} messages per channel an hour`));
});

test("mentionEveryone asks its servers for Mention Everyone; mentionRoles asks nothing", () => {
  assert.equal(botPermissions({ mentionEveryone: true }), BOT_PERMISSIONS | Permissions.MENTION_EVERYONE);
  assert.deepEqual(permissionNames(botPermissions({ mentionEveryone: true })), ["Mention Everyone"]);
  assert.equal(botPermissions({ mentionRoles: true } as Parameters<typeof botPermissions>[0]), BOT_PERMISSIONS);
});
