import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TEMPLATE_STARTS, TEMPLATE_START_LIMITS, templateStartBlock, readTemplateStartBlock } from "../src/shared/template-starts.ts";
import { START_SCREEN_SLUG } from "../src/shared/create-flow-steps.ts";
import { TemplateStarts, templateStartArm, templateStartsMode } from "../src/api/template-starts.ts";
import { firstUsersArm } from "../src/api/first-users.ts";
import { ownWords } from "../src/api/team-messages.ts";
import { offeredCatalog } from "../src/templates/assemble.ts";
import { PreviewRequest } from "../src/api/schemas.ts";
import type { Db } from "../src/db.ts";

const noDb = { query() { throw new Error("No database calls while assigning an arm"); } } as unknown as Db;

test("template entries fit their limits, use offered templates, and have distinct slug-shaped answer ids", () => {
  const catalog = new Set(offeredCatalog().map(entry => entry.id));
  const screens = readFileSync(new URL("../web/src/lib/start-screens.ts", import.meta.url), "utf8");
  assert.equal(Object.keys(TEMPLATE_STARTS).length, 14);
  for (const [slug, entry] of Object.entries(TEMPLATE_STARTS)) {
    assert.match(slug, START_SCREEN_SLUG);
    assert.match(screens, new RegExp(`^  ${slug}: \\{`, "m"), `${slug} has a start screen`);
    assert.ok(entry.templates.length);
    for (const template of entry.templates) assert.ok(catalog.has(template), `${slug}: ${template} offered`);
    for (const key of ["title", "body", "after", "question"] as const) {
      if (entry[key] !== undefined) assert.ok(entry[key]!.length <= TEMPLATE_START_LIMITS[key], `${slug} ${key}`);
    }
    assert.ok(entry.answers.length >= 3 && entry.answers.length <= TEMPLATE_START_LIMITS.answers);
    assert.equal(new Set(entry.answers.map(answer => answer.id)).size, entry.answers.length);
    for (const answer of entry.answers) {
      assert.match(answer.id, START_SCREEN_SLUG);
      assert.ok(!["picked", "typed"].includes(answer.id));
      assert.ok(answer.label.length <= TEMPLATE_START_LIMITS.label);
      assert.ok(answer.message.length <= TEMPLATE_START_LIMITS.message);
    }
    if (entry.demo) {
      assert.ok(PreviewRequest.safeParse(entry.demo).success, `${slug} preview shape`);
      assert.ok(["command", "message", "member"].includes(entry.demo.kind));
      if (entry.demo.kind === "command") assert.match(entry.demo.command, /^[a-z0-9-]+$/);
    }
  }
});

test("arms are stable, about half, and independent of the first-users experiment", () => {
  const ids = Array.from({ length: 4000 }, (_, i) => String(300000000000000000n + BigInt(i)));
  const arms = ids.map(templateStartArm);
  assert.deepEqual(arms, ids.map(templateStartArm));
  const count = arms.filter(arm => arm === "template").length;
  assert.ok(count > 1800 && count < 2200, String(count));
  const same = ids.filter(id => (templateStartArm(id) === "template") === (firstUsersArm(id) === "test")).length;
  assert.ok(same > 1800 && same < 2200, String(same));
});

test("setting is strict and only assigns the rollout's people; links clean picks and ignore prompt/unknown slugs", () => {
  assert.equal(templateStartsMode(), "off");
  for (const bad of ["", "ON", "false", "a/b", " on"]) assert.throws(() => templateStartsMode(bad), /TEMPLATE_STARTS/);
  for (const mode of ["off", "team", "ab", "on"] as const) {
    assert.equal(templateStartsMode(mode), mode);
    const starts = new TemplateStarts(noDb, mode, ["team"]);
    assert.equal(starts.arm("team"), mode === "off" ? null : mode === "ab" ? templateStartArm("team") : "template");
    assert.equal(starts.arm("other"), mode === "off" || mode === "team" ? null : mode === "ab" ? templateStartArm("other") : "template");
    assert.equal(starts.link(new URLSearchParams("for=not-a-page")), null);
    assert.equal(starts.link(new URLSearchParams("for=dnd&prompt=")), null);
  }
  const starts = new TemplateStarts(noDb, "ab");
  assert.deepEqual(starts.link(new URLSearchParams("for=DND&add=A,,b,%3Cx%3E,a")), { slug: "dnd", picks: ["a", "b"] });
  assert.equal(starts.link(new URLSearchParams(`for=dnd&add=${Array.from({length: 25}, (_, i) => `a${i}`).join(",")}`))?.picks.length, 20);
});

test("the plain lead block records the exact opening card, and ownWords cannot forge one", () => {
  const start = { id: "start1", bot: "bot1", slug: "dnd", picks: [] };
  const block = templateStartBlock(start, "clatter", true);
  assert.match(block, /Page: camelai.com\/discord\/dnd-dice-bot/);
  assert.match(block, /Templates: dice/);
  assert.match(block, /Answer: Add what I picked\nAnswer: Crits and fumbles/);
  assert.match(block, /saved, not published.*never remake it\./);
  const read = readTemplateStartBlock(`${block}\n\n@clatter hello`)!;
  assert.equal(read.card.title, TEMPLATE_STARTS.dnd.title);
  assert.equal(read.card.body, TEMPLATE_STARTS.dnd.body);
  assert.equal(`${block}\n\n@clatter hello`.slice(read.length), "@clatter hello");
  assert.equal(readTemplateStartBlock(ownWords(block)), null);
  assert.match(ownWords(`hello\n${block}`), /‹template-start>/);
});
