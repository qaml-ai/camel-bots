// Trivia, round 1, AI rounds on a topic: a busy or exhausted topic check is never read as "fine", a busy writer is tried
// again before the round falls back to the bank, and a topic is escaped wherever it is shown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { IDS, TemplateRig, textOf } from "./template-harness.ts";
import {
  BUDGET, BUSY, bo, decideFailing, decideWith, edits, fireUntil, ok, reply, roundRow, setTrivia, timers,
} from "./templates-games-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const WRITTEN = { qs: [
  { q: "Which country has Mount Fuji?", a: "Japan", w: ["China", "Korea", "Philippines"], d: "e", why: "Fuji is Japan's highest peak." },
  { q: "What is molten rock called once it reaches the surface?", a: "Lava", w: ["Magma", "Ash", "Pumice"], d: "e", why: "Magma becomes lava at the surface." },
  { q: "What is the ring of volcanoes around the Pacific called?", a: "Ring of Fire", w: ["Ring of Ash", "Pacific Belt", "Fire Line"], d: "m", why: "It circles the Pacific Ocean." },
  { q: "Which gas makes up most volcanic gas?", a: "Water vapor", w: ["Helium", "Neon", "Ozone"], d: "h", why: "Steam is the main volcanic gas." },
] };

test("S4: a busy topic check says to try again, an exhausted one says AI rounds are off, and neither starts a round", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  let wrote = 0;
  rig.ai = async () => { wrote++; return { text: "", json: WRITTEN }; };
  try {
    rig.decide = decideFailing(BUSY).decide;
    assert.equal(reply(await rig.command("trivia play", { topic: "volcanoes" }, { user: bo })), "I couldn't check that topic just now. Try again in a minute.");
    rig.decide = decideFailing("The decision failed; try again").decide;
    assert.equal(reply(await rig.command("trivia play", { topic: "volcanoes" }, { user: bo })), "I couldn't check that topic just now. Try again in a minute.");
    rig.decide = decideFailing(BUDGET).decide;
    assert.equal(reply(await rig.command("trivia play", { topic: "volcanoes" }, { user: bo })), "AI rounds are off for today. Pick a category instead, or try again tomorrow.");
    assert.equal(roundRow(rig), undefined, "no lobby on an unchecked topic");
    assert.equal(rig.query<{ n: number }>("select coalesce(sum(ai_rounds), 0) as n from trivia_usage")[0]!.n, 0, "no AI round was used up");
    assert.equal(wrote, 0);
    // The check works again: the round starts.
    rig.decide = decideWith(0.97);
    assert.match(reply(await rig.command("trivia play", { topic: "volcanoes" }, { user: bo })), /## Trivia about volcanoes/);
  } finally { rig.close(); }
});

test("S5: a busy writer is asked again, twice at most, before the round plays the bank; a topic is escaped in the fallback line", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  let wrote = 0, busy = 2;
  rig.decide = decideWith(0.97);
  rig.ai = async () => {
    wrote++;
    if (busy-- > 0) throw new Error(BUSY);
    return { text: "", json: WRITTEN };
  };
  try {
    await rig.command("trivia play", { topic: "volcanoes", questions: 3 }, { user: bo });
    ok(await rig.alarm());
    assert.equal(roundRow(rig)!.state, "writing", "busy: still writing, not the bank");
    assert.equal(roundRow(rig)!.source, "ai");
    assert.equal(JSON.parse(timers(rig, "gen")[0]!.data).again, 1);
    ok(await rig.alarm());
    assert.equal(JSON.parse(timers(rig, "gen")[0]!.data).again, 2);
    const written = ok(await rig.alarm());
    assert.equal(wrote, 3);
    assert.match(textOf(edits(written)[0]!.message), /The first question comes/);
    assert.equal(roundRow(rig)!.source, "ai");
    assert.equal(roundRow(rig)!.batches, 1, "busy tries don't use up batches");
    await rig.command("trivia stop", {}, { user: bo });
    // Busy to the end: after the second retry it falls back to the bank, and says so with the topic escaped.
    rig.exec("delete from trivia_questions where guild_id = ''");
    busy = 99;
    await rig.command("trivia play", { topic: "*bold* _c_ [x](y)", questions: 3 }, { user: bo, channel: IDS.levels });
    const fell = await fireUntil(rig, run => edits(run).some(edit => /couldn.t write/.test(textOf(edit.message))), 6);
    const line = textOf(edits(fell).find(edit => /couldn.t write/.test(textOf(edit.message)))!.message);
    assert.match(line, /I couldn't write good questions about “\\\*bold\\\* \\_c\\_ \\\[x\\\]\\\(y\\\)” this time/);
    assert.equal(roundRow(rig, IDS.levels)!.source, "bank");
  } finally { rig.close(); }
});

test("S5: the daily question's writer is asked again when busy", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  let wrote = 0;
  rig.decide = decideWith(0.97);
  rig.ai = async () => {
    wrote++;
    if (wrote === 1) throw new Error(BUSY);
    return { text: "", json: WRITTEN };
  };
  try {
    await rig.command("help");
    setTrivia(rig, { dailySource: "topic", dailyTopic: "volcanoes" });
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('trivia', ?, 'gen', 'daily', ?, null, 0)", IDS.guildA, Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    ok(await rig.alarm());
    assert.equal(wrote, 1);
    assert.equal(JSON.parse(timers(rig, "gen")[0]!.data).again, 1, "tried again, not given up");
    ok(await rig.alarm());
    assert.equal(wrote, 2);
    assert.equal(rig.query("select 1 from trivia_questions where guild_id = '' and topic = 'volcanoes'").length, 4);
  } finally { rig.close(); }
});

// ctx.ai's own failures, in camel's words (src/app/ai.ts): none of them is ctx.decide's "service is busy".
const AI_FAILS = ["The AI request failed; try again", "The AI didn't answer in time: ctx.ai stops 5 s before the event ends", "The AI run failed: model_error"];

test("round 2 S2: ctx.ai's own failures are tried again too (twice at most) before the bank; the budget is not", { skip, timeout: 120_000 }, async () => {
  for (const trouble of AI_FAILS) {
    const rig = await TemplateRig.start(["trivia"], pool);
    let wrote = 0;
    rig.decide = decideWith(0.97);
    rig.ai = async () => {
      wrote++;
      if (wrote <= 2) throw new Error(trouble);
      return { text: "", json: WRITTEN };
    };
    try {
      await rig.command("trivia play", { topic: "volcanoes", questions: 3 }, { user: bo });
      ok(await rig.alarm());
      assert.equal(roundRow(rig)!.state, "writing", trouble);
      ok(await rig.alarm());
      ok(await rig.alarm());
      assert.equal(wrote, 3, trouble);
      assert.equal(roundRow(rig)!.source, "ai", `${trouble}: the AI's questions play`);
    } finally { rig.close(); }
  }
  // Three failures: the bank. The budget: the bank at once.
  for (const [trouble, calls] of [[AI_FAILS[0]!, 3], [BUDGET, 1]] as const) {
    const rig = await TemplateRig.start(["trivia"], pool);
    let wrote = 0;
    rig.decide = decideWith(0.97);
    rig.ai = async () => { wrote++; throw new Error(trouble); };
    try {
      await rig.command("trivia play", { topic: "volcanoes", questions: 3 }, { user: bo });
      await fireUntil(rig, run => edits(run).some(edit => /couldn.t write/.test(textOf(edit.message))), 6);
      assert.equal(wrote, calls, trouble);
      assert.equal(roundRow(rig)!.source, "bank");
    } finally { rig.close(); }
  }
});

test("round 2 S2: the daily question's writer is asked again after ctx.ai's own failures too", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  let wrote = 0;
  rig.decide = decideWith(0.97);
  rig.ai = async () => {
    wrote++;
    if (wrote === 1) throw new Error(AI_FAILS[0]!);
    return { text: "", json: WRITTEN };
  };
  try {
    await rig.command("help");
    setTrivia(rig, { dailySource: "topic", dailyTopic: "volcanoes" });
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('trivia', ?, 'gen', 'daily', ?, null, 0)", IDS.guildA, Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    ok(await rig.alarm());
    assert.equal(JSON.parse(timers(rig, "gen")[0]!.data).again, 1);
    ok(await rig.alarm());
    assert.equal(wrote, 2);
    assert.equal(rig.query("select 1 from trivia_questions where guild_id = '' and topic = 'volcanoes'").length, 4);
  } finally { rig.close(); }
});
