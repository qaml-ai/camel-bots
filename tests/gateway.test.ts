import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  Client,
  ClientUser,
  Events,
  GatewayIntentBits,
  Message,
} from "discord.js";
import { connectGateway } from "../runner/gateway.ts";
import { Broker } from "../runner/broker.ts";
import { GvisorExecutor, type Executor } from "../runner/gvisor.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import { digest, starter, type Version } from "../server/domain.ts";

const guild = "1556799757756661770";
const channel = "1556799758314635327";
const user = {
  id: "1556799758314635330",
  username: "SyntheticPlatformBot",
  discriminator: "0",
  bot: true,
};
async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert(Date.now() < deadline, "synthetic gateway fixture did not settle");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
function message(
  client: Client,
  id: string,
  edits: Record<string, unknown> = {},
) {
  // Real discord.js parsing/mention semantics; synthetic payloads only.
  return Reflect.construct(Message, [
    client,
    {
      id,
      channel_id: channel,
      guild_id: guild,
      type: 0,
      content: `<@${user.id}> hello`,
      author: {
        id: "1556799758314635331",
        username: "SyntheticHuman",
        discriminator: "0",
        bot: false,
      },
      mentions: [user],
      mention_roles: [],
      mention_everyone: false,
      attachments: [],
      embeds: [],
      ...edits,
    },
  ]) as Message<true>;
}

test("trusted gateway accepts direct mentions only; actual multi-file workerd/DO broker deduplicates, scopes and drains replies with pings disabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "gateway-native-"));
  const bot = randomUUID();
  const image =
    process.env.RUN_GVISOR_TESTS === "true"
      ? process.env.SANDBOX_IMAGE!
      : "sha256:" + "a".repeat(64);
  const executor: Executor =
    process.env.RUN_GVISOR_TESTS === "true"
      ? new GvisorExecutor(image)
      : { kind: "test-only", image, execute };
  if (executor instanceof GvisorExecutor) executor.preflight();
  const broker = new Broker(root, executor, [
    {
      owner: "local-owner",
      bot,
      guildId: guild,
      channelIds: [channel],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
  ]);
  let stop: (() => Promise<void>) | undefined;
  try {
    const files = starter("Synthetic", "Package mention #{count}");
    files["src/reply.ts"] =
      "export const greeting:string='Package mention #{count}';";
    files["bot.js"] =
      "import {greeting} from './src/reply.ts';\n" +
      files["bot.js"].replace(
        JSON.stringify("Package mention #{count}"),
        "greeting",
      );
    const tests = await testFiles(files);
    assert.equal(tests.passed, true);
    const version: Version = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      hash: digest(files),
      files,
      tests,
      artifact: tests.artifact,
      runnerImage: image,
    };
    await broker.deploy("local-owner", bot, version);
    let client: Client;
    const sent: {
      content: string;
      allowedMentions: { parse: string[] };
      nonce: string;
      enforceNonce: boolean;
    }[] = [];
    const events: unknown[] = [];
    const dispatch = broker.dispatch.bind(broker);
    broker.dispatch = (owner, id, route, event) => {
      events.push(event);
      return dispatch(owner, id, route, event);
    };
    stop = await connectGateway(broker, "LOCAL_FIXTURE_ONLY", (options) => {
      assert.deepEqual(options.intents, [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
      ]);
      client = new Client(options);
      Object.defineProperty(client, "user", {
        value: Reflect.construct(ClientUser, [client, user]),
        writable: true,
      });
      Object.defineProperty(client.channels, "fetch", {
        value: async (id: string) => {
          assert.equal(id, channel);
          return {
            guildId: guild,
            isTextBased: () => true,
            send: async (value: (typeof sent)[number]) => {
              sent.push(value);
            },
          };
        },
      });
      Object.defineProperty(client, "login", {
        value: async () => {
          (client as Client<true>).emit(
            Events.MessageCreate,
            message(client, "1556799758314635400"),
          ); // pre-ready denied
          client.emit(Events.ClientReady, client as Client<true>);
          return "LOCAL_FIXTURE_ONLY";
        },
      });
      return client;
    });
    assert.match(
      String(broker.logs("local-owner", bot).at(-1)!.text),
      /Discord connected/,
    );
    for (const edit of [
      { content: "@everyone hello", mentions: [], mention_everyone: true },
      {
        content: "reply without direct mention",
        mentions: [user],
        referenced_message: {
          id: "1556799758314635350",
          channel_id: channel,
          author: user,
        },
      },
      { author: { ...user, id: "1556799758314635399" } },
      { guild_id: null },
      { channel_id: "1556799758314635398" },
      { guild_id: "1556799758314635397" },
      { content: "ordinary message", mentions: [] },
    ])
      (client! as Client<true>).emit(
        Events.MessageCreate,
        message(client!, "1556799758314635401", edit),
      );
    assert.equal(events.length, 0);
    const direct = message(client!, "1556799758314635402");
    (client! as Client<true>).emit(Events.MessageCreate, direct);
    (client! as Client<true>).emit(Events.MessageCreate, direct);
    await until(() => sent.length === 1);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], {
      version: 1,
      kind: "discord.message",
      guildId: guild,
      id: direct.id,
      channelId: channel,
      author: "SyntheticHuman",
      text: direct.content,
      mentioned: true,
    });
    assert.equal(sent[0].content, "Package mention #1");
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
    assert.equal(sent[0].enforceNonce, true);
    assert.equal(sent[0].nonce, direct.id + "-0");
    Reflect.apply(client!.emit, client!, [
      Events.ShardDisconnect,
      { code: 1000 },
      0,
    ]);
    (client! as Client<true>).emit(
      Events.MessageCreate,
      message(client!, "1556799758314635403"),
    );
    assert.equal(events.length, 2);
    Reflect.apply(client!.emit, client!, [Events.ShardResume, 0, 1]);
    (client! as Client<true>).emit(
      Events.MessageCreate,
      message(client!, "1556799758314635404"),
    );
    await until(() => sent.length === 2);
    assert.equal(sent[1].content, "Package mention #2");
    await stop();
    stop = undefined;
    assert.match(
      String(broker.logs("local-owner", bot).at(-1)!.text),
      /Discord disconnected/,
    );
    (client! as Client<true>).emit(
      Events.MessageCreate,
      message(client!, "1556799758314635405"),
    );
    assert.equal(events.length, 3);
  } finally {
    await stop?.();
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
