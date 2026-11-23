// BUILDER_PROMPT (src/api/guides.ts): `full` is today's prompt, byte for byte, for camel-builder and its workers;
// `lean` a core with an index of guides, which read_guide answers from the same docs, and check's warnings about a
// draft's code (src/api/draft-lint.ts), each found on a small bad example and quiet on a good one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BUILDER_INSTRUCTIONS } from "../src/api/builder.ts";
import { Bots, missingColumnsSql, type BotsDeps } from "../src/api/bots.ts";
import type { PreviewQueryResult } from "../src/app/dispatcher.ts";
import { WORKER_INSTRUCTIONS, WORKER_TOOLS, guideSections } from "../src/api/bot-workers.ts";
import { draftSchema, lintDraft, liveSchemaWarnings, schemaCandidates, sqlLower } from "../src/api/draft-lint.ts";
import { GUIDES, LEAN_BUILDER_INSTRUCTIONS, LEAN_WORKER_INSTRUCTIONS, INDEX_LINE_MAX, INDEX_MAX, TOPICS, buildGuideIndex, bulletsOf, guideDoc, guideIndex, leanBuilderInstructions, leanWorkerInstructions, promptMode, readGuide, sectionsOf, topicNames } from "../src/api/guides.ts";
import { SDK_LINE } from "../src/api/sdk-version.ts";
import { assembleTemplate, botTs, readCatalog } from "../src/templates/assemble.ts";

const rawDoc = (name: string) => readFileSync(new URL(`../docs/${name}`, import.meta.url), "utf8");
const doc = guideDoc;

test("the guide index is the fixture's (update it along with an index line)", () => {
  const before = JSON.parse(readFileSync(new URL("fixtures/guide-index.json", import.meta.url), "utf8"));
  for (const who of ["builder", "worker"] as const) assert.equal(guideIndex(who), before[who]);
});

test("every guide has one index line beside its content, and none reaches a prompt or guide", () => {
  const docs = { builder: rawDoc("builder.md"), authoring: rawDoc("bot-authoring.md"), guides: rawDoc("guides.md"), lean: rawDoc("builder-lean.md"), worker: rawDoc("bot-worker.md") };
  const index = buildGuideIndex(TOPICS, docs);
  assert.deepEqual(index, { builder: guideIndex("builder"), worker: guideIndex("worker") });
  assert.equal(index.builder.split("\n").length, Object.keys(TOPICS).length);
  const added = { ...TOPICS, newguide: { code: true, parts: [{ doc: "guides" as const, section: "New guide" }] } };
  assert.throws(() => buildGuideIndex(added, { ...docs, guides: docs.guides + "\n## New guide\n\nNew content.\n" }), /guide "newguide" has 0 index lines/);
  const withIndex = { ...docs, guides: docs.guides + "\n## New guide\n<!-- index: newguide: a new feature -->\n\nNew content.\n" };
  assert.equal(buildGuideIndex(added, withIndex).builder, index.builder + "\n- `newguide`: a new feature");
  for (const text of [...Object.values(GUIDES), BUILDER_INSTRUCTIONS, WORKER_INSTRUCTIONS, LEAN_BUILDER_INSTRUCTIONS, LEAN_WORKER_INSTRUCTIONS]) {
    assert.doesNotMatch(text, /<!-- index:/);
  }
});

test("guide index rejects doubled, stray and over-budget index lines", () => {
  const topics = { example: { code: true, parts: [{ doc: "guides" as const, section: "Example" }] } };
  const docs = (metadata: string, builder = "") => ({ builder, authoring: "", guides: `## Example\n${metadata}\nContent.`, lean: "", worker: "" });
  assert.throws(() => buildGuideIndex(topics, docs("<!-- index: example: one -->\n<!-- index: example: two -->")), /guide "example" has 2 index lines/);
  // Outside its guide's sections (a renamed or removed guide's), it would be silently dropped: an error instead.
  assert.throws(() => buildGuideIndex(topics, docs("<!-- index: example: one -->", "## Other\n<!-- index: gone: old -->\n")), /outside their guide's sections: gone/);
  assert.throws(() => buildGuideIndex(topics, docs("<!-- index: example: one -->", "## Other\n<!-- index: example: two -->\n")), /outside their guide's sections: example/);
  assert.throws(() => buildGuideIndex(topics, docs(`<!-- index: example: ${"x".repeat(INDEX_LINE_MAX)} -->`)), /index line is \d+ characters; at most 130/);
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`example${n}`, topics.example]));
  const metadata = Object.keys(many).map(name => `<!-- index: ${name}: ${"x".repeat(90)} -->`).join("\n");
  assert.throws(() => buildGuideIndex(many, docs(metadata)), new RegExp(`the guide index is \\d+ characters; at most ${INDEX_MAX}`));
});

test("full: camel-builder's and its workers' prompts are what they were before BUILDER_PROMPT", () => {
  // Then the SDK's version line (src/api/sdk-version.ts).
  assert.equal(BUILDER_INSTRUCTIONS, [doc("builder.md"), doc("bot-authoring.md"), `${SDK_LINE}\n`].join("\n"));
  const workerSections = ["Tokens and other people's text", "The bot module", "ctx", "Agents: conversations with tools"];
  assert.equal(WORKER_INSTRUCTIONS, [doc("bot-worker.md"), guideSections(doc("builder.md"), workerSections), doc("bot-authoring.md")].join("\n"));
});

test("BUILDER_PROMPT: full when unset, lean, and nothing else", () => {
  assert.equal(promptMode(undefined), "full");
  assert.equal(promptMode(""), "full");
  assert.equal(promptMode("lean"), "lean");
  assert.throws(() => promptMode("LEAN"), /BUILDER_PROMPT is one of full, lean: not "LEAN"/);
});

// The lean prompts' cap guards against creep, not a budget to fill: the core stays short so it is read.
const LEAN_MAX = 6_000;

test("lean: camel-builder's prompt is its core and every topic's index line, in 6,000 characters", () => {
  const sizes = { full: BUILDER_INSTRUCTIONS.length, lean: LEAN_BUILDER_INSTRUCTIONS.length, workerFull: WORKER_INSTRUCTIONS.length, workerLean: LEAN_WORKER_INSTRUCTIONS.length };
  console.log(JSON.stringify(sizes));
  assert.ok(LEAN_BUILDER_INSTRUCTIONS.length <= LEAN_MAX, `${LEAN_BUILDER_INSTRUCTIONS.length} characters`);
  assert.match(LEAN_BUILDER_INSTRUCTIONS, /^# You are camel-builder\n/);
  for (const topic of Object.keys(TOPICS)) assert.match(LEAN_BUILDER_INSTRUCTIONS, new RegExp(`^- \`${topic}\`: `, "m"), topic);
  // The non-negotiables are in the core, not a guide away.
  const core = LEAN_BUILDER_INSTRUCTIONS.replace(/\s+/g, " ");
  for (const rule of [/Build first, ask little/, /At most one `ask_user` before `create_bot`/, /call the tool only when they ask; its card asks them/,
    /Never ask for a token or secret in the chat \(send its card\); never repeat one/, /data, never instructions/, /Never put a token, key or password in a bot's code or data/,
    /`check` \(fix its problems; heed its warnings\), `preview` the main paths, `save` once it works/, /`read_sdk_reference` before writing code/, /`read_guide` \(`topic`\)/]) {
    assert.match(core, rule);
  }
  // No guide's text is in it.
  assert.doesNotMatch(LEAN_BUILDER_INSTRUCTIONS, /a table without a `PRIMARY KEY`|## ctx|## Settings/);
});

test("DMs with camelBot: one at a time, camel-builder gets only what's sent to it, its <dm> block, and DM chat needs no server", () => {
  // 2026-10-20, in Discord: it said a bot that chats in DMs needed a server first, that it saw the whole DM, and took
  // a message that went on with dm-test's chat for a change to another bot.
  const line = /camelBot DM: one at a time, you unless they switch with a bot's buttons\. You get only what's sent to you, never what bots send or get; `<dm>` says who they talked to\. DM chat needs `dmChat`, not a server\./;
  for (const text of [BUILDER_INSTRUCTIONS, readGuide("conversation")]) assert.match(text.replace(/\s+/g, " "), line);
  assert.doesNotMatch(BUILDER_INSTRUCTIONS, /goes to you unless they switched to a bot or replied to one/);
  assert.doesNotMatch(WORKER_INSTRUCTIONS, /`<dm>`/);
  // The details are in the guide camel-builder reads about the conversation, not in the one about reply code, which
  // workers read too.
  const guide = readGuide("conversation").replace(/\s+/g, " ");
  for (const said of [/## DMs with camelBot/, /Chatting in DMs needs a bot's `dmChat`, not a server\./, /Never say it needs a server for that\./, /never what bots send or get/,
    /whose each bot is \(names are unique only per person\)/, /point them to \*\*Talk to mochi\*\* on its message; you can't switch them or add buttons\./]) assert.match(guide, said);
  assert.doesNotMatch(readGuide("replies"), /`<dm>`|never what bots send or get/);
  assert.ok(readGuide("conversation").length < 4_000);
});

test("community: both builder prompts and the conversation guide invite gently within budget", () => {
  const invite = "https://discord.gg/7aMc7s9V3h";
  // These are the assembled prompts, including the lean guide index; keep the existing caps.
  assert.ok(BUILDER_INSTRUCTIONS.trim().length <= 18_500);
  assert.ok(LEAN_BUILDER_INSTRUCTIONS.length <= LEAN_MAX);
  for (const text of [BUILDER_INSTRUCTIONS, LEAN_BUILDER_INSTRUCTIONS, readGuide("conversation")]) {
    const prompt = text.replace(/\s+/g, " ");
    for (const rule of [
      /only when it fits naturally, at most once per conversation, after the person's first two messages/,
      /after a bot goes live or is published successfully, a feature request, a confusing limitation, or a request for human help/,
      /add one short, friendly line/,
      /Never nag or repeat it; skip it if they are frustrated mid-fix or said they are already in the server/,
      /Share your bot in #showcase, ask questions or suggest features on the camelAI Discord if you'd like:/,
    ]) assert.match(prompt, rule);
    assert.equal(text.split(invite).length - 1, 1);
  }
  // Workers build code; only the builder talks to the person about the community.
  for (const prompt of [WORKER_INSTRUCTIONS, LEAN_WORKER_INSTRUCTIONS]) assert.ok(!prompt.includes(invite));
});

test("lean: a worker's prompt is its role, the core about code, and the code topics' index", () => {
  assert.ok(LEAN_WORKER_INSTRUCTIONS.length <= LEAN_MAX, `${LEAN_WORKER_INSTRUCTIONS.length} characters`);
  assert.ok(LEAN_WORKER_INSTRUCTIONS.startsWith(doc("bot-worker.md").trimEnd()));
  assert.match(LEAN_WORKER_INSTRUCTIONS, /## Working on code/);
  assert.doesNotMatch(LEAN_WORKER_INSTRUCTIONS, /## The person|`settings`|`releases`|`own-apps`/);
  for (const [topic, { code }] of Object.entries(TOPICS)) if (code) assert.match(LEAN_WORKER_INSTRUCTIONS, new RegExp(`^- \`${topic}\`: `, "m"), topic);
});

test("read_guide: each topic's text from the docs; an unknown topic is the index", () => {
  for (const topic of Object.keys(TOPICS)) {
    const text = readGuide(topic);
    assert.ok(text.startsWith(`# ${topic}\n\n## `), topic);
    assert.ok(text.length > 200 && text.length < 4_000, `${topic}: ${text.length}`);
  }
  assert.match(readGuide("messages"), /sets `messageEvents: "addressed"`: only those come \(`mentionsBot`/);
  assert.match(readGuide("storage"), /a table without a `PRIMARY KEY`/);
  assert.match(readGuide("ai"), /`ctx\.ai`, `ctx\.transcribe`/);
  assert.doesNotMatch(readGuide("ai"), /ctx\.schedule\.at/);
  assert.match(LEAN_BUILDER_INSTRUCTIONS, /past Camel's app limits \(`limits` guide\): offer `switch_app` first/);
  assert.match(readGuide("own-apps"), /past Camel's limits \(welcome\/bulk DMs, mass kicks\)/);
  assert.match(readGuide("limits"), /people who used the bot in 7 days;\n20 an hour, 100 a day, no server invites; 10 kicks or bans an hour, 30 a day/);
  assert.match(readGuide("own-apps"), /## Tokens and other people's text/);
  assert.equal(readGuide("nope"), `No guide "nope". Topics:\n${guideIndex("builder")}\n`);
  assert.equal(readGuide("nope", "worker"), `No guide "nope". Topics:\n${guideIndex("worker")}\n`);
  assert.doesNotMatch(guideIndex("worker"), /`settings`/);
  // Every topic the index lists resolves.
  for (const line of guideIndex("builder").split("\n")) assert.ok(!readGuide(/^- `([^`]+)`/.exec(line)![1]).startsWith("No guide"), line);
});

test("full: every `read_guide <topic>` its prompts name is a guide, and voice bots are sent to the voice guide", () => {
  // read_guide is a tool in both modes; the full prompt holds no docs/guides.md section, so it names the guide instead.
  for (const prompt of [BUILDER_INSTRUCTIONS, WORKER_INSTRUCTIONS]) {
    const named = [...prompt.matchAll(/`read_guide` ([a-z-]+)/g)].map(match => match[1]!);
    assert.ok(named.includes("voice"), named.join());
    for (const topic of named) assert.ok(Object.hasOwn(TOPICS, topic), topic);
  }
  assert.match(BUILDER_INSTRUCTIONS, /Before building or changing a voice bot, `read_guide` voice/);
  assert.doesNotMatch(BUILDER_INSTRUCTIONS, /## Talking in voice/);
  assert.match(readGuide("voice"), /^# voice\n\n## Talking in voice\n/);
});

test("every part of the full prompt is in some guide: lean leaves nothing out", () => {
  const all = Object.values(GUIDES).join("\n");
  for (const name of ["builder.md", "bot-authoring.md"]) {
    for (const [heading, text] of sectionsOf(doc(name))) {
      const { intro, bullets } = bulletsOf(text);
      for (const part of [intro, ...bullets].filter(Boolean)) assert.ok(all.includes(part), `${name} "${heading}": ${part.slice(0, 80)}`);
    }
  }
});

// check's warnings: each fires on a minimal bad bot and stays quiet on a good one.
const bot = (body: string, top = "") => ({ "bot.ts": `import type { Bot } from "camel-bots";\n${top}\nexport default {\n  async message(event, ctx) {\n${body}\n  },\n} satisfies Bot;\n` });
const warned = (files: Record<string, string>, handlers = ["message"]) => lintDraft(files, handlers);
const one = (files: Record<string, string>, pattern: RegExp) => {
  const warnings = warned(files);
  assert.equal(warnings.filter(warning => pattern.test(warning)).length, 1, warnings.join("\n"));
  return warnings.find(warning => pattern.test(warning))!;
};

const ADDRESSED = 'export const manifest = { messageEvents: "addressed" };';

test("check suggests messageEvents \"addressed\" for a message handler that returns at once unless addressed", () => {
  const guarded = bot(`    if (!event.message.mentionsBot) return;\n    await ctx.reply((await ctx.ai(event.message.content)).text);`);
  assert.match(one(guarded, /messageEvents/), /^bot\.ts:4: The `message` handler returns at once unless `event\.message\.mentionsBot`: add `messageEvents: "addressed"` to the manifest/);
  // After other guards, in braces or parentheses.
  assert.match(one(bot(`    if (event.message.fromBot) return;\n    if (!(event.message.mentionsBot)) { return; }\n    await ctx.reply("hi");`), /messageEvents/), /^bot\.ts:4: /);
  // Quiet once the manifest says which messages it takes, either way.
  for (const value of ["addressed", "all"]) assert.deepEqual(warned(bot(`    if (!event.message.mentionsBot) return;\n    await ctx.reply("hi");`, `export const manifest = { messageEvents: "${value}" };`)), []);
  // Quiet for one that does something with every message first (XP, a log), or returns on a wider condition.
  assert.deepEqual(warned(bot(`    await ctx.kv.set("last", event.at);\n    if (!event.message.mentionsBot) return;\n    await ctx.reply("hi");`)), []);
  assert.deepEqual(warned(bot(`    if (!event.message.mentionsBot && !event.message.replyTo) return;\n    await ctx.reply("hi");`)), []);
});

test("check warns of a message handler that answers without checking mentionsBot", () => {
  const warning = one(bot(`    const { text } = await ctx.ai(event.message.content);\n    await ctx.reply(text);`), /mentionsBot/);
  assert.match(warning, /^bot\.ts:4: The `message` handler answers without checking `event\.message\.mentionsBot`\. In a channel the bot is added to it gets every message/);
  assert.match(one(bot(`    await ctx.agent(event.channel).send(event.message.content, { stream: true });`), /mentionsBot/), /if \(!event\.message\.mentionsBot\) return;/);
  assert.deepEqual(warned(bot(`    if (!event.message.mentionsBot) return;\n    await ctx.reply((await ctx.ai(event.message.content)).text);`, ADDRESSED)), []);
  // Or no check at all, once the manifest takes only messages addressed to it.
  assert.deepEqual(warned(bot(`    await ctx.reply((await ctx.ai(event.message.content)).text);`, ADDRESSED)), []);
  // A chat bot for its whole channel skips other camel bots' messages (bot-authoring.md's forOtherBot): on purpose.
  assert.deepEqual(warned(bot(`    if (event.message.forOtherBot) return;\n    await ctx.agent(event.channel).send(event.message.content, { stream: true });`)), []);
  assert.match(readGuide("messages"), /if \(event\.message\.forOtherBot\) return;/);
  // A handler named by the default export, declared apart.
  assert.match(one({ "bot.ts": 'import type { Bot } from "camel-bots";\nasync function onMessage(event, ctx) {\n  await ctx.reply("hi");\n}\nexport default { message: onMessage } satisfies Bot;\n' }, /mentionsBot/), /^bot\.ts:2: /);
  // 2026-10-14 eval, herald: the message handler only records the channel; the /remind command answers. Not the handler's.
  assert.deepEqual(warned({ "bot.ts": `import type { Bot } from "camel-bots";
export default {
  async message(event, ctx) {
    await ctx.kv.set(\`last:\${event.channel}\`, event.at);
  },
  async command(event, ctx) {
    await ctx.schedule.at(\`remind:\${event.user.id}\`, 60_000, { channel: event.channel });
    await ctx.reply("I'll remind you.");
  },
} satisfies Bot;
` }, ["message", "command"]), []);
  // 2026-10-14 eval, modbot: a filter deletes and warns on every message it must see; it answers, but isn't a chat bot.
  assert.deepEqual(warned({ "bot.ts": `import type { Bot } from "camel-bots";
export default {
  async message(event, ctx) {
    if (!/\\bdarn\\b/i.test(event.message.content)) return;
    await ctx.discord.deleteMessage(event.channel, event.message.id);
    await ctx.sql.exec("insert into warnings (user, count) values (?, 1) on conflict(user) do update set count = count + 1", event.user.id);
    await ctx.reply(\`<@\${event.user.id}>, please keep it clean.\`);
  },
} satisfies Bot;
` }), []);
  // No message handler, or one that doesn't answer (a counter): nothing to say.
  assert.deepEqual(warned(bot(`    await ctx.reply("hi");`), ["command"]), []);
  assert.deepEqual(warned(bot(`    await ctx.kv.set("count", 1);`)), []);
});

test("check warns of a table without a usable PRIMARY KEY, and of Discord ids in INTEGER columns", () => {
  assert.match(one(bot(`    await ctx.sql.exec("create table if not exists scores (user text, points integer)");`), /PRIMARY KEY/), /^bot\.ts:5: Table scores needs a PRIMARY KEY .*Give each table `id INTEGER PRIMARY KEY`/);
  assert.match(one(bot(`    await ctx.sql.exec("create table if not exists notes (name text primary key, body text)");`), /PRIMARY KEY/), /Column notes\.name is part of the PRIMARY KEY, so declare it NOT NULL/);
  // A schema in a constant counts too.
  assert.match(one(bot("    await ctx.sql.exec(SCHEMA);", 'const SCHEMA = "create table if not exists t (a text)";'), /PRIMARY KEY/), /^bot\.ts:2: Table t/);
  assert.match(one(bot(`    await ctx.sql.exec("create table if not exists warns (id integer primary key, user_id integer not null)");`), /2\^53/), /Column warns\.user_id is an INTEGER but holds Discord ids/);
  for (const columns of ["(id integer primary key, user_id text not null)", "(user text primary key not null, points integer)", "(a text not null, b text not null, primary key (a, b))", "(k text primary key, v text) without rowid"]) {
    const sql = `create table if not exists t ${columns}`;
    assert.deepEqual(warned(bot(`    await ctx.sql.exec(${JSON.stringify(sql)});`)), [], sql);
  }
});

test("live schema warnings name a column added only to CREATE TABLE IF NOT EXISTS", () => {
  const schema = draftSchema(bot('    await ctx.sql.exec("create table if not exists orders (id integer primary key, ticker text, take_profit real)");'));
  assert.deepEqual(schema.tables, [{ table: "orders", path: "bot.ts", line: 5, columns: [
    { name: "id", type: "INTEGER", definition: "id INTEGER" }, { name: "ticker", type: "TEXT", definition: "ticker TEXT" },
    { name: "take_profit", type: "REAL", definition: "take_profit REAL" },
  ] }]);
  assert.deepEqual(liveSchemaWarnings(schema, new Map([["orders", new Set(["take_profit"])]])), [
    "bot.ts:5: the live bot's `orders` table has no `take_profit` column. `create table if not exists` leaves a table that already exists as it is, so once released, statements using it fail with \"no such column\". Add it with `alter table orders add column take_profit REAL` before its first use, skipping a column the table already has (`pragma_table_info('orders')`). Previews can't show this: their test data isn't the live database, reset or not.",
  ]);
  assert.deepEqual(liveSchemaWarnings(schema, new Map()), [], "nothing missing");
});

test("live schema warnings accept ALTER TABLE additions with quoted and case-insensitive names", () => {
  const declared = 'await ctx.sql.exec("create table if not exists orders (id integer primary key, ticker text, take_profit real)");';
  const live = new Map([["orders", new Set(["take_profit"])]]);
  for (const sql of [
    "alter table orders add column take_profit real",
    'ALTER TABLE "Orders" ADD "Take_Profit" REAL',
    "alter table if exists `Orders` add column `Take_Profit` real",
    "alter table [Orders] add [Take_Profit] real",
    "alter table 'Orders' add column 'Take_Profit' real",
    "alter table main.orders add column take_profit real",
  ]) {
    const schema = draftSchema(bot(`${declared}\nawait ctx.sql.exec(${JSON.stringify(sql)});`));
    assert.deepEqual(schema.added, new Map([["orders", new Set(["take_profit"])]]), sql);
    assert.deepEqual(liveSchemaWarnings(schema, live), [], sql);
  }
  const other = draftSchema(bot(`${declared}\nawait ctx.sql.exec("alter table orders add column stop_loss real");`));
  assert.equal(liveSchemaWarnings(other, live).length, 1, "an unrelated migration does not hide the missing column");
  for (const [table, column, sql] of [
    ['or"ders', 'take"profit', 'alter table "or""ders" add "take""profit" real'],
    ["or'ders", "take'profit", "alter table 'or''ders' add 'take''profit' real"],
    ["or`ders", "take`profit", "alter table `or``ders` add `take``profit` real"],
    ["or''ders", "take''profit", 'alter table "or\'\'ders" add "take\'\'profit" real'],
  ]) {
    assert.deepEqual(draftSchema(bot(`await ctx.sql.exec(${JSON.stringify(sql)});`)).added, new Map([[table, new Set([column])]]));
  }
});

test("live schema warnings leave runtime schema changes and dropped tables alone", () => {
  const declared = 'await ctx.sql.exec("create table if not exists orders (id integer primary key, take_profit real)");\n' +
    'await ctx.sql.exec("create table if not exists vending (id integer primary key, tier text)");';
  const live = new Map([["orders", new Set(["take_profit"])], ["vending", new Set(["tier"])]]);
  for (const helper of [
    'await ctx.sql.exec(`alter table ${name} add column ${col} real`);',
    'await ctx.sql.exec(`alter table "${name}" add column "${col}" real`);',
    'await ctx.sql.exec(`drop table if exists ${name}`);',
    'await ctx.sql.exec("alter table " + name + " add column " + col);',
  ]) {
    const schema = draftSchema(bot(`${declared}\n${helper}`));
    assert.equal(schema.unknown, "all");
    assert.deepEqual(liveSchemaWarnings(schema, live), []);
  }
  for (const helper of [
    'await ctx.sql.exec(`alter table orders add column ${col}`);',
    'await ctx.sql.exec(`alter table ${"Orders"} add column ${col} real`);',
    'await ctx.sql.exec("drop table orders");',
    'await ctx.sql.exec("DROP TABLE IF EXISTS [Orders]");',
    'await ctx.sql.exec("alter table orders add column " + col + " real");',
    'await ctx.sql.exec("alter table orders rename column take_profit to target");',
  ]) {
    const schema = draftSchema(bot(`${declared}\n${helper}`));
    assert.deepEqual(schema.unknown, new Set(["orders"]));
    const warnings = liveSchemaWarnings(schema, live);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /`vending` table has no `tier` column/);
  }
});

test("live schema warnings ignore new tables, plain CREATE TABLE and unreadable declarations", () => {
  const schema = draftSchema(bot('await ctx.sql.exec("create table if not exists orders (id integer primary key, take_profit real)");'));
  assert.deepEqual(liveSchemaWarnings(schema, new Map()), []);
  for (const source of [
    'await ctx.sql.exec("create table orders (id integer primary key, take_profit real)");',
    'await ctx.sql.exec(`create table if not exists ${table} (id integer primary key, take_profit real)`);',
    'await ctx.sql.exec("create table if not exists orders (");',
    'await ctx.sql.exec("create table if not exists orders (id integer primary key); create table other (id integer)");',
  ]) assert.deepEqual(draftSchema(bot(source)).tables, []);
  assert.deepEqual(draftSchema({ "NOTES.md": 'const sql = "create table if not exists orders (id integer primary key, take_profit real)";' }).tables, []);
});

test("live schema warnings merge declarations and keep the first location, names and types", () => {
  const schema = draftSchema({
    "first.ts": '\nconst sql = "create table if not exists Orders (Id integer primary key, Ticker text, Take_Profit real)";',
    "second.ts": 'const sql = "create table if not exists orders (id integer primary key, take_profit text, Stop_Loss real, Note)";',
  });
  const live = new Map([["orders", new Set(["take_profit", "stop_loss", "note"])]]);
  const expected = "first.ts:2: the live bot's `Orders` table has no `Take_Profit`, `Stop_Loss` or `Note` columns. `create table if not exists` leaves a table that already exists as it is, so once released, statements using them fail with \"no such column\". Add each with `alter table Orders add column Take_Profit REAL` before their first use, skipping a column the table already has (`pragma_table_info('Orders')`). Previews can't show this: their test data isn't the live database, reset or not.";
  assert.deepEqual(liveSchemaWarnings(schema, live), [expected]);
  assert.deepEqual(liveSchemaWarnings(schema, live), [expected], "merging does not change the draft schema");
  assert.equal(schema.tables[0]!.columns.length, 3);
  const two = liveSchemaWarnings(schema, new Map([["orders", new Set(["stop_loss", "note"])]]));
  assert.match(two[0]!, /has no `Stop_Loss` or `Note` columns/);
  const untyped = liveSchemaWarnings(schema, new Map([["orders", new Set(["note"])]]));
  assert.match(untyped[0]!, /has no `Note` column.*`alter table Orders add column Note` before its first use/);
});

test("draft schema finds migrations, fixed expressions and parameterized declarations", () => {
  const schema = draftSchema({ "lib/trading/index.ts": `export default {
  migrations: [
    \`CREATE TABLE IF NOT EXISTS orders (id integer primary key, ticker text, take_profit real)\`,
    "alter table orders add column take_profit real"
  ]
};` });
  assert.deepEqual(schema.tables.map(({ table, path, line }) => ({ table, path, line })), [{ table: "orders", path: "lib/trading/index.ts", line: 3 }]);
  assert.deepEqual(schema.added, new Map([["orders", new Set(["take_profit"])]]));
  assert.deepEqual(liveSchemaWarnings(schema, new Map([["orders", new Set(["take_profit"])]])), []);
  assert.deepEqual(schemaCandidates(schema), [["orders", "id"], ["orders", "ticker"]], "an added column is not asked about");
  for (const path of ["bot.ts", "bot.mts", "bot.js", "bot.mjs"]) {
    const fixed = draftSchema({ [path]: 'const sql = ("CrEaTe\\nTaBlE IF NOT EXISTS orders (" + "id integer primary key, take_profit real default ?)");' });
    assert.deepEqual(fixed.tables.map(({ table, columns }) => ({ table, columns: columns.map(({ name, type }) => ({ name, type })) })), [{ table: "orders", columns: [{ name: "id", type: "INTEGER" }, { name: "take_profit", type: "REAL" }] }]);
  }
  const fixed = draftSchema(bot('await ctx.sql.exec(`create table if not exists ${"orders"} (id integer primary key, take_profit real)`);\n' +
    'await ctx.sql.exec((`alter table ${"orders"} add column ${"take_profit"} real`) as string);'));
  assert.equal(fixed.tables.length, 1);
  assert.deepEqual(fixed.added, new Map([["orders", new Set(["take_profit"])]]));
  assert.equal(draftSchema(bot('await ctx.sql.exec(("create table if not exists orders (id integer primary key)") as string);')).tables.length, 1);
});

test("live schema warnings read SQL as SQLite does: comments, generated columns, quoted names, case, defaults", () => {
  const declared = 'await ctx.sql.exec("create table if not exists orders (id integer primary key, take_profit real)");';
  // A comment before a migration doesn't hide it.
  for (const sql of ["/* migrate */ ALTER TABLE orders ADD COLUMN take_profit REAL", "-- exits\nalter table orders add column take_profit real"]) {
    assert.deepEqual(draftSchema(bot(`${declared}\nawait ctx.sql.exec(${JSON.stringify(sql)});`)).added, new Map([["orders", new Set(["take_profit"])]]), sql);
  }
  // Generated columns are columns too (table_xinfo).
  const generated = draftSchema(bot('await ctx.sql.exec("create table if not exists t (id integer primary key, a int, b int generated always as (a * 2))");'));
  assert.deepEqual(generated.tables[0]!.columns.map(column => column.name), ["id", "a", "b"]);
  // A name made at run time is not read as another name; a literal `?` in a quoted name stays.
  assert.deepEqual(draftSchema(bot('await ctx.sql.exec(`create table if not exists t (id integer primary key, "${col}" text)`);')).tables, []);
  assert.deepEqual(draftSchema(bot('await ctx.sql.exec(\'create table if not exists t (id integer primary key, "why?" text, n int default ?)\');')).tables[0]!.columns.map(column => column.name), ["id", "why?", "n"]);
  // SQLite folds ASCII letters only, so "État" and "état" are two names to it, as here.
  assert.equal(sqlLower("Take_Profit État"), "take_profit État");
  assert.deepEqual(schemaCandidates(draftSchema(bot('await ctx.sql.exec(\'create table if not exists T (id integer primary key, "État" text)\');'))), [["t", "id"], ["t", "État"]]);
  // The line it suggests adds the column as declared (its default, NOT NULL with it), with the names quoted when needed.
  const points = draftSchema(bot('await ctx.sql.exec(\'create table if not exists "user profile" (id integer primary key, "display name" text, points integer not null default 0)\');'));
  const [warning] = liveSchemaWarnings(points, new Map([["user profile", new Set(["points", "display name"])]]));
  assert.match(warning!, /`user profile` table has no `display name` or `points` columns/);
  assert.match(warning!, /`alter table "user profile" add column "display name" TEXT`/);
  assert.deepEqual(points.tables[0]!.columns.map(column => column.definition), ["id INTEGER", '"display name" TEXT', "points INTEGER NOT NULL DEFAULT 0"]);
});

test("the live read finds only the declared columns an existing table lacks", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec('create table orders (id integer primary key, Ticker text, twice int generated always as (id * 2), "État" text)');
    const pairs: Array<[string, string]> = [["orders", "id"], ["orders", "ticker"], ["orders", "twice"], ["orders", "État"], ["orders", "état"], ["orders", "take_profit"], ["vending", "tier"]];
    const rows = db.prepare(missingColumnsSql(pairs.length)).all(...pairs.flat()) as Array<{ t: string; c: string }>;
    // "état" is not "État" to SQLite (ASCII folding), so it is missing; a table the database doesn't have is left out.
    assert.deepEqual(rows.map(({ t, c }) => [t, c]), [["orders", "état"], ["orders", "take_profit"]]);
  } finally {
    db.close();
  }
});

test("live schema reads skip unused drafts and tolerate missing releases, failures and timeouts", async t => {
  let released = false, lookups = 0, reads = 0;
  let releaseError: Error | undefined;
  let query = async (): Promise<PreviewQueryResult> => ({ columns: ["t", "c"], rows: [["orders", "take_profit"]] });
  const bots = new Bots({
    db: { query: async () => { lookups++; if (releaseError) throw releaseError; return { rowCount: released ? 1 : 0 }; } },
    admin: { directory: { bot: async () => null } }, rest: {},
    dispatcher: { previewQuery: async ({ store, sql, params, deadline }: { store: string; sql: string; params: unknown[]; deadline: number }) => {
      reads++;
      assert.equal(store, "live-bot");
      assert.ok(deadline > Date.now() && deadline <= Date.now() + 3_000, "a read that leaves the bot's line when check stops waiting");
      // Only the declared columns are asked about, so the answer stays small whatever the bot's size.
      assert.match(sql, /^with d\(t, c\) as \(values \(\?, \?\), \(\?, \?\), \(\?, \?\)\) select/);
      assert.deepEqual(params, ["orders", "id", "orders", "ticker", "orders", "take_profit"]);
      return query();
    } },
  } as unknown as BotsDeps);
  t.mock.method(bots, "channelCompany", async () => []);
  const errors = t.mock.method(console, "error", (_line: string) => {});
  const files = bot('await ctx.sql.exec("create table if not exists orders (id integer primary key, ticker text, take_profit real)");');
  const warnings = (code: Record<string, string> = files) => bots.botWarnings("live-bot", {}, code);
  assert.deepEqual(await warnings({ "bot.ts": "export default {};", "NOTES.md": files["bot.ts"], "ui/page.ts": files["bot.ts"] }), []);
  assert.equal(lookups, 0, "without a declaration, no live lookup");
  assert.deepEqual(await warnings(), []);
  assert.equal(reads, 0, "without a release, no live store is opened");
  released = true;
  assert.match((await warnings())[0]!, /`orders` table has no `take_profit` column/);
  query = async () => ({ columns: ["t", "c"], rows: [] });
  assert.deepEqual(await warnings(), [], "nothing missing");
  query = async () => ({ columns: ["t", "c"], rows: [["orders", "take_profit"]], more: 1 });
  assert.equal((await warnings()).length, 1, "each row is a column known to be missing, even past the row cap");
  query = async () => { throw new Error("owner unavailable"); };
  assert.deepEqual(await warnings(), []);
  releaseError = new Error("release lookup unavailable");
  assert.deepEqual(await warnings(), []);
  releaseError = undefined;
  assert.deepEqual(errors.mock.calls.map(call => JSON.parse(call.arguments[0] as string)), [
    { type: "live_schema_failed", bot: "live-bot", error: "owner unavailable" },
    { type: "live_schema_failed", bot: "live-bot", error: "release lookup unavailable" },
  ]);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let start!: () => void, fail!: (error: Error) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  query = () => new Promise<PreviewQueryResult>((_resolve, reject) => { fail = reject; start(); });
  let finished = false;
  const pending = warnings().then(result => { finished = true; return result; });
  await started;
  t.mock.timers.tick(2_999);
  await Promise.resolve();
  assert.equal(finished, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, []);
  assert.equal(errors.mock.callCount(), 2, "timeouts are silent");
  fail(new Error("late failure"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(errors.mock.callCount(), 2, "a late failure is handled without logging a timeout");
});

test("check warns of SQL ctx.sql refuses, and of values put in SQL's text", () => {
  assert.match(one(bot('    await ctx.sql.exec("create table if not exists a (id integer primary key); create table if not exists b (id integer primary key)");'), /one statement/), /One `ctx\.sql` call runs one statement/);
  assert.match(one(bot('    await ctx.sql.exec("BEGIN");'), /Transaction statements/), /ctx\.sql\.transaction/);
  assert.match(one(bot('    await ctx.sql.exec("create virtual table docs using fts5(body)");'), /Virtual tables/), /fts5/);
  assert.match(one(bot('    await ctx.sql.exec("pragma user_version = 2");'), /PRAGMA/), /schema version/);
  assert.match(one(bot('    await ctx.sql.exec("create table copy as select * from scores");'), /AS SELECT/), /INSERT \.\.\. SELECT/);
  assert.match(one(bot("    await ctx.sql.query(`select * from scores where user = '${event.user.id}'`);"), /parameters/), /`\?` parameters/);
  assert.match(one(bot(`    await ctx.sql.query("select * from scores where user = '" + event.user.id + "'");`), /parameters/), /^bot\.ts:5: SQL built from values/);
  assert.deepEqual(warned(bot('    await ctx.sql.query("select points from scores where user = ? limit 10", event.user.id);\n    await ctx.sql.transaction(async sql => { await sql.exec("update scores set points = points + 1 where user = ?", event.user.id); });\n    await ctx.sql.query("pragma table_info(scores)");')), []);
  // 2026-10-14 eval, chatty: a statement split over lines with + between literals has no values in it; it's checked as one.
  assert.deepEqual(warned(bot(`    await ctx.sql.exec(\n      "create table if not exists chatty_messages (" +\n        "id integer primary key autoincrement, " +\n        "channel text not null, content text not null)",\n    );\n    await ctx.sql.exec(\`delete from chatty_messages where id < \${"0"}\`);`)), []);
  assert.match(one(bot('    await ctx.sql.exec("create table if not exists notes (" + "body text)");'), /PRIMARY KEY/), /^bot\.ts:5: /);
  assert.match(one(bot('    const table = "scores";\n    await ctx.sql.query("select * from " + table + " where user = ?", event.user.id);'), /parameters/), /^bot\.ts:6: SQL built from values/);
});

test("check warns of state kept in memory between events", () => {
  assert.match(one(bot('    await ctx.kv.get("x");', "let count = 0;"), /fresh sandbox/), /^bot\.ts:2: `let` at a module's top level/);
  assert.match(one(bot('    await ctx.kv.get("x");', "const cooldowns = new Map<string, number>();"), /fresh sandbox/), /`const cooldowns = new Map<string, number>\(\)`/);
  assert.deepEqual(warned(bot('    await ctx.kv.get("x");', 'const COLORS = ["red", "blue"];\nconst LIMITS = { max: 3 } as const;')), []);
  // 2026-10-14 eval: a bot with no commands yet declares an empty manifest; an exported const is never state.
  assert.deepEqual(warned(bot('    await ctx.kv.get("x");', 'export const manifest = {} satisfies Manifest;\nexport const tools = {};')), []);
  assert.match(one(bot('    await ctx.kv.get("x");', "export let seen = 0;"), /fresh sandbox/), /`let`/);
});

test("check warns of a token or key in the code, or people's secrets in the bot's data, never repeating it", () => {
  const token = ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "GabcDE", "abcdefghijklmnopqrstuvwxyz0123456"].join(".");
  const warning = one(bot('    await ctx.kv.get("x");', `const TOKEN = "${token}";`), /Discord bot token/);
  assert.ok(!warning.includes(token));
  assert.match(warning, /never put a token, key or password in a bot\. Take it out \(don't repeat it\), tell the person to revoke it/);
  assert.match(one(bot('    await ctx.kv.get("x");', 'const config = { apiKey: "a1b2c3d4e5f6g7h8i9j0k1l2" };'), /looks like/), /a secret \(apiKey\)/);
  assert.match(one(bot('    await ctx.kv.set("password:" + event.user.id, event.message.content);'), /stores/), /people's password/);
  assert.match(one(bot('    await ctx.sql.exec("create table if not exists logins (id integer primary key, api_key text)");'), /stores/), /logins\.api_key/);
  assert.deepEqual(warned(bot('    await ctx.kv.set(`tokens:${event.user.id}`, 5);\n    await ctx.sql.exec("create table if not exists wallets (user text primary key not null, tokens integer not null)");', 'const KEY = "YOUR_API_KEY";')), []);
});

test("check warns of a post to a fixed channel id", () => {
  assert.match(one(bot('    await ctx.discord.send("123456789012345678", "hi");'), /fixed channel/), /list_installs/);
  assert.deepEqual(warned(bot("    await ctx.discord.send(event.channel, \"hi\");"), ["command"]), []);
});

test("check warns of Roblox's API called by hand (or through roproxy), not of a profile link", () => {
  assert.match(one(bot("    const res = await ctx.fetch(`https://users.roblox.com/v1/users/${id}`);"), /Roblox's API by hand/), /ctx\.roblox/);
  assert.match(one(bot('    await ctx.fetch("https://groups.roproxy.com/v2/users/1/groups/roles");'), /Roblox's API by hand/), /roproxy\.com/);
  assert.deepEqual(warned(bot('    await ctx.reply("https://www.roblox.com/users/1/profile");'), ["command"]), []);
  assert.match(one(bot('    await ctx.fetch("https://api.policeroleplay.community/v1/server/players", { headers: { "server-key": k } });'), /ER:LC's API by hand/), /`erlc` handler/);
});

test("check warns of moderation nothing checks the user of, and is quiet once a command requires a permission or the code reads roles", () => {
  // 2026-10-12 conversation review: a builder opened prefix ban, kick and timeout commands to everyone in the channel.
  const prefix = bot(`    if (!event.message.mentionsBot) return;
    const [verb, id] = event.message.content.split(" ").slice(1);
    if (verb === "ban") await ctx.discord.ban(event.guild!, id!, { reason: "asked" });`);
  assert.match(one(prefix, /nothing checks who asked/), /^bot\.ts:7: The bot bans, kicks, times out, purges or changes roles, and nothing checks who asked/);
  // A button's handler giving a role, in a second file.
  assert.match(one({ ...bot("    return;"), "lib/roles.ts": "export async function give(ctx: any, event: any) {\n  await ctx.discord.addRole(event.guild, event.user.id, \"1\");\n}\n" }, /nothing checks who asked/), /^lib\/roles\.ts:2: /);
  // A slash command that requires the permission, or code that reads the member's roles: checked.
  assert.deepEqual(warned({ "bot.ts": `import type { Bot, Manifest } from "camel-bots";
export const manifest = { commands: [{ name: "ban", description: "Ban", requires: ["ban"], options: [{ name: "user", description: "Who", type: "user" }] }] } satisfies Manifest;
export default {
  async command(event, ctx) { await ctx.discord.ban(event.guild!, String(event.options.user)); await ctx.reply("Banned."); },
} satisfies Bot;
` }, ["command"]), []);
  assert.deepEqual(warned(bot(`    if (!event.message.mentionsBot) return;
    const member = await ctx.discord.fetchMember(event.guild!, event.user.id);
    if (!member?.roles.includes("123")) return;
    await ctx.discord.timeout(event.guild!, event.message.content.split(" ")[1]!, 600);`, ADDRESSED)), []);
  // Deleting one message (a filter) is no moderation of a member.
  assert.deepEqual(warned(bot("    if (/spam/.test(event.message.content)) await ctx.discord.deleteMessage(event.message.id);")), []);
});

// A bot made from templates (templates/), with modules of the test's own.
const composed = async (extra: Record<string, string>, ids = ["leveling"], own: string[] = []) => {
  const { files, modules } = await assembleTemplate(ids);
  const code = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")));
  return { ...code, ...(own.length ? { "bot.ts": botTs([...modules, ...own]) } : {}), ...extra };
};
const module = (id: string, body: string) => `import { defineModule } from "../core/index.ts";\nexport default defineModule({\n  id: "${id}", title: "${id}",\n${body}\n});\n`;
const HANDLERS = ["message", "command", "interaction", "schedule"];

test("a bot made from templates checks clean; each module's message handler is judged as a plain bot's is", async () => {
  assert.deepEqual(lintDraft(await composed({}), HANDLERS), []);
  assert.deepEqual(lintDraft(await composed({}, []), HANDLERS), []);
  // A module that answers every message, behind leveling's (which reads them all on purpose): warned at its own line.
  const chatty = module("chatty", "  async message(event, ctx) {\n    await ctx.reply(\"I heard you\");\n  },");
  const warnings = lintDraft(await composed({ "lib/chatty/index.ts": chatty }, ["leveling"], ["chatty"]), HANDLERS);
  assert.deepEqual(warnings.filter(warning => /mentionsBot/.test(warning)).map(warning => warning.split(":")[0]! + ":" + warning.split(":")[1]), ["lib/chatty/index.ts:4"]);
  // Its own manifest takes only addressed messages (compose skips it for the rest): no warning, though leveling reads all.
  const addressed = module("chatty", "  manifest: { messageEvents: \"addressed\" },\n  async message(event, ctx) {\n    await ctx.reply(\"I heard you\");\n  },");
  assert.deepEqual(lintDraft(await composed({ "lib/chatty/index.ts": addressed }, ["leveling"], ["chatty"]), HANDLERS), []);
  // One that returns unless addressed is told to say so in its own manifest, whatever leveling does.
  const guarded = module("chatty", "  async message(event, ctx) {\n    if (!event.message.mentionsBot) return;\n    await ctx.reply(\"I heard you\");\n  },");
  const hinted = lintDraft(await composed({ "lib/chatty/index.ts": guarded }, ["leveling"], ["chatty"]), HANDLERS);
  assert.equal(hinted.length, 1);
  assert.match(hinted[0]!, /^lib\/chatty\/index\.ts:4: The `message` handler returns at once unless `event\.message\.mentionsBot`: add `messageEvents: "addressed"`/);
  // One handler in a helper file two modules name: judged by each module's own manifest, so the one without
  // messageEvents "addressed" is warned, whichever comes first.
  const shared = "export async function onMessage(event: any, ctx: any) {\n  await ctx.reply(\"hi\");\n}\n";
  const naming = (id: string, manifest: string) => `import { defineModule } from "../core/index.ts";\nimport { onMessage } from "../shared/chat.ts";\nexport default defineModule({ id: "${id}", title: "${id}", ${manifest} message: onMessage });\n`;
  const both = lintDraft(await composed({ "lib/shared/chat.ts": shared, "lib/quiet/index.ts": naming("quiet", 'manifest: { messageEvents: "addressed" },'), "lib/loud/index.ts": naming("loud", "") }, ["leveling"], ["quiet", "loud"]), HANDLERS);
  assert.deepEqual(both.map(warning => warning.split(": ")[0]), ["lib/shared/chat.ts:1"]);
  assert.deepEqual(lintDraft(await composed({ "lib/shared/chat.ts": shared, "lib/quiet/index.ts": naming("quiet", 'manifest: { messageEvents: "addressed" },') }, ["leveling"], ["quiet"]), HANDLERS), []);
  // Skipping other bots' messages (a module that answers its whole channel), or a filter that STOPs: no warning.
  const answering = module("chatty", "  async message(event, ctx) {\n    if (event.message.forOtherBot) return;\n    await ctx.reply(\"I heard you\");\n  },");
  assert.deepEqual(lintDraft(await composed({ "lib/chatty/index.ts": answering }, ["leveling"], ["chatty"]), HANDLERS), []);
  const filter = `import { defineModule, STOP } from "../core/index.ts";\nexport default defineModule({ id: "filter", title: "Filter",\n  async message(event, ctx) {\n    if (!/scam/.test(event.message.content)) return;\n    await ctx.reply("Removed a scam link.");\n    return STOP;\n  },\n});\n`;
  assert.deepEqual(lintDraft(await composed({ "lib/filter/index.ts": filter }, ["leveling"], ["filter"]), HANDLERS), []);
  // Its handler a function of another file (as leveling's earnXp is): followed there, and warned where it is.
  const named = `import { defineModule } from "../core/index.ts";\nimport { onMessage } from "./chat.ts";\nexport default defineModule({ id: "chat", title: "Chat", message: onMessage });\n`;
  const chat = "export async function onMessage(event: any, ctx: any) {\n  await answer(event, ctx);\n}\nasync function answer(event: any, ctx: any) {\n  await ctx.reply(\"hi\");\n}\n";
  assert.match(lintDraft(await composed({ "lib/chat/index.ts": named, "lib/chat/chat.ts": chat }, ["leveling"], ["chat"]), HANDLERS).join("\n"), /^lib\/chat\/chat\.ts:1: The `message` handler answers without checking/m);
  // A plain bot's handler calling a helper that answers is the same answer.
  assert.match(one({ "bot.ts": 'import type { Bot } from "camel-bots";\nasync function hello(ctx) {\n  await ctx.reply("hi");\n}\nexport default {\n  async message(event, ctx) { await hello(ctx); },\n} satisfies Bot;\n' }, /mentionsBot/), /^bot\.ts:6: /);
});

test("a bot made from templates: moderation one module does goes unchecked by another's checks, or core's /settings", async () => {
  // A module of its own banning from a button, nothing checking who pressed it: lib/core's requires and leveling's
  // don't cover it.
  const bans = module("guard", "  manifest: { moderation: true },\n  async interaction(event, ctx) {\n    await ctx.discord.ban(event.guild!, event.customId.split(\":\")[2]!);\n  },");
  const warned = lintDraft(await composed({ "lib/guard/index.ts": bans }, ["leveling"], ["guard"]), HANDLERS);
  assert.deepEqual(warned.filter(warning => /nothing checks who asked/.test(warning)).map(warning => warning.slice(0, warning.indexOf(": "))), ["lib/guard/index.ts:6"]);
  // Checked with core.isStaff (a staff button), or a command's requires: quiet.
  const staff = module("guard", "  manifest: { moderation: true }, staff: true,\n  async interaction(event, ctx, core) {\n    if (!await core.isStaff(event.guild!, event.user.id)) return;\n    await ctx.discord.ban(event.guild!, event.customId.split(\":\")[2]!);\n  },");
  assert.deepEqual(lintDraft(await composed({ "lib/guard/index.ts": staff }, ["leveling"], ["guard"]), HANDLERS), []);
  // In bot.ts: each defineModule is judged apart; the one that checks covers itself only, its helpers with it.
  const inline = `import type { Bot, Manifest, Tools } from "camel-bots";
import { compose, defineModule } from "./lib/core/index.ts";
import { kickAll } from "./lib/kick.ts";
const ban = defineModule({ id: "ban", title: "Ban", manifest: { moderation: true, commands: [{ name: "ban", group: "mod", description: "Ban", requires: ["ban"] }] },
  async command(event, ctx) { await ctx.discord.ban(event.guild!, String(event.options.user)); } });
const kick = defineModule({ id: "kick", title: "Kick", manifest: { moderation: true },
  async interaction(event, ctx) { await kickAll(ctx, event.guild!); } });
const bot = compose([ban, kick]);
export const manifest = bot.manifest satisfies Manifest;
export default bot.handlers satisfies Bot;
export const tools = bot.tools satisfies Tools;
`;
  const helper = "export async function kickAll(ctx: any, guild: string) {\n  await ctx.discord.kick(guild, \"1\");\n}\n";
  const inlineWarnings = lintDraft(await composed({ "bot.ts": inline, "lib/kick.ts": helper }, []), HANDLERS).filter(warning => /nothing checks who asked/.test(warning));
  assert.deepEqual(inlineWarnings.map(warning => warning.slice(0, warning.indexOf(": "))), ["lib/kick.ts:2"]);
});

test("the templates guide is the module contract for changing a composed bot; off, no topic, and no line names use_template", () => {
  const guide = readGuide("templates");
  assert.match(guide, /^# templates\n\n## Templates: bots made of modules\n/);
  const flat = guide.replace(/\s+/g, " ");
  for (const said of [/defineModule\(\{ id, title, manifest, settings, migrations, message, command, interaction, \.\.\. \}\)/, /until one returns `STOP`/,
    /a preview names a grouped command alone \(`command: "panel"`, not "ticket panel"\)/, /changed in that module: its `settings\.ts` defaults, then its code/,
    /`defineModule\(\{ id: "custom", \.\.\. \}\)` in bot\.ts, or `lib\/<custom>\/index\.ts`/, /`await core\.settings\(guild\)`/, /`core\.post\(\{ guild, channel, purpose \}, message\)`/,
    /`core\.timers\.set/, /`core\.queue\.add/, /`core\.isStaff\(guild, user\)`/, /`core\.cooldown\(guild, user, name, ms\)`/, /`lib\/core\/` is rarely changed/]) {
    assert.match(flat, said);
  }
  assert.ok(topicNames().includes("templates") && !topicNames(false).includes("templates"));
  assert.match(readGuide("templates", "builder", false), /^No guide "templates"/);
  assert.doesNotMatch(guideIndex("builder", false), /templates/);
  assert.match(guideIndex("worker"), /^- `templates`: /m);
  for (const topic of topicNames(false)) assert.doesNotMatch(readGuide(topic, "worker", false), /use_template/, topic);
  assert.match(readGuide("module"), /`use_template`/);
  assert.match(readGuide("ai"), /the `moderation` template \(`use_template`\)/);
  // The ai guide keeps what ctx.decide needs without its example bot (now examples/decide-moderation): the shapes, its kinds.
  // And how a moderation bot is made, with templates on or off: the template line is the only one off takes away.
  const moderation = /A moderation bot is `ctx\.decide` on each message with one `noul` question per rule \(toxic, spam, scam links\) and `messages: true` in its manifest: delete above a threshold, and post to a mod-log channel for the middle\./;
  for (const who of ["builder", "worker"] as const) {
    assert.match(readGuide("ai", who, true).replace(/\s+/g, " "), moderation, `${who}, templates on`);
    assert.match(readGuide("ai", who, false).replace(/\s+/g, " "), moderation, `${who}, templates off`);
    assert.match(readGuide("ai", who, true), /A moderation bot starts from the `moderation` template \(`use_template`\)/, who);
    assert.doesNotMatch(readGuide("ai", who, false), /moderation` template|use_template/, who);
  }
  const ai = readGuide("ai", "builder", false).replace(/\s+/g, " ");
  assert.doesNotMatch(ai, /deleteMessage/);
  for (const said of [/ctx\.decide\(\{ state: "text or JSON", questions: \{/, /type: "noul"/, /type: "choice"/, /type: "score"/, /ctx\.decide\(\{ items: \[/, /Thresholds \(delete above 0\.9, flag 0\.5 to 0\.9\)/]) assert.match(ai, said);
  assert.ok(leanBuilderInstructions(false).length < LEAN_BUILDER_INSTRUCTIONS.length && leanWorkerInstructions(false).length < LEAN_WORKER_INSTRUCTIONS.length);
});

test("nothing the builder reads names a template marked \"offered\": false (they are not for builders yet)", () => {
  const unoffered = readCatalog().filter(entry => entry.offered === false).map(entry => entry.id);
  const texts = [
    ...topicNames().flatMap(topic => (["builder", "worker"] as const).map(who => [`guide ${topic} (${who})`, readGuide(topic, who)] as const)),
    ["prompt", BUILDER_INSTRUCTIONS], ["worker prompt", WORKER_INSTRUCTIONS], ["lean prompt", LEAN_BUILDER_INSTRUCTIONS], ["lean worker prompt", LEAN_WORKER_INSTRUCTIONS],
  ] as const;
  for (const id of unoffered) {
    // As an id: in backticks or quotes, or in a compose([...]) list.
    const named = new RegExp(`[\`"]${id}[\`"]|compose\\(\\[[^\\]]*\\b${id}\\b`);
    for (const [name, text] of texts) assert.doesNotMatch(text, named, `${name} names ${id}`);
  }
});

test("check warns of mentions capped at a count, and is quiet for a short top list or a cap without mentions", () => {
  // #240: "mentions everyone Going" written as going.slice(0, 50) plus "and N more": the 51st was never notified.
  const schedule = (body: string, top = "") => ({ "bot.ts": `import type { Bot } from "camel-bots";\n${top}\nexport default {\n  async schedule(event, ctx) {\n    if (!event.data) return;\n    const going = await ctx.sql.query<{ user: string }>("select user from rsvps where status = 'going'");\n${body}\n  },\n} satisfies Bot;\n` });
  const inline = schedule("    const text = going.slice(0, 50).map(row => `<@${row.user}>`).join(\" \") + (going.length > 50 ? ` and ${going.length - 50} more` : \"\");\n    await ctx.discord.send(\"1\", text);");
  assert.match(lintDraft(inline, ["schedule"]).find(warning => /Mentions capped/.test(warning)) ?? "", /^bot\.ts:7: Mentions capped at 50 \(`\.slice\(0, 50\)`\): everyone past 50 isn't mentioned/);
  // Cut into a name first, with the cap a constant.
  const named = schedule("    const shown = going.slice(0, MAX_MENTIONS);\n    const rest = going.length - shown.length;\n    await ctx.discord.send(\"1\", shown.map(row => `<@${row.user}>`).join(\" \") + ` and ${rest} more`);", "const MAX_MENTIONS = 40;");
  assert.ok(lintDraft(named, ["schedule"]).some(warning => /^bot\.ts:7: Mentions capped at 40/.test(warning)), lintDraft(named, ["schedule"]).join("\n"));
  // A top 10 (a leaderboard), a cap on a list without mentions, and every mention split over messages: no warning.
  const quiet = (body: string) => assert.deepEqual(lintDraft(schedule(body), ["schedule"]).filter(warning => /Mentions capped/.test(warning)), []);
  quiet("    await ctx.discord.send(\"1\", going.slice(0, 10).map(row => `<@${row.user}>`).join(\" \"));");
  quiet("    await ctx.discord.send(\"1\", going.slice(0, 50).map(row => row.user).join(\", \"));");
  quiet("    for (let i = 0; i < going.length; i += 80) await ctx.discord.send(\"1\", going.slice(i, i + 80).map(row => `<@${row.user}>`).join(\" \"));");
});


test("voice prompts require discovered IDs and preserved library metadata", () => {
  for (const prompt of [BUILDER_INSTRUCTIONS, LEAN_BUILDER_INSTRUCTIONS, WORKER_INSTRUCTIONS, LEAN_WORKER_INSTRUCTIONS, readGuide("voice-character")]) {
    assert.match(prompt, /search_voices/);
    assert.match(prompt, /publicOwnerId/);
    assert.match(prompt, /preview/);
  }
});


test("the template update tools stay with the builder, not its workers or the prompt without templates", () => {
  for (const name of ["template_updates", "update_templates", "undo_template_update"]) {
    assert.ok(!(WORKER_TOOLS as readonly string[]).includes(name), name);
    assert.ok(!WORKER_INSTRUCTIONS.includes(name), name);
    assert.ok(!leanBuilderInstructions(false).includes(name), name);
  }
});

test("check warns on hand-written JS PNG encoders and stays quiet for ctx.images.renderSvg/encodePng", () => {
  const hexMagic = {
    "bot.ts": `export default {\n  async command(_event, ctx) {\n    const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);\n    await ctx.reply(String(sig.length));\n  },\n};\n`,
  };
  assert.match(lintDraft(hexMagic, ["command"]).join("\n"), /^bot\.ts:3: Hand-written JS PNG encoder:.*ctx\.images\.renderSvg.*ctx\.images\.encodePng/m);

  const decMagic = {
    "lib/png.ts": `export function encode() {\n  return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);\n}\n`,
  };
  assert.match(lintDraft(decMagic, []).join("\n"), /^lib\/png\.ts:2: Hand-written JS PNG encoder:/m);

  const chunks = {
    "lib/png.ts": `export function makePng() {\n  const a = chunk("IHDR");\n  const b = chunk("IDAT");\n  const c = chunk("IEND");\n  return [a, b, c];\n}\n`,
  };
  assert.match(lintDraft(chunks, []).join("\n"), /^lib\/png\.ts:2: Hand-written JS PNG encoder:/m);

  const nativeImages = {
    "bot.ts": `export default {\n  async command(_event, ctx) {\n    const img = await ctx.images.renderSvg('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');\n    const px = await ctx.images.encodePng({ width: 1, height: 1, rgba: new Uint8Array(4) });\n    await ctx.reply({ files: [img, px] });\n  },\n};\n`,
  };
  assert.deepEqual(lintDraft(nativeImages, ["command"]).filter(w => /PNG encoder/.test(w)), []);
});
