import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PlaygroundState } from "../runner/playground-state.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import { starter, type BotEvent, type Proposal } from "../server/domain.ts";

const event: BotEvent = {
  version: 1,
  kind: "discord.message",
  guildId: "1556799757756661770",
  id: "message",
  channelId: "general",
  author: "Miguel",
  text: "@bot hello",
  mentioned: true,
};
const message = () => ({ ...event, id: randomUUID() });
const text = (p: Proposal) => p.actions[0]?.text;
const count = (p: Proposal) => Number(text(p)?.match(/#(\d+)/)?.[1]);
function fixture(run = execute) {
  const root = mkdtempSync(join(tmpdir(), "playground-")),
    bot = randomUUID();
  const state = new PlaygroundState(join(root, "playground"), run);
  return {
    root,
    bot,
    state,
    async close() {
      await state.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("manual counter persists across messages, source releases and playground restart; checks use disposable data", async () => {
  const f = fixture();
  try {
    assert.equal(
      count(await f.state.simulate("a", f.bot, starter(), message())),
      1,
    );
    assert.equal(
      count(await f.state.simulate("a", f.bot, starter(), message())),
      2,
    );
    const report = await testFiles(starter());
    assert(report.passed);
    assert.equal(
      count(await f.state.simulate("a", f.bot, starter("Changed"), message())),
      3,
    );
    await f.state.close();
    const restarted = new PlaygroundState(join(f.root, "playground"), execute);
    try {
      assert.equal(
        count(await restarted.simulate("a", f.bot, starter(), message())),
        4,
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await f.close();
  }
});
test("trivia start/answer spans separate invocations and process restarts", async () => {
  const f = fixture(),
    files = {
      ...starter(),
      "bot.js": `export function handle(event,storage){if(!event.mentioned)return {actions:[]};storage.sql.exec('CREATE TABLE IF NOT EXISTS trivia(id INTEGER PRIMARY KEY,answer TEXT)');if(event.text.includes('start')){storage.sql.exec("INSERT OR REPLACE INTO trivia VALUES(1,'Paris')");return {actions:[{type:'reply',text:'Capital of France?'}]};}const rows=storage.sql.exec('SELECT answer FROM trivia WHERE id=1').toArray();const answer=rows[0]?.answer;return {actions:[{type:'reply',text:answer&&event.text.includes(answer)?'Correct!':'Start a question first'}]};}`,
    };
  try {
    assert.equal(
      text(
        await f.state.simulate("a", f.bot, files, {
          ...message(),
          text: "@bot start",
        }),
      ),
      "Capital of France?",
    );
    await f.state.close();
    const restarted = new PlaygroundState(join(f.root, "playground"), execute);
    try {
      assert.equal(
        text(
          await restarted.simulate("a", f.bot, files, {
            ...message(),
            text: "@bot Paris",
          }),
        ),
        "Correct!",
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await f.close();
  }
});
test("owner/project isolation and reset cannot mutate live state", async () => {
  const f = fixture(),
    files = starter();
  const live = join(f.root, "live");
  try {
    assert.equal(count(await execute(files, message(), live)), 1);
    writeFileSync(join(live, "sentinel"), "live data");
    assert.equal(
      count(await f.state.simulate("a", f.bot, files, message())),
      1,
    );
    assert.equal(
      count(await f.state.simulate("b", f.bot, files, message())),
      1,
    );
    assert.equal(
      count(await f.state.simulate("a", randomUUID(), files, message())),
      1,
    );
    await f.state.reset("a", f.bot, randomUUID(), true);
    assert.equal(
      count(await f.state.simulate("a", f.bot, files, message())),
      1,
    );
    assert.equal(
      count(await f.state.simulate("b", f.bot, files, message())),
      2,
    );
    assert.equal(readFileSync(join(live, "sentinel"), "utf8"), "live data");
    assert.equal(count(await execute(files, message(), live)), 2);
    assert.equal(readdirSync(join(f.root, "playground")).length, 3);
  } finally {
    await f.close();
  }
});
test("confirmed reset is idempotent and recovery is bounded and refuses to overwrite new messages", async () => {
  const f = fixture(),
    id = randomUUID();
  try {
    await assert.rejects(f.state.reset("a", f.bot, id, false), /Confirm/);
    await f.state.simulate("a", f.bot, starter(), message());
    const reset = await f.state.reset("a", f.bot, id, true);
    assert.deepEqual(await f.state.reset("a", f.bot, id, true), reset);
    await f.state.close();
    const recovered = new PlaygroundState(join(f.root, "playground"), execute);
    try {
      await assert.rejects(recovered.restore("b", f.bot, id, true), /Recovery/);
      await recovered.restore("a", f.bot, id, true);
      assert.equal(
        count(await recovered.simulate("a", f.bot, starter(), message())),
        2,
      );
      await assert.rejects(recovered.reset("a", f.bot, id, true), /recovered/);
      const second = await recovered.reset("a", f.bot, randomUUID(), true);
      await recovered.simulate("a", f.bot, starter(), message());
      await assert.rejects(
        recovered.restore("a", f.bot, second.recoveryId, true),
        /no messages/,
      );
      await recovered.reset("a", f.bot, randomUUID(), true);
      await assert.rejects(
        recovered.reset("a", f.bot, randomUUID(), true),
        /retention/,
      );
    } finally {
      await recovered.close();
    }
  } finally {
    await f.close();
  }
});
test("messages/reset queue in order and another instance cannot overlap an active invocation", async () => {
  let entered!: () => void, release!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    started = new Promise<void>((r) => (entered = r));
  let calls = 0;
  const f = fixture(async (...args) => {
    if (++calls === 1) {
      entered();
      await gate;
    }
    return execute(...args);
  });
  const other = new PlaygroundState(join(f.root, "playground"), execute);
  try {
    const first = f.state.simulate("a", f.bot, starter(), message());
    await started;
    const reset = f.state.reset("a", f.bot, randomUUID(), true);
    const after = f.state.simulate("a", f.bot, starter(), message());
    await assert.rejects(
      other.reset("a", f.bot, randomUUID(), true),
      /locked|busy/,
    );
    release();
    assert.equal(count(await first), 1);
    await reset;
    assert.equal(count(await after), 1);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        f.state.simulate("a", f.bot, starter(), message()),
      ),
    );
    assert.deepEqual(results.map(count), [2, 3, 4, 5]);
  } finally {
    release();
    await other.close();
    await f.close();
  }
});
test("failed invocation blocks recovery, malformed scopes and symlinked storage are rejected", async () => {
  const f = fixture(async () => {
    throw Error("runtime failure");
  });
  try {
    assert.throws(() =>
      f.state.simulate("../escape", f.bot, starter(), message()),
    );
    const reset = await f.state.reset("a", f.bot, randomUUID(), true);
    await assert.rejects(
      f.state.simulate("a", f.bot, starter(), message()),
      /runtime failure/,
    );
    await assert.rejects(
      f.state.restore("a", f.bot, reset.recoveryId, true),
      /no messages/,
    );
    const link = join(f.root, "link");
    symlinkSync(join(f.root, "playground"), link);
    const linked = new PlaygroundState(link, execute);
    await assert.rejects(
      linked.reset("a", f.bot, randomUUID(), true),
      /real private/,
    );
    await linked.close();
  } finally {
    await f.close();
  }
});

test("process crash releases cross-process admission but retains the attempted-use recovery fence", async () => {
  const { spawn } = await import("node:child_process"),
    { once } = await import("node:events");
  const f = fixture();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const reset = await f.state.reset("a", f.bot, randomUUID(), true);
    child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "tests/helpers/playground-crash.ts",
        join(f.root, "playground"),
        f.bot,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(Error("Crash fixture admission timeout")),
        5000,
      );
      child!.stdout!.once("data", (data) => {
        clearTimeout(timeout);
        assert.match(String(data), /ADMITTED/);
        resolve();
      });
      child!.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child!.once("exit", () => {
        clearTimeout(timeout);
        reject(Error("Crash fixture exited before admission"));
      });
    });
    const exit = once(child, "exit");
    child.kill("SIGKILL");
    await exit;
    await assert.rejects(
      f.state.restore("a", f.bot, reset.recoveryId, true),
      /no messages/,
    );
    assert.equal(
      count(await f.state.simulate("a", f.bot, starter(), message())),
      1,
    );
  } finally {
    child?.kill("SIGKILL");
    await f.close();
  }
});

test("hosted playground fails closed on an ordinary unbounded filesystem before reset or runtime entry", async () => {
  const root = mkdtempSync(join(tmpdir(), "playground-bound-"));
  let entered = false;
  const state = new PlaygroundState(
    join(root, "playground"),
    async () => {
      entered = true;
      return { actions: [] };
    },
    true,
  );
  try {
    await assert.rejects(
      state.reset("a", randomUUID(), randomUUID(), true),
      /Pre-write storage isolation required/,
    );
    await assert.rejects(
      state.simulate("a", randomUUID(), starter(), message()),
      /Pre-write storage isolation required/,
    );
    assert.equal(entered, false);
    assert.deepEqual(readdirSync(join(root, "playground")), []);
  } finally {
    await state.close();
    rmSync(root, { recursive: true, force: true });
  }
});
