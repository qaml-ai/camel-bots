import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, ClientUser, Collection } from "discord.js";
import { starter, digest, type Version, type Bot } from "../server/domain.ts";
import { testFiles } from "../server/sandbox.ts";
import { HostingProvider } from "../server/hosting.ts";
import { registerGuildCommands } from "../runner/discord-gateway.ts";
import {
  fixture,
  manifest,
  commandId,
  guild,
  channel,
} from "./helpers/managed-discord.ts";
import {
  trustedPlatformFixture,
  gate,
  until,
} from "./helpers/trusted-discord-runtime.ts";

function commandSdk(f: ReturnType<typeof fixture>) {
  const client = new Client({ intents: [] });
  Object.defineProperty(client, "user", {
    value: Reflect.construct(ClientUser, [
      client,
      {
        id: f.identity().botUserId,
        username: "Synthetic",
        discriminator: "0",
        bot: true,
      },
    ]),
  });
  const commands = new Collection<string, any>();
  const effects: string[] = [];
  let hook: ((kind: string, name: string) => Promise<void>) | undefined;
  let sequence = BigInt(commandId);
  Object.defineProperty(client, "application", {
    value: {
      id: f.identity().applicationId,
      commands: {
        fetch: async ({ guildId }: any) => {
          assert.equal(guildId, guild);
          await hook?.("fetch", "");
          return commands;
        },
        create: async (data: any, guildId: string) => {
          assert.equal(guildId, guild);
          effects.push(`create:${data.name}`);
          await hook?.("create", data.name);
          const value = { ...data, id: String(sequence++) };
          commands.set(value.id, value);
          return value;
        },
        edit: async (id: string, data: any, guildId: string) => {
          assert.equal(guildId, guild);
          assert(commands.has(id));
          effects.push(`edit:${data.name}`);
          await hook?.("edit", data.name);
          const value = { ...data, id };
          commands.set(id, value);
          return value;
        },
        delete: async (id: string, guildId: string) => {
          assert.equal(guildId, guild);
          effects.push(`delete:${id}`);
          await hook?.("delete", id);
          commands.delete(id);
        },
        set: () => {
          throw Error("Bulk/global effects forbidden");
        },
      },
    },
  });
  return {
    client,
    commands,
    effects,
    hook(value?: typeof hook) {
      hook = value;
    },
  };
}
async function register(
  f: ReturnType<typeof fixture>,
  sdk: ReturnType<typeof commandSdk>,
  bindingId: string,
  commands: typeof manifest,
  hash = "a".repeat(64),
) {
  f.authority.releaseManifest = () => commands;
  f.setRelease(hash);
  const plan = f.routing.planCommands(f.scope, bindingId, commands, hash);
  return registerGuildCommands(
    sdk.client,
    f.routing,
    f.scope,
    bindingId,
    plan.digest,
    f.identity(),
  );
}

test("shared alias renewal creates new owned root then deletes only the prior owned ID", async () => {
  const f = fixture(),
    sdk = commandSdk(f);
  try {
    const first = await f.bind(f.scope, { alias: "dice" });
    await register(f, sdk, first.bindingId, manifest);
    const id = f.routing.commandRecord(first.bindingId)!.commandId!;
    sdk.commands.set("1556799758314635999", {
      id: "1556799758314635999",
      name: "foreign",
      type: 1,
    });
    f.routing.revokeBinding(f.scope, first.bindingId);
    const next = await f.bind(f.scope, { alias: "dicebot" });
    await register(f, sdk, next.bindingId, manifest, "b".repeat(64));
    assert.deepEqual(sdk.effects, [
      "create:dice",
      "create:dicebot",
      `delete:${id}`,
    ]);
    assert(sdk.commands.has("1556799758314635999"));
    assert.equal(
      f.routing.commandRecord(next.bindingId)!.ownedRoots?.dice,
      undefined,
    );
    f.restart();
    assert.equal(f.routing.commandRecord(next.bindingId)!.phase, "ready");
  } finally {
    await sdk.client.destroy();
    f.close();
  }
});

test("BYOB top-level reconciliation removes stale owned IDs after all desired writes, including empty manifests", async () => {
  const f = fixture();
  f.authority.identity = () => ({ ...f.identity(), kind: "byob" });
  const sdk = commandSdk(f);
  try {
    const b = await f.bind();
    const expanded = {
      ...manifest,
      commands: [
        manifest.commands[0],
        { ...manifest.commands[0], name: "stats" },
      ],
    };
    await register(f, sdk, b.bindingId, expanded);
    const stats = f.routing.commandRecord(b.bindingId)!.commandIds!.stats;
    await register(f, sdk, b.bindingId, manifest, "b".repeat(64));
    assert.deepEqual(sdk.effects.slice(2), ["edit:count", `delete:${stats}`]);
    assert.equal(
      f.routing.commandRecord(b.bindingId)!.commandIds!.stats,
      undefined,
    );
    await register(
      f,
      sdk,
      b.bindingId,
      { version: 1, commands: [] },
      "c".repeat(64),
    );
    assert.equal(sdk.commands.size, 0);
    assert.deepEqual(f.routing.commandRecord(b.bindingId)!.commandIds, {});
  } finally {
    await sdk.client.destroy();
    f.close();
  }
});

test("partial creates retain receipts across release/generation changes and cannot be replanned or replayed", async () => {
  const f = fixture();
  f.authority.identity = () => ({ ...f.identity(), kind: "byob" });
  const sdk = commandSdk(f);
  try {
    const b = await f.bind();
    sdk.hook(async (kind) => {
      if (kind === "create") f.rotate();
    });
    await assert.rejects(register(f, sdk, b.bindingId, manifest), /uncertain/);
    assert.equal(
      f.routing.commandRecord(b.bindingId)!.commandIds!.count,
      commandId,
    );
    f.restart();
    const renewed = await f.bind();
    f.setRelease("b".repeat(64));
    assert.throws(
      () =>
        f.routing.planCommands(
          f.scope,
          renewed.bindingId,
          manifest,
          "b".repeat(64),
        ),
      /reconciliation required/,
    );
    assert.equal(sdk.effects.length, 1);
  } finally {
    await sdk.client.destroy();
    f.close();
  }
});

test("failed desired update performs no cleanup; lost delete response retains uncertain ownership and rejects retry", async () => {
  const f = fixture();
  f.authority.identity = () => ({ ...f.identity(), kind: "byob" });
  const sdk = commandSdk(f);
  try {
    const b = await f.bind();
    await register(f, sdk, b.bindingId, manifest);
    sdk.hook(async (kind) => {
      if (kind === "delete") throw Error("lost response");
    });
    await assert.rejects(
      register(
        f,
        sdk,
        b.bindingId,
        { version: 1, commands: [] },
        "b".repeat(64),
      ),
      /uncertain/,
    );
    assert.equal(
      f.routing.commandRecord(b.bindingId)!.commandIds!.count,
      commandId,
    );
    const effects = sdk.effects.length;
    assert.throws(
      () =>
        f.routing.planCommands(
          f.scope,
          b.bindingId,
          { version: 1, commands: [] },
          "b".repeat(64),
        ),
      /reconciliation required/,
    );
    assert.equal(sdk.effects.length, effects);
  } finally {
    await sdk.client.destroy();
    f.close();
  }
});

test("foreign names, renamed owned IDs and lost fresh permissions are never edited or deleted", async () => {
  const f = fixture(),
    sdk = commandSdk(f);
  try {
    const b = await f.bind(f.scope, { alias: "dice" });
    sdk.commands.set(commandId, { id: commandId, name: "dice", type: 1 });
    await assert.rejects(register(f, sdk, b.bindingId, manifest), /uncertain/);
    assert.equal(sdk.effects.length, 0);
    assert.throws(
      () =>
        f.routing.recordRootCommandId(
          f.other,
          b.bindingId,
          f.routing.commandRecord(b.bindingId)!.digest,
          commandId,
        ),
      /receipt denied/,
    );
  } finally {
    await sdk.client.destroy();
    f.close();
  }
  const second = fixture(),
    secondSdk = commandSdk(second);
  try {
    const b = await second.bind();
    secondSdk.hook(async (kind) => {
      if (kind === "fetch") second.setPermissions("0");
    });
    await assert.rejects(
      register(second, secondSdk, b.bindingId, manifest),
      /uncertain/,
    );
    assert.equal(secondSdk.effects.length, 0);
  } finally {
    await secondSdk.client.destroy();
    second.close();
  }
});

async function version(image: string): Promise<Version> {
  const files = starter();
  files["bot.json"] = JSON.stringify({
    schemaVersion: 1,
    name: "Publish fixture",
    description: "Synthetic local reconciliation",
    commands: manifest,
  });
  const report = await testFiles(files);
  assert(report.passed);
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    files,
    hash: digest(files),
    artifact: report.artifact,
    tests: report,
    runnerImage: image,
  };
}
async function binding(f: Awaited<ReturnType<typeof trustedPlatformFixture>>) {
  const identity = (await f.platform.call({
    method: "identity.connect",
    scope: f.scope,
    payload: {
      applicationId: "1556799758314635330",
      token: "synthetic-publish-fixture",
      consent: true,
    },
  })) as any;
  await f.platform.call({
    method: "selection.set",
    scope: f.scope,
    payload: { identityId: identity.identityId },
  });
  const selected = f.platform.selectionGet(f.scope).identity!;
  await f.platform.call({
    method: "guild.authorize",
    scope: f.scope,
    payload: {
      identity: selected,
      guildId: guild,
      channelIds: [channel],
      expiresAt: Date.now() + 240000,
    },
  });
  const proof = await f.platform.call({
    method: "binding.proof",
    scope: f.scope,
    payload: { guildId: guild, channelIds: [channel], defaultMessages: true },
  });
  return (await f.platform.call({
    method: "binding.bind",
    scope: f.scope,
    payload: proof,
  })) as { bindingId: string };
}

test("ordinary authenticated control publish exposes disabled state truthfully for active command manifest", async () => {
  const f = await trustedPlatformFixture(),
    old = process.env.ALLOW_LOCAL_RUNNER;
  process.env.ALLOW_LOCAL_RUNNER = "true";
  try {
    const v = await version(f.image),
      hosting = new HostingProvider("live", `${f.root}/runner.sock`);
    const bot = { id: f.scope.projectId, owner: f.scope.ownerId } as Bot;
    const deployed = await hosting.deploy(bot, v);
    assert.equal(deployed.state, "started");
    assert.equal(deployed.commands!.state, "disabled");
    assert.equal(deployed.commands!.releaseHash, v.hash);
    assert.equal(f.sdk.clients.length, 0);
    assert.equal((await hosting.status(bot))!.commands!.state, "disabled");
    assert.throws(() =>
      f.platform.publishCommands({ ...f.scope, ownerId: "intruder" }, v.hash),
    );
  } finally {
    if (old === undefined) delete process.env.ALLOW_LOCAL_RUNNER;
    else process.env.ALLOW_LOCAL_RUNNER = old;
    await f.close();
  }
});

test("approved publish reconciles commands once, polls readiness, and refuses new work during broker drain", async () => {
  const f = await trustedPlatformFixture({
    configure: (base) => ({ ...base, commandsAllowed: true }),
  });
  try {
    const v = await version(f.image);
    await f.broker.deploy(f.scope.ownerId, f.scope.projectId, v);
    assert.equal(f.platform.publishCommands(f.scope, v.hash).state, "blocked");
    await binding(f);
    assert.equal(f.platform.publishCommands(f.scope, v.hash).state, "pending");
    await until(() => f.platform.commandStatus(f.scope)?.state !== "pending");
    assert.equal(f.platform.commandStatus(f.scope)?.state, "ready");
    assert.equal(f.sdk.clients[0].commandMutations, 1);
    f.platform.publishCommands(f.scope, v.hash);
    await until(() => f.platform.commandStatus(f.scope)?.state !== "pending");
    assert.equal(f.sdk.clients[0].commandMutations, 1);
    f.broker.beginDrain();
    assert.throws(
      () => f.platform.publishCommands(f.scope, v.hash),
      /shutting down/,
    );
  } finally {
    await f.close();
  }
});

test("shutdown waits a admitted SDK effect and persists its receipt before client/store close", async () => {
  const f = await trustedPlatformFixture({
      configure: (base) => ({ ...base, commandsAllowed: true }),
    }),
    wait = gate();
  try {
    const v = await version(f.image);
    await f.broker.deploy(f.scope.ownerId, f.scope.projectId, v);
    const b = await binding(f),
      commands = f.sdk.clients[0].client.application!.commands as any;
    commands.create = async () => {
      wait.enter();
      await wait.hold;
      return { id: commandId };
    };
    f.platform.publishCommands(f.scope, v.hash);
    await wait.entered;
    f.broker.beginDrain();
    let stopped = false;
    const closing = f.platform.close().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert(!stopped);
    assert.equal(f.sdk.clients[0].destroyed, 0);
    wait.release();
    await closing;
    const record = JSON.parse(
      (
        f.broker.db
          .prepare("SELECT json FROM discord_commands WHERE binding=?")
          .get(b.bindingId) as any
      ).json,
    );
    assert.equal(record.commandIds.count, commandId);
    assert.equal(
      record.phase,
      "ready",
      "the one admitted effect completed before close",
    );
    assert.equal(f.sdk.clients[0].destroyed, 1);
  } finally {
    wait.release();
    await f.close();
  }
});
