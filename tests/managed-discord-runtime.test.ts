import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { starter, digest, type Version } from "../server/domain.ts";
import { compileFiles, hashText } from "../server/engine.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import { Broker } from "../runner/broker.ts";
import { DiscordRouting } from "../runner/discord-routing.ts";
import { DiscordActions } from "../runner/discord-actions.ts";
import { CommandEvent } from "../server/discord-capabilities.ts";
import { GvisorExecutor, type Executor } from "../runner/gvisor.ts";
import {
  fixture,
  manifest,
  guild,
  channel,
  guild2,
  channel2,
  user,
  commandId,
} from "./helpers/managed-discord.ts";

function files() {
  const f = starter();
  f["bot.json"] = JSON.stringify({
    schemaVersion: 1,
    name: "Counts",
    description: "Counts stable users",
    commands: manifest,
  });
  f["migrations.json"] = JSON.stringify([
    {
      version: 1,
      statements: [
        "CREATE TABLE visits(user TEXT PRIMARY KEY,count INTEGER NOT NULL)",
      ],
    },
  ]);
  f["bot.js"] =
    "export function handle(event,storage) {if(event.version===1)return {actions:event.mentioned?[{type:'reply',text:'Legacy reply'}]:[]};storage.sql.exec('INSERT OR IGNORE INTO visits(user,count) VALUES(?,0)',event.authorId);storage.sql.exec('UPDATE visits SET count=count+1 WHERE user=?',event.authorId);const count=storage.sql.exec('SELECT count FROM visits WHERE user=?',event.authorId).one().count;return {actions:[{type:'reply',response:{embeds:[{title:'Visits',description:String(count)}]}},{type:'followup',response:{text:String(event.arguments.amount)}}]};}";
  return f;
}
test("v2 native Worker persists per stable user ID across isolated invocations and rejects getters, response forgery and over-limit embeds", async () => {
  const f = fixture();
  try {
    const b = await f.command(),
      e = f.commandEvent(b),
      artifact = await compileFiles(files()),
      directory = join(f.root, "native"),
      namespace = hashText("managed-native");
    // The trusted Linux executor validates this supplied volume before entry.
    mkdirSync(directory, { recursive: true });
    const first = await execute(artifact, e, directory, namespace);
    assert.equal(first.actions[0].response.embeds![0].description, "1");
    const second = await execute(
      artifact,
      { ...e, id: "1556799758314635502", author: "Changed display name" },
      directory,
      namespace,
    );
    assert.equal(second.actions[0].response.embeds![0].description, "2");
    const other = await execute(
      artifact,
      { ...e, id: "1556799758314635503", authorId: "1556799758314635332" },
      directory,
      namespace,
    );
    assert.equal(other.actions[0].response.embeds![0].description, "1");
    assert.equal(second.actions[1].response.text, "2");
    for (const code of [
      "return {actions:[{type:'reply',response:{get text(){return 'hook';}}}]}",
      "return {actions:[{type:'reply',response:{text:'hi',channelId:'other'}}]}",
      "return {actions:[{type:'reply',response:{embeds:[{title:'x',url:'https://evil.invalid'}]}}]}",
      "return {actions:[{type:'reply',response:{embeds:[{description:'x'.repeat(2001)}]}}]}",
      "return {actions:[{type:'reply',response:{text:'hi',toJSON(){return {text:'hook'}}}}]}",
      "return {actions:[{type:'reply',response:{embeds:[{title:'x',fields:Array(6).fill({name:'x',value:'y'})}]}}]}",
      "return Promise.resolve({actions:[]})",
      "RegExp.prototype.exec=()=>null;return {actions:[{type:'reply',response:{text:'art_'+'a'.repeat(30)}}]}",
    ])
      await assert.rejects(
        execute(
          { ...files(), "bot.js": "export function handle(){" + code + "}" },
          e,
        ),
      );
  } finally {
    f.close();
  }
});
test("Broker admits independently authorized additional guilds, persists v2 receipts, and never queues interaction effects in legacy outbox", async () => {
  const f = fixture(),
    image =
      process.env.RUN_GVISOR_TESTS === "true"
        ? process.env.SANDBOX_IMAGE!
        : "sha256:" + "a".repeat(64);
  const executor: Executor =
    process.env.RUN_GVISOR_TESTS === "true"
      ? new GvisorExecutor(image)
      : { kind: "test-only", image, execute };
  if (executor instanceof GvisorExecutor) executor.preflight();
  let broker = new Broker(join(f.root, "broker"), executor, [
    {
      owner: f.scope.ownerId,
      bot: f.scope.projectId,
      guildId: guild,
      channelIds: [channel],
      expiresAt: new Date(f.now() + 3600000).toISOString(),
    },
  ]);
  try {
    const source = files(),
      tests = await testFiles(source);
    assert(tests.passed);
    const version: Version = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      hash: digest(source),
      files: source,
      tests,
      artifact: tests.artifact,
      runnerImage: image,
    };
    await broker.deploy(f.scope.ownerId, f.scope.projectId, version);
    const setup = () => {
      const routing = new DiscordRouting(
        broker.db,
        {
          ...f.authority,
          projectActive: (s) => broker.capabilityProjectActive(s),
          releaseHash: (s) => broker.capabilityRelease(s)?.hash ?? null,
          releaseManifest: (s) => broker.capabilityRelease(s)?.manifest,
        },
        f.now,
      );
      broker.setDiscordRouting(routing);
      return { routing, actions: new DiscordActions(routing) };
    };
    let { routing, actions } = setup();
    const b = routing.bind(
      f.scope,
      await routing.issueBindingProof(f.scope, {
        identityId: f.identityId,
        guildId: guild2,
        channelIds: [channel2],
        defaultMessages: true,
      }),
    );
    const plan = routing.planCommands(
      f.scope,
      b.bindingId,
      manifest,
      version.hash,
    );
    await routing.registerCommands(
      f.scope,
      b.bindingId,
      plan.digest,
      async () => ({ commandId }),
    );
    const event = CommandEvent.parse({
        version: 2,
        kind: "discord.command",
        id: "1556799758314635601",
        identityId: f.identityId,
        applicationId: f.identity().applicationId,
        credentialGeneration: 1,
        bindingId: b.bindingId,
        releaseHash: version.hash,
        guildId: guild2,
        channelId: channel2,
        authorId: user,
        author: "Display",
        command: "count",
        arguments: { amount: 2 },
      }),
      responses: unknown[] = [];
    const transport = {
      defer: async () => {},
      reply: async (response: unknown) => {
        responses.push(response);
      },
      followup: async () => {},
    };
    await actions.dispatch(
      f.scope,
      event,
      (e) => broker.dispatchCapability(f.scope, e),
      transport,
      { receivedAt: f.now() },
    );
    assert.equal((responses[0] as any).embeds[0].description, "1");
    await broker.close();
    broker = new Broker(join(f.root, "broker"), executor, [
      {
        owner: f.scope.ownerId,
        bot: f.scope.projectId,
        guildId: guild,
        channelIds: [channel],
        expiresAt: new Date(f.now() + 3600000).toISOString(),
      },
    ]);
    ({ routing, actions } = setup());
    await actions.dispatch(
      f.scope,
      { ...event, id: "1556799758314635602", author: "Renamed" },
      (e) => broker.dispatchCapability(f.scope, e),
      transport,
      { receivedAt: f.now() },
    );
    assert.equal((responses[1] as any).embeds[0].description, "2");
    const key = hashText(JSON.stringify([f.scope.ownerId, f.scope.projectId]));
    const { DatabaseSync } = await import("node:sqlite"),
      state = new DatabaseSync(join(f.root, "broker", key + ".sqlite"));
    assert.equal(state.prepare("SELECT count(*) n FROM receipts").get()!.n, 2);
    assert.equal(state.prepare("SELECT count(*) n FROM outbox").get()!.n, 0);
    state.close();
    await broker.archive(f.scope.ownerId, f.scope.projectId);
    await assert.rejects(
      actions.dispatch(
        f.scope,
        { ...event, id: "1556799758314635603" },
        (e) => broker.dispatchCapability(f.scope, e),
        transport,
        { receivedAt: f.now() },
      ),
      /deleted or unauthorized/,
    );
  } finally {
    await broker.close();
    f.close();
  }
});
