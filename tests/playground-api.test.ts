import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BotEvent, Proposal } from "../server/domain.ts";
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
const count = (p: Proposal) => Number(p.actions[0]?.text.match(/#(\d+)/)?.[1]);
test("REST persistence survives app restart; reset enforces ownership, CSRF, confirmation and operation retry", async () => {
  const { createApp } = await import("../server/app.ts");
  const root = mkdtempSync(join(tmpdir(), "playground-api-"));
  let instance = await createApp({
    fixture: true,
    dataPath: join(root, "control.sqlite"),
  });
  try {
    const login = await instance.app.inject({
      method: "POST",
      url: "/api/login",
      headers: { origin: "http://127.0.0.1:4310" },
      payload: {},
    });
    assert.equal(login.statusCode, 200);
    const cookie = login.headers["set-cookie"]!.toString().split(";")[0];
    const headers = {
      cookie,
      origin: "http://127.0.0.1:4310",
      "x-csrf-token": login.json().csrf,
    };
    const bot = instance.store.create("local-owner", "Counter"),
      other = instance.store.create("another-owner", "Other");
    const post = (
      action: string,
      payload: Record<string, unknown>,
      id = bot.id,
      key = randomUUID(),
      overrides = {},
    ) =>
      instance.app.inject({
        method: "POST",
        url: "/api/bots/" + id + "/" + action,
        headers: { ...headers, "idempotency-key": key, ...overrides },
        payload,
      });
    assert.equal(count((await post("simulate", message())).json()), 1);
    await instance.app.close();
    instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
    });
    assert.equal(count((await post("simulate", message())).json()), 2);
    assert.equal((await post("reset-playground", {})).statusCode, 400);
    assert.equal(
      (await post("reset-playground", { confirmProjectId: other.id }))
        .statusCode,
      400,
    );
    assert.equal(
      (await post("reset-playground", { confirmProjectId: other.id }, other.id))
        .statusCode,
      404,
    );
    assert.equal(
      (
        await post(
          "reset-playground",
          { confirmProjectId: bot.id },
          bot.id,
          randomUUID(),
          { "x-csrf-token": "wrong" },
        )
      ).statusCode,
      403,
    );
    const key = randomUUID(),
      reset = await post(
        "reset-playground",
        { confirmProjectId: bot.id },
        bot.id,
        key,
      );
    assert.equal(reset.statusCode, 200);
    assert.deepEqual(
      (
        await post(
          "reset-playground",
          { confirmProjectId: bot.id },
          bot.id,
          key,
        )
      ).json(),
      reset.json(),
    );
    assert.equal(count((await post("simulate", message())).json()), 1);
    assert.equal(
      instance.store.get(bot.id, "local-owner").deployment,
      undefined,
    );
    const tests = await post("test", {});
    assert.equal(tests.statusCode, 200);
    assert(tests.json().test.passed);
    assert.equal(count((await post("simulate", message())).json()), 2);
  } finally {
    await instance.app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
