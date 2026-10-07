import { test } from "node:test";
import assert from "node:assert/strict";
import {
  draftOnly,
  deploymentLabel,
  confirmedRelease,
  commandState,
  commandOutcome,
} from "../web/conversation.ts";
import { starter, digest, type Bot } from "../server/domain.ts";

test("explicit draft and negative activation instructions withhold Send deployment consent", () => {
  for (const text of [
    "draft only",
    "Make a counter, draft only",
    "don't deploy",
    "do not publish",
    "don’t deploy it",
    "edit only",
    "code only",
    "test only",
    "build only",
    "keep this as a draft",
    "make a counter without deploying",
    "don't put it live",
    "do not go live",
    "make a counter but do not test and deploy",
    "Do not make bot live",
    "Do not push this live",
    "Hold off on deployment",
    "make counter but keep it offline",
    "Don’t take the bot live",
    "Leave this bot offline",
  ])
    assert.equal(draftOnly(text), true, text);
  for (const text of [
    "Make a friendly mention counter",
    "Change the reply then deploy",
    "publish",
    "deploy it now",
  ])
    assert.equal(draftOnly(text), false, text);
});

test("completion needs a started immutable receipt for the current tested source and package", () => {
  const files = starter("Test"),
    hash = digest(files);
  const bot = {
    files,
    versions: [{ id: "release", hash }],
    test: { passed: true, hash },
    deployment: { version: "release", state: "started", mode: "live" },
  } as Bot;
  assert.equal(confirmedRelease(bot), true);
  assert.equal(deploymentLabel(bot), "Live");
  bot.deployment!.mode = "mock";
  assert.equal(deploymentLabel(bot), "Simulated");
  bot.deploymentAttempt = { version: "release", state: "uncertain" };
  assert.equal(confirmedRelease(bot), false);
  assert.equal(deploymentLabel(bot), "Checking deployment");
  delete bot.deploymentAttempt;
  bot.test!.hash = "new draft";
  assert.equal(confirmedRelease(bot), false);
  bot.test!.hash = hash;
  bot.sourceRelease = { packageHash: "changed package" } as any;
  assert.equal(confirmedRelease(bot), false);
  bot.deployment!.state = "pending";
  assert.equal(deploymentLabel(bot), "Draft");
  assert.equal(confirmedRelease(bot), false);
});

test("command-bearing releases require the matching command receipt before full Live", () => {
  const files = starter("Commands");
  files["bot.json"] = JSON.stringify({
    commands: { version: 1, commands: [{ name: "roll" }] },
  });
  const hash = digest(files);
  const bot = {
    files,
    versions: [{ id: "release", hash, files }],
    test: { passed: true, hash },
    deployment: { version: "release", state: "started", mode: "live" },
  } as Bot;
  assert.equal(commandState(bot), "unconfirmed");
  assert.equal(confirmedRelease(bot), false);
  const deployment = bot.deployment as any;
  for (const state of ["pending", "disabled", "blocked", "uncertain"]) {
    deployment.commands = {
      state,
      releaseHash: hash,
      bindings: 1,
      reason: "synthetic",
    };
    assert.equal(confirmedRelease(bot), false);
    assert.notEqual(deploymentLabel(bot), "Live");
    assert(commandOutcome(bot));
  }
  deployment.commands.state = "ready";
  assert.equal(confirmedRelease(bot), true);
  assert.equal(deploymentLabel(bot), "Live");
  deployment.commands.releaseHash = "prior source";
  assert.equal(commandState(bot), "uncertain");
  assert.equal(confirmedRelease(bot), false);
});
