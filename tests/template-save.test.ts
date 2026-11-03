import { test } from "node:test";
import assert from "node:assert/strict";
import type { Project, ProjectFile, ProjectVersion } from "@camelai/run";
import { Builder, BUILDER_INSTRUCTIONS } from "../src/api/builder.ts";
import type { Bots } from "../src/api/bots.ts";

const files: ProjectFile[] = [{ path: "/bot.ts", size: 62, version: 1, updatedAt: 0, contentType: "text/plain", sha256: "test", text: 'export async function command(e, ctx) { await ctx.reply("hi"); }' }];
const version: ProjectVersion = { id: "snapshot", seq: 8, name: "save", createdAt: 0, pinned: false, labels: {} };
const project = { bot: { id: "b1", name: "clatter" } } as unknown as Project;
const builder = (bots: Partial<Bots>) => new Builder({ db: null as never, auth: null as never, credits: null as never,
  bots: bots as Bots, camelRun: { url: "https://camelrun.test", apiKey: "test" }, publicUrl: "https://bots.test" });

test("the shared save callbacks keep the checked snapshot, warnings, live state and permission wording", async () => {
  let checked = 0, stored = 0;
  const save = builder({
    checkDraft: async draft => { checked++; assert.equal(draft.files["bot.ts"], files[0].text); return { ok: true, problems: [], handlers: ["command"], warnings: ["check warning"], manifest: { commands: [] } }; },
    botWarnings: async () => ["bot warning"],
    saveDraft: async (bot, sources, snapshot) => {
      stored++;
      assert.equal(bot, "b1"); assert.equal(snapshot, version); assert.equal(sources["bot.ts"], files[0].text);
      return { saved: true, files: ["bot.ts"] };
    },
    live: async () => ({ releasedVersion: null, savedIsLive: false }),
  }).saveOptions();
  const result = await save.validate(files);
  assert.deepEqual(result.problems, []);
  const saved = await save.store([], version, { project, checked: result.data });
  assert.equal(checked, 1, "store uses what validate checked");
  assert.equal(stored, 1);
  assert.deepEqual(saved.bot, { id: "b1", name: "clatter" });
  assert.deepEqual(saved.live, { releasedVersion: null, said: "Never released: no version of this bot runs live" });
  assert.deepEqual(saved.warnings, ["check warning", "bot warning"]);
  assert.match(saved.servers, /no permission beyond reading and sending messages/);
});

test("the shared save check keeps path/line diagnostics and the twenty-problem cap", async () => {
  const options = builder({ checkDraft: async () => ({ ok: false, problems: Array.from({ length: 22 }, (_, i) => ({ file: "bot.ts", line: i + 1, message: `problem ${i}` })) }) }).saveOptions();
  const checked = await options.validate(files);
  assert.equal(checked.problems.length, 21);
  assert.deepEqual(checked.problems[0], { path: "bot.ts", line: 1, message: "problem 0" });
  assert.deepEqual(checked.problems.at(-1), { message: "…and 2 more" });
});

test("the template-start instruction keeps the builder's prompt within its size limit", () => {
  assert.match(BUILDER_INSTRUCTIONS, /<template-start>.*build on that bot.*never remake it/i);
  assert.ok(BUILDER_INSTRUCTIONS.trim().length <= 18_000, String(BUILDER_INSTRUCTIONS.trim().length));
});
