import { test, after } from "node:test";
import assert from "node:assert/strict";
import { ALL_CHANNELS, MemoryBotDirectory } from "../src/discord/directory.ts";
import { dmEvent, routeAppMessage, routeMessage } from "../src/discord/messages.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import type { RawMessage } from "../src/discord/api.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";

const GUILD = "100000000000000001", CHANNEL = "200000000000000001", THREAD = "200000000000000002", APP = "500000000000000001";
const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url });
const raw = (fields: Partial<RawMessage> = {}): RawMessage => ({
  id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: { id: "300000000000000001", username: "Ana" }, content: "hello", ...fields,
});

for (const ownApp of [false, true]) {
  test(`${ownApp ? "own" : "shared"} app: cached thread parents survive direct bindings, all channels and addressed messages without REST`, async () => {
    const directory = new MemoryBotDirectory();
    const bot = { id: "helper1", name: "helper" };
    await directory.upsertBot(bot);
    const threads = new ThreadMap({ rest });
    threads.observe("THREAD_CREATE", { id: THREAD, type: 11, parent_id: CHANNEL });
    threads.observe("CHANNEL_CREATE", { id: CHANNEL, type: 0, parent_id: "200000000000000099" });
    const route = (message: RawMessage) => ownApp ? routeAppMessage(directory, bot, APP, message, threads, rest) : routeMessage(directory, APP, message, threads);
    const before = fake.requests.length;
    for (const binding of [[THREAD], ALL_CHANNELS, [CHANNEL]] as const) {
      await directory.bind(bot.id, GUILD, typeof binding === "string" ? binding : [...binding]);
      const [event] = await route(raw({ channel_id: THREAD, mention_everyone: true }));
      assert.equal(event!.parent, CHANNEL);
      assert.equal(event!.message.mentionsEveryone, true);
    }
    await directory.bind(bot.id, GUILD, ALL_CHANNELS);
    const [plain] = await route(raw({ mention_everyone: false }));
    assert.equal("parent" in plain!, false, "a category is not a thread parent");
    assert.equal("mentionsEveryone" in plain!.message, false);
    const [unknown] = await route(raw({ channel_id: "200000000000000090" }));
    assert.equal("parent" in unknown!, false);
    assert.equal("mentionsEveryone" in unknown!.message, false);
    const [addressed] = await route(raw({ channel_id: THREAD, content: "helper, hello" }));
    assert.equal(addressed!.parent, CHANNEL);
    assert.equal(fake.requests.length, before, "no extra REST for cached or all-channel routing");
  });
}

test("an unknown thread looked up for a channel binding also exposes its parent", async () => {
  const directory = new MemoryBotDirectory();
  const bot = { id: "bound1", name: "bound" };
  await directory.upsertBot(bot);
  await directory.bind(bot.id, GUILD, [CHANNEL]);
  fake.handler = () => ({ body: { id: THREAD, type: 11, parent_id: CHANNEL } });
  const before = fake.requests.length;
  const [event] = await routeMessage(directory, APP, raw({ channel_id: THREAD }), new ThreadMap({ rest }));
  assert.equal(event!.parent, CHANNEL);
  assert.equal(fake.requests.length, before + 1);
});

test("DMs have no thread parent and retain actual everyone pings only when Discord sets them", () => {
  const event = dmEvent(raw({ guild_id: undefined, mention_everyone: true }), "help1");
  assert.equal("parent" in event, false);
  assert.equal(event.message.mentionsEveryone, true);
  assert.equal("mentionsEveryone" in dmEvent(raw(), "help1").message, false);
});
