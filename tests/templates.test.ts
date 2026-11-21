// Templates (templates/README.md, src/templates/assemble.ts): every catalog entry assembles to a bot that passes
// camel-builder's check with no problem and no warning, within the typecheck's limits; and lib/core and leveling do what
// they say, run through the real runtime as a preview runs a bot (tests/template-harness.ts).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { addModules, assembleTemplate, botTs, readCatalog, resolveModules, type CatalogEntry } from "../src/templates/assemble.ts";
import {
  ALL_IN_ONE, BUNDLE_BUDGET, bundleSize, checkBot, checkBotClean, components, IDS, lastMessage, MEMBER_METHODS, memberMethodWarning, PICKER_FIELDS,
  pickerFieldProblems, pickerFieldsOf, pickerModule, TemplateRig, textOf, TYPECHECK_COLD_MS, TYPECHECK_WARM_MS, unacknowledged, type Run,
} from "./template-harness.ts";
import { pagedBot, pagedTemplates } from "./templates-pages-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());



// Each entry has its own deadline. Even half the growing catalogue exceeded 180 s on draft PR runners;
// independent tests keep that cumulative work from timing out while retaining each check's limits.
const entryChecks: Array<[string, string[]]> = [["core alone", []], ...readCatalog().map((entry): [string, string[]] => [entry.id, [entry.id]])];
const catalogModules = new Set(readCatalog().filter(entry => entry.kind === "module").map(entry => entry.id));
for (const [name, ids] of entryChecks) test(`catalog entry ${name} assembles to a bot that checks clean: no problems, no warnings, within limits`, { skip, timeout: 180_000 }, async () => {
  const { files, problems } = await assembleTemplate(ids);
  assert.deepEqual(problems, [], name);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, [], `${name}: problems`);
  // A member method's warning only for one MEMBER_METHODS lists, with the test that proves it; still there for each.
  assert.deepEqual(unacknowledged(checked.warnings), [], `${name}: warnings`);
  for (const method of Object.keys(MEMBER_METHODS[name] ?? {})) assert.ok(checked.warnings.includes(memberMethodWarning(name, method)), `${name}: MEMBER_METHODS lists ${method}, which isn't a member method`);
  // Each channel and role picker Field on the module's page is in PICKER_FIELDS, offering no more than the setting it saves takes.
  if (catalogModules.has(name)) assert.deepEqual(pickerFieldProblems(name, pickerFieldsOf(checked.pages ?? [], name), await pickerModule(name)), [], `${name}: picker Fields`);
  const budget = checked.commands!;
  assert.ok(budget.total <= budget.limits.total && budget.top <= budget.limits.top && budget.characters <= budget.limits.characters, `${name}: ${JSON.stringify(budget)}`);
  for (const [group, count] of Object.entries(budget.groups)) assert.ok(count <= budget.limits.perGroup, `${name}: group ${group}`);
  assert.ok(checked.typecheckMs.warm <= TYPECHECK_WARM_MS && checked.typecheckMs.cold <= TYPECHECK_COLD_MS, `${name}: typecheck ${JSON.stringify(checked.typecheckMs)}`);
  console.log(JSON.stringify({ template: name, files: Object.keys(files).length, sourceBytes: checked.sourceBytes, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters }, handlers: checked.handlers }));
});

test("the catalog check takes a member method's warning only for one MEMBER_METHODS lists, each with the test that proves it", { skip, timeout: 180_000 }, async () => {
  // Each entry names a test file that is there, and what it proves.
  for (const [module, methods] of Object.entries(MEMBER_METHODS)) {
    assert.ok(readCatalog().some(entry => entry.id === module && entry.kind === "module"), `${module} is a catalog module`);
    for (const [method, proof] of Object.entries(methods)) {
      const [, file] = /^(tests\/[\w.-]+\.test\.ts): \S/.exec(proof) ?? [];
      assert.ok(file && existsSync(new URL(`../${file}`, import.meta.url)), `${module}.${method}: "${proof}" names a test file and what it proves`);
    }
  }
  // pagedemo's jot (tests/templates-pages-rig.ts) is a member method nobody listed: its warning still fails the check.
  const { warnings } = await checkBotClean(await pagedBot(), { pool });
  const jot = memberMethodWarning("pagedemo", "jot");
  assert.ok(warnings.includes(jot), JSON.stringify(warnings));
  assert.ok(unacknowledged(warnings).includes(jot), "unlisted");
  assert.ok(unacknowledged(warnings, { pagedemo: { add: "tests/templates-pages.test.ts: not a member method" } }).includes(jot), "another method of the module listed");
  assert.ok(unacknowledged(warnings, { plain: { jot: "tests/templates-pages.test.ts: another module's" } }).includes(jot), "the same name in another module");
  // Listed, exactly that warning goes, and every other stays.
  assert.deepEqual(unacknowledged(warnings, { pagedemo: { jot: "tests/templates-pages.test.ts: jot writes only the caller's note" } }), warnings.filter(warning => warning !== jot));
  assert.deepEqual(unacknowledged(["lint: something else", jot], { pagedemo: { jot: "tests/templates-pages.test.ts: jot" } }), ["lint: something else"]);
});

/** A test-only module's settings for its page's pickers (pagedemo with a page of picker Fields, below). */
const PICKED = {
  postChannel: { kind: "channel", label: "Post channel", channelTypes: ["text", "announcement"] },
  pingRole: { kind: "role", label: "Ping role" },
  skipChannels: { kind: "channels", label: "Skip channels", max: 5 },
  fewChannels: { kind: "channels", label: "Few channels", max: 3 },
  anyChannel: { kind: "channel", label: "Any channel" },
  quiet: { kind: "toggle", label: "Quiet", default: false },
} as const;
const PICKERS_MODULE = `import { defineModule } from "../core/index.ts";

export default defineModule({
  id: "pagedemo", title: "Page demo", description: "Pickers on a page.",
  staff: true,
  settings: ${JSON.stringify(PICKED)},
  ui: {
    methods: {
      save: {
        needs: ["manageServer"],
        input: { type: "object", additionalProperties: false, properties: {
          post: { type: "string" }, ping: { type: "string" }, skip: { type: "array", items: { type: "string" } }, staff: { type: "array", items: { type: "string" } },
          once: { type: "string" }, rows: { type: "array", items: { type: "object", additionalProperties: false, properties: { where: { type: "string" } } } },
        } },
        run() { return { saved: true }; },
      },
    },
  },
});
`;
const PICKERS_PAGE = `import { Page, Section, Form, Field, FieldList, bot } from "@camel/ui";

export default (
  <Page title="Page demo" access="guildAdmin">
    <Section title="Pickers">
      <Form action={bot.method("pagedemo_save")} submit="Save">
        <Field name="post" label="Post in" type="channel" channelTypes={["text"]} />
        <Field name="ping" label="Ping" type="role" />
        <Field name="skip" label="Skip" type="channel" multiple max={5} />
        <Field name="staff" label="Staff" type="role" multiple />
        <Field name="once" label="Post once in" type="channel" />
        <FieldList name="rows" label="Rows" max={5}><Field name="where" label="Where" type="channel" /></FieldList>
      </Form>
    </Section>
  </Page>
);
`;

test("the catalog check holds each picker Field on a module's page to PICKER_FIELDS: listed with the setting it saves, and offering no more than that setting takes", { skip, timeout: 180_000 }, async () => {
  // Each module PICKER_FIELDS lists is a catalog module, and each entry is a setting key, the staff roles or none.
  for (const [module, fields] of Object.entries(PICKER_FIELDS)) {
    assert.ok(catalogModules.has(module), `${module} is a catalog module`);
    for (const [name, saves] of Object.entries(fields)) assert.ok(saves === null || typeof saves === "string", `${module}.${name}`);
  }
  // The Fields, found in the page the real check compiled: a FieldList's cell by its row path, the FieldList itself (its
  // max is its rows), and no other kind of Field.
  const checked = await checkBotClean(await pagedBot([], { module: PICKERS_MODULE, page: PICKERS_PAGE }), { pool });
  assert.deepEqual(checked.problems, []);
  const fields = pickerFieldsOf(checked.pages ?? [], "pagedemo");
  assert.deepEqual(fields.map(field => [field.name, field.type, field.multiple]),
    [["post", "channel", false], ["ping", "role", false], ["skip", "channel", true], ["staff", "role", true], ["once", "channel", false], ["rows", "list", false], ["rows[].where", "channel", false]]);
  const declared = { settings: PICKED, staff: true };
  const problems = (listed: Record<string, string | null>, module = declared) => pickerFieldProblems("pagedemo", fields, module, { pagedemo: listed });
  const matched = { post: "postChannel", ping: "pingRole", skip: "skipChannels", staff: "core.staffRoles", once: null, "rows[].where": null };
  // Listed, each matching its setting: nothing to say. A Field may offer less than its setting takes (text of text and announcement).
  assert.deepEqual(problems(matched), []);
  // Not listed.
  assert.deepEqual(problems(Object.fromEntries(Object.entries(matched).filter(([name]) => name !== "once"))), ['List pagedemo\'s channel Field "once" in PICKER_FIELDS (tests/template-harness.ts) with the setting it saves, or null if it saves none.']);
  assert.equal(pickerFieldProblems("pagedemo", fields, declared, {}).length, fields.length - 1, "a module with no entries: every Field but the FieldList");
  // Offering a kind its setting refuses: no channelTypes is every kind but threads.
  assert.deepEqual(problems({ ...matched, once: "postChannel" }), ['Write channelTypes={["text", "announcement"]} or fewer on pagedemo\'s channel Field "once", since "postChannel" doesn\'t take voice, stage, forum, media or category.']);
  // A channel Field matched to a role setting, and a role Field to a channel one or to a setting that isn't a picker.
  assert.deepEqual(problems({ ...matched, post: "pingRole" }), ['Match pagedemo\'s channel Field "post" to a channel setting, since "pingRole" takes roles.']);
  assert.deepEqual(problems({ ...matched, ping: "postChannel" }), ['Match pagedemo\'s role Field "ping" to a role setting, since "postChannel" takes channels.']);
  assert.deepEqual(problems({ ...matched, ping: "quiet" }), ['Match pagedemo\'s role Field "ping" to a role setting, since "quiet" takes a toggle.']);
  // One where the setting takes a list, a list where it takes one, and more than its most.
  assert.deepEqual(problems({ ...matched, post: "skipChannels" }), ['Give pagedemo\'s channel Field "post" multiple, since "skipChannels" takes a list.']);
  assert.deepEqual(problems({ ...matched, skip: "postChannel" }), ['Take multiple off pagedemo\'s channel Field "skip", since "postChannel" takes one.']);
  assert.deepEqual(problems({ ...matched, skip: "fewChannels" }), ['Give pagedemo\'s channel Field "skip" max={3} or less, since "fewChannels" takes 3 at most.']);
  // A FieldList's cell saves a list setting, one id a row: its rows (max={5}) are held to the setting's most.
  assert.deepEqual(problems({ ...matched, "rows[].where": "skipChannels" }), []);
  assert.deepEqual(problems({ ...matched, "rows[].where": "fewChannels" }), ['Give pagedemo\'s FieldList "rows" max={3} or less, since "fewChannels" takes 3 at most.']);
  assert.deepEqual(problems({ ...matched, "rows[].where": "anyChannel" }), ['Match pagedemo\'s channel Field "rows[].where" to a channel list setting, since a FieldList\'s cells save a list and "anyChannel" takes one.']);
  const manyCell = fields.map(field => field.name === "rows[].where" ? { ...field, multiple: true } : field);
  assert.deepEqual(pickerFieldProblems("pagedemo", manyCell, declared, { pagedemo: { ...matched, "rows[].where": "skipChannels" } }), ['Take multiple off pagedemo\'s channel Field "rows[].where", since a FieldList\'s cell is one channel a row.']);
  // A setting the module doesn't have, and the staff roles of a module without staff: true.
  assert.deepEqual(problems({ ...matched, once: "gone" }), ['Match pagedemo\'s channel Field "once" to one of pagedemo\'s settings in PICKER_FIELDS, since pagedemo has no setting "gone".']);
  assert.deepEqual(problems(matched, { settings: PICKED, staff: false }), ['Match pagedemo\'s role Field "staff" to one of pagedemo\'s settings in PICKER_FIELDS, since "core.staffRoles" is only there with staff: true.']);
  // An entry whose Field is gone.
  assert.deepEqual(problems({ ...matched, channel: "postChannel" }), ['Take "channel" out of pagedemo\'s PICKER_FIELDS, since its page has no channel or role Field of that name.']);
  // Kinds compared as strings: a Field that names threads offers them (page threads), and only a setting that names
  // threads, or names no kinds (every kind), takes them.
  const threads = fields.map(field => field.name === "post" ? { ...field, channelTypes: ["text", "thread"] } : field);
  assert.deepEqual(pickerFieldProblems("pagedemo", threads, declared, { pagedemo: matched }), ['Write channelTypes={["text"]} or fewer on pagedemo\'s channel Field "post", since "postChannel" doesn\'t take thread.']);
  const takesThreads = { ...PICKED, postChannel: { ...PICKED.postChannel, channelTypes: ["text", "thread"] } };
  assert.deepEqual(pickerFieldProblems("pagedemo", threads, { settings: takesThreads, staff: true }, { pagedemo: matched }), []);
  assert.deepEqual(pickerFieldProblems("pagedemo", threads, declared, { pagedemo: { ...matched, post: "anyChannel", once: "anyChannel" } }), []);
});

// The bundle budget (template-harness.ts): core whole, each module's own code (with every core helper kept on both sides,
// so a helper a module happens to use counts as core's), and the commonest all-in-one and every combo under the limit with
// room for the bot's own code.
test("every module's own code, the all-in-one and each combo stay inside the bundle budget", { skip, timeout: 180_000 }, async () => {
  const core = await withAllOfCore([]);
  assert.ok(core <= BUNDLE_BUDGET.core, `core with every helper bundles to ${core} bytes: its budget is ${BUNDLE_BUDGET.core}`);
  const catalog = readCatalog();
  for (const entry of catalog.filter(found => found.kind === "module")) {
    const own = (await withAllOfCore([entry.id])) - core;
    console.log(JSON.stringify({ module: entry.id, ownBytes: own, target: BUNDLE_BUDGET.target(entry.id), ceiling: BUNDLE_BUDGET.module(entry.id) }));
    assert.ok(own <= BUNDLE_BUDGET.module(entry.id), `${entry.id}'s own code bundles to ${own} bytes: its ceiling is ${BUNDLE_BUDGET.module(entry.id)} (target ${BUNDLE_BUDGET.target(entry.id)})`);
  }
  const built = new Set(catalog.map(entry => entry.id));
  const sets: Array<[string, string[]]> = [
    ["the commonest all-in-one", ALL_IN_ONE.filter(id => built.has(id))],
    ...catalog.filter(entry => entry.kind === "combo").map((entry): [string, string[]] => [entry.id, entry.modules ?? []]),
  ];
  for (const [name, ids] of sets) {
    const together = await bundleSize(ids, pool);
    assert.ok(together.bytes <= BUNDLE_BUDGET.limit - BUNDLE_BUDGET.ownCode, `${name} (${ids.join(", ")}): ${JSON.stringify(together)}, leaving under ${BUNDLE_BUDGET.ownCode} bytes for the bot's own code`);
    console.log(JSON.stringify({ template: name, modules: ids, bundleBytes: together.bytes, ofLimit: together.share }));
  }
});

/** A bot of these modules with every export of lib/core kept, bundled: its bytes. */
async function withAllOfCore(ids: string[]): Promise<number> {
  const { files } = await assembleTemplate(ids);
  const bot = `${files["bot.ts"]}\nimport * as allOfCore from "./lib/core/index.ts";\nexport const keepAllOfCore = allOfCore;\n`;
  return (await bundleSize({ ...files, "bot.ts": bot }, pool)).bytes;
}

/**
 * A bot of catalog modules (from `from`, a templates folder of its own, else the real one) and a test module of its own
 * (lib/probe/index.ts), composed last. Its bot.ts exports `ui` when one of the modules has a page, as made.
 */
async function withProbe(ids: string[], probe: string, from: { dir: string; catalog: CatalogEntry[] } | undefined = undefined): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids, from);
  return { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"], Object.keys(files).some(path => path.startsWith("ui/"))) };
}

const sent = (run: Run) => run.calls.filter(call => call.method === "send");
const logged = (run: Run, pattern: RegExp) => run.logs.filter(line => pattern.test(line));
const memberXp = (rig: TemplateRig, guild: string, user: string) => rig.queryIn<{ xp: number; level: number }>(guild, "select xp, level from leveling_members where guild_id = ? and user_id = ?", guild, user)[0];
/** Leveling's settings in a server, stored as /settings stores them. */
const setLeveling = (rig: TemplateRig, guild: string, values: Record<string, unknown>) =>
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, 'leveling', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));

test("migrations run once each; a new one runs once on the next event; one that fails turns its module off, not the bot", { skip, timeout: 60_000 }, async () => {
  const probe = (migrations: string[]) => `import { defineModule } from "../core/index.ts";
    export default defineModule({ id: "probe", title: "Probe", migrations: ${JSON.stringify(migrations)},
      async message(event, ctx, core) { if (event.message.forOtherBot) return; core.log("probe heard", event.message.content); } });`;
  const v1 = ["create table if not exists probe_items (guild_id text not null, name text not null, primary key (guild_id, name))"];
  const rig = await TemplateRig.start(await withProbe(["leveling"], probe(v1)), pool);
  try {
    await rig.message("one");
    assert.deepEqual(rig.query("select module, count from core_migrations order by module"), [{ module: "core", count: 11 }, { module: "leveling", count: 3 }, { module: "probe", count: 1 }]);
    const again = await rig.message("two");
    assert.ok(!again.sql.some(sql => /^\s*(create|alter)/i.test(sql)), "nothing made twice");
    // Released with a migration added: it runs on the next event, once.
    await rig.update(await withProbe(["leveling"], probe([...v1, "alter table probe_items add column note text not null default ''"])));
    const added = await rig.message("three");
    assert.equal(added.sql.filter(sql => /^alter table probe_items/.test(sql)).length, 1);
    assert.deepEqual(rig.query("select name from pragma_table_info('probe_items') order by cid").map(row => row.name), ["guild_id", "name", "note"]);
    assert.ok(!(await rig.message("four")).sql.some(sql => /^alter/.test(sql)));
    // A migration that fails: the probe is off (its handler doesn't run), leveling keeps going.
    await rig.update(await withProbe(["leveling"], probe([...v1, "alter table probe_items add column note text not null default ''", "alter table no_such_table add column x text"])));
    const broken = await rig.message("five", { user: { id: IDS.cy, name: "Cy" } });
    assert.equal(broken.outcome.ok, true, broken.outcome.error);
    assert.equal(logged(broken, /migration 3 failed, so its handlers are off/).length, 1);
    assert.equal(logged(broken, /probe heard/).length, 0);
    assert.ok(memberXp(rig, IDS.guildA, IDS.cy)!.xp > 0);
  } finally { rig.close(); }
});

test("/settings: a private panel per module; pickers start on their values; a toggle, a typed time and a bad one; servers apart", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    const opened = await rig.command("settings");
    assert.equal(opened.outcome.ok, true, opened.outcome.error);
    const reply = opened.actions[0]!;
    assert.ok(reply.type === "reply" && reply.message.ephemeral && reply.message.layout);
    const panel = lastMessage(opened);
    assert.match(textOf(panel), /⚙️ Leveling/);
    assert.match(textOf(panel), /Level-up channel\*\*: Where they leveled up/);
    const id = rig.lastMessageId(opened);
    const picked = await rig.click("core:s:set:leveling:channel", { messageId: id, values: [IDS.levels] });
    assert.equal(picked.outcome.ok, true, picked.outcome.error);
    assert.equal(picked.actions[0]!.type, "edit");
    assert.match(textOf(lastMessage(picked)), new RegExp(`Saved: Level-up channel[\\s\\S]*Level-up channel\\*\\*: <#${IDS.levels}>`));
    const picker = components(lastMessage(picked)).find(component => component.customId === "core:s:set:leveling:channel")!;
    assert.deepEqual(picker.defaults, [IDS.levels]);
    const flipped = await rig.click("core:s:flip:leveling:announce", { messageId: id });
    assert.match(textOf(lastMessage(flipped)), /Level-up messages: Off/);
    const typed = await rig.click("core:s:ask:leveling:cooldown", { messageId: id, modal: "core-value", fields: { value: "2m 30s" } });
    assert.match(textOf(lastMessage(typed)), /XP cooldown\*\*: 2m 30s/);
    const bad = await rig.click("core:s:ask:leveling:xpMax", { messageId: id, modal: "core-value", fields: { value: "lots" } });
    assert.match(textOf(lastMessage(bad)), /Most XP a message takes a whole number from 1 to 1,000\./);
    const chosen = await rig.click("core:s:set:leveling:rewardMode", { messageId: id, values: ["replace"] });
    assert.match(textOf(lastMessage(chosen)), /Reward roles kept\*\*: Only the highest reward role/);
    assert.deepEqual(JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'leveling'", IDS.guildA)[0]!.value),
      { channel: IDS.levels, announce: false, cooldown: 150_000, rewardMode: "replace" });
    // Another server has its own.
    const other = await rig.command("settings", {}, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(textOf(lastMessage(other)), /Level-up messages: On/);
  } finally { rig.close(); }
});

const NOT_ADDED = `this bot isn't added to channel ${IDS.levels} (#levels): it can only use the channels it is added to (and the ones it made, and the event's own). Add it to that channel, or post in one of its own`;

test("post(): Discord's refusals are counted per server and purpose, it stops after 3 in a row, /settings shows it, Recheck clears it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    // Every message a level-up (1,000 XP each, no cooldown), announced in #levels, where the bot isn't added.
    setLeveling(rig, IDS.guildA, { xpMin: 1000, xpMax: 1000, cooldown: 0, channel: IDS.levels });
    rig.refuse.set(IDS.levels, NOT_ADDED);
    const runs: Run[] = [];
    for (const text of ["a", "b", "c", "d", "e"]) runs.push(await rig.message(text));
    for (const run of runs) assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(runs.map(run => sent(run).length), [1, 1, 1, 0, 0], "three tries, then none");
    assert.equal(memberXp(rig, IDS.guildA, IDS.ada)!.xp, 5000, "XP goes on");
    assert.equal(logged(runs[2]!, /stopped posting in 200000000000000002 after 3 refusals/).length, 1);
    const [problem] = rig.query<{ failures: number; kind: string }>("select failures, kind from core_problems where guild = ? and module = 'leveling' and purpose = 'level-up'", IDS.guildA);
    assert.deepEqual(problem, { failures: 3, kind: "not_added" });
    // Another server is untouched.
    await rig.command("help", {}, { guild: IDS.guildB, channel: IDS.otherGeneral });
    setLeveling(rig, IDS.guildB, { xpMin: 1000, xpMax: 1000, cooldown: 0 });
    assert.equal(sent(await rig.message("hi", { guild: IDS.guildB, channel: IDS.otherGeneral })).length, 1);
    const panel = await rig.command("settings");
    assert.match(textOf(lastMessage(panel)), new RegExp(`⚠️ \\*\\*level-up\\*\\* \\(stopped after 3 tries\\): The bot isn't added to <#${IDS.levels}>`));
    assert.ok(components(lastMessage(panel)).some(component => component.customId === "core:s:recheck:leveling:level-up"));
    rig.refuse.delete(IDS.levels);
    const rechecked = await rig.click("core:s:recheck:leveling:level-up", { messageId: rig.lastMessageId(panel) });
    assert.match(textOf(lastMessage(rechecked)), /Cleared\. The bot tries again next time/);
    assert.doesNotMatch(textOf(lastMessage(rechecked)), /⚠️/);
    const posted = await rig.message("f");
    assert.equal(sent(posted).length, 1);
    assert.equal(sent(posted)[0]!.args[0], IDS.levels);
    // A different channel is tried at once, and a success clears a problem.
    rig.refuse.set(IDS.levels, NOT_ADDED);
    await rig.message("g");
    setLeveling(rig, IDS.guildA, { xpMin: 1000, xpMax: 1000, cooldown: 0, channel: IDS.general });
    assert.equal(sent(await rig.message("h"))[0]!.args[0], IDS.general);
    assert.deepEqual(rig.query("select purpose from core_problems where guild = ?", IDS.guildA), []);
  } finally { rig.close(); }
});

const TIMER_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [
    { name: "later", group: "probe", description: "Set a timer", options: [{ name: "key", description: "Key", type: "string", required: true }, { name: "at", description: "When (ms)", type: "number", required: true }] },
    { name: "bulk", group: "probe", description: "Queue jobs", options: [{ name: "count", description: "How many", type: "integer", required: true }, { name: "fail", description: "Fail every one", type: "boolean" }] },
    { name: "boom", group: "probe", description: "Throw" },
  ] },
  async command(event, ctx, core) {
    const guild = event.guild ?? "";
    if (event.name === "later") await core.timers.set({ guild, kind: "ping", key: String(event.options.key), when: new Date(Number(event.options.at)), data: { key: String(event.options.key) } });
    if (event.name === "bulk") {
      const items = Array.from({ length: Number(event.options.count) }, (_, n) => ({ n, fail: event.options.fail === true }));
      await core.queue.add(guild, "work", items, "moderation");
    }
    if (event.name === "boom") throw new Error("kaboom");
    await ctx.reply({ content: "ok", ephemeral: true });
  },
  async timer(timer, ctx, core) { core.log("fired", timer.guild, timer.key); },
  async job(job, ctx, core) {
    const data = job.data as { n: number; fail: boolean };
    if (data.fail) throw new Error("job failed on purpose");
    core.log("job", data.n);
  },
  async message(event, ctx, core) { if (event.message.forOtherBot) return; if (event.message.content === "throw") throw new Error("probe broke"); },
});`;

test("legacy timers: unlimited across servers on one alarm, oldest first, the alarm set again for the next; setting one again moves it", { skip, timeout: 60_000 }, async () => {
  const files = await withProbe([], TIMER_PROBE);
  files["bot.ts"] = botTs(["probe"], false, "bot");
  const rig = await TemplateRig.start(files, pool);
  try {
    const now = Date.now();
    const later = now + 3_600_000;
    await rig.command("later", { key: "c", at: now - 1_000 });
    await rig.command("later", { key: "a", at: now - 3_000 }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    await rig.command("later", { key: "b", at: now - 2_000 });
    await rig.command("later", { key: "d", at: later }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    await rig.command("later", { key: "e", at: later + 5_000 });
    await rig.command("later", { key: "e", at: later + 10_000 });
    assert.equal(rig.query("select count(*) as n from core_timers where module = 'probe'")[0]!.n, 5);
    assert.ok(rig.alarms.get("core:timer")! <= now + 2_000, "set for the soonest");
    const first = (await rig.alarm())!;
    assert.equal(first.outcome.ok, true, first.outcome.error);
    assert.deepEqual(logged(first, /fired/), [`info: [probe] fired ${IDS.guildB} a`, `info: [probe] fired ${IDS.guildA} b`, `info: [probe] fired ${IDS.guildA} c`]);
    assert.equal(rig.alarms.get("core:timer"), later, "set again for the next");
    const second = (await rig.alarm())!;
    assert.deepEqual(logged(second, /fired/), [`info: [probe] fired ${IDS.guildB} d`]);
    assert.equal(rig.alarms.get("core:timer"), later + 10_000, "the moved one");
    const third = (await rig.alarm())!;
    assert.deepEqual(logged(third, /fired/), [`info: [probe] fired ${IDS.guildA} e`]);
    assert.equal(rig.alarms.has("core:timer"), false, "nothing left: no alarm");
  } finally { rig.close(); }
});

test("server timers keep the same key and alarm separate in each server", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe([], TIMER_PROBE), pool);
  try {
    const now = Date.now();
    await rig.command("later", { key: "same", at: now - 2_000 });
    await rig.command("later", { key: "same", at: now - 1_000 }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    for (const guild of [IDS.guildA, IDS.guildB]) {
      assert.equal(rig.queryIn(guild, "select count(*) as n from core_timers where module = 'probe'")[0]!.n, 1);
    }
    const first = (await rig.alarm("core:timer", IDS.guildA))!;
    assert.equal(first.outcome.ok, true, first.outcome.error);
    assert.deepEqual(logged(first, /fired/), [`info: [probe] fired ${IDS.guildA} same`]);
    assert.equal(rig.queryIn(IDS.guildB, "select count(*) as n from core_timers where module = 'probe'")[0]!.n, 1);
    const second = (await rig.alarm("core:timer", IDS.guildB))!;
    assert.equal(second.outcome.ok, true, second.outcome.error);
    assert.deepEqual(logged(second, /fired/), [`info: [probe] fired ${IDS.guildB} same`]);
  } finally { rig.close(); }
});

test("the queue does a lane's cap a minute, waits for room, retries a failing job and drops it after 3 tries", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe([], TIMER_PROBE), pool);
  try {
    await rig.command("bulk", { count: 210 });
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 210);
    const first = (await rig.alarm())!;
    assert.equal(logged(first, /\[probe\] job/).length, 100, "the moderation lane's 100 a minute");
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 110);
    const waitUntil = rig.alarms.get("core:timer")!;
    assert.ok(waitUntil > Date.now() + 55_000, "waits for room");
    // Fired early (a preview's button), it does nothing: the lane is full.
    assert.equal(logged((await rig.alarm())!, /\[probe\] job/).length, 0);
    // A minute on: room again.
    rig.exec("update core_lanes set recent = '[]'");
    assert.equal(logged((await rig.alarm())!, /\[probe\] job/).length, 100);
    rig.exec("update core_lanes set recent = '[]'");
    const last = (await rig.alarm())!;
    assert.equal(logged(last, /\[probe\] job/).length, 10);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0);
    assert.equal(rig.alarms.has("core:timer"), false);
    // Jobs that fail: tried again later, dropped after their third try.
    await rig.command("bulk", { count: 2, fail: true });
    for (let attempt = 1; attempt <= 3; attempt++) {
      rig.exec("update core_queue set not_before = 0");
      rig.exec("update core_lanes set recent = '[]'");
      const run = (await rig.alarm())!;
      assert.equal(logged(run, new RegExp(`job work failed \\(try ${attempt}\\): job failed on purpose`)).length, 2, `try ${attempt}`);
      if (attempt === 3) assert.equal(logged(run, /failed 3 times, dropped/).length, 2);
    }
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0);
    // Many at once: added in a few statements, each under a ctx call's 128 KB.
    const many = await rig.command("bulk", { count: 4000 });
    assert.equal(many.outcome.ok, true, many.outcome.error);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 4000);
    assert.ok(many.sql.filter(sql => /^insert into core_queue/.test(sql)).length <= 3);
  } finally { rig.close(); }
});

test("the queue's drain only moves earlier: adds one after another (a join raid) never push it back", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe([], TIMER_PROBE), pool);
  try {
    const drainDue = () => rig.query<{ due: number }>("select due from core_timers where module = 'core' and kind = 'queue' and key = 'drain'")[0]?.due;
    const added = Date.now();
    await rig.command("bulk", { count: 1 });
    const first = drainDue()!;
    assert.ok(first >= added + 1_000 && first <= Date.now() + 1_000, "a second after the first add");
    for (let n = 0; n < 3; n++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      await rig.command("bulk", { count: 1 });
    }
    assert.equal(drainDue(), first, "the later adds leave it");
    assert.ok(rig.alarms.get("core:timer")! <= first + 100, "and the alarm for it");
    // Set for later (a full lane waits for room): an add brings it back to a second from now.
    rig.exec("update core_timers set due = ? where module = 'core' and kind = 'queue'", Date.now() + 50_000);
    await rig.command("bulk", { count: 1 });
    assert.ok(drainDue()! <= Date.now() + 1_000, "earlier");
  } finally { rig.close(); }
});

test("a module that throws: a command answers privately and fails the event; a message still reaches the other modules", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe(["leveling"], TIMER_PROBE), pool);
  try {
    const boom = await rig.command("boom");
    assert.equal(boom.outcome.ok, false);
    assert.match(boom.outcome.error ?? "", /\[probe\] \/probe boom: kaboom/);
    assert.match(textOf(lastMessage(boom)), /Something went wrong with that/);
    const thrown = await rig.message("throw");
    assert.equal(thrown.outcome.ok, true, thrown.outcome.error);
    assert.equal(logged(thrown, /\[probe\] message failed: Error: probe broke/).length, 1);
    assert.ok(memberXp(rig, IDS.guildA, IDS.ada)!.xp > 0, "leveling ran before it");
    const gone = await rig.click("nothing:here", {});
    assert.match(textOf(lastMessage(gone)), /isn't used any more/);
  } finally { rig.close(); }
});

test("assembling: needs first, then by order; combos open; unknown ids and loops are problems; NOTES.md lists settings", async () => {
  const catalog: CatalogEntry[] = [
    { id: "leveling", title: "Leveling", summary: "XP", needs: [], kind: "module", order: 50 },
    { id: "moderation", title: "Moderation", summary: "Mod", needs: ["logs"], kind: "module", order: 10 },
    { id: "logs", title: "Logs", summary: "Logs", needs: [], kind: "module", order: 90 },
    { id: "community", title: "Community", summary: "All of it", needs: [], kind: "combo", modules: ["leveling", "moderation"] },
    { id: "a", title: "A", summary: "", needs: ["b"], kind: "module" },
    { id: "b", title: "B", summary: "", needs: ["a"], kind: "module" },
  ];
  assert.deepEqual(resolveModules(["community"], catalog).modules.map(entry => entry.id), ["logs", "moderation", "leveling"]);
  assert.deepEqual(resolveModules(["leveling", "nope"], catalog).problems, ["No template \"nope\": the catalog has leveling, moderation, logs, community, a, b"]);
  assert.match(resolveModules(["a"], catalog).problems[0]!, /in a loop: a → b → a/);
  const { files, problems } = await assembleTemplate(["leveling"]);
  assert.deepEqual(problems, []);
  assert.match(files["bot.ts"]!, /import leveling from "\.\/lib\/leveling\/index\.ts";\n\nconst bot = compose\(\[leveling\], \{ storage: "server" \}\);/);
  assert.match(files["NOTES.md"]!, /\*\*Leveling\*\* \(`lib\/leveling\/`\): XP for chatting/);
  assert.match(files["NOTES.md"]!, /Settings \(\/settings\): Level-up messages, Which levels get a message, Level-up message, XP cooldown/);
  assert.match(files["NOTES.md"]!, /Commands: `level rank`, `level leaderboard`/);
  assert.ok(files["lib/core/README.md"] && files["lib/leveling/README.md"]);
});

/**
 * A templates folder of the real lib/core and test-only modules (tests/templates-pages-rig.ts): `plain` is a module
 * without a page (with a command, plain hello), which any catalog module may stop being.
 */
function plainTemplates(t: TestContext) {
  const from = pagedTemplates();
  t.after(() => from.close());
  return { dir: from.dir, catalog: from.catalog };
}

test("adding a module: new files only, a changed file is a conflict left alone, bot.ts rewritten only while it is as generated", async t => {
  const from = plainTemplates(t);
  const core = (await assembleTemplate([], from)).files;
  const plain = await addModules(core, ["plain"], from);
  assert.deepEqual(plain.conflicts, []);
  assert.deepEqual(plain.added, ["plain"]);
  assert.ok(plain.files["lib/plain/index.ts"] && !plain.files["lib/core/index.ts"], "core is there already");
  assert.equal(plain.botTs.rewritten, true);
  assert.equal(plain.files["bot.ts"], botTs(["plain"]));
  assert.match(plain.notes, /\*\*Plain\*\*/);
  const edited = { ...core, "bot.ts": core["bot.ts"]!.replace("compose([]", "compose([extras]"), "lib/core/text.ts": "// mine\n" };
  const added = await addModules(edited, ["plain"], from);
  assert.equal(added.botTs.rewritten, false);
  assert.equal(added.files["bot.ts"], undefined);
  assert.deepEqual(added.botTs.imports, ['import plain from "./lib/plain/index.ts";']);
  assert.deepEqual(added.botTs.compose, ["plain"]);
  assert.deepEqual(added.conflicts, ["lib/core/text.ts"]);
  assert.equal(added.files["lib/core/text.ts"], undefined);
  // Already there: nothing to add.
  const again = await addModules({ ...core, ...plain.files }, ["plain"], from);
  assert.deepEqual([again.added, Object.keys(again.files), again.conflicts], [[], [], []]);
});

test("compose refuses at load (so check says so): one command in two modules (same group and name), naming both; staff checks need no roles flag", { skip, timeout: 60_000 }, async t => {
  const from = plainTemplates(t);
  const clash = `import { defineModule } from "../core/index.ts";
    export default defineModule({ id: "probe", title: "Probe", manifest: { commands: [{ name: "hello", group: "plain", description: "Mine" }] }, async command() {} });`;
  const checked = await checkBot(await withProbe(["plain"], clash, from), { pool });
  assert.equal(checked.ok, false);
  assert.match(checked.problems.join("\n"), /plain and probe both have the command "plain hello": rename one, or put it in the module's own group/);
  // Its own group: fine, though plain has a hello too.
  const own = clash.replace('group: "plain"', 'group: "probe"');
  assert.deepEqual((await checkBot(await withProbe(["plain"], own, from), { pool })).problems, []);
  // fetchMember needs no flag, so a staff check asks servers for nothing.
  const staffless = `import { defineModule } from "../core/index.ts";
    export default defineModule({ id: "probe", title: "Probe", staff: true, async interaction() {} });`;
  const staffOnly = await checkBot(await withProbe([], staffless), { pool });
  assert.deepEqual(staffOnly.problems, []);
  assert.equal(staffOnly.manifest!.roles, undefined);
});

/** A template file's exports, run in Node (template code imports only types from camel-bots). */
const lib = (path: string) => import(new URL(`../templates/lib/${path}`, import.meta.url).href);

test("core's helpers: messages fit Discord's limits, refusals are told apart, durations and settings parse", async () => {
  const { fitMessage, classifyRefusal } = await lib("core/post.ts");
  const { parseDuration, formatDuration, fitText } = await lib("core/text.ts");
  const { cleanValue, parseTyped } = await lib("core/settings.ts");
  assert.equal(fitMessage("   "), null);
  assert.equal(fitMessage("x".repeat(2500)).length, 2000);
  assert.deepEqual(fitMessage({ content: "", embeds: [{ title: " ", fields: [{ name: "", value: "x" }, { name: "a", value: "b" }] }] }), { content: undefined, embeds: [{ title: undefined, description: undefined, footer: undefined, fields: [{ name: "a", value: "b" }] }] });
  assert.equal(fitMessage({ embeds: [{ title: "" }] }), null);
  const layout = fitMessage({ layout: [{ type: "container", components: [{ type: "text", content: "y".repeat(5000) }, { type: "text", content: "" }, { type: "section", text: ["", "z"], accessory: { type: "button", customId: "a:b", label: "B" } }] }] });
  const texts = layout.layout[0].components;
  assert.equal(texts.length, 2, "the empty text left out");
  assert.ok(texts[0].content.length + texts[1].text.join("").length <= 4000);
  assert.deepEqual(texts[1].text, ["…", "z"]);
  assert.equal(classifyRefusal(NOT_ADDED), "not_added");
  assert.equal(classifyRefusal("the bot's Discord app lacks the Send Messages permission here"), "no_permission");
  assert.equal(classifyRefusal("Discord POST /channels/1/messages failed: 403 (50001) Missing Access"), "no_access");
  assert.equal(classifyRefusal("Discord POST /channels/1/messages failed: 404 (10003) Unknown Channel"), "gone");
  assert.equal(classifyRefusal("invalid message: content is over 2000 characters"), "invalid");
  assert.equal(classifyRefusal("slow down: a bot can make 200 Discord actions per 10 s"), "busy");
  assert.equal(classifyRefusal("Discord POST /channels/1/messages failed: 502"), "busy");
  assert.deepEqual(["10m", "2h 30m", "1d", "90s", "1 week", "5", "soon", ""].map(parseDuration), [600_000, 9_000_000, 86_400_000, 90_000, 604_800_000, 300_000, null, null]);
  assert.deepEqual([0, 45_000, 9_000_000, 90_061_000].map(formatDuration), ["0s", "45s", "2h 30m", "1d 1h"]);
  assert.equal(fitText("one two three four five", 16), "one two three…");
  assert.equal(fitText("one two three four five", 12), "one two thr…");
  const number = { kind: "number", label: "N", default: 1, min: 1, max: 10, integer: true };
  assert.deepEqual([cleanValue(number, 5), cleanValue(number, 11), cleanValue(number, 2.5), cleanValue(number, "5")], [5, undefined, undefined, undefined]);
  assert.deepEqual(parseTyped(number, "1,0"), { value: 10 });
  assert.deepEqual(parseTyped(number, ""), { value: 1 });
  assert.deepEqual(cleanValue({ kind: "roles", label: "R" }, [IDS.roleA, IDS.roleA, "nope"]), undefined);
  assert.deepEqual(cleanValue({ kind: "roles", label: "R" }, [IDS.roleA, IDS.roleA]), [IDS.roleA]);
  assert.deepEqual(cleanValue({ kind: "choice", label: "C", default: "a", choices: { a: "A", b: "B" } }, "c"), undefined);
});

const STAFF_PROBE = `import { defineModule, card, privately } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe", staff: true,
  manifest: { roles: true, commands: [{ name: "panel", group: "probe", description: "A staff button" }, { name: "daily", group: "probe", description: "Once a day" }] },
  async command(event, ctx, core) {
    if (event.name === "daily") {
      const wait = await core.cooldown(event.guild ?? "", event.user.id, "daily", 86_400_000);
      await ctx.reply(privately(wait ? "wait " + wait : "claimed, with " + core.timeLeft() + " ms left"));
      return;
    }
    await ctx.reply(card({ title: "Staff only", rows: [{ type: "row", components: [{ type: "button", customId: "probe:staff", label: "Do it" }] }] }));
  },
  async interaction(event, ctx, core) {
    const ok = await core.isStaff(event.guild ?? "", event.user.id);
    await ctx.reply(privately(ok ? "done" : "staff only"));
  },
});`;

test("staff buttons check the staff roles from /settings' General page (or the owner); cooldowns say how long is left", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe([], STAFF_PROBE), pool);
  try {
    const general = await rig.command("settings");
    assert.match(textOf(lastMessage(general)), /⚙️ General[\s\S]*Staff roles\*\*: None/);
    const bo = { id: IDS.bo, name: "Bo" };
    const panel = await rig.command("panel");
    const id = rig.lastMessageId(panel);
    // Ada owns the test server; Bo has no staff role yet.
    assert.match(textOf(lastMessage(await rig.click("probe:staff", { messageId: id, user: bo }))), /staff only/);
    await rig.click("core:s:set:core:staffRoles", { messageId: rig.lastMessageId(general), values: [IDS.roleB] });
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    assert.match(textOf(lastMessage(await rig.click("probe:staff", { messageId: id, user: bo }))), /done/);
    const first = textOf(lastMessage(await rig.command("daily")));
    const left = Number(/with (\d+) ms left/.exec(first)?.[1]);
    assert.ok(left > 20_000 && left <= 24_000, first);
    assert.match(textOf(lastMessage(await rig.command("daily"))), /wait 8[0-9]{7}/);
    assert.match(textOf(lastMessage(await rig.command("daily", {}, { user: bo }))), /claimed/);
  } finally { rig.close(); }
});
