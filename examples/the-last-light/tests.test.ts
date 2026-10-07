import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execute, testFiles } from "../../server/sandbox.ts";
import { artifactHash } from "../../server/engine.ts";
import {
  actors,
  artifact,
  files,
  fixtureEvent,
  type Actor,
} from "./fixture.ts";
import { createPreview } from "./preview.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";

test("native Worker: shared crew solves both paths, wrong guesses/hints cannot advance, stale/replayed cards cannot award twice", async () => {
  const compiled = await artifact(),
    release = artifactHash(compiled);
  for (const path of ["stars", "tide"]) {
    const root = mkdtempSync(join(tmpdir(), "last-light-native-"));
    const run = (actor: Actor, key: string) =>
      execute(compiled, fixtureEvent(actor, release, key, true), root);
    try {
      const first = await execute(
        compiled,
        fixtureEvent("Miguel", release, "<@1556799758314635401> /light quest"),
        root,
      );
      assert.equal(
        first.actions[0].response.embeds![0].title,
        "The Last Light",
      );
      assert.deepEqual(
        first.actions[0].response.buttons!.map((b) => b.key),
        ["r1_stars", "r1_tide"],
      );
      await run("Miguel", `r1_${path}`);
      const wrong = await run("Miguel", "q1_0_1");
      assert.match(
        wrong.actions[0].response.embeds![0].description!,
        /A good guess/,
      );
      assert.equal(
        wrong.actions[0].response.embeds![0].fields![0].value,
        "0 / 3 sparks",
      );
      const hint = await run("Nova", "hint");
      assert.match(
        hint.actions[0].response.embeds![0].description!,
        /North Star/,
      );
      const event = fixtureEvent("Miguel", release, "q1_0_0", true);
      const solved = await execute(compiled, event, root);
      assert.equal(
        solved.actions[0].response.embeds![0].fields![0].value,
        "1 / 3 sparks",
      );
      assert.deepEqual(await execute(compiled, event, root), solved);
      const stale = await run("Sol", "q1_0_0");
      assert.match(
        stale.actions[0].response.embeds![0].description!,
        /already past/,
      );
      assert.equal(
        stale.actions[0].response.embeds![0].fields![0].value,
        "1 / 3 sparks",
      );
      await run("Nova", "q1_1_1");
      // Every execute uses a fresh restricted Worker process on the same SQLite.
      const last = await run("Sol", "q1_2_2");
      const embed = last.actions[0].response.embeds![0];
      assert.equal(embed.title, "A harbor full of light");
      assert.equal(embed.fields![0].value, "3 / 3 sparks");
      assert.match(embed.fields![2].value, /Miguel · 1 spark/);
      assert.match(embed.fields![2].value, /Nova · 1 spark/);
      assert.match(embed.fields![2].value, /Sol · 1 spark/);
      assert.match(
        embed.description!,
        path === "stars" ? /new star/ : /Every wave/,
      );
      const again = await run("Sol", "q1_2_2");
      assert.equal(
        again.actions[0].response.embeds![0].fields![2].value,
        embed.fields![2].value,
      );
      const other = {
        ...fixtureEvent("Nova", release, "@bot quest"),
        channelId: "1556799758314635499",
      };
      assert.equal(
        (await execute(compiled, other, root)).actions[0].response.embeds![0]
          .fields![0].value,
        "0 / 3 sparks",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("v1 rehearsal and v2 slash commands work; irrelevant events and unmentioned text stay quiet", async () => {
  const root = mkdtempSync(join(tmpdir(), "last-light-v1-"));
  try {
    const input = files();
    assert.equal((await testFiles(input)).passed, true);
    const base = {
      version: 1 as const,
      kind: "discord.message" as const,
      guildId: "1556799757756661770",
      channelId: "general",
      author: "Miguel",
      mentioned: true,
    };
    const run = (id: string, text: string) =>
      execute(input, { ...base, id, text }, root);
    assert.match(
      (await run("start", "@bot quest")).actions[0].text!,
      /choose a path/,
    );
    assert.match(
      (await run("route", "@bot tide")).actions[0].text!,
      /Chapter 1/,
    );
    assert.match(
      (await run("answer", "@bot 1")).actions[0].text!,
      /Beacon: 1\/3/,
    );
    assert.deepEqual(
      (
        await execute(
          input,
          { ...base, id: "quiet", text: "hello", mentioned: false },
          root,
        )
      ).actions,
      [],
    );
    const { text, mentioned, ...envelope } = fixtureEvent(
      "Nova",
      "a".repeat(64),
      "",
    ) as Extract<ReturnType<typeof fixtureEvent>, { kind: "discord.message" }>;
    const command = {
      ...envelope,
      kind: "discord.command" as const,
      command: "quest",
      arguments: {},
    };
    assert.equal(
      (await execute(input, command, root)).actions[0].response.embeds![0]
        .title,
      "The Last Light",
    );
    const { command: _, arguments: __, ...event } = command;
    assert.deepEqual(
      (
        await execute(
          input,
          { ...event, kind: "discord.dm", text: "quest" },
          root,
        )
      ).actions,
      [],
    );
    assert.deepEqual(
      (
        await execute(
          input,
          { ...event, kind: "discord.member-join", joinedAt: 1 },
          root,
        )
      ).actions,
      [],
    );
    assert.deepEqual(
      (
        await execute(
          input,
          {
            ...event,
            kind: "discord.reaction",
            messageId: actors.Miguel,
            emoji: "✨",
            operation: "add",
          },
          root,
        )
      ).actions,
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("standalone transport persists across server restarts; reset is confirmed/idempotent and fenced from old buttons; origin and actor claims fail closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "last-light-server-"));
  let app = await createPreview(root);
  async function listen() {
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  }
  let origin = await listen(),
    state = await (await fetch(origin + "/api/state")).json();
  async function post(
    path: string,
    body: unknown,
    token = state.token,
    requestOrigin = origin,
  ) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: {
        Origin: requestOrigin,
        "Content-Type": "application/json",
        "X-Rehearsal-Token": token,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  try {
    assert.equal(
      (
        await post(
          "/api/event",
          { actor: "Miguel", text: "@bot quest" },
          "wrong",
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await post(
          "/api/event",
          { actor: "Miguel", text: "@bot quest" },
          state.token,
          "https://hostile.example",
        )
      ).status,
      403,
    );
    state = (await post("/api/event", { actor: "Miguel", text: "@bot quest" }))
      .body;
    const route = state.buttons[0];
    assert.equal(
      (await post("/api/event", { actor: "Nova", component: route.id })).status,
      400,
    );
    state = (await post("/api/event", { actor: "Miguel", component: route.id }))
      .body;
    state = (
      await post("/api/event", {
        actor: "Miguel",
        component: state.buttons[0].id,
      })
    ).body;
    assert.equal(
      state.entries.at(-1).proposal.actions[0].response.embeds[0].fields[0]
        .value,
      "1 / 3 sparks",
    );
    const oldToken = state.token;
    await app.close();
    app = await createPreview(root);
    origin = await listen();
    state = await (await fetch(origin + "/api/state")).json();
    assert.notEqual(state.token, oldToken);
    assert.equal(
      state.entries.at(-1).proposal.actions[0].response.embeds[0].fields[0]
        .value,
      "1 / 3 sparks",
    );
    state = (await post("/api/event", { actor: "Nova", text: "@bot quest" }))
      .body;
    state = (
      await post("/api/event", {
        actor: "Nova",
        component: state.buttons[1].id,
      })
    ).body;
    assert.equal(
      state.entries.at(-1).proposal.actions[0].response.embeds[0].fields[0]
        .value,
      "2 / 3 sparks",
    );
    const stale = state.buttons[2].id,
      operationId = "10000000-0000-4000-8000-000000000099";
    assert.equal(
      (await post("/api/reset", { confirm: "no", operationId })).status,
      400,
    );
    const reset = await post("/api/reset", {
      confirm: "THE LAST LIGHT",
      operationId,
    });
    assert.equal(reset.status, 200);
    state = reset.body;
    assert.equal(state.generation, 1);
    assert.equal(state.entries.length, 0);
    assert.equal(
      (await post("/api/event", { actor: "Nova", component: stale })).status,
      400,
    );
    state = (await post("/api/event", { actor: "Sol", text: "@bot quest" }))
      .body;
    const repeated = await post("/api/reset", {
      confirm: "THE LAST LIGHT",
      operationId,
    });
    assert.equal(repeated.body.entries.length, 1);
    assert.equal(repeated.body.generation, 1);
    assert(readdirSync(root).includes("generation-0"));
    assert(readdirSync(root).includes("generation-1"));
    assert.equal(
      state.entries.at(-1).proposal.actions[0].response.embeds[0].fields[0]
        .value,
      "0 / 3 sparks",
    );
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("preview process exit and restart preserve native progress and crew", async () => {
  const root = mkdtempSync(join(tmpdir(), "last-light-process-"));
  let child: ChildProcess | undefined;
  async function start() {
    child = spawn(
      process.execPath,
      ["--import", "tsx", "examples/the-last-light/preview.ts"],
      {
        env: { PATH: process.env.PATH, LIGHT_DATA_DIR: root, LIGHT_PORT: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const current = child;
    return await new Promise<string>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(Error("Preview readiness timeout")),
        5000,
      );
      current.stdout!.on("data", (chunk) => {
        output += chunk;
        const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      current.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      current.once("exit", () => {
        clearTimeout(timer);
        reject(Error("Preview exited before readiness"));
      });
    });
  }
  async function stop() {
    if (child && child.exitCode === null) {
      const exit = once(child, "exit");
      child.kill("SIGTERM");
      await exit;
    }
    child = undefined;
  }
  try {
    let origin = await start();
    let state = await (await fetch(origin + "/api/state")).json();
    const post = async (payload: unknown) => {
      const response = await fetch(origin + "/api/event", {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "X-Rehearsal-Token": state.token,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200);
      state = await response.json();
    };
    await post({ actor: "Miguel", text: "@bot quest" });
    await post({ actor: "Miguel", component: state.buttons[0].id });
    await post({ actor: "Miguel", component: state.buttons[0].id });
    const token = state.token;
    await stop();
    origin = await start();
    state = await (await fetch(origin + "/api/state")).json();
    assert.notEqual(state.token, token);
    await post({ actor: "Nova", text: "@bot quest" });
    const embed = state.entries.at(-1).proposal.actions[0].response.embeds[0];
    assert.equal(embed.fields[0].value, "1 / 3 sparks");
    assert.match(embed.fields[2].value, /Miguel · 1 spark/);
    assert.equal(state.entries.length, 4);
  } finally {
    await stop();
    rmSync(root, { recursive: true, force: true });
  }
});
