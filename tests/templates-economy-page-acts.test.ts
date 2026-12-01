// Economy's page methods against their Discord cards (part 1: shop, purchases, role checks, uses).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PAGE } from "../templates/lib/economy/copy.ts";
import { IDS, lastMessage, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import { A, ada, answer, assertLedger, bo, cy, DAY, loaded, lastPress, MEDAL, ok, POWER, roles, SHOUT, timedOut, TROPHY, VIP, type Args } from "./templates-economy-page-seed.ts";
import {
  balance, button, cardItem, done, effects, method, options, refuses, registerEconomyActsLifecycle, requestPost, roleReads, start, state, stored, twinState,
} from "./templates-economy-page-acts-helpers.ts";

registerEconomyActsLifecycle();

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

