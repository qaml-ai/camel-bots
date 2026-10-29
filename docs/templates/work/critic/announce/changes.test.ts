import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { checkBot, components, IDS, lastMessage, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const G = IDS.guildA;
const ok = (run: any) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
async function rigOf(files: any) {
  const c = await checkBot(files, { pool });
  console.log("check:", JSON.stringify({ problems: c.problems, warnings: c.warnings, own: c.bundleBytes, commands: c.commands?.characters }));
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?)", G, JSON.stringify({ timezone: "America/New_York" }));
  return rig;
}
const swap = (files: any, path: string, from: RegExp, to: string) => { const before = files[path]; files[path] = before.replace(from, to); assert.notEqual(files[path], before, `${path}: ${from}`); };

test("change 3: DMS = true", { timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  swap(files, "lib/announce/config.ts", /export const DMS = false;/, "export const DMS = true;");
  const rig = await rigOf(files);
  try {
    const r = await rig.command("announce remind", { when: "in 1 hour", what: "stretch", privately: true }, { user: cy }); ok(r);
    console.log("DMS remind reply:", textOf(lastMessage(r)).split("\n")[0]);
    rig.exec("update core_timers set due = ? where module = 'announce'", Date.now() - 1);
    const f = await rig.schedule("core:timer"); ok(f);
    console.log("DMS fired actions:", f.actions.map((a: any) => a.type), f.calls.map((c: any) => c.method).filter((m: string) => m === "dm"));
    console.log("manifest messages flag:", JSON.stringify(rig.manifest?.messages ?? "(n/a)"));
  } finally { rig.close(); }
});

test("change 6: remind 2 hours before events", { timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["events"]);
  swap(files, "lib/events/config.ts", /"1h": "1 hour before",/, `"1h": "1 hour before", "2h": "2 hours before",`);
  swap(files, "lib/events/settings.ts", /"1h": \[3_600_000\],/, `"1h": [3_600_000], "2h": [7_200_000],`);
  const rig = await rigOf(files);
  try {
    const pv = await rig.click("plan", { modal: "events-event", fields: { title: "Raid", when: "in 5 hours", where: "", details: "", spots: "" } }); ok(pv);
    const d = components(lastMessage(pv)).map((x: any) => /^events:e:(\d+):/.exec(String(x.customId))?.[1]).find(Boolean)!;
    ok(await rig.click(`events:e:${d}:remind`, { messageId: rig.lastMessageId(pv), values: ["2h"] }));
    const posted = await rig.click(`events:e:${d}:post`, { messageId: rig.lastMessageId(pv) }); ok(posted);
    const ev = rig.query("select starts_at, next_step, next_at, remind from events_events where id = 1")[0];
    console.log("2h reminder:", ev.remind, ev.next_step, Math.round((ev.starts_at - ev.next_at) / 60000), "min before; card footer:", textOf(sends(posted)[0].message).split("\n").pop());
  } finally { rig.close(); }
});

test("change 7: HOSTS = [] (members host events); a member then uses manage on someone else's event", { timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["events"]);
  swap(files, "lib/events/config.ts", /export const HOSTS = \["manageMessages"\] as const;/, "export const HOSTS = [] as const;");
  const rig = await rigOf(files);
  try {
    const pv = await rig.click("plan", { modal: "events-event", fields: { title: "Ada's raid", when: "in 5 hours", where: "", details: "", spots: "" } }); ok(pv);
    const d = components(lastMessage(pv)).map((x: any) => /^events:e:(\d+):/.exec(String(x.customId))?.[1]).find(Boolean)!;
    ok(await rig.click(`events:e:${d}:post`, { messageId: rig.lastMessageId(pv) }));
    const m = await rig.command("events manage", {}, { user: bo }); ok(m);
    console.log("Bo (member) manage:", m.outcome.reason ?? "ran", textOf(lastMessage(m)).split("\n").slice(0, 2).join(" / "));
    const pick = await rig.click("events:pick", { messageId: rig.lastMessageId(m), values: ["1"], user: bo }); ok(pick);
    const cancel = components(lastMessage(pick)).find((c: any) => /:cancel:s$/.test(String(c.customId)));
    console.log("Bo sees host buttons:", components(lastMessage(pick)).map((c: any) => c.customId).join(", "));
    const conf = await rig.click(String(cancel.customId), { messageId: rig.lastMessageId(m), user: bo }); ok(conf);
    const yes = components(lastMessage(conf)).find((c: any) => /:cancel1:s$/.test(String(c.customId)));
    const done = await rig.click(String(yes.customId), { messageId: rig.lastMessageId(conf), user: bo }); ok(done);
    console.log("after Bo's cancel, Ada's event state:", rig.query("select state from events_events where id = 1")[0].state);
  } finally { rig.close(); }
});
