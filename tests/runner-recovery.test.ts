import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashText } from "../server/engine.ts";
import { runtimeShutdown } from "../runner/shutdown.ts";
import {
  brokerAt,
  version,
  owner,
  bot,
  guild,
  event,
} from "./helpers/runner-recovery.ts";

const empty = async () => ({ actions: [] });
const scope = hashText(JSON.stringify([owner, bot]));
function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "runner-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function crash(t: TestContext, root: string, phase: string) {
  const child = fork(
    new URL("./fixtures/runner-crash.ts", import.meta.url),
    [root, phase],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  });
  let stderr = "";
  child.stderr!.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const checkpoint = await new Promise<{ phase: string; version?: string }>(
    (resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Synthetic crash checkpoint timed out: " + stderr)),
        10000,
      );
      child.once("message", (message) => {
        clearTimeout(timer);
        resolve(message as { phase: string });
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(Error("Synthetic child exited before checkpoint: " + stderr));
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    },
  );
  assert.equal(checkpoint.phase, phase);
  // A valid new-protocol marker must not let a live owner be replaced.
  assert.throws(() => brokerAt(root, empty), /owner unavailable/);
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  return checkpoint;
}
function rows(root: string, sql: string) {
  const db = new DatabaseSync(join(root, scope + ".sqlite"));
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

test("known crashed owner recovers only after process exit; legacy marker stays fenced", async (t) => {
  const root = directory(t);
  await crash(t, root, "owner");
  const recovered = brokerAt(root, empty);
  assert.equal(recovered.status(owner, bot)?.state, "started");
  assert.throws(() => brokerAt(root, empty), /owner unavailable/);
  await recovered.close();
  const lockInode = (await import("node:fs")).statSync(
    join(root, ".runner-owner.sqlite"),
  ).ino;
  const restarted = brokerAt(root, empty);
  await restarted.close();
  assert.equal(
    (await import("node:fs")).statSync(join(root, ".runner-owner.sqlite")).ino,
    lockInode,
  );
  mkdirSync(join(root, ".owner"));
  assert.throws(() => brokerAt(root, empty), /Legacy or unknown/);
  assert(existsSync(join(root, ".owner")));
});

for (const phase of ["admission", "tenant-commit"]) {
  test(`crash after ${phase} never reexecutes an uncertain invocation`, async (t) => {
    const root = directory(t);
    await crash(t, root, phase);
    let executions = 0;
    const recovered = brokerAt(root, async () => {
      executions++;
      return { actions: [] };
    });
    try {
      await assert.rejects(
        recovered.dispatch(owner, bot, guild, event),
        /rejected or sandbox failed/,
      );
      assert.equal(executions, 0);
      assert.equal(rows(root, "SELECT count(*) n FROM invocations")[0].n, 1);
      assert.equal(rows(root, "SELECT count(*) n FROM receipts")[0].n, 0);
      if (phase === "tenant-commit") {
        const db = new DatabaseSync(
          join(root, "tenants", scope, "fixture.sqlite"),
        );
        assert.equal(
          (db.prepare("SELECT count(*) n FROM counter").get() as { n: number })
            .n,
          1,
        );
        db.close();
      }
    } finally {
      await recovered.close();
    }
  });
}

test("receipt commit survives crash; duplicate input drains pending reply once", async (t) => {
  const root = directory(t);
  await crash(t, root, "receipt");
  let executions = 0,
    sends = 0;
  const recovered = brokerAt(root, async () => {
    executions++;
    return { actions: [] };
  });
  try {
    assert.equal(
      (await recovered.dispatch(owner, bot, guild, event)).duplicate,
      true,
    );
    await recovered.drain(owner, bot, async () => {
      sends++;
    });
    await recovered.drain(owner, bot, async () => {
      sends++;
    });
    await assert.rejects(
      recovered.dispatch(owner, bot, guild, { ...event, text: "changed" }),
    );
    assert.equal(executions, 0);
    assert.equal(sends, 1);
    assert.equal(rows(root, "SELECT status FROM outbox")[0].status, "sent");
  } finally {
    await recovered.close();
  }
});

for (const phase of ["send-claim", "send-effect"]) {
  test(`crash at ${phase} retains uncertainty and never automatically resends`, async (t) => {
    const root = directory(t);
    await crash(t, root, phase);
    const recovered = brokerAt(root, empty);
    try {
      assert.equal(
        (await recovered.dispatch(owner, bot, guild, event)).duplicate,
        true,
      );
      let sends = 0;
      await recovered.drain(owner, bot, async () => {
        sends++;
      });
      assert.equal(sends, 0);
      assert.equal(
        rows(root, "SELECT status FROM outbox")[0].status,
        "uncertain",
      );
      assert.equal(
        existsSync(join(root, "external-effects.txt")),
        phase === "send-effect",
      );
      if (phase === "send-effect")
        assert.equal(
          readFileSync(join(root, "external-effects.txt"), "utf8"),
          "sent\n",
        );
    } finally {
      await recovered.close();
    }
  });
}

for (const phase of ["release-check", "release-commit"]) {
  test(`release activation at ${phase} recovers one authoritative committed version`, async (t) => {
    const root = directory(t);
    const checkpoint = await crash(t, root, phase);
    const recovered = brokerAt(root, empty);
    try {
      const record = JSON.parse(
        (
          recovered.db.prepare("SELECT json FROM releases").get() as {
            json: string;
          }
        ).json,
      );
      assert.equal(
        record.version.files["bot.json"].includes("replacement"),
        phase === "release-commit",
      );
      if (checkpoint.version)
        assert.equal(recovered.status(owner, bot)?.version, checkpoint.version);
      assert.equal(
        (
          recovered.db.prepare("SELECT count(*) n FROM releases").get() as {
            n: number;
          }
        ).n,
        1,
      );
    } finally {
      await recovered.close();
    }
  });
}

test("drain rejects new work, completes admitted queue and send, and releases ownership last", async (t) => {
  const root = directory(t);
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let executions = 0;
  const broker = brokerAt(root, async (_a, _e, _d, _n, operation) => {
    if (operation === "migrate") return { actions: [] };
    executions++;
    if (executions === 1) {
      enter();
      await hold;
    }
    return { actions: [{ type: "reply", text: "synthetic" }] };
  });
  await broker.deploy(owner, bot, await version());
  const first = broker.dispatch(owner, bot, guild, event);
  await entered;
  const second = broker.dispatch(owner, bot, guild, { ...event, id: "queued" });
  let sends = 0;
  const send = broker.drain(owner, bot, async () => {
    sends++;
  });
  const closing = broker.close();
  assert.equal(broker.close(), closing);
  await assert.rejects(
    broker.dispatch(owner, bot, guild, { ...event, id: "too-late" }),
    /shutting down/,
  );
  await assert.rejects(broker.archive(owner, bot), /shutting down/);
  assert.throws(() => brokerAt(root, empty), /owner unavailable/);
  finish();
  await Promise.all([first, second, send, closing]);
  assert.equal(executions, 2);
  assert.equal(sends, 2);
  const restarted = brokerAt(root, empty);
  await restarted.close();
});

test("a live relay claim is not changed by an unrelated drain", async (t) => {
  const root = directory(t),
    broker = brokerAt(root, async (_a, _e, _d, _n, operation) => ({
      actions:
        operation === "migrate" ? [] : [{ type: "reply", text: "synthetic" }],
    }));
  try {
    await broker.deploy(owner, bot, await version());
    await broker.dispatch(owner, bot, guild, event);
    const reply = await broker.claimReply(owner, bot, event.id);
    await broker.drain(owner, bot, async () =>
      assert.fail("Claim must not resend"),
    );
    assert.equal(rows(root, "SELECT status FROM outbox")[0].status, "sending");
    broker.beginDrain();
    await broker.settleReply(owner, bot, reply.replyId, "sent");
  } finally {
    await broker.close();
  }
});

test("shutdown fences admission first and keeps broker alive through settlement even after failure", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const close = runtimeShutdown({
    beginDrain: () => {
      calls.push("fence");
    },
    stopControl: async () => {
      calls.push("control");
      await hold;
      calls.push("control-idle");
    },
    disconnect: async () => {
      calls.push("gateway");
      throw Error("synthetic failure");
    },
    closeRelay: async () => {
      calls.push("relay");
    },
    closePlatform: async () => {
      calls.push("platform");
      release();
    },
    closeBroker: async () => {
      calls.push("broker");
    },
  });
  const closing = close();
  assert.equal(close(), closing);
  await assert.rejects(closing, /shutdown failed/);
  assert.deepEqual(calls, [
    "fence",
    "control",
    "gateway",
    "relay",
    "platform",
    "control-idle",
    "broker",
  ]);
});
