import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { components, IDS, lastMessage, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const NY = "America/New_York";
const G = IDS.guildA, NEWS = IDS.levels, ALERTS = IDS.spam;
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const ok = (run: any) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
const sends = (run: any, channel?: string) => run.actions.filter((a: any) => a.type === "send" && (!channel || a.channel === channel));
const edits = (run: any) => run.actions.filter((a: any) => a.type === "edit");
const setSettings = (rig: any, module: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", G, module, JSON.stringify(values));
async function start(from: any = ["announce"], zone: string | null = NY) {
  const rig = await TemplateRig.start(from, pool);
  ok(await rig.command("help"));
  if (zone) setSettings(rig, "core", { timezone: zone });
  return rig;
}
const post = (rig: any, id = 1) => rig.query("select * from announce_posts where guild_id = ? and id = ?", G, id)[0];
async function fire(rig: any, module: string, kind: string, key: string) {
  rig.exec("update core_timers set due = ? where module = ? and kind = ? and key = ?", Date.now() - 1, module, kind, key);
  const run = await rig.schedule("core:timer"); ok(run); return run;
}
async function compose(rig: any, fields: Record<string, string>, at: any = {}) {
  const run = await rig.click("post", { modal: "announce-post", fields: { text: "", title: "", when: "", picture: "", ...fields }, ...at });
  ok(run);
  const draft = components(lastMessage(run)).map((c: any) => /^announce:d:(\d+):/.exec(String(c.customId))?.[1]).find(Boolean)!;
  return { run, draft, id: rig.lastMessageId(run) };
}
const press = (rig: any, p: any, action: string, more: any = {}) => rig.click(`announce:d:${p.draft}:${action}`, { messageId: p.id, ...more });
async function schedule(rig: any, fields: Record<string, string>, channel?: string) {
  const p = await compose(rig, fields);
  if (channel) ok(await press(rig, p, "chan", { values: [channel] }));
  const saved = await press(rig, p, "send"); ok(saved); return saved;
}

test("A. second failure cycle of a post edits the old alert instead of sending a new one", { timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Daily fact", when: "every day 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    const first = await fire(rig, "announce", "post", "1");
    console.log("A first alert sends:", sends(first, ALERTS).length);
    rig.refuse.delete(NEWS);
    const retry = await fire(rig, "announce", "post", "1:retry");
    console.log("A retry worked, edits:", edits(retry).map((e: any) => textOf(e.message)));
    console.log("A after success alert_id:", post(rig).alert_id, "fails:", post(rig).fails);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    const later = await fire(rig, "announce", "post", "1");
    console.log("A next-day failure: new alert sends =", sends(later, ALERTS).length, "edits =", edits(later).map((e: any) => textOf(e.message).slice(0, 90)));
  } finally { rig.close(); }
});

test("B. a code post made before the server has a zone stays in UTC after the zone is set; an every-2-hours code post moves each sweep", { timeout: 90_000 }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  files["lib/announce/config.ts"] = files["lib/announce/config.ts"]!.replace(/(export const CODE_POSTS[^\n]*= )\[\];/,
    `$1[{ key: "morning", guild: "${G}", channel: "${NEWS}", when: "every day 8am", text: "Good morning" }, { key: "often", guild: "${G}", channel: "${NEWS}", when: "every 2 hours", text: "Drink water" }, { key: "bi", guild: "${G}", channel: "${NEWS}", when: "every other friday 8pm", text: "Biweekly" }];`);
  const rig = await start(files, null);
  try {
    ok(await rig.schedule("core:sweep"));
    const rows1 = rig.query("select id, code_key, zone, next_at, rule from announce_posts order by id");
    setSettings(rig, "core", { timezone: NY });
    await new Promise(r => setTimeout(r, 1100));
    ok(await rig.schedule("core:sweep"));
    const rows2 = rig.query("select id, code_key, zone, next_at, rule from announce_posts order by id");
    for (const [a, b] of rows1.map((r: any, i: number) => [r, rows2[i]])) console.log("B", a.code_key, "zone", a.zone, "->", b.zone, "| next_at", new Date(a.next_at).toISOString(), "->", new Date(b.next_at).toISOString());
    const t = rig.query("select key, due from core_timers where module = 'announce' order by key");
    console.log("B timers", t.map((x: any) => `${x.key}@${new Date(x.due).toISOString()}`));
  } finally { rig.close(); }
});

test("C. the sweep fires a one-off that is waiting for its retry, so it gives up early", { timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Movie night poster", when: "tomorrow 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    await fire(rig, "announce", "post", "1");
    await fire(rig, "announce", "post", "1:retry");
    const p = post(rig);
    console.log("C after 2 refusals: fails", p.fails, "state", p.state, "retry due in min", Math.round((rig.query("select due from core_timers where key='1:retry'")[0].due - Date.now()) / 60000));
    rig.exec("update announce_posts set next_at = ?, retry_at = ? where id = 1", Date.now() - 20 * 60_000, Date.now() - 20 * 60_000);
    rig.exec("update core_timers set data = ? where key = '1:retry'", JSON.stringify({ at: Date.now() - 20 * 60_000 }));
    ok(await rig.schedule("core:sweep"));
    await new Promise(r => setTimeout(r, 1200));
    const run = await rig.schedule("core:timer"); ok(run);
    const q = post(rig);
    console.log("C after the sweep (retry still 60 min away): fails", q.fails, "state", q.state, "alert edits", edits(run).map((e: any) => textOf(e.message).slice(0, 120)));
  } finally { rig.close(); }
});

test("D. Change after a refusal: the old retry still posts at the old time", { timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Poster", when: "tomorrow 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    await fire(rig, "announce", "post", "1");
    rig.refuse.delete(NEWS);
    const list = await rig.command("announce posts");
    const ch = await rig.click("announce:p:1:change", { messageId: rig.lastMessageId(list), modal: "announce-edit", fields: { text: "", title: "", picture: "", when: "nov 30 9am" } });
    ok(ch);
    console.log("D after Change: next_at", new Date(post(rig).next_at).toISOString(), "retry_at", post(rig).retry_at);
    const run = await fire(rig, "announce", "post", "1:retry");
    console.log("D retry fired: sends to news", sends(run, NEWS).length, "state", post(rig).state);
  } finally { rig.close(); }
});

test("E. events: Only this one moved earlier makes an extra card; Every week with a plain time doesn't move the series", { timeout: 90_000 }, async () => {
  const rig = await start(["events"]);
  const plan = async (fields: any) => {
    const preview = await rig.click("plan", { modal: "events-event", fields: { title: "", when: "", where: "", details: "", spots: "", ...fields } });
    ok(preview);
    const draft = components(lastMessage(preview)).map((c: any) => /^events:e:(\d+):/.exec(String(c.customId))?.[1]).find(Boolean)!;
    const posted = await rig.click(`events:e:${draft}:post`, { messageId: rig.lastMessageId(preview) }); ok(posted);
    return sends(posted)[0]?.id;
  };
  const fmt = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone: NY, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ms);
  try {
    const card = await plan({ title: "Raid", when: "every sat 8pm" });
    const ev = rig.query("select * from events_events where id = 1")[0];
    console.log("E planned", fmt(ev.starts_at));
    // Only this one: move to Friday (earlier).
    const ch = await rig.click("events:h:1:change", { messageId: card, modal: "events-event", fields: { title: "", when: "fri 8pm", where: "", details: "", spots: "" } }); ok(ch);
    const move = components(lastMessage(ch)).find((c: any) => /:one$/.test(String(c.customId)));
    ok(await rig.click(String(move.customId), { messageId: rig.lastMessageId(ch) }));
    const moved = rig.query("select * from events_events where id = 1")[0];
    console.log("E moved only this one to", fmt(moved.starts_at), "rule", moved.rule);
    rig.exec("update events_events set next_step = 'end', next_at = ?, starts_at = starts_at - 0 where id = 1", Date.now() - 1);
    rig.exec("update core_timers set due = ?, data = ? where module = 'events' and key = '1'", Date.now() - 1, JSON.stringify({ step: "end", at: Date.now() - 1 }));
    ok(await rig.schedule("core:timer"));
    const next = rig.query("select id, starts_at from events_events where id = 2")[0];
    console.log("E next card after the moved Friday:", next && fmt(next.starts_at));
    // Every week with "sun 6pm"
    const card2 = await plan({ title: "Meeting", when: "every mon 6pm" });
    const ch2 = await rig.click("events:h:3:change", { messageId: card2, modal: "events-event", fields: { title: "", when: "tue 6pm", where: "", details: "", spots: "" } }); ok(ch2);
    const all = components(lastMessage(ch2)).find((c: any) => /:all$/.test(String(c.customId)));
    const r = await rig.click(String(all.customId), { messageId: rig.lastMessageId(ch2) }); ok(r);
    const m = rig.query("select starts_at, rule from events_events where id = 3")[0];
    console.log("E Every week to tue 6pm: starts", fmt(m.starts_at), "rule", m.rule);
  } finally { rig.close(); }
});
