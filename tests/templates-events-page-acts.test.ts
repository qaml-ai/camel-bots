// The same event in two rigs: Discord's actual button in one, the page method in the other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { PAGE, TEXT } from "../templates/lib/events/config.ts";
import { nextRepeat } from "../templates/lib/core/time.ts";
import { components, IDS, lastMessage, textOf, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import { ADA, BO, CY, DAY, G, HERE, HOUR, MINUTE, NY, answered, atDoor, call, data, drain, edits, event, friday, future, insertEvent, ok, patch, plan, press, refused, rule, saveArgs, sends, skip, start, state, typedTime, type Args, type Reply } from "./templates-events-rig.ts";

const options = { skip, timeout: 240_000 };
const words: string[] = [];
async function act(rig: TemplateRig, name: string, args: Args, who: PagePerson = "owner"): Promise<Reply> {
  const reply = await call(rig, name, args, who);
  if (reply.run.outcome.ok) words.push(String(reply.result!.done));
  else if (reply.run.outcome.reason === "refused") words.push(reply.refusal!);
  return reply;
}
async function done(rig: TemplateRig, name: string, args: Args, text: string, who: PagePerson = "owner"): Promise<Run> {
  const reply = await act(rig, name, args, who);
  assert.deepEqual(answered(reply), { done: text });
  return reply.run;
}
async function denied(rig: TemplateRig, name: string, args: Args, text: string): Promise<void> {
  const before = state(rig), reply = await act(rig, name, args);
  refused(reply, text); assert.equal(state(rig), before, "refusal rolls back all durable work");
}

/** Keep scheduled times exact; normalize only clocks and message identities produced independently by each rig. */
function effects(rig: TemplateRig, runs: Run[]) {
  const cards = new Map(rig.query<{ id: number; message_id: string }>("select id, message_id from events_events where message_id is not null").map(r => [r.message_id, `<card ${r.id}>`]));
  const stable = (value: unknown, key = ""): any => {
    if (typeof value === "string") {
      if (/^\s*[\[{]/.test(value)) { try { return stable(JSON.parse(value)); } catch { /* ordinary text */ } }
      let text = value;
      for (const [id, label] of cards) text = text.split(id).join(label);
      return text;
    }
    if (Array.isArray(value)) return value.map(v => stable(v));
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      // Weekly anchor has no effect unless every=2; the typed planner omits that unused value.
      return Object.fromEntries(Object.entries(record).filter(([k]) => !["created_at", "updated_at", "at", "not_before", "until"].includes(k) && !(k === "anchor" && record.kind === "weekly" && record.every !== 2)).map(([k, v]) => [k, stable(v, k)]));
    }
    return value;
  };
  return {
    events: stable(rig.query("select * from events_events order by id")),
    rsvps: stable(rig.query("select * from events_rsvps order by event_id, user_id")),
    emits: rig.query("select * from events_probe order by event, user"),
    queued: stable(rig.query("select module, guild, kind, lane, data from core_queue order by id")),
    timers: stable(rig.query("select module, guild, kind, key, due, data from core_timers where module = 'events' and kind = 'event' order by key")),
    queueTimers: stable(rig.query("select module, guild, kind, key, data from core_timers where module = 'core' and kind = 'queue' order by guild, key")),
    settings: stable(rig.query("select guild, module, value from core_settings order by guild, module")),
    sent: stable(runs.flatMap(sends).map(a => ({ channel: a.channel, message: a.message }))),
    cards: stable(runs.flatMap(edits).filter(a => cards.has(a.messageId)).map(a => ({ messageId: a.messageId, message: a.message }))),
  };
}
type Act = (rig: TemplateRig) => Promise<Run | Run[]>;
async function twins(seed: (rig: TemplateRig) => Promise<void>, card: Act, page: Act, inspect?: (rig: TemplateRig, runs: Run[], side: "card" | "page") => Promise<void> | void) {
  const results: ReturnType<typeof effects>[] = [];
  let before: ReturnType<typeof effects> | undefined;
  for (const [side, action] of [["card", card], ["page", page]] as const) {
    const rig = await start();
    try {
      await seed(rig);
      const initial = effects(rig, []);
      if (before) assert.deepEqual(initial, before, "the twins start with the same rows"); else before = initial;
      const result = await action(rig), runs = Array.isArray(result) ? result : [result];
      runs.forEach(ok);
      results.push(effects(rig, runs));
      await inspect?.(rig, runs, side);
    } finally { rig.close(); }
  }
  assert.deepEqual(results[1], results[0], "the page and card must leave the same rows, cards, queue, timers and emits");
}
function planned(at: number, extra: { spots?: number; weekly?: boolean; details?: string; place?: string } = {}) {
  return async (rig: TemplateRig) => {
    const result = await plan(rig, { title: "Game night", when: typedTime(at), spots: extra.spots === undefined ? "" : String(extra.spots), details: extra.details ?? "", where: extra.place ?? "" });
    assert.ok(result.card);
    if (extra.weekly) patch(rig, 1, { rule: rule(at) });
  };
}
const hostPress = (rig: TemplateRig, action: string, fields?: Record<string, string>) => rig.click(`events:h:1:${action}`, { user: ADA, fields, channel: HERE });
async function cardChange(rig: TemplateRig, fields: Record<string, string>, scope: "one" | "all" = "one"): Promise<Run[]> {
  const run = await hostPress(rig, "change", fields); ok(run);
  const button = components(lastMessage(run)).find(c => new RegExp(`^events:m:\\d+:${scope}$`).test(String(c.customId)));
  if (!button) return [run];
  const changed = await rig.click(String(button.customId)); ok(changed); return [run, changed];
}
async function cardCancel(rig: TemplateRig, what: "this" | "all" | "stop"): Promise<Run[]> {
  if (what === "stop") return [await hostPress(rig, "stop")];
  const confirm = await hostPress(rig, "cancel"); ok(confirm);
  const label = what === "all" ? TEXT.cancelStop : event(rig).rule ? TEXT.cancelThis : TEXT.cancelIt;
  const button = components(lastMessage(confirm)).find(c => c.label === label);
  assert.ok(button, `the card offers ${label}`);
  return [confirm, await rig.click(String(button.customId))];
}

test("going, maybe and can't go match the card, including duplicate answers and one going emit", options, async () => {
  const at = future(), sequence = ["going", "going", "maybe", "no", "going"] as const;
  const messages = ["You're going. I'll ping you 30 minutes before it starts.", TEXT.already, TEXT.markedMaybe, TEXT.notGoing, "You're going. I'll ping you 30 minutes before it starts."];
  await twins(planned(at), async rig => {
    const runs: Run[] = [];
    for (const status of sequence) runs.push(await press(rig, 1, status, CY));
    return runs;
  }, async rig => {
    const runs: Run[] = [];
    for (const [i, status] of sequence.entries()) {
      rig.exec("update events_rsvps set at = at - 10000"); // a changed answer starts a short wait on the page; the card has none
      runs.push(await done(rig, "signup", { event: 1, status }, messages[i]!, "member"));
    }
    return runs;
  }, (rig, runs) => {
    assert.deepEqual(rig.query("select user_id, status, went from events_rsvps"), [{ user_id: CY.id, status: "going", went: 1 }]);
    assert.equal(rig.query("select * from events_probe").length, 1);
    assert.equal(runs.flatMap(edits).length, 4);
  });
});

test("full events wait in order; leaving promotes the first person and queues the spot-opened ping", options, async () => {
  const at = future();
  await twins(async rig => {
    await planned(at, { spots: 1 })(rig);
    ok(await press(rig, 1, "going", ADA));
  }, async rig => [await press(rig, 1, "going", BO), await press(rig, 1, "going", CY), await press(rig, 1, "going", CY), await press(rig, 1, "no", ADA)], async rig => [
    await done(rig, "signup", { event: 1, status: "going" }, "It's full, so you're on the waiting list, number 1. If a spot opens up, you're in and I'll ping you.", "manager"),
    await done(rig, "signup", { event: 1, status: "going" }, "It's full, so you're on the waiting list, number 2. If a spot opens up, you're in and I'll ping you.", "member"),
    await done(rig, "signup", { event: 1, status: "going" }, "It's full, so you're on the waiting list, number 2. If a spot opens up, you're in and I'll ping you.", "member"),
    (rig.exec("update events_rsvps set at = at - 10000"), await done(rig, "signup", { event: 1, status: "no" }, TEXT.notGoing)),
  ], async rig => {
    assert.deepEqual(rig.query("select user_id, status from events_rsvps order by user_id"), [{ user_id: ADA.id, status: "no" }, { user_id: BO.id, status: "going" }, { user_id: CY.id, status: "waiting" }]);
    const sent = (await drain(rig)).flatMap(sends).map(s => textOf(s.message)).join("\n");
    assert.match(sent, new RegExp(`🎟️ <@${BO.id}> A spot opened up\\. You're going to \\*\\*Game night\\*\\*`));
    assert.ok(!sent.includes(`<@${CY.id}>`));
  });
});

for (const status of ["going", "maybe", "no"] as const) test(`host answers ${status} for someone else exactly as that person's card press`, options, async () => {
  const at = future(), text = status === "going" ? PAGE.addedGoing("Cy") : status === "maybe" ? PAGE.addedMaybe("Cy") : PAGE.addedNo("Cy");
  await twins(planned(at), rig => press(rig, 1, status, CY), rig => done(rig, "host", { event: 1, action: "answer", events_member: CY.id, status }, text));
});

test("host answers respect capacity and report unchanged going and waiting answers", options, async () => {
  const rig = await start(), at = future();
  try {
    await planned(at, { spots: 1 })(rig);
    await done(rig, "host", { event: 1, action: "answer", events_member: BO.id }, PAGE.addedGoing("Bo"));
    await done(rig, "host", { event: 1, action: "answer", events_member: BO.id }, PAGE.alreadyGoing("Bo"));
    await done(rig, "host", { event: 1, action: "answer", events_member: CY.id }, PAGE.addedWaiting("Cy", 1));
    await done(rig, "host", { event: 1, action: "answer", events_member: CY.id }, PAGE.alreadyWaiting("Cy"));
    assert.equal(rig.query("select * from events_probe").length, 1);
  } finally { rig.close(); }
});

for (const kind of ["once", "weekly", "fortnightly", "days"] as const) test(`save posts ${kind} with the planner's words, row and timer`, options, async () => {
  const inputAt = friday() + (kind === "days" ? DAY : 0), repeat = kind === "days" ? "weekly" : kind;
  const at = kind === "days" ? nextRepeat({ kind: "weekly", days: [1, 5], time: "20:00" }, inputAt - 1, NY) : inputAt;
  const phrase = typedTime(inputAt) + (kind === "once" ? "" : kind === "days" ? " every monday and friday" : kind === "weekly" ? " weekly" : " every other week");
  await twins(async () => {}, async rig => (await plan(rig, { title: "Game night", when: phrase, where: "The lounge", details: "Bring snacks", spots: "8" })).posted,
    rig => done(rig, "save", saveArgs(inputAt, { place: "The lounge", details: "Bring snacks", spots: 8, repeat, events_days: kind === "days" ? ["5", "1", "5"] : [] }), PAGE.posted),
    (rig, runs) => {
      const row = event(rig);
      assert.deepEqual([row.title, row.starts_at, row.ends_at, row.spots, row.host_id, row.channel_id, row.series_id], ["Game night", at, at + 2 * HOUR, 8, ADA.id, HERE, 1]);
      assert.equal(row.next_step, "r1"); assert.equal(row.next_at, at - 30 * MINUTE);
      assert.deepEqual(rig.query("select due from core_timers where module = 'events' and kind = 'event' and key = '1'"), [{ due: at - 30 * MINUTE }]);
      const posted = textOf(sends(runs[0]!)[0]!.message);
      assert.match(posted, /Game night/); assert.match(posted, /The lounge/); assert.match(posted, /Bring snacks/);
      assert.match(posted, /Spots 8/); assert.match(posted, /Hosted by Ada.*Event #1/); assert.match(posted, /Nobody's going yet\. Be the first\./);
      if (kind === "once") assert.equal(row.rule, null);
      else {
        const found = JSON.parse(row.rule!); assert.equal(found.kind, "weekly"); assert.equal(found.time, "20:00");
        assert.deepEqual(found.days, kind === "days" ? [1, 5] : [5]);
        if (kind === "fortnightly") { assert.equal(found.every, 2); assert.equal(found.anchor, at); }
      }
    });
});

test("new plans refuse a past start, over a year, no name, no channel and the fiftieth-event cap", options, async () => {
  const rig = await start(), at = future();
  try {
    await denied(rig, "save", saveArgs(Date.now() - DAY), PAGE.past);
    await denied(rig, "save", saveArgs(Date.now() + 367 * DAY), PAGE.far);
    await denied(rig, "save", saveArgs(at, { title: "   " }), PAGE.needName);
    const { events_channel: _, ...noChannel } = saveArgs(at);
    await denied(rig, "save", noChannel, PAGE.needChannel);
    for (let i = 1; i <= 50; i++) insertEvent(rig, i, { starts_at: at + i * HOUR, ends_at: at + (i + 2) * HOUR });
    await denied(rig, "save", saveArgs(at), PAGE.tooMany);
    assert.equal(rig.query("select * from events_events").length, 50);
  } finally { rig.close(); }
});

for (const scope of ["one", "all"] as const) test(`edit ${scope} matches the card's weekly move and pings those going`, options, async () => {
  const at = friday(), moved = at + DAY;
  await twins(async rig => { await planned(at, { weekly: true, details: "Keep these details" })(rig); ok(await press(rig, 1, "going", CY)); },
    rig => cardChange(rig, { title: "Moved game", when: typedTime(moved, HOUR), where: "New lounge", spots: "4" }, scope),
    rig => done(rig, "save", saveArgs(moved, { event: 1, title: "Moved game", events_length: HOUR, place: "New lounge", spots: 4, details: "Keep these details", scope }), PAGE.changed),
    async rig => {
      const row = event(rig), repeat = JSON.parse(row.rule!);
      assert.deepEqual([row.starts_at, row.ends_at, row.place, row.spots, row.details], [moved, moved + HOUR, "New lounge", 4, "Keep these details"]);
      assert.deepEqual(repeat.days, scope === "all" ? [6] : [5]);
      assert.equal(row.series_at, scope === "all" ? null : at);
      assert.equal(row.series_len, scope === "all" ? null : 2 * HOUR);
      const sent = (await drain(rig)).flatMap(sends).map(a => textOf(a.message)).join("\n");
      assert.match(sent, /Moved game\*\* moved to/); assert.ok(sent.includes(`<@${CY.id}>`));
    });
});

test("saving the same minute neither moves nor pings, even when seconds were stored", options, async () => {
  const at = friday() + 37_123;
  await twins(async rig => {
    await planned(Math.floor(at / MINUTE) * MINUTE, { weekly: true })(rig);
    patch(rig, 1, { starts_at: at, ends_at: at + 2 * HOUR }); ok(await press(rig, 1, "going", CY));
  }, rig => cardChange(rig, { title: "Renamed" }), rig => done(rig, "save", saveArgs(at, { event: 1, title: "Renamed" }), PAGE.changed), (rig) => {
    assert.equal(event(rig).starts_at, at); assert.equal(event(rig).series_at, null);
    assert.equal(rig.query("select * from core_queue").length, 0);
  });
});

test("omitted place, details and spots remove them; more spots promote the waiting list", options, async () => {
  const at = future();
  for (const remove of [false, true]) await twins(async rig => {
    await planned(at, { spots: 1, place: "Old lounge", details: "Old details" })(rig);
    ok(await press(rig, 1, "going", ADA)); ok(await press(rig, 1, "going", CY));
  }, rig => cardChange(rig, remove ? { where: "none", details: "none", spots: "none" } : { spots: "2" }),
    rig => done(rig, "save", saveArgs(at, { event: 1, ...(remove ? {} : { place: "Old lounge", details: "Old details", spots: 2 }) }), PAGE.changed), async rig => {
      assert.equal(event(rig).spots, remove ? null : 2);
      assert.equal(event(rig).place, remove ? "" : "Old lounge"); assert.equal(event(rig).details, remove ? "" : "Old details");
      assert.equal(rig.query("select * from events_rsvps where status = 'going'").length, 2);
      assert.match((await drain(rig)).flatMap(sends).map(s => textOf(s.message)).join("\n"), /A spot opened up/);
    });
});

for (const what of ["this", "all", "stop"] as const) test(`cancel ${what} matches its card button, pings and timers`, options, async () => {
  const at = friday();
  await twins(async rig => { await planned(at, { weekly: true })(rig); ok(await press(rig, 1, "going", CY)); },
    rig => cardCancel(rig, what), rig => done(rig, "cancel", { event: 1, what }, what === "this" ? PAGE.cancelledTold : what === "all" ? PAGE.cancelledAll : PAGE.stopped), async rig => {
      const row = event(rig);
      assert.equal(row.state, what === "stop" ? "scheduled" : "cancelled");
      assert.equal(row.rule === null, what !== "this");
      assert.equal(rig.query("select * from core_timers where module = 'events' and kind = 'event'").length, what === "all" ? 0 : 1);
      if (what === "this") assert.equal(row.next_step, "end");
      const sent = (await drain(rig)).flatMap(sends).map(s => textOf(s.message)).join("\n");
      if (what === "stop") assert.equal(sent, ""); else { assert.match(sent, /Game night\*\* is cancelled/); assert.ok(sent.includes(`<@${CY.id}>`)); }
    });
});

test("Cancel it on a one-off with nobody going has the page's honest done text", options, async () => {
  const at = future();
  await twins(planned(at), rig => cardCancel(rig, "this"), rig => done(rig, "cancel", { event: 1, what: "this" }, PAGE.cancelled), rig => {
    assert.equal(event(rig).next_at, null); assert.equal(event(rig).next_step, null);
  });
});

test("host pings share the card's cooldown, strip role mentions and deliver all 1500 characters", options, async () => {
  const at = future(), message = `Bring <@&${IDS.roleA}> snacks ` + "x".repeat(1500 - `Bring <@&${IDS.roleA}> snacks `.length);
  await twins(async rig => { await planned(at)(rig); ok(await press(rig, 1, "going", CY)); },
    rig => hostPress(rig, "ping", { message }), rig => done(rig, "host", { event: 1, action: "ping", message }, PAGE.pinged), async (rig, _runs, side) => {
      assert.equal(rig.query("select * from core_queue where kind = 'ping'").length, 1);
      if (side === "page") {
        await denied(rig, "host", { event: 1, action: "ping", message: "Again" }, PAGE.pingWait(5));
        rig.exec("update core_cooldowns set until = ? where module = 'events' and name = 'ping'", Date.now() - 1);
        await done(rig, "host", { event: 1, action: "ping", message: "After five minutes" }, PAGE.pinged);
      }
      const sent = (await drain(rig)).flatMap(sends).map(s => textOf(s.message)).join("\n");
      assert.ok(sent.includes(message.replace(/<@&\d+>/g, "@role"))); assert.doesNotMatch(sent, /<@&/); assert.ok(sent.includes(`<@${CY.id}>`));
    });
});

for (const action of ["resume", "repost"] as const) test(`${action} matches the card and recovers paused or deleted cards`, options, async () => {
  const at = friday();
  await twins(async rig => {
    await planned(at, { weekly: true })(rig);
    patch(rig, 1, action === "resume" ? { state: "paused", message_id: null } : { card_gone: 1 });
  }, rig => hostPress(rig, action), rig => done(rig, "host", { event: 1, action }, action === "resume" ? PAGE.resumed : PAGE.cardBack), (rig, runs) => {
    assert.equal(event(rig).state, "scheduled"); assert.equal(event(rig).card_gone, 0); assert.ok(event(rig).message_id);
    assert.equal(runs.flatMap(sends).length, 1);
    assert.doesNotMatch(textOf(sends(runs[0]!)[0]!.message), /<@/);
  });
});

test("a busy repost queues the same retry as the card and says to try again", options, async () => {
  const at = future();
  await twins(async rig => { await planned(at)(rig); patch(rig, 1, { card_gone: 1 }); rig.refuse.set(HERE, "busy, try it again later"); },
    rig => hostPress(rig, "repost"), rig => done(rig, "host", { event: 1, action: "repost" }, PAGE.retrying), async rig => {
      assert.equal(event(rig).card_gone, 1);
      assert.equal(rig.query("select * from core_queue where kind = 'repost'").length, 1);
      rig.refuse.clear(); await drain(rig); assert.equal(event(rig).card_gone, 0);
    });
});

test("settings match Discord's settings buttons and clear the alert channel by omission", options, async () => {
  await twins(async () => {}, async rig => {
    const runs: Run[] = [];
    for (const [key, value] of [["eventChannel", HERE], ["alertChannel", IDS.spam], ["eventReminder", "1h"]]) {
      const run = await rig.click(`core:s:set:events:${key}`, { values: [value!] }); ok(run); runs.push(run);
    }
    return runs;
  }, rig => done(rig, "settings", { events_event_channel: HERE, events_alert_channel: IDS.spam, reminder: "1h" }, PAGE.saved));
  const rig = await start();
  try {
    await done(rig, "settings", { events_event_channel: HERE, events_alert_channel: IDS.spam, reminder: "1h", zone: "Asia/Tokyo" }, PAGE.saved);
    const plannedAt = future(); await done(rig, "save", saveArgs(plannedAt), PAGE.posted);
    await done(rig, "settings", { events_event_channel: HERE, reminder: "15m", zone: "UTC" }, PAGE.saved);
    const overview = await data(rig, "overview");
    assert.deepEqual([overview.event_channel, overview.alert_channel, overview.reminder, overview.zone], [HERE, "", "15m", "UTC"]);
    assert.equal(event(rig).remind, "1h", "existing events keep their own reminder");
    const core = JSON.parse(String(rig.query("select value from core_settings where guild = ? and module = 'core'", G)[0]!.value));
    assert.equal(core.timezone, "UTC");
    assert.deepEqual(rig.query("select keys from events_settings_seen"), [{ keys: '["core.timezone"]' }, { keys: '["core.timezone"]' }], "setGeneral notifies the other modules on each zone change");
    assert.deepEqual(rig.query("select value from kv where key = ?", `events:utc:${G}`), [{ value: "true" }]);
    await denied(rig, "settings", { events_event_channel: IDS.levels, zone: "Not/AZone" }, PAGE.badZone);
    await denied(rig, "settings", { reminder: "soon" }, PAGE.reload);
  } finally { rig.close(); }
});

test("save and settings map every failed channel check to exact page words without keeping writes", options, async () => {
  const rig = await start(), at = future();
  try {
    for (const [error, expected] of [
      [`this bot isn't added to channel ${HERE}: add it there with /camel add, or pick one of its channels`, PAGE.notAdded],
      ["Missing Access (50001)", PAGE.noAccess], ["Unknown Channel (10003)", PAGE.channelGone], ["slow down: check", PAGE.busy],
    ]) {
      rig.refusals.set(`fetchMessages:${HERE}`, error!);
      await denied(rig, "save", saveArgs(at), expected!);
      await denied(rig, "settings", { events_event_channel: HERE, reminder: "1h", zone: "UTC" }, expected!);
      await denied(rig, "settings", { events_alert_channel: HERE }, expected!);
      assert.equal(rig.query("select * from events_events").length, 0);
    }
    rig.refusals.clear();
    // Validate all channels before writing any of the settings or the general time zone.
    rig.refusals.set(`fetchMessages:${IDS.spam}`, "Missing Access (50001)");
    await denied(rig, "settings", { events_event_channel: HERE, events_alert_channel: IDS.spam, zone: "UTC", reminder: "none" }, PAGE.noAccess);
  } finally { rig.close(); }
});

test("failed posts, resumes and reposts have plain, exact refusals", options, async () => {
  const rig = await start(), at = friday();
  try {
    for (const [error, expected] of [["Missing Permissions (50013)", PAGE.postFailed], ["busy, try it again later", PAGE.busy]]) {
      rig.refuse.set(HERE, error!); await denied(rig, "save", saveArgs(at), expected!);
    }
    rig.refuse.clear(); await planned(at, { weekly: true })(rig);
    patch(rig, 1, { card_gone: 1 }); rig.refuse.set(HERE, "Missing Permissions (50013)");
    await denied(rig, "host", { event: 1, action: "repost" }, PAGE.repostFailed);
    patch(rig, 1, { state: "paused", message_id: null });
    await denied(rig, "host", { event: 1, action: "resume" }, PAGE.resumeFailed);
    rig.refuse.clear(); rig.refusals.set(`fetchMessages:${HERE}`, "Missing Access (50001)");
    await denied(rig, "host", { event: 1, action: "resume" }, PAGE.resumeFailed);
  } finally { rig.close(); }
});

test("missing, ended and cancelled events refuse stale actions in exact words", options, async () => {
  const rig = await start(), at = future();
  try {
    for (const [id, stateName] of [[1, "ended"], [2, "cancelled"]] as const) insertEvent(rig, id, { state: stateName, starts_at: Date.now() - 3 * HOUR, ends_at: Date.now() - HOUR });
    for (const [id, text] of [[1, PAGE.over], [2, PAGE.wasCancelled], [999, PAGE.gone]] as const) {
      for (const [name, args] of [
        ["save", saveArgs(at, { event: id })], ["cancel", { event: id, what: "this" }], ["signup", { event: id, status: "going" }],
        ["host", { event: id, action: "answer", events_member: CY.id }], ["host", { event: id, action: "ping", message: "Hello" }],
      ] as Array<[string, Args]>) await denied(rig, name, args, name === "signup" ? PAGE.gone : text); // signup: one answer for a missing and a closed event
    }
  } finally { rig.close(); }
});

test("one-off and multi-day edits, stale host choices and invalid forms refuse exactly", options, async () => {
  const rig = await start(), at = friday();
  try {
    await planned(at)(rig);
    for (const what of ["all", "stop"]) await denied(rig, "cancel", { event: 1, what }, PAGE.noRepeat);
    await denied(rig, "save", saveArgs(at, { event: 1, scope: "all" }), PAGE.noRepeat);
    patch(rig, 1, { rule: rule(at, [1, 5]) });
    await denied(rig, "save", saveArgs(at, { event: 1, scope: "all" }), PAGE.onlyThis);
    await denied(rig, "host", { event: 1, action: "resume" }, PAGE.notPaused);
    await denied(rig, "host", { event: 1, action: "repost" }, PAGE.cardUp);
    await denied(rig, "host", { event: 1, action: "ping", message: "Hello" }, PAGE.nobodyGoing);
    await denied(rig, "host", { event: 1, action: "ping", message: " " }, PAGE.writeMessage);
    atDoor(await act(rig, "host", { event: 1, action: "ping", message: "x".repeat(1501) }));
    await denied(rig, "save", saveArgs(at, { events_start: "tomorrow" }), PAGE.reload);
    await denied(rig, "host", { event: 1, action: "answer" }, PAGE.reload);
    await denied(rig, "settings", { events_event_channel: "not a channel" }, "Events channel takes a channel, or none.");
    rig.inServer.set(`${G}:${CY.id}`, null);
    await denied(rig, "host", { event: 1, action: "answer", events_member: CY.id }, PAGE.notMember);
    rig.inServer.delete(`${G}:${CY.id}`);
    const original = RecordingDiscordHost.prototype.fetchMember;
    try {
      RecordingDiscordHost.prototype.fetchMember = async function (guild, user) { return { ...await original.call(this, guild, user), bot: user === CY.id }; };
      await denied(rig, "host", { event: 1, action: "answer", events_member: CY.id }, PAGE.botMember);
    } finally { RecordingDiscordHost.prototype.fetchMember = original; }
  } finally { rig.close(); }
});

test("every collected refusal and done is a short sentence without Discord markup or bare ids", options, () => {
  assert.ok(words.length >= 75, `only ${words.length} answers collected`);
  for (const text of words) {
    assert.ok(text.trim().length > 0 && text.length <= 200, text);
    assert.doesNotMatch(text, /<@|<#|<t:|<\/|\d{15,}/);
    assert.match(text, /[.!?]$/);
    for (const sentence of text.trim().split(/(?<=[.!?])\s+/)) assert.match(sentence, /[\p{L}\p{N}]/u, text);
  }
});
