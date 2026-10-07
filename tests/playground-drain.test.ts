import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Broker } from "../runner/broker.ts";
import { PlaygroundState } from "../runner/playground-state.ts";
import { starter } from "../server/domain.ts";
import { hashText } from "../server/engine.ts";
import {
  brokerAt,
  owner,
  bot,
  guild,
  channel,
  event,
  image,
} from "./helpers/runner-recovery.ts";

test("archive cancels the live and playground namespaces, denies queued reset, and retains test data", async () => {
  const root = mkdtempSync(join(tmpdir(), "playground-drain-"));
  let enter!: () => void, cancel!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const blocked = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(Error("synthetic cancellation"));
  });
  const namespaces: string[] = [];
  let playgroundNamespace = "";
  const broker = new Broker(
    root,
    {
      kind: "test-only",
      image,
      execute: async (_a, _e, _d, namespace) => {
        playgroundNamespace = namespace;
        enter();
        return blocked;
      },
      cancel: (namespace) => {
        namespaces.push(namespace);
        if (namespace === playgroundNamespace) cancel();
      },
    },
    [{ owner, bot, guildId: guild, channelIds: [channel], expiresAt: null }],
    { serviceMode: "ongoing" },
  );
  try {
    const active = broker.rehearse(owner, bot, starter(), event);
    await entered;
    const reset = broker.resetPlayground(owner, bot, randomUUID(), true);
    const outcomes = Promise.allSettled([active, reset]);
    const archived = broker.archive(owner, bot);
    // Closing concurrently must still wait for the admitted archive operation.
    const closing = broker.close();
    await archived;
    assert((await outcomes).every((outcome) => outcome.status === "rejected"));
    const liveNamespace = hashText(JSON.stringify([owner, bot]));
    assert.notEqual(playgroundNamespace, liveNamespace);
    assert.deepEqual(namespaces, [liveNamespace, playgroundNamespace]);
    assert(
      existsSync(
        join(
          root,
          "rehearsals",
          "playground",
          playgroundNamespace,
          "generation-0",
        ),
      ),
    );
    await closing;
    const restarted = brokerAt(root, async () => ({ actions: [] }));
    try {
      await assert.rejects(
        restarted.resetPlayground(owner, bot, randomUUID(), true),
        /deleted/,
      );
      await assert.rejects(
        restarted.rehearse(owner, bot, starter(), event),
        /deleted/,
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("hosted broker simulation and reset reject ordinary storage before trusted execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "playground-bounded-"));
  let executions = 0;
  const broker = new Broker(
    root,
    {
      kind: "gvisor",
      image,
      execute: async () => {
        executions++;
        return { actions: [] };
      },
    },
    [{ owner, bot, guildId: guild, channelIds: [channel], expiresAt: null }],
    { serviceMode: "ongoing" },
  );
  try {
    await assert.rejects(
      broker.rehearse(owner, bot, starter(), event),
      /bounded|Bounded/,
    );
    await assert.rejects(
      broker.resetPlayground(owner, bot, randomUUID(), true),
      /bounded|Bounded/,
    );
    assert.equal(executions, 0);
    const namespace = new PlaygroundState(root, async () => ({
      actions: [],
    })).namespace(owner, bot);
    assert.equal(
      existsSync(
        join(root, "rehearsals", "playground", namespace, "metadata.sqlite"),
      ),
      false,
    );
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("expired matching allowances deny reset under private and still-valid public rehearsal policy", async () => {
  for (const publicRehearsalUntil of [undefined, null]) {
    const root = mkdtempSync(join(tmpdir(), "playground-expired-"));
    const expiredOwner = "discord-" + "a".repeat(64);
    const broker = new Broker(
      root,
      {
        kind: "test-only",
        image,
        execute: async () => assert.fail("Expired scope must not execute"),
      },
      [
        {
          owner: expiredOwner,
          bot,
          guildId: guild,
          channelIds: [channel],
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
      ],
      { serviceMode: "ongoing", publicRehearsalUntil },
    );
    try {
      await assert.rejects(
        broker.resetPlayground(expiredOwner, bot, randomUUID(), true),
        /allowance expired/,
      );
      await assert.rejects(
        broker.rehearse(expiredOwner, bot, starter(), event),
        /allowance expired/,
      );
      assert.equal(existsSync(join(root, "rehearsals", "playground")), false);
    } finally {
      await broker.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});
