// Critic round 1 (games): a server owner's day one, small and large, with every message the bot sends written to
// dayone.out to read as an owner and a member would. Plus the staff flow that loses a corrected question (S: an own
// question's id is reused, and the old one's "removed" mark benches the new one). Run from the module's worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a04c72e7464297089";
const OUT = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59/docs/templates/work/critic/games/dayone.out";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { IDS, TemplateRig, textOf, components } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
const out: string[] = [];
test.after(() => { pool.close(); writeFileSync(OUT, out.join("\n") + "\n"); });

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const say = (title: string, run: any) => {
  out.push(`\n=== ${title} (sql ${run?.sql?.length ?? "-"}, discord ${run?.calls?.length ?? "-"}${run?.outcome?.ok === false ? `, FAILED ${run.outcome.error}` : ""})`);
  for (const a of run?.actions ?? []) {
    if (!["reply", "send", "edit"].includes(a.type)) continue;
    const buttons = components(a.message).map((c: any) => c.label ?? c.placeholder ?? c.customId).filter(Boolean);
    out.push(`[${a.type}${a.message?.ephemeral || a.ephemeral ? " private" : ""}] ${textOf(a.message).replace(/\n/g, "\n    ")}${buttons.length ? `\n    {${buttons.join(" | ")}}` : ""}`);
  }
  for (const c of run?.calls ?? []) if (c.method === "react") out.push(`[react] ${c.args.find((x: unknown) => typeof x === "string" && !/^\d+$/.test(x))}`);
};
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
async function fire(rig: any, title: string, until: (run: any) => boolean, most = 10) {
  for (let i = 0; i < most; i++) {
    const run = await rig.alarm();
    if (!run) throw new Error(`${title}: no alarm`);
    if (run.actions.length) say(title, run);
    if (until(run)) return run;
  }
  throw new Error(`${title}: nothing happened`);
}
const asks = (n: number) => (run: any) => sends(run).some((s: any) => textOf(s.message).includes(`Question ${n} of`));
const snap = (rig: any, n: number) => JSON.parse(rig.query("select snap from trivia_round_questions where n = ?", n)[0].snap);

test("day one, a small server: games combo out of the box, then the two-minute setup", { timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["games"], pool);
  try {
    say("/help", await rig.command("help"));
    // A buttons round of 3: Ada right fast, Cy wrong, Bo starts it and plays too.
    say("Bo: /trivia play questions:3", await rig.command("trivia play", { questions: 3 }, { user: bo }));
    for (let n = 1; n <= 3; n++) {
      const card = await fire(rig, `question ${n}`, asks(n));
      const id = sends(card)[0].id, q = snap(rig, n);
      const ids = components(sends(card)[0].message).map((c: any) => String(c.customId));
      say(`Ada picks right (q${n})`, await rig.click(ids[q.right], { messageId: id, user: ada }));
      say(`Ada clicks again`, await rig.click(ids[(q.right + 1) % ids.length], { messageId: id, user: ada }));
      if (n !== 2) say(`Cy picks wrong`, await rig.click(ids[(q.right + 1) % ids.length], { messageId: id, user: cy }));
      if (n === 3) say(`Bo picks right`, await rig.click(ids[q.right], { messageId: id, user: bo }));
      await fire(rig, `reveal ${n}`, run => run.actions.some((a: any) => a.type === "edit"));
    }
    const end = rig.runs.at(-1);
    const again = await fire(rig, "end", run => sends(run).some((s: any) => /wins|Round over|Round stopped/.test(textOf(s.message)))).catch(() => end);
    void again;
    say("Cy: Leaderboard", await rig.click("trivia:board", { user: cy }));
    say("Cy: My stats", await rig.click("trivia:me", { user: cy }));
    say("Ada: /trivia scores", await rig.command("trivia scores", {}, { user: ada }));
    say("Ada reports Q1 (owner)", await rig.click(`trivia:report:${rig.query("select round_id from trivia_rounds")[0].round_id}`, { values: [rig.query("select qkey from trivia_round_questions where n = 1")[0].qkey], user: ada }));
    // Typed round on a topic: AI off in the rig (decide 0.01) refuses the topic.
    say("Bo: /trivia play topic:Minecraft", await rig.command("trivia play", { topic: "Minecraft" }, { user: bo }));
    say("Bo: /trivia play topic:movies mode:typed questions:3", await rig.command("trivia play", { topic: "movies", mode: "typed", questions: 3 }, { user: bo }));
    const t1 = await fire(rig, "typed question 1", asks(1));
    const tq = snap(rig, 1);
    say("Cy types a near miss", await rig.message(tq.a.toLowerCase().slice(0, -1), { user: cy }));
    say("Bo types the answer", await rig.message(tq.a, { user: bo }));
    await fire(rig, "typed settle", run => run.actions.some((a: any) => a.type === "edit"));
    void t1;
    say("Ada: /trivia stop", await rig.command("trivia stop", {}, { user: cy }));
    say("Bo: /trivia stop", await rig.command("trivia stop", {}, { user: bo }));
    // Setup: the Trivia page, the daily channel, counting.
    const panel = await rig.command("settings");
    const pid = rig.lastMessageId(panel);
    say("Ada: daily channel #levels", await rig.click("core:s:set:trivia:dailyChannel", { messageId: pid, values: [IDS.levels] }));
    say("Ada: counting channel #general", await rig.click("core:s:set:counting:channel", { messageId: pid, values: [IDS.general] }));
    for (const [text, user] of [["1", ada], ["2", bo], ["3", cy], ["4", ada], ["5", bo], ["5", cy], ["7", ada]] as const) say(`${user.name}: ${text}`, await rig.message(text, { user, channel: IDS.general }));
    say("/count stats", await rig.command("count stats", {}, { user: cy }));
    await fire(rig, "the daily question", run => sends(run).some((s: any) => /Question of the day/.test(textOf(s.message))), 20);
    const day = JSON.parse(rig.query("select snap from trivia_daily where day = 1")[0].snap);
    say("Cy answers the daily right", await rig.click(`trivia:d:1:${day.right}`, { user: cy }));
    say("Bo answers the daily wrong", await rig.click(`trivia:d:1:${(day.right + 1) % 2}`, { user: bo }));
    say("Bo: Notify me", await rig.click("trivia:notify", { user: bo }));
    // Dice.
    for (const [cmd, opts] of [["fun roll", {}], ["fun roll", { dice: "adv" }], ["fun roll", { dice: "4d6kh3" }], ["fun roll", { dice: "2d6+3" }], ["fun roll", { dice: "100d1000" }], ["fun roll", { dice: "d20 + 5" }], ["fun roll", { dice: "fireball" }], ["fun coinflip", {}], ["fun pick", { options: "pizza, tacos, sushi" }], ["fun pick", { options: "@everyone, @here" }], ["fun pick", { options: `<@${IDS.ada}>, <@${IDS.bo}>` }]] as const)
      say(`/${cmd} ${JSON.stringify(opts)}`, await rig.command(cmd, opts as any, { user: bo }));
    say("Cy: Roll again", await rig.click("dice:roll:2d6+3", { user: cy }));
    say("Cy: Roll again (too soon)", await rig.click("dice:roll:2d6+3", { user: cy }));
  } finally { rig.close(); }
});

test("day one, a large server: 40 players on one buttons question", { timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["games"], pool);
  try {
    await rig.command("help");
    await rig.command("trivia play", { questions: 3 }, { user: bo });
    const card = await fire(rig, "big: question 1", asks(1));
    const id = sends(card)[0].id, q = snap(rig, 1);
    const ids = components(sends(card)[0].message).map((c: any) => String(c.customId));
    const costs: number[] = [];
    for (let i = 0; i < 40; i++) {
      const user = { id: String(300000000000001000n + BigInt(i)), name: `Player ${i} *bold*` };
      const run = await rig.click(ids[i % 3 === 0 ? q.right : (q.right + 1) % ids.length], { messageId: id, user });
      costs.push(run.sql.length);
    }
    out.push(`\n=== 40 clicks: sql per click min ${Math.min(...costs)} max ${Math.max(...costs)}`);
    await fire(rig, "big: reveal 1", run => run.actions.some((a: any) => a.type === "edit"));
    // Question 2: everyone who answered q1 answers q2: it closes early.
    const card2 = await fire(rig, "big: question 2", asks(2));
    const id2 = sends(card2)[0].id;
    const ids2 = components(sends(card2)[0].message).map((c: any) => String(c.customId));
    const costs2: number[] = [];
    for (let i = 0; i < 40; i++) {
      const user = { id: String(300000000000001000n + BigInt(i)), name: `Player ${i} *bold*` };
      const run = await rig.click(ids2[0], { messageId: id2, user });
      costs2.push(run.sql.length);
    }
    out.push(`\n=== 40 clicks on q2 (close-early count each): sql per click min ${Math.min(...costs2)} max ${Math.max(...costs2)}`);
    await fire(rig, "big: reveal 2", run => run.actions.some((a: any) => a.type === "edit"));
    await fire(rig, "big: question 3", asks(3));
    await fire(rig, "big: reveal 3 and end", run => sends(run).some((s: any) => /wins|Round over/.test(textOf(s.message))), 12);
    const plain = await rig.message("hello everyone", { user: bo, channel: IDS.levels });
    out.push(`\n=== a plain message elsewhere: sql ${plain.sql.length}, discord ${plain.calls.length}`);
  } finally { rig.close(); }
});

test("S: staff remove a reported question and add the corrected one: it gets the old id and never plays", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    const add = (question: string) => rig.click("trivia:q:add", { modal: "trivia-add", fields: { question, answer: "Ada", also: "", wrong: "Bo\nCy\nDee", category: "" }, user: ada });
    say("add #1", await add("Who founded this server?"));
    say("add #2", await add("Who wrote the server rules?"));
    // Question 2 is wrong; the owner reports it from an end card, then removes it from the bench.
    say("owner reports q:2", await rig.click("trivia:report:abc123", { values: ["q:2"], user: ada }));
    say("staff remove it", await rig.click("trivia:q:drop:q:2", { user: ada }));
    say("staff add the corrected question", await add("Who wrote our server rules?"));
    const rows = rig.query("select id, question from trivia_questions where source = 'own' order by id");
    const benched = rig.query("select qkey, state from trivia_benched");
    out.push(`own questions: ${JSON.stringify(rows)}; benched: ${JSON.stringify(benched)}`);
    assert.deepEqual(rows.map((r: any) => r.id), [1, 2]);
    assert.deepEqual(benched, [{ qkey: "q:2", state: "removed" }]);
    // An Our questions round asks only question 1: the corrected one is silently out.
    say("play own", await rig.command("trivia play", { category: "own" }, { user: bo }));
    assert.equal(rig.query<any>("select total from trivia_rounds")[0].total, 1);
  } finally { rig.close(); }
});
