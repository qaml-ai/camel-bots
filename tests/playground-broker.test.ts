import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { globalAgent } from "node:http";
import { Broker } from "../runner/broker.ts";
import { listenControl } from "../runner/control.ts";
import { HostingProvider } from "../server/hosting.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import {
  starter,
  digest,
  type Bot,
  type BotEvent,
  type Proposal,
  type Version,
} from "../server/domain.ts";
const image = "sha256:" + "a".repeat(64);
const event: BotEvent = {
  version: 1,
  kind: "discord.message",
  guildId: "1556799757756661770",
  id: "message",
  channelId: "1556799758314635327",
  author: "Miguel",
  text: "@bot hello",
  mentioned: true,
};
const message = () => ({ ...event, id: randomUUID() });
const count = (proposal: Proposal) =>
  Number(proposal.actions[0]?.text.match(/#(\d+)/)?.[1]);
test("broker manual persistence/reset/restart and isolated release checks leave deployed native SQLite unchanged", async () => {
  const root = mkdtempSync(join(tmpdir(), "playground-broker-")),
    bot = randomUUID(),
    files = starter();
  const allowance = [
    {
      owner: "a",
      bot,
      guildId: event.guildId,
      channelIds: [event.channelId],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
  ];
  const executor = { kind: "test-only" as const, image, execute };
  let broker = new Broker(root, executor, allowance);
  const manual = async () =>
    (await broker.rehearse("a", bot, files, message())) as Proposal;
  try {
    const tests = await testFiles(files);
    const version: Version = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      hash: digest(files),
      files,
      tests,
      artifact: tests.artifact,
      runnerImage: image,
    };
    await broker.deploy("a", bot, version);
    assert.equal(
      count(
        (await broker.dispatch("a", bot, event.guildId, message())) as Proposal,
      ),
      1,
    );
    assert.equal(count(await manual()), 1);
    assert.equal(count(await manual()), 2);
    const report = await broker.rehearse("a", bot, files);
    assert("passed" in report && report.passed);
    assert.equal(count(await manual()), 3);
    await broker.close();
    broker = new Broker(root, executor, allowance);
    assert.equal(count(await manual()), 4);
    assert.throws(
      () => broker.rehearse("intruder", bot, files, message()),
      /scope denied/,
    );
    const id = randomUUID();
    await assert.rejects(
      broker.resetPlayground("a", bot, id, false),
      /Confirm/,
    );
    const reset = await broker.resetPlayground("a", bot, id, true);
    assert.equal(count(await manual()), 1);
    assert.deepEqual(await broker.resetPlayground("a", bot, id, true), reset);
    assert.equal(count(await manual()), 2);
    assert.equal(
      count(
        (await broker.dispatch("a", bot, event.guildId, message())) as Proposal,
      ),
      2,
    );
    assert.equal(broker.status("a", bot)?.version, version.id);
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("private control carries explicit tenant-scoped reset confirmation and retry ID", async () => {
  const root = mkdtempSync("/tmp/cw-pgctl-"),
    id = randomUUID(),
    files = starter();
  const allowances = [
    {
      owner: "a",
      bot: id,
      guildId: event.guildId,
      channelIds: [event.channelId],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
  ];
  let broker = new Broker(
    root,
    { kind: "test-only", image, execute },
    allowances,
  );
  const socket = join(root, "control.sock");
  let server = await listenControl(broker, socket);
  const hosting = new HostingProvider("live", socket);
  const bot = { owner: "a", id, files } as Bot;
  const prior = process.env.ALLOW_LOCAL_RUNNER;
  process.env.ALLOW_LOCAL_RUNNER = "true";
  try {
    assert.equal(count(await hosting.simulate(bot, message())), 1);
    assert.equal(count(await hosting.simulate(bot, message())), 2);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await broker.close();
    // Mirror a fresh web transport after restart; never automatically replay a
    // production operation on a retired keep-alive socket with unknown outcome.
    globalAgent.destroy();
    broker = new Broker(
      root,
      { kind: "test-only", image, execute },
      allowances,
    );
    server = await listenControl(broker, socket);
    assert.equal(count(await hosting.simulate(bot, message())), 3);
    await assert.rejects(
      hosting.resetPlayground(bot, randomUUID(), false),
      /rejected/,
    );
    const key = randomUUID(),
      reset = await hosting.resetPlayground(bot, key, true);
    assert.deepEqual(await hosting.resetPlayground(bot, key, true), reset);
    assert.equal(count(await hosting.simulate(bot, message())), 1);
    await assert.rejects(
      hosting.resetPlayground({ ...bot, owner: "other" }, randomUUID(), true),
      /rejected/,
    );
    await hosting.archive(bot);
    await assert.rejects(hosting.simulate(bot, message()), /rejected/);
    await assert.rejects(
      hosting.resetPlayground(bot, randomUUID(), true),
      /rejected/,
    );
  } finally {
    if (prior === undefined) delete process.env.ALLOW_LOCAL_RUNNER;
    else process.env.ALLOW_LOCAL_RUNNER = prior;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
