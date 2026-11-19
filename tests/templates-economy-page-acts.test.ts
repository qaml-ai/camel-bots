// Economy's page methods against their Discord cards. The same purchases, requests, staff changes and settings
// land on two seeded servers. Refusals leave the rows as they were and tell the presser why.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PAGE } from "../templates/lib/economy/copy.ts";
import { HIDDEN, SETTINGS } from "../templates/lib/economy/settings.ts";
import { components, IDS, lastMessage, type PagePerson, type Person, type Run, type TemplateRig } from "./template-harness.ts";
import { A, DAY, MEDAL, POWER, SHOUT, TROPHY, VIP, ada, answer, assertLedger, bo, bots, cy, economyRig, lastPress, loaded, ok, patchHost, pool,
  roles, seed, skip, timedOut, type Args } from "./templates-economy-page-seed.ts";

const options = { skip, timeout: 300_000 };
const restore = patchHost();
const opened: TemplateRig[] = [], refusals: string[] = [];
test.afterEach(() => {
  try {
    for (const rig of opened) for (const run of rig.runs) {
      for (const call of run.calls) {
        assert.ok(!["dm", "kick", "ban"].includes(call.method), call.method);
        if (call.method === "send") assert.ok([IDS.general, IDS.levels, IDS.spam].some(id => id === call.args[0]), "send goes to a guild text channel");
      }
      for (const action of run.actions) {
        if (action.type === "discord") assert.doesNotMatch(action.note, /\bDM(?:ed)?\b/i);
        if (action.type === "send") assert.ok([IDS.general, IDS.levels, IDS.spam].some(id => id === action.channel));
      }
    }
  } finally { for (const rig of opened.splice(0)) rig.close(); }
});
test.after(() => {
  try {
    for (const words of refusals) {
      assert.ok(words.length <= 200, words);
      assert.match(words, /\.$/);
      assert.doesNotMatch(words, /<[@#:]|<t:|\d{15,}|\*\*/);
    }
  } finally { restore(); pool.close(); }
});
async function start() {
  const rig = await economyRig();
  opened.push(rig);
  return { rig, ...await seed(rig) };
}
async function method(rig: TemplateRig, short: string, args: Args, who: PagePerson = "owner") {
  const run = await rig.pageAs(who, "method", `economy_${short}`, args);
  answer(rig, "methods", short, run);
  return run;
}
const done = (run: Run) => (run.outcome.result as { done: string }).done;
const tables = ["members", "days", "log", "items", "roles", "inventory", "requests", "jobs", "pay", "pending", "counters"];
function state(rig: TemplateRig) {
  return Object.fromEntries([
    ...tables.map(t => [t, rig.query(`select * from economy_${t} where guild_id=? order by rowid`, A)] as const),
    ...["settings", "timers", "problems", "queue"].map(t => [`core_${t}`, rig.query(`select * from core_${t} where guild=? order by rowid`, A)] as const),
  ]);
}
const balance = (rig: TemplateRig, user: string) => Number(rig.query("select balance from economy_members where guild_id=? and user_id=?", A, user)[0]?.balance ?? 0);

/** Card confirms have ids of their own, and the two clocks run independently. Keep every amount, duration and grant. */
function twinState(rig: TemplateRig) {
  const rows = state(rig);
  rows.counters = rows.counters.filter(r => r.name !== "pending");
  const normalize = (_key: string, value: unknown): unknown => {
    if (typeof value === "number" && value > 1e12) return "<time>";
    if (typeof value === "string" && value.startsWith("{")) return JSON.parse(value);
    if (typeof value === "string") return value.replace(/<t:\d+:/g, "<t:time:");
    return value;
  };
  return JSON.parse(JSON.stringify({ ...rows, pending: rows.pending.map(({ id, ...rest }) => rest), rolesInDiscord: [...rig.roles].map(([id, held]) => [id, [...held].sort()]) }, normalize));
}
function button(run: Run, prefix: string) {
  const id = components(lastMessage(run)).map(c => String(c.customId)).find(s => s.startsWith(prefix));
  assert.ok(id, prefix);
  return id;
}
async function cardItem(rig: TemplateRig, what: "buy" | "use", item: number, user: Person) {
  const card = ok(await rig.command(what === "buy" ? "coins shop" : "coins items", {}, { user }));
  const messageId = rig.lastMessageId(card);
  const press = ok(await rig.click(`economy:${what}:${item}`, { user, messageId }));
  return ok(await rig.click(button(press, "economy:ok:"), { user, messageId }));
}
function effects(run: Run) {
  // Edits of the private shop or staff card are the card's reply. A request post is a public Discord effect on both.
  const posts = run.calls.filter(c => ["send", "addRole", "removeRole"].includes(c.method) || c.method === "edit" && c.args[0] === IDS.spam);
  return JSON.parse(JSON.stringify(posts).replace(/<t:\d+:/g, "<t:time:"));
}
const roleReads = (run: Run) => run.calls.filter(c => !["send", "addRole", "removeRole"].includes(c.method)).map(c => c.method);
function requestPost(rig: TemplateRig, request: number) {
  const row = rig.query<{ message_id: string }>("select message_id from economy_requests where guild_id=? and id=?", A, request)[0];
  assert.ok(row?.message_id);
  return row.message_id;
}

test("buy, renew, use and mark done have the same ledger, roles and public posts as the buttons", options, async () => {
  const { rig: page, items, requests } = await start(), { rig: card } = await start();
  async function compare(short: string, args: Args, discord: () => Promise<Run>, who: PagePerson = "owner") {
    const p = await method(page, short, args, who), d = ok(await discord());
    assert.deepEqual(effects(p), effects(d), String(args.what));
    assert.deepEqual(twinState(page), twinState(card), String(args.what));
    return p;
  }
  const expiry = (r: TemplateRig) => Number(r.query("select expires_at from economy_roles where user_id=? and role_id=?", cy.id, IDS.roleA)[0]?.expires_at);
  for (const [name, price] of [[MEDAL, 5000], [VIP, 300], [VIP, 300]] as const) {
    for (const r of [page, card]) lastPress(r, cy.id);
    const had = balance(page, cy.id), previous = [expiry(page), expiry(card)], before = Date.now();
    const run = await compare("item", { what: "buy", item: items[name], price }, () => cardItem(card, "buy", items[name]!, cy), "member");
    assert.equal(balance(page, cy.id), had - price);
    assert.ok(run.calls.some(c => c.method === "send" && c.args[0] === IDS.levels));
    if (name === VIP) {
      assert.deepEqual(roleReads(run), ["fetchMember", "listRoles"]);
      assert.deepEqual(run.calls.find(c => c.method === "addRole")?.args.slice(0, 3), [A, cy.id, IDS.roleA]);
      for (const [i, rig] of [page, card].entries()) {
        if (previous[i]) assert.equal(expiry(rig), previous[i]! + 7 * DAY);
        else assert.ok(expiry(rig) >= before + 7 * DAY && expiry(rig) <= Date.now() + 7 * DAY);
      }
    }
  }
  for (const rig of [page, card]) {
    const past = Date.now() - 1000;
    rig.exec("update economy_roles set expires_at=? where guild_id=? and user_id=? and role_id=?", past, A, cy.id, IDS.roleA);
    rig.exec("update core_timers set due=? where guild=? and module='economy' and kind='role' and key=?", past, A, `${cy.id}:${IDS.roleA}`);
    const expired = ok((await rig.alarm())!);
    assert.deepEqual(expired.calls.filter(c => c.method === "removeRole").map(c => c.args.slice(0, 3)), [[A, cy.id, IDS.roleA]]);
    assert.equal(rig.roles.get(cy.id)?.has(IDS.roleA), false);
  }
  assert.deepEqual(twinState(page), twinState(card));
  const used = await compare("item", { what: "use", item: items[SHOUT] }, () => cardItem(card, "use", items[SHOUT]!, ada));
  assert.equal(done(used), PAGE.used);
  assert.ok(used.calls.some(c => c.method === "send" && c.args[0] === IDS.spam));
  const request = requests.open[0]!, messageId = requestPost(card, request);
  const marked = await compare("staff", { what: "done", request }, () => card.click(`economy:req:${request}`, { channel: IDS.spam, messageId }));
  assert.equal(done(marked), PAGE.markedDone);
  const edited = marked.actions.find(a => a.type === "edit");
  assert.ok(edited?.type === "edit");
  assert.deepEqual([edited.channel, edited.messageId, edited.message.components ?? []], [IDS.spam, messageId, []]);
  assert.deepEqual(marked.calls.find(c => c.method === "edit")?.args, [IDS.spam, messageId,
    { content: edited.message.content, components: [] }]);
  assert.match(edited.message.content!, /for Cy, done by Ada\.$/);

  const missing = requests.open[1]!;
  page.refusals.set(`edit:${requestPost(page, missing)}`, "Unknown Message");
  assert.equal(done(await method(page, "staff", { what: "done", request: missing })), PAGE.markedDone + PAGE.postNotUpdated);
  assert.deepEqual(page.query("select status, done_by from economy_requests where id=?", missing).map(r => [r.status, r.done_by]), [["done", ada.id]]);
  assertLedger(page);
});

test("every staff coin change and its Undo match the command, its log post and the Undo button", options, async () => {
  const { rig: page } = await start(), { rig: card } = await start();
  const who = cy.id, reason = "Quiz night";
  for (const [what, amount] of [["give", 60], ["take", 15], ["set", 725], ["freeze"], ["unfreeze"], ["reset"]] as const) {
    const values: Record<string, number> = {};
    if (amount !== undefined) values.amount = amount;
    const p = await method(page, "change", { what, member: who, reason, ...values });
    const d = ok(await card.command("coins change", { action: what, member: who, reason, ...values }));
    assert.deepEqual(effects(p), effects(d), what);
    assert.ok(p.calls.some(c => c.method === "send" && c.args[0] === IDS.levels));
    assert.deepEqual(twinState(page), twinState(card), what);
    if (what === "give") {
      const overview = answer(page, "data", "overview", await page.page("data", "economy_overview", { view: "member", member: who }));
      assert.equal(overview.undo_line, PAGE.undoLine("+🪙\u00a060", "Cy", "🪙\u00a06,250", null));
      const undone = await method(page, "change", { what: "undo", member: who, undo: overview.undo_id });
      const clicked = ok(await card.click(button(d, "economy:undo:")));
      assert.equal(done(undone), PAGE.undone("Cy", "🪙\u00a06,250"));
      assert.deepEqual(effects(undone), effects(clicked));
      assert.deepEqual(twinState(page), twinState(card));
    }
  }
  assertLedger(page);
});

test("the shop forms, jobs, role pay and both boost buttons store what the staff card stores", options, async () => {
  const { rig: page } = await start(), { rig: card } = await start();
  const messageId = card.lastMessageId(ok(await card.command("coins manage")));
  const click = (id: string, options: Parameters<TemplateRig["click"]>[1] = {}) => card.click(`economy:${id}`, { messageId, ...options });
  const pair = async (short: string, args: Args, cardRun: () => Promise<Run>, words: string) => {
    const p = await method(page, short, args), d = ok(await cardRun());
    assert.equal(done(p), words);
    assert.deepEqual(effects(p), effects(d));
    assert.deepEqual(twinState(page), twinState(card), JSON.stringify(args));
  };
  const name = "Lantern", words = { name, description: "Hand-painted.", reply: "Keep it lit." };
  await pair("shop", { what: "save", item: 0, price: 110, limit: 2, ...words },
    () => click("mi:new:form", { modal: "economy-item", fields: { ...words, price: "110", limit: "2" } }), PAGE.added(name));
  const item = Number(page.query("select id from economy_items where name=?", name)[0]!.id);
  await pair("shop", { what: "save", item, price: 150, limit: 2, ...words },
    () => click(`mi:${item}:form`, { modal: "economy-item", fields: { price: "150" } }), PAGE.saved);
  for (const on of [false, true]) await pair("shop", { what: "show", item, on }, () => click(`mi:${item}:${on ? "unhide" : "hide"}`), on ? PAGE.inShop(name) : PAGE.hidden(name));
  const question = ok(await click(`mi:${item}:delete`));
  const confirm = button(question, `economy:mi:${item}:gone`);
  await pair("shop", { what: "delete", item }, () => card.click(confirm, { messageId }), PAGE.deleted(name));
  const lines = "Sorted the mail for {coins}.";
  await pair("staff", { what: "job", job: 0, name: "Postmaster", low: 20, high: 40, lines, economy_role: IDS.roleC },
    () => click("mj:new", { modal: "economy-job", fields: { name: "Postmaster", min: "20", max: "40", lines }, selected: { role: [IDS.roleC] } }), PAGE.jobSaved("Postmaster"));
  const job = Number(page.query("select id from economy_jobs where name='Postmaster'")[0]!.id);
  await pair("staff", { what: "delete_job", job }, () => click("mj:pick", { values: [String(job)], modal: "economy-job", fields: { name: "none" } }), PAGE.jobDeleted("Postmaster"));
  await pair("staff", { what: "pay", economy_role: IDS.roleC, coins: 50 }, () => click(`mp:amount:${IDS.roleC}`, { values: ["50"] }), PAGE.paySaved("@Gold", "🪙\u00a050"));
  await pair("staff", { what: "unpay", pay: IDS.roleC }, () => click(`mp:amount:${IDS.roleC}`, { values: ["0"] }), PAGE.payRemoved("@Gold"));
  const before = Date.now();
  await pair("staff", { what: "boost", times: 3, length: DAY }, () => click("m:bl:3", { values: [String(DAY)] }), PAGE.boostStarted(3, "1 day"));
  for (const rig of [page, card]) {
    const settings = stored(rig);
    assert.equal(settings.boostX, 3);
    assert.ok(settings.boostUntil >= before + DAY && settings.boostUntil <= Date.now() + DAY);
  }
  const boostLine = async () => answer(page, "data", "overview", await page.page("data", "economy_overview", {})).boost_line;
  assert.equal(await boostLine(), PAGE.boostNow(3, "24 hours"));
  await pair("staff", { what: "end_boost" }, () => click("m:unboost"), PAGE.boostEnded);
  assert.equal(await boostLine(), PAGE.boostOff);
});

const REAL_MONEY = "This shop is for things in this server, like roles and perks. Coins can't buy things that cost real money, such as Nitro, gift cards, Robux or crypto. To give those away, use a giveaway.";
async function refuses(rig: TemplateRig, short: string, args: Args, words: string, who: PagePerson = "owner") {
  const before = state(rig);
  const run = await rig.pageAs(who, "method", `economy_${short}`, args);
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words], JSON.stringify(args));
  refusals.push(run.outcome.error!);
  assert.deepEqual(state(rig), before, words);
  return run;
}

test("a buy rechecks the confirm, wallet and stock before it looks up any roles", options, async () => {
  const { rig, items } = await start();
  const buy = async (item: number, price: number, words: string, who: PagePerson = "member") => {
    const run = await refuses(rig, "item", { item, price, what: "buy" }, words, who);
    assert.deepEqual(run.calls.map(c => c.method), ["fetchMember"], words);
  };
  await method(rig, "item", { what: "buy", item: items.Postcard, price: 25 }, "member");
  lastPress(rig, cy.id, Date.now() - 1000);
  await buy(items.Postcard!, 25, PAGE.oneAtATime);
  lastPress(rig, cy.id);
  await buy(99999, 10, PAGE.itemGone);
  await buy(items.Backstage!, 20, PAGE.itemGone);
  const offered = answer(rig, "data", "lists", await rig.pageAs("member", "data", "economy_lists", { view: "shop", limit: 25 }));
  const quote = offered.rows.find((r: { item_id: number }) => r.item_id === items[VIP]).price;
  rig.exec("update economy_items set price=310 where guild_id=? and id=?", A, items[VIP]!);
  await buy(items[VIP]!, quote, PAGE.priceChanged("🪙\u00a0310"));
  rig.exec("update economy_items set price=300 where guild_id=? and id=?", A, items[VIP]!);
  rig.exec("update economy_items set deleted=1 where id=?", items.Ribbon!);
  await buy(items.Ribbon!, 25, PAGE.itemGone);
  await method(rig, "change", { what: "freeze", member: cy.id });
  await buy(items[VIP]!, 300, PAGE.why.frozen);
  await method(rig, "change", { what: "unfreeze", member: cy.id });
  rig.exec("update economy_items set stock=1 where id=?", items.Gold!);
  await method(rig, "item", { what: "buy", item: items.Gold, price: 650 }, "manager");
  await buy(items.Gold!, 650, PAGE.soldOut);
  await buy(items[MEDAL]!, 5000, PAGE.why.have, "owner");
  await buy(items[TROPHY]!, 25000, PAGE.notEnough("🪙\u00a06,225"));
  timedOut.add(cy.id);
  try { await buy(items[VIP]!, 300, PAGE.timedOut); } finally { timedOut.delete(cy.id); }
});

test("a role buy reads the buyer and the roles once, and answers each no found from them with done words: nothing charged, staff's notice kept, and the gap holds the next press", options, async () => {
  const { rig, items } = await start();
  const buy = async (name: string, price: number, words: string, staffTold = false) => {
    const before = state(rig);
    const run = await method(rig, "item", { what: "buy", item: items[name], price }, "member");
    assert.equal(done(run), words, name);
    assert.deepEqual(roleReads(run), ["fetchMember", "listRoles"]);
    assert.equal(run.calls.filter(c => c.method === "addRole").length, 0);
    assert.ok(!rig.roles.get(cy.id)?.has(IDS.roleC));
    // Nothing charged, sold or given: only, for what staff must fix, the problem they see in /settings.
    const after = state(rig);
    assert.deepEqual({ ...after, core_problems: [] }, { ...before, core_problems: [] }, words);
    assert.equal(after.core_problems.some(r => r.purpose === "shop-roles"), staffTold, words);
    rig.exec("delete from core_problems where guild=?", A);
    // Pressed again at once, it is held back before Discord is asked anything (camel's own member check is the one read).
    const again = await refuses(rig, "item", { what: "buy", item: items[name], price }, PAGE.oneAtATime, "member");
    assert.deepEqual(again.calls.map(c => c.method), ["fetchMember"]);
    lastPress(rig, cy.id);
  };
  const gold = roles.find(r => r.id === IDS.roleC)!;
  try {
    const index = roles.indexOf(gold);
    roles.splice(index, 1);
    try { await buy("Gold", 650, PAGE.why.gone, true); }
    finally { roles.splice(index, 0, gold); }
    rig.roles.set(cy.id, new Set([IDS.roleA]));
    await buy(VIP, 300, PAGE.why.timed("@VIP"));
    rig.roles.delete(cy.id);
    rig.exec("update economy_items set needs_role=? where id=?", IDS.roleB, items.Gold!);
    await buy("Gold", 650, PAGE.why.onlyFor("@Crew"));
    rig.exec("update economy_items set needs_role=null where id=?", items.Gold!);
    gold.permissions = ["manageMessages"];
    await buy("Gold", 650, PAGE.why.powers, true);
    gold.permissions = [];
    rig.exec("insert into core_settings(guild,module,value) values(?,'core',?) on conflict(guild,module) do update set value=excluded.value", A, JSON.stringify({ staffRoles: [IDS.roleC] }));
    await buy("Gold", 650, PAGE.why.staffRole, true);
    rig.exec("delete from core_settings where guild=? and module='core'", A);
    rig.roles.set(cy.id, new Set([POWER]));
    await buy("Gold", 650, PAGE.why.above);
    rig.roles.delete(cy.id);
  } finally { gold.permissions = []; }
  assertLedger(rig);
});

test("a role Discord won't give is answered: Cy isn't charged, staff's notice stays, and the gap holds the next press", options, async () => {
  const { rig, items } = await start();
  rig.refuseRoles.set(IDS.roleC, "Missing Permissions");
  const args = { what: "buy", item: items.Gold, price: 650 };
  const had = balance(rig, cy.id), before = state(rig);
  assert.deepEqual(before.core_problems, []);
  const first = await method(rig, "item", args, "member");
  assert.equal(done(first), PAGE.roleRefused("@Gold"));
  assert.deepEqual([roleReads(first), first.calls.filter(c => c.method === "addRole").length], [["fetchMember", "listRoles"], 1]);
  assert.ok(!rig.roles.get(cy.id)?.has(IDS.roleC));
  // No charge, stock, item or log line: only the problem staff see on the Economy page of /settings.
  const after = state(rig);
  assert.deepEqual({ ...after, core_problems: [] }, { ...before, core_problems: [] });
  assert.deepEqual(after.core_problems.map(r => [r.module, r.purpose, r.detail]),
    [["economy", "shop-roles", "I can't give @Gold. My role must be above it, and I need Manage Roles."]]);
  // Pressed again at once, it is held back before Discord is asked anything (camel's own member check is the one read).
  const again = await refuses(rig, "item", args, PAGE.oneAtATime, "member");
  assert.deepEqual(again.calls.map(c => c.method), ["fetchMember"]);
  lastPress(rig, cy.id);
  // After the gap, the refusal's mark answers it: the same words, with nothing asked of Discord but camel's own check.
  const third = await method(rig, "item", args, "member");
  assert.equal(done(third), PAGE.roleRefused("@Gold"));
  assert.deepEqual(third.calls.map(c => c.method), ["fetchMember"]);
  assert.equal(balance(rig, cy.id), had);
  assertLedger(rig);
});

test("a role Discord refused is asked of Discord once however many members press Buy: for 10 minutes the mark answers the page and the card's confirm alike, before any read or charge, and no staff save clears it early", options, async () => {
  const { rig, items } = await start();
  rig.refuseRoles.set(IDS.roleC, "Missing Permissions");
  const args = { what: "buy", item: items.Gold, price: 650 }, key = `economy:refused:${A}:${IDS.roleC}`;
  /** What a press asked Discord, past camel's own checks of the presser. */
  const asked = (run: Run) => run.calls.map(c => c.method).filter(m => !["fetchMember", "memberPermissions"].includes(m));
  const balances = () => [ada, bo, cy].map(person => balance(rig, person.id));
  const had = balances();
  const first = await method(rig, "item", args, "member");
  assert.equal(done(first), PAGE.roleRefused("@Gold"));
  assert.deepEqual(asked(first), ["listRoles", "addRole"]);
  assert.equal(typeof rig.query<{ value: string }>("select value from kv where key=?", key)[0]?.value, "string", "the mark");
  // Bo, Ada, and Cy again after his gap: the same words, and Discord is asked nothing.
  lastPress(rig, cy.id);
  for (const who of ["manager", "owner", "member"] as const) {
    const run = await method(rig, "item", args, who);
    assert.equal(done(run), PAGE.roleRefused("@Gold"), who);
    assert.deepEqual(asked(run), [], who);
  }
  // The card's confirm buys through the same buyItem: answered from the mark, with no grant asked.
  const confirmed = await cardItem(rig, "buy", items.Gold!, ada);
  assert.match(JSON.stringify(lastMessage(confirmed)), /couldn't give you/);
  assert.deepEqual(asked(confirmed).filter(m => ["listRoles", "addRole"].includes(m)), []);
  assert.deepEqual(balances(), had, "nobody charged");
  // Staff fix the role order. The mark still holds, whatever staff save, until its 10 minutes run out.
  rig.refuseRoles.delete(IDS.roleC);
  lastPress(rig, cy.id);
  assert.deepEqual(asked(await method(rig, "item", args, "member")), []);
  const window = answer(rig, "data", "records", await rig.page("data", "economy_records", { view: "item", item: items.Gold }));
  assert.equal(window.economy_role, IDS.roleC);
  const form = { item: items.Gold, what: "save", name: window.name, price: window.price, kind: window.kind, description: window.description, reply: window.reply,
    limit: window.limit, length: window.length, economy_role: window.economy_role, ...(window.stock === undefined ? {} : { stock: window.stock, stock_was: window.stock }) };
  assert.equal(done(await method(rig, "shop", form)), PAGE.saved);
  assert.equal(rig.query("select value from kv where key=?", key).length, 1, "a save keeps the mark");
  lastPress(rig, cy.id);
  assert.deepEqual(asked(await method(rig, "item", args, "member")), [], "saving again and again doesn't let buys ask Discord");
  rig.exec("update kv set value=? where key=?", String(Date.now() - 10 * 60_000 - 1000), key);
  lastPress(rig, cy.id);
  const bought = await method(rig, "item", args, "member");
  // Bought: the role given, and the purchase's line in the log channel.
  assert.deepEqual(asked(bought), ["listRoles", "addRole", "send"]);
  assert.ok(rig.roles.get(cy.id)?.has(IDS.roleC));
  // Refused again, marked again; ten minutes on, the next press asks Discord again.
  rig.refuseRoles.set(IDS.roleC, "Missing Permissions");
  lastPress(rig, bo.id);
  assert.deepEqual(asked(await method(rig, "item", args, "manager")), ["listRoles", "addRole"]);
  rig.exec("update kv set value=? where key=?", String(Date.now() - 10 * 60_000 - 1000), key);
  lastPress(rig, bo.id);
  const later = await method(rig, "item", args, "manager");
  assert.equal(done(later), PAGE.roleRefused("@Gold"));
  assert.deepEqual(asked(later), ["listRoles", "addRole"]);
  assertLedger(rig);
});

test("Use needs a held request item and a member who can act", options, async () => {
  const { rig, items } = await start();
  const use = (item: number, words: string) => refuses(rig, "item", { what: "use", item }, words);
  await use(items.Gold!, PAGE.noItem);
  await use(items[MEDAL]!, PAGE.notRequest);
  timedOut.add(ada.id);
  try { await use(items[SHOUT]!, PAGE.timedOut); } finally { timedOut.delete(ada.id); }
});

test("a Use that can't reach staff is answered: the item stays, the gap holds, and core.post stops after three refusals", options, async () => {
  const { rig, items } = await start();
  const args = { what: "use", item: items[SHOUT] };
  const held = () => rig.query("select qty from economy_inventory where guild_id=? and user_id=? and item_id=?", A, ada.id, items[SHOUT]!)[0]!.qty;
  const made = () => rig.query("select count(*) as n from economy_requests where guild_id=?", A)[0]!.n;
  const problem = () => rig.query("select failures, kind from core_problems where guild=? and module='economy' and purpose='requests'", A)[0];
  const kept = [held(), made()];
  const use = async (words: string) => {
    lastPress(rig, ada.id);
    const run = await method(rig, "item", args);
    assert.equal(done(run), words);
    assert.deepEqual([held(), made()], kept, words);
    return run;
  };
  // No request or log channel: nothing to post in.
  await method(rig, "settings", { form: "channels", was: await loaded(rig) });
  await use(PAGE.noRequestChannel);
  // Discord busy: nothing for staff to fix, so nothing is kept for them.
  await method(rig, "settings", { form: "channels", economy_requestChannel: IDS.spam, was: await loaded(rig) });
  rig.refuse.set(IDS.spam, "slow down: a bot can make 200 Discord actions per 10 s");
  await use(PAGE.untold);
  assert.equal(problem(), undefined);
  // The bot can't post there: staff see it in /settings, and after three in a row post() stops asking Discord.
  rig.refuse.set(IDS.spam, "Missing Permissions");
  for (const failures of [1, 2, 3]) {
    const run = await use(PAGE.cantPost);
    assert.equal(run.calls.filter(c => c.method === "send").length, 1);
    assert.deepEqual(problem(), { failures, kind: "no_permission" });
    const again = await refuses(rig, "item", args, PAGE.oneAtATime);
    assert.deepEqual(again.calls.map(c => c.method), ["fetchMember"]);
  }
  const stopped = await use(PAGE.cantPost);
  assert.equal(stopped.calls.filter(c => c.method === "send").length, 0);
});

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

const stored = (rig: TemplateRig) => JSON.parse(String(rig.query("select value from core_settings where guild=? and module='economy'", A)[0]!.value));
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
