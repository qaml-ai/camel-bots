import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { components, IDS, lastMessage, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const G = IDS.guildA, NEWS = IDS.levels;
const ok = (run: any) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const show = (label: string, run: any) => {
  for (const a of run.actions) {
    if (!["send", "reply", "edit"].includes(a.type)) continue;
    const m = a.message ?? a;
    console.log(`\n=== ${label} [${a.type}${a.channel ? " " + a.channel : ""}${m?.ephemeral ? " private" : ""}] (${textOf(m).length} chars)\n${textOf(m)}`);
    const comps = components(m).map((c: any) => `${c.type}:${c.label ?? c.placeholder ?? ""}${c.disabled ? "(off)" : ""}`);
    if (comps.length) console.log("  [", comps.join(" | "), "]");
  }
};
const people = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(400000000000000000n + BigInt(i)), name: `M${i}` }));

for (const size of [3, 150]) test(`day one, ${size} going`, { timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["announce", "events"], pool);
  try {
    ok(await rig.command("help"));
    const c = await rig.click("post", { modal: "announce-post", fields: { text: "Game night is back! Every Friday at 8pm in the Game Night voice channel. Sign up on the event card. @everyone", title: "Game night", when: "", picture: "" } });
    ok(c); if (size === 3) show("composer preview (no zone yet)", c);
    const draft = components(lastMessage(c)).map((x: any) => /^announce:d:(\d+):/.exec(String(x.customId))?.[1]).find(Boolean)!;
    const z = await rig.click(`announce:d:${draft}:zone`, { messageId: rig.lastMessageId(c), values: ["America/New_York"] }); ok(z);
    if (size === 3) show("after zone pick", z);
    const p = await rig.click(`announce:d:${draft}:send`, { messageId: rig.lastMessageId(c) }); ok(p);
    if (size === 3) show("post now", p);
    const pv = await rig.click("plan", { modal: "events-event", fields: { title: "Game night", when: "every friday 8", where: "Game Night voice", details: "Bring snacks. We start with a drawing game.", spots: "200" } });
    ok(pv); if (size === 3) show("plan preview", pv);
    const d2 = components(lastMessage(pv)).map((x: any) => /^events:e:(\d+):/.exec(String(x.customId))?.[1]).find(Boolean)!;
    const posted = await rig.click(`events:e:${d2}:post`, { messageId: rig.lastMessageId(pv) }); ok(posted);
    if (size === 3) show("plan posted", posted);
    const card = sends(posted)[0].id;
    let last: any;
    for (const person of people(size)) { last = await rig.click("events:g:1:going", { messageId: card, user: person }); ok(last); }
    show(`after ${size} going`, last);
    const mb = await rig.click("events:g:1:maybe", { messageId: card, user: { id: IDS.cy, name: "Cy" } }); ok(mb);
    if (size === 3) show("maybe", mb);
    rig.exec("update core_timers set due = ? where module = 'events' and key = '1'", Date.now() - 1);
    rig.exec("update events_events set next_at = next_at");
    const r = await rig.schedule("core:timer"); ok(r); show("reminder", r);
    const who = await rig.click("events:g:1:who", { messageId: card, user: { id: IDS.ada, name: "Ada" } }); ok(who);
    if (size === 3) show("who's going (owner)", who);
    const up = await rig.command("events upcoming"); ok(up); if (size === 3) show("upcoming", up);
    const rem = await rig.command("announce remind", { when: "friday 7:45pm", what: "game night!" }, { user: { id: IDS.cy, name: "Cy" } }); ok(rem);
    if (size === 3) show("remind", rem);
  } finally { rig.close(); }
});
