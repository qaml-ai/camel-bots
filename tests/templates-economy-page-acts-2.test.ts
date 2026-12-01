// Economy's page methods against their Discord cards (part 2: moderation limits, settings, stock, AI quota).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PAGE } from "../templates/lib/economy/copy.ts";
import { HIDDEN, SETTINGS } from "../templates/lib/economy/settings.ts";
import { IDS, lastMessage, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import { A, ada, answer, assertLedger, bo, bots, cy, DAY, loaded, lastPress, ok, POWER, type Args } from "./templates-economy-page-seed.ts";
import {
  done, method, options, REAL_MONEY, refuses, registerEconomyActsLifecycle, start, state, stored,
} from "./templates-economy-page-acts-helpers.ts";

registerEconomyActsLifecycle();

test("staff changes respect the owner, bots, role order, the self rule, amount and who owns an Undo", options, async () => {
  const { rig } = await start();
  const give = (member: string, amount: number, words: string, who: PagePerson = "manager") =>
    refuses(rig, "change", { what: "give", member, amount }, words, who);
  bots.add(cy.id);
  try { await give(cy.id, 10, PAGE.bot); } finally { bots.delete(cy.id); }
  rig.roles.set(bo.id, new Set([IDS.roleB]));
  await give(ada.id, 10, "Nobody can change the server's owner.");
  for (const role of [IDS.roleB, IDS.roleC]) {
    rig.roles.set(cy.id, new Set([role]));
    await give(cy.id, 10, "You can only change members whose highest role is below yours.");
  }
  await give(bo.id, 10, PAGE.cantSelf);
  await give(cy.id, 1_000_000_001, PAGE.amount(1), "owner");
  await method(rig, "change", { what: "give", amount: 9, member: cy.id });
  const { undo_id: undo } = answer(rig, "data", "overview", await rig.page("data", "economy_overview", { view: "member", member: cy.id }));
  const args = { what: "undo", member: cy.id, undo };
  await refuses(rig, "change", args, PAGE.undoGone, "manager");
  await method(rig, "change", args);
  await refuses(rig, "change", args, PAGE.undoGone);
  await refuses(rig, "change", { ...args, undo: 9999 }, PAGE.undoGone);
});

test("the item form refuses an invalid price, real money and each role the staff card would refuse", options, async () => {
  const { rig } = await start();
  const save = (extra: Args, words: string, who: PagePerson = "owner") => refuses(rig, "shop", { what: "save", item: 0, name: "Pass", price: 10, ...extra }, words, who);
  await save({ name: " " }, PAGE.needName);
  await save({ price: 0 }, PAGE.price);
  await save({ kind: "role" }, PAGE.needRole);
  const normal = rig.decide;
  rig.decide = async () => { throw Object.assign(new Error("the day's AI budget is out"), { limit: "day" }); };
  try {
    // Answered, not refused: a refusal would undo the day's count of the AI check (and the log line's post count).
    const before = state(rig);
    const run = await method(rig, "shop", { what: "save", item: 0, name: "Gift card", price: 10 });
    assert.equal(done(run), PAGE.notSaved(REAL_MONEY));
    assert.deepEqual(state(rig), before);
    assert.ok(run.calls.some(c => c.method === "send" && c.args[0] === IDS.levels));
  } finally { rig.decide = normal; }
  const pick = (id: string) => ({ kind: "role", economy_role: id });
  rig.botRole = { id: "400000000000000088", name: "camel", position: 7 };
  await save(pick(IDS.roleC), "I can't give @Gold. My role must be above it, and I need Manage Roles.");
  rig.botRole = undefined;
  await save(pick(POWER), "@Steward has staff powers (Manage Messages), so the shop can't sell it. Pick a role without staff powers.");
  rig.roles.set(bo.id, new Set([IDS.roleB]));
  await save(pick(IDS.roleC), "@Gold isn't below your highest role, so you can't put it in the shop. Pick a role below yours.", "manager");
  rig.exec("insert into core_settings(guild,module,value) values(?,'core',?) on conflict(guild,module) do update set value=excluded.value", A, JSON.stringify({ staffRoles: [IDS.roleC] }));
  await save(pick(IDS.roleC), "@Gold is one of the bot's staff roles, so the shop can't sell it. Pick another role.");
  await method(rig, "settings", { form: "channels", was: await loaded(rig) });
  await save({ kind: "request" }, "Pick a request or log channel in /settings first, so I can tell staff.");
});

test("Done, job pay, the job cap, role pay and boost choices are checked on each press", options, async () => {
  const { rig, requests } = await start();
  const staff = (args: Args, words: string) => refuses(rig, "staff", args, words);
  await staff({ what: "done", request: 9999 }, PAGE.requestGone);
  await staff({ what: "done", request: requests.done[0] }, PAGE.requestDone);
  const job = { what: "job", job: 0, name: "Courier", low: 5, high: 10 };
  await staff({ ...job, name: "" }, PAGE.jobName);
  await staff({ ...job, high: 1.5 }, PAGE.jobPay);
  rig.exec(`with recursive n(i) as (values(3) union all select i+1 from n where i<25)
    insert into economy_jobs(guild_id,id,name,pay_min,pay_max) select ?,i,'Shift '||i,5,10 from n`, A);
  await staff(job, PAGE.jobs(25));
  await staff({ what: "pay", economy_role: A, coins: 10 }, PAGE.payEveryone);
  await staff({ what: "boost", times: 2.5, length: DAY }, PAGE.boostBad);
  await staff({ what: "boost", times: 2, length: 1234 }, PAGE.boostBad);
});


test("every shown setting stores the value its Discord control stores", options, async () => {
  const { rig: page } = await start(), { rig: card } = await start();
  const messageId = card.lastMessageId(ok(await card.command("settings")));
  ok(await card.click("core:s:go", { messageId, values: ["economy"] }));
  const samples: Record<string, string | number> = { currencyName: "tacos", currencyEmoji: "🌮", dailyAmount: 250, streakBonus: 25, streakMax: 5,
    workMin: 40, workMax: 90, workCooldown: 5400000, chatMin: 2, chatMax: 9, chatCooldown: 45000, chatDailyCap: 150, multiplier: 1.5,
    maxBet: 500, minAccountAge: 20*DAY, newMemberWait: 2*DAY, receiveLimit: 300 };
  const durations: Record<string, string> = { workCooldown: "90m", chatCooldown: "45s", minAccountAge: "20d", newMemberWait: "2d" };
  for (const [key, setting] of Object.entries(SETTINGS)) {
    if ((HIDDEN as readonly string[]).includes(key)) continue;
    let value: unknown, d: Run;
    const field = ["duration", "channel", "channels"].includes(setting.kind) ? `economy_${key}` : key;
    if (setting.kind === "toggle") {
      value = !setting.default;
      d = await card.click(`core:s:flip:economy:${key}`, { messageId });
    } else if (setting.kind === "channel" || setting.kind === "channels") {
      const channel = key === "logChannel" ? IDS.spam : IDS.levels;
      value = setting.kind === "channel" ? channel : [channel];
      d = await card.click(`core:s:set:economy:${key}`, { messageId, values: [channel] });
    } else {
      value = samples[key];
      assert.notEqual(value, undefined, key);
      d = await card.click(`core:s:ask:economy:${key}`, { messageId, modal: setting.kind === "text" ? "core-text" : "core-value",
        fields: { value: durations[key] ?? String(value) } });
    }
    ok(d);
    assert.equal(done(await method(page, "settings", { [field]: value, was: {} })), PAGE.saved);
    assert.deepEqual([stored(page)[key], stored(card)[key]], [value, value], key);
  }
});

test("the settings forms check the money and ranges, save a toggle and clear an omitted channel", options, async () => {
  const { rig } = await start();
  const no = (args: Args, words: string) => refuses(rig, "settings", { ...args, was: {} }, words);
  await no({ dailyAmount: 1_000_001, casino: false }, "Daily coins takes a whole number from 0 to 1,000,000.");
  await no({ currencyName: " " }, PAGE.nameLength);
  await no({ currencyName: "a".repeat(25) }, PAGE.nameLength);
  for (const size of [1,24]) assert.equal(done(await method(rig, "settings", { currencyName: "a".repeat(size), was: {} })), PAGE.saved);
  await no({ currencyEmoji: "taco" }, PAGE.notEmoji);
  await method(rig, "settings", { form: "channels", economy_requestChannel: IDS.spam, was: await loaded(rig) });
  assert.deepEqual([stored(rig).logChannel, stored(rig).requestChannel], [null, IDS.spam]);
  await method(rig, "settings", { casino: false, was: await loaded(rig) });
  const wallet = answer(rig, "data", "me", await rig.page("data", "economy_me"));
  assert.equal(wallet.casino, undefined);
});

// A channel is this server's and of the setting's kind (core.checkSettingIn), even sent without the page's picker:
// the page API checks a picker Field only where this bot's page offers the method (templates-economy-page.test.ts,
// "the web picker …"), and rig.pageAs skips that check. The server's channels are patchHost's (guild A: #general, #log,
// #requests and the voice channel Lounge; guild B: its #general).
const LOG_TAKES = "Log channel takes a channel of this server that the bot can see (text), or none.";
const NO_COINS_TAKES = "No-coin channels takes up to 25 channels of this server that the bot can see.";
/** The Discord reads of a save past camel's own read of the presser's permissions (memberPermissions, the gate's). */
const channelReads = (run: Run) => run.calls.map(c => c.method).filter(method => method !== "memberPermissions");
for (const [where, args, words, reads] of [
  // Not one of the server's listed channels: read on its own (getChannel needs `channels`, which economy hasn't: a no).
  ["the log channel refuses a channel of guild B", { economy_logChannel: IDS.otherGeneral }, LOG_TAKES, ["listChannels", "getChannel"]],
  ["the log channel refuses a voice channel", { economy_logChannel: IDS.lounge }, LOG_TAKES, ["listChannels"]],
  // #log is the log channel already (the seed's), so it takes no read.
  ["the channels form refuses guild B's channel beside one of this server's", { form: "channels", economy_logChannel: IDS.levels, economy_requestChannel: IDS.otherGeneral },
    "Request channel takes a channel of this server that the bot can see (text), or none.", ["listChannels", "getChannel"]],
  ["the no-coin channels refuse a channel of guild B among this server's", { economy_noCoinChannels: [IDS.general, IDS.otherGeneral] }, NO_COINS_TAKES, ["listChannels", "getChannel"]],
] as const) test(`${where}, and nothing is saved`, options, async () => {
  const { rig } = await start();
  const run = await refuses(rig, "settings", { ...args, was: {} }, words);
  assert.deepEqual(channelReads(run), reads);
});

test("a channel of this server saves after one read of the server's channels, one left empty is cleared with no read of its own, and one left as it is costs none", options, async () => {
  const { rig } = await start();
  const saved = await method(rig, "settings", { economy_logChannel: IDS.general, was: await loaded(rig) });
  assert.deepEqual(channelReads(saved), ["listChannels"]);
  // The log channel left empty is cleared (no read); the request channel that changes, one read.
  const cleared = await method(rig, "settings", { form: "channels", economy_requestChannel: IDS.general, was: await loaded(rig) });
  assert.deepEqual(channelReads(cleared), ["listChannels"]);
  const channels = await method(rig, "settings", { economy_noCoinChannels: [IDS.general, IDS.spam], economy_casinoChannels: [IDS.general], was: await loaded(rig) });
  assert.deepEqual(channelReads(channels), ["listChannels", "listChannels"]);
  // The same channels again with one more: only the new one is looked up, in one read.
  const more = await method(rig, "settings", { economy_noCoinChannels: [IDS.general, IDS.spam, IDS.levels], economy_casinoChannels: [IDS.general], was: await loaded(rig) });
  assert.deepEqual(channelReads(more), ["listChannels"]);
  const now = stored(rig);
  assert.deepEqual([now.logChannel, now.requestChannel, now.noCoinChannels, now.casinoChannels], [null, IDS.general, [IDS.general, IDS.spam, IDS.levels], [IDS.general]]);
});

test("a settings form left open in another tab saves only what was changed in it", options, async () => {
  const { rig } = await start();
  // The tab opens, then /settings changes Daily coins and the log channel.
  const was = await loaded(rig);
  const messageId = rig.lastMessageId(ok(await rig.command("settings")));
  ok(await rig.click("core:s:go", { messageId, values: ["economy"] }));
  ok(await rig.click("core:s:ask:economy:dailyAmount", { messageId, modal: "core-value", fields: { value: "250" } }));
  ok(await rig.click("core:s:set:economy:logChannel", { messageId, values: [IDS.general] }));
  assert.deepEqual([stored(rig).dailyAmount, stored(rig).logChannel], [250, IDS.general]);
  // The old tab's Daily form, with only the streak bonus changed, still sends the daily coins it showed.
  assert.equal(done(await method(rig, "settings", { dailyAmount: was.dailyAmount, streakBonus: 25, streakMax: was.streakMax, was })), PAGE.saved);
  // Its Channels form, with only the request channel changed, still sends the log channel it showed.
  assert.equal(done(await method(rig, "settings", { form: "channels", economy_logChannel: was.economy_logChannel, economy_requestChannel: IDS.general, was })), PAGE.saved);
  // And a field it showed empty and left empty stays as /settings has it.
  ok(await rig.click("core:s:set:economy:noCoinChannels", { messageId, values: [IDS.spam] }));
  assert.equal(done(await method(rig, "settings", { chatMin: was.chatMin, chatMax: 8, economy_chatCooldown: was.economy_chatCooldown, chatDailyCap: was.chatDailyCap,
    economy_noCoinChannels: was.economy_noCoinChannels, was })), PAGE.saved);
  const now = stored(rig);
  assert.deepEqual([now.dailyAmount, now.streakBonus, now.logChannel, now.requestChannel, now.chatMax, now.noCoinChannels], [250, 25, IDS.general, IDS.general, 8, [IDS.spam]]);
  // A form sent as it loaded changes nothing; a call without what its form loaded, or with a field no form has, is refused.
  const fresh = await loaded(rig);
  assert.equal(done(await method(rig, "settings", { dailyAmount: fresh.dailyAmount, streakBonus: fresh.streakBonus, streakMax: fresh.streakMax, was: fresh })), PAGE.nothingChanged);
  assert.deepEqual(stored(rig), now);
  await refuses(rig, "settings", { dailyAmount: 300 }, PAGE.reload);
  const before = state(rig);
  const odd = await rig.pageAs("owner", "method", "economy_settings", { dailyAmount: 300, was: { ...fresh, seeded: true } });
  assert.deepEqual([odd.outcome.ok, odd.outcome.reason], [false, "request"]);
  assert.deepEqual(state(rig), before);
});

test("an item's window saves its stock only when staff changed it, so what sold while it was open stays sold", options, async () => {
  const { rig, items } = await start();
  const item = items.Postcard!;
  const row = () => rig.query<{ stock: number | null; sold: number }>("select stock, sold from economy_items where guild_id=? and id=?", A, item)[0]!;
  const open = async () => answer(rig, "data", "records", await rig.page("data", "economy_records", { view: "item", item }));
  rig.exec("update economy_items set stock=5 where guild_id=? and id=?", A, item);
  const window = await open();
  // The form as the window sends it: its defaults, and the stock it loaded.
  const form = { item, what: "save", name: window.name, price: window.price, kind: window.kind, description: "From the harbor.", reply: window.reply,
    limit: window.limit, stock: window.stock, stock_was: window.stock };
  assert.equal(form.stock, 5);
  for (let i = 0; i < 3; i++) {
    lastPress(rig, cy.id);
    await method(rig, "item", { what: "buy", item, price: 25 }, "member");
  }
  assert.deepEqual(row(), { stock: 2, sold: 3 });
  assert.equal(done(await method(rig, "shop", form)), PAGE.saved);
  assert.deepEqual(row(), { stock: 2, sold: 3 });
  assert.equal(rig.query("select description from economy_items where guild_id=? and id=?", A, item)[0]!.description, "From the harbor.");
  // Changed in the form, it is what staff typed.
  assert.equal(done(await method(rig, "shop", { ...form, stock: 10 })), PAGE.saved);
  assert.deepEqual(row(), { stock: 10, sold: 3 });
  // With no limit loaded (the window sends none), an empty field keeps no limit, and a number sets one.
  rig.exec("update economy_items set stock=null where guild_id=? and id=?", A, item);
  assert.equal((await open()).stock, undefined);
  const { stock: _stock, stock_was: _was, ...unlimited } = form;
  assert.equal(done(await method(rig, "shop", unlimited)), PAGE.saved);
  assert.deepEqual(row(), { stock: null, sold: 3 });
  assert.equal(done(await method(rig, "shop", { ...unlimited, stock: 7 })), PAGE.saved);
  assert.deepEqual(row(), { stock: 7, sold: 3 });
  assertLedger(rig);
});

test("staff saves get 30 AI uses a server a day, card and page together; past them, the word list and the plain line, said so", options, async () => {
  const { rig } = await start();
  let decides = 0, ais = 0;
  const deciding = (noul: number) => (async (request: { questions: object } | { items: Array<{ questions: object }> }) => {
    decides++;
    const one = (item: { questions: object }) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul", noul }])) });
    return "items" in request ? { results: request.items.map(one) } : one(request);
  }) as TemplateRig["decide"];
  rig.decide = deciding(0.01);
  rig.ai = (async () => { ais++; return { text: "", json: { lines: ["Swept the docks for {coins}."] } }; }) as TemplateRig["ai"];
  const counts = () => rig.query<{ key: string; value: string }>("select key, value from kv where key like 'economy:ai:%' order by key").map(r => [r.key, Number(r.value)]);
  const save = async (name: string, who: PagePerson = "owner") => done(await method(rig, "shop", { what: "save", item: 0, name, price: 10 }, who));
  const job = async (name: string) => done(await method(rig, "staff", { what: "job", job: 0, name, low: 5, high: 9 }));
  // The seed's 14 new items each had one check.
  const [[key]] = counts() as [[string, number]];
  assert.match(String(key), new RegExp(`^economy:ai:${A}:\\d+$`));
  assert.deepEqual(counts(), [[key, 14]]);
  // A real-money item is answered, not refused, so its check stays counted.
  rig.decide = deciding(0.99);
  assert.equal(await save("Robux pack"), PAGE.notSaved(REAL_MONEY));
  assert.deepEqual([counts(), decides, rig.query("select count(*) as n from economy_items where guild_id=? and name='Robux pack'", A)[0]!.n], [[[key, 15]], 1, 0]);
  rig.decide = deciding(0.01);
  assert.equal(await job("Docker"), PAGE.jobSaved("Docker"));
  assert.deepEqual([counts(), ais], [[[key, 16]], 1]);
  rig.exec("update kv set value='29' where key=?", key);
  assert.equal(await save("Lantern"), PAGE.added("Lantern"));
  assert.deepEqual([counts(), decides], [[[key, 30]], 2]);
  // Past 30: no AI, and the done words say what was used instead.
  assert.equal(await save("Lamp"), PAGE.added("Lamp") + PAGE.cappedItem);
  assert.equal(await save("Nitro gift"), PAGE.notSaved(REAL_MONEY));
  assert.equal(await job("Lighthouse keeper"), PAGE.jobSaved("Lighthouse keeper") + PAGE.cappedJob);
  assert.equal(rig.query("select lines from economy_jobs where guild_id=? and name='Lighthouse keeper'", A)[0]!.lines, "");
  const messageId = rig.lastMessageId(ok(await rig.command("coins manage")));
  const item = ok(await rig.click("economy:mi:new:form", { messageId, modal: "economy-item", fields: { name: "Bell", price: "10" } }));
  assert.match(JSON.stringify(lastMessage(item)), /Added Bell to the shop\..*Today's AI for staff saves is used up, so a word list checked its words instead\./);
  const shift = ok(await rig.click("economy:mj:new", { messageId, modal: "economy-job", fields: { name: "Ferryman", min: "10", max: "20" } }));
  assert.match(JSON.stringify(lastMessage(shift)), /Saved Ferryman\. Today's AI for staff saves is used up, so it has a plain line\./);
  assert.deepEqual([counts(), decides, ais], [[[key, 30]], 2, 1]);
  // Another server has its own.
  ok(await rig.command("coins richest", {}, { guild: IDS.guildB, channel: IDS.otherGeneral }));
  assert.equal(await save("Lantern", "otherServer"), PAGE.added("Lantern"));
  assert.equal(decides, 3);
  // The next day starts again, and its first use clears the day before.
  const day = Number(String(key).split(":").pop()), yesterday = `economy:ai:${A}:${day - 1}`;
  rig.exec("update kv set key=? where key=?", yesterday, key);
  assert.equal(await save("Candle"), PAGE.added("Candle"));
  assert.equal(decides, 4);
  assert.deepEqual(counts().filter(([k]) => String(k).startsWith(`economy:ai:${A}:`)), [[key, 1]]);
  // The day is UTC's, so changing the server's time zone starts no fresh count, and a later day's count is never cleared.
  assert.equal(day, Math.floor(Date.now() / 86_400_000), "the key is today's UTC day");
  const later = `economy:ai:${A}:${day + 1}`;
  rig.exec("insert into kv (key, value) values (?, ?)", later, "30");
  rig.exec("delete from kv where key=?", key);
  assert.equal(await save("Torch"), PAGE.added("Torch"));
  assert.ok(counts().some(([k, n]) => k === later && n === 30), "a later day's count stays");
});

test("a buyer who left mid-press takes nothing off sale: no refused mark and no staff problem, and the next buyer is asked of Discord", options, async () => {
  const { rig, items } = await start();
  rig.refuseRoles.set(IDS.roleC, "Unknown Member");
  const args = { what: "buy", item: items.Gold, price: 650 }, key = `economy:refused:${A}:${IDS.roleC}`;
  const first = await method(rig, "item", args, "member");
  assert.equal(typeof done(first), "string");
  assert.equal(rig.query("select value from kv where key=?", key).length, 0, "no mark");
  rig.refuseRoles.delete(IDS.roleC);
  lastPress(rig, cy.id);
  const next = await method(rig, "item", args, "member");
  assert.ok(next.calls.some(c => c.method === "addRole"), "Discord is asked again");
  assertLedger(rig);
});
