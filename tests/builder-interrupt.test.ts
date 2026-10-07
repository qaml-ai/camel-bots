import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createApp } from "../server/app.ts";

test("owner interruption reaches the current cancellation while its operation lock is held; CSRF and foreign owners cannot stop it", async () => {
  const root = mkdtempSync(join(tmpdir(), "interrupt-"));
  const origin = "https://bots.example.test";
  const instance = await createApp({
    fixture: true,
    publicOrigin: origin,
    dataPath: join(root, "control.sqlite"),
  });
  try {
    const login = await instance.app.inject({
      method: "POST",
      url: "/api/login",
      payload: {},
      headers: { origin },
    });
    assert.equal(login.statusCode, 200);
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const headers = { origin, cookie, "x-csrf-token": login.json().csrf };
    const bot = instance.store.create("local-owner", "Owner build");
    const foreign = instance.store.create("other-owner", "Foreign build");
    // Synthetic provider fixture: populate the same controller used by Builder.chat,
    // keeping a real BotService operation admitted while the HTTP stop is handled.
    const builder = Reflect.get(instance.service, "builder");
    const controllers = Reflect.get(builder, "cancellations") as Map<
      string,
      AbortController
    >;
    const cancellation = new AbortController();
    controllers.set(bot.id, cancellation);
    const foreignCancellation = new AbortController();
    controllers.set(foreign.id, foreignCancellation);
    let admitted!: () => void;
    const ready = new Promise<void>((resolve) => {
      admitted = resolve;
    });
    const operation = instance.service.operation(
      bot.owner,
      bot.id,
      randomUUID(),
      async () => {
        admitted();
        await new Promise<void>((resolve) =>
          cancellation.signal.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        return { acceptedWorkMayFinish: true };
      },
    );
    await ready;
    const stop = (
      id: string,
      selectedHeaders = headers,
      payload: Record<string, unknown> = {},
    ) =>
      instance.app.inject({
        method: "POST",
        url: `/api/bots/${id}/interrupt`,
        headers: selectedHeaders,
        payload,
      });
    assert.equal(
      (await stop(bot.id, { ...headers, "x-csrf-token": "wrong" })).statusCode,
      403,
    );
    assert.equal(
      (await stop(bot.id, { ...headers, origin: "https://other.example.test" }))
        .statusCode,
      403,
    );
    assert.equal((await stop(foreign.id)).statusCode, 404);
    assert.equal(
      (await stop(bot.id, headers, { force: true })).statusCode,
      400,
    );
    assert(!cancellation.signal.aborted);
    assert(!foreignCancellation.signal.aborted);
    const receipt = await stop(bot.id);
    assert.equal(receipt.statusCode, 200);
    assert.deepEqual(receipt.json(), {
      status: "requested",
      message: "Stop requested; work already sent may finish.",
    });
    assert(cancellation.signal.aborted);
    await operation;
    assert.equal(instance.store.get(bot.id, bot.owner).name, bot.name);
    assert(!foreignCancellation.signal.aborted);
    assert.equal((await stop(bot.id)).statusCode, 200);
    controllers.clear();
  } finally {
    await instance.app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
