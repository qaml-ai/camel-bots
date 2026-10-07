import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { starter } from "../server/domain.ts";
import { compileFiles } from "../server/engine.ts";
import { executeLocal } from "../runner/engine-local.ts";
import { fixture } from "./helpers/managed-discord.ts";

test(
  "8136e0d native bridge accepts existing v2 slash events/replies; old button validator fails closed",
  { skip: process.platform !== "darwin" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "slash-base-assets-")),
      f = fixture();
    try {
      for (const file of [
        "entry.mjs",
        "safe.mjs",
        "capability.mjs",
        "worker.capnp",
      ])
        writeFileSync(
          join(root, file),
          execFileSync("git", ["show", `8136e0d:runner/workerd/${file}`]),
        );
      const b = await f.command(),
        event = f.commandEvent(b);
      const files = starter();
      files["bot.js"] =
        "export function handle(event){return {actions:[{type:'reply',response:{text:event.command}}]};}";
      const artifact = await compileFiles(files);
      const result = await executeLocal(
        artifact,
        event,
        join(root, "data"),
        "c".repeat(64),
        "event",
        root,
      );
      assert.deepEqual(result.actions, [
        { type: "reply", response: { text: "count" } },
      ]);
      files["bot.js"] =
        "export function handle(){return {actions:[{type:'reply',response:{text:'Click',buttons:[{key:'roll',label:'Roll'}]}}]};}";
      await assert.rejects(
        executeLocal(
          await compileFiles(files),
          { ...event, id: "1556799758314635888" },
          join(root, "buttons"),
          "c".repeat(64),
          "event",
          root,
        ),
      );
    } finally {
      f.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
