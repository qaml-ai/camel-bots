// A bot's test channel (src/app/preview-runs.ts, src/app/preview.ts): what a preview records of a bot's Discord
// actions (the bot's own message shape, checked as Discord's would be), which messages address the bot there, and the
// transcript the web app's panel and camel-builder share, on Postgres: runs as they start and end, waiting for news,
// pruning, the builder's transcript and the news that leads the person's next message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PreviewRest, RecordingDiscordHost, previewMentionsBot, type PreviewAction } from "../src/app/preview.ts";
import { PREVIEW_KEEP, PreviewRuns, jsonb, previewLayout, previewSent, runLine, type PreviewRun } from "../src/app/preview-runs.ts";
import type { MessageEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const message = (content: string): MessageEvent => ({
  kind: "message", bot: "dice", guild: "100000000000000000", channel: "100000000000000001", user: { id: "300000000000000001", name: "Ana" }, at: 0,
  message: { id: "400000000000000001", content, mentionsBot: true },
});

test("a preview records the bot's messages as it wrote them: its own custom ids, ephemeral, files by name", async () => {
  const warnings: string[] = [];
  const host = new RecordingDiscordHost({ ...message("hi"), kind: "command", name: "roll", options: {}, interaction: { id: "1", token: "preview" } } as never, { warn: (w) => warnings.push(w) });
  await host.reply(null as never, {
    content: "🎲 4", ephemeral: true,
    components: [
      { type: "row", components: [{ type: "button", customId: "again", label: "Roll again", emoji: "🎲" }, { type: "button", url: "https://example.com", label: "Rules" }] },
      {
        type: "row",
        components: [{
          type: "select", customId: "sides", placeholder: "Sides", disabled: true,
          options: [
            { label: "6", value: "6", emoji: "🎲", default: true },
            { label: "20", value: "20", emoji: "<:d20:123456789012345678>" },
            { label: "100", value: "100", emoji: "<a:spin:123456789012345679>" },
            { label: "Bad", value: "bad", emoji: ":not_valid:" },
          ],
        }],
      },
    ],
    files: [{ name: "roll.txt", data: new TextEncoder().encode("4"), contentType: "text/plain" }],
  });
  assert.deepEqual(host.actions[0].type === "reply" && host.actions[0].message, {
    content: "🎲 4", ephemeral: true,
    components: [
      { type: "row", components: [{ type: "button", label: "Roll again", style: "primary", customId: "again", emoji: "🎲" }, { type: "button", label: "Rules", style: "link", url: "https://example.com" }] },
      {
        type: "row",
        components: [{
          type: "select", customId: "sides", disabled: true,
          options: [
            { label: "6", value: "6", emoji: "🎲", default: true },
            { label: "20", value: "20", emoji: "<:d20:123456789012345678>" },
            { label: "100", value: "100", emoji: "<a:spin:123456789012345679>" },
            { label: "Bad", value: "bad" },
          ],
          min: 1, max: 1, placeholder: "Sides",
        }],
      },
    ],
    files: [{ name: "roll.txt", contentType: "text/plain", size: 1 }],
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /options\[3\]\.emoji ":not_valid:" isn't an emoji Discord takes/);
  // Still checked as Discord would check it.
  await assert.rejects(host.send("100000000000000001", { content: "x".repeat(10_001) }), /invalid message/);
});

test("a preview records a layout as the bot wrote it, refuses what Discord refuses, and won't edit a layout back to content", async () => {
  const layout = [{
    type: "container" as const, accentColor: 0xeb459e, spoiler: true, components: [
      { type: "section" as const, text: ["## Rules", "Be kind"], accessory: { type: "thumbnail" as const, url: "attachment://logo.png", description: "logo" } },
      { type: "separator" as const, spacing: "large" as const },
      { type: "gallery" as const, items: [{ url: "https://img.test/a.png", spoiler: true }] },
      { type: "file" as const, url: "attachment://rules.pdf" },
      { type: "section" as const, text: ["Pick a role"], accessory: { type: "button" as const, customId: "roles", label: "Roles", style: "secondary" as const } },
      { type: "row" as const, components: [{ type: "select" as const, customId: "role", options: [{ label: "Red", value: "red" }], placeholder: "Role" }] },
    ],
  }, { type: "separator" as const, divider: false }, { type: "text" as const, content: "-# updated daily" }];
  const host = new RecordingDiscordHost(message("rules"), { sentLayout: async id => id === "500000000000000009", sent: async id => id === "500000000000000009" || id === "500000000000000008" });
  const files = [{ name: "logo.png", data: new Uint8Array([1]) }, { name: "rules.pdf", data: new Uint8Array([1]) }];
  const { id } = await host.send("100000000000000001", { layout, files });
  const sent = host.actions[0];
  assert.deepEqual(sent.type === "send" && sent.message, {
    layout: [{
      type: "container", accentColor: 0xeb459e, spoiler: true, components: [
        { type: "section", text: ["## Rules", "Be kind"], accessory: { type: "thumbnail", url: "attachment://logo.png", description: "logo" } },
        { type: "separator", spacing: "large" },
        { type: "gallery", items: [{ url: "https://img.test/a.png", spoiler: true }] },
        { type: "file", url: "attachment://rules.pdf" },
        { type: "section", text: ["Pick a role"], accessory: { type: "button", label: "Roles", style: "secondary", customId: "roles" } },
        { type: "row", components: [{ type: "select", customId: "role", options: [{ label: "Red", value: "red" }], min: 1, max: 1, placeholder: "Role" }] },
      ],
    }, { type: "separator", divider: false }, { type: "text", content: "-# updated daily" }],
    files: [{ name: "logo.png", contentType: "image/png", size: 1 }, { name: "rules.pdf", contentType: "application/pdf", size: 1 }],
  });
  await assert.rejects(host.send("100000000000000001", { layout, files: files.slice(0, 1) }), /invalid message: layout\[0\]\.components\[3\]\.url names no file/);
  // A layout stays one: this event's, and an earlier run's (sentLayout).
  await assert.rejects(host.edit("100000000000000001", id, "plain"), /a layout message can't go back to content and embeds/);
  await assert.rejects(host.edit("100000000000000001", "500000000000000009", { content: "plain" }), /can't go back/);
  await host.edit("100000000000000001", id, { layout: [{ type: "text", content: "closed" }] });
  await host.edit("100000000000000001", "500000000000000008", "a content message stays editable");
  assert.equal(host.actions.length, 3);
  assert.equal(runLine({ seq: 1, rev: 1, at: 0, actor: "person", kind: "run", code: null, clientId: null, request: { kind: "message", content: "rules", mentionsBot: true }, outcome: { ok: true, wallMs: 1, logs: [] }, actions: host.actions.slice(0, 1), costUsd: 0 }, "builder"),
    "#1 the person said “rules” [saved code] → sent to channel 100000000000000001 (message " + id + "): layout: container #eb459e (spoiler) [section “## Rules” “Be kind” with thumbnail attachment://logo.png; separator; " +
    "gallery of https://img.test/a.png; file attachment://rules.pdf; section “Pick a role” with button “Roles” customId roles; select customId role (red)]; space; text “-# updated daily”; " +
    "files: logo.png, rules.pdf");
});

test("a message in the test channel addresses the bot as on Discord: its name, prefix or @camel; under its own app, the app's name", () => {
  const shared = { id: "dice", name: "dice", prefix: "d!" };
  // @camelBot, its member's name in Discord, and @camel both mention it.
  for (const content of ["dice, roll", "Dice roll", "d!roll", "@camel roll", "@Camel", "@camelBot roll", "@camelbot", "<@1> dice roll"]) assert.equal(previewMentionsBot(shared, content), true, content);
  for (const content of ["hi", "dicey", "roll the dice", "@cameleon hi", "@dice roll"]) assert.equal(previewMentionsBot(shared, content), false, content);
  const own = { id: "pebble", name: "pebble", app: "500000000000000001" };
  for (const content of ["@Pebble Bot hi", "pebble bot, hi", "Pebble: hi", "pebble"]) assert.equal(previewMentionsBot(own, content, "Pebble Bot"), true, content);
  for (const content of ["@camel hi", "@camelBot hi", "pebble is cute", "hi"]) assert.equal(previewMentionsBot(own, content, "Pebble Bot"), false, content);
});

test("a run reads as a line of the transcript: who, what, what the bot did, errors and logs", () => {
  const base: PreviewRun = { seq: 7, rev: 9, at: 0, actor: "person", kind: "run", code: "saved", clientId: null, request: null, outcome: null, actions: null, costUsd: 0 };
  assert.equal(runLine({ ...base, request: { kind: "command", command: "roll", options: { sides: 0 } } }, "builder"), "#7 the person used /roll sides=0 [saved code] → still running");
  assert.equal(runLine({
    ...base, request: { kind: "command", command: "roll", options: { sides: 0 } },
    outcome: { ok: false, reason: "code", error: "RangeError: sides must be at least 1", wallMs: 3, logs: [{ level: "error", message: "RangeError: sides must be at least 1\n    at roll (bot.ts:4:9)", at: 0 }] }, actions: [],
  }, "person"), "#7 the person used /roll sides=0 → error (code): RangeError: sides must be at least 1 | logs: [error] RangeError: sides must be at least 1");
  assert.equal(runLine({
    ...base, actor: "builder", code: "draft", request: { kind: "interaction", customId: "again", messageId: "1" }, outcome: { ok: true, wallMs: 3, logs: [] },
    actions: [{ type: "reply", id: "2", message: { content: "🎲 4", components: [{ type: "row", components: [{ type: "button", customId: "again", label: "Roll again" }] }] } }, { type: "react", channel: "1", messageId: "1", emoji: "👍" }],
  }, "builder"), "#7 you clicked again [draft] → replied (message 2): “🎲 4”; components: button “Roll again” customId again; reacted 👍");
  assert.equal(runLine({ ...base, request: { kind: "message", content: "hi", mentionsBot: false }, outcome: { ok: true, wallMs: 1, logs: [] }, actions: [] }, "person"),
    "#7 the person said “hi” → no reply (the message didn't address the bot: mentionsBot was false)");
  assert.equal(runLine({ ...base, kind: "reset", code: null }, "person"), "#7 the person reset the test data");
  // A token or key typed in the test channel never reaches camel-builder, even where the line is cut.
  const token = `${Buffer.from("1558342476270538905").toString("base64").replace(/=+$/, "")}.GAbcde.${"k".repeat(38)}`;
  const said = runLine({ ...base, request: { kind: "message", content: `${"word ".repeat(25)}${token}`, mentionsBot: true }, outcome: { ok: true, wallMs: 1, logs: [{ level: "info", message: `got ${token}`, at: 0 }] }, actions: [] }, "builder");
  assert.ok(!said.includes(token.slice(0, 20)), said);
  assert.match(said, /\[hidden: Discord bot token\]/);
});

test("a test channel's layout messages, sent as one or edited into one, stay layouts for the preview's edits", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('ana', 'Ana')");
  await db.query("insert into app_bots (bot, owner) values ('dice', 'ana'), ('quiz', 'ana')");
  await db.query("insert into discord_bots (bot, name) values ('dice', 'dice'), ('quiz', 'quiz')");
  const runs = new PreviewRuns(db);
  const ok = { ok: true, wallMs: 2, logs: [] };
  const panels = await runs.start({ bot: "dice", owner: "ana", actor: "person", code: "saved", request: { kind: "command", command: "panel", options: {} } });
  await runs.finish("dice", panels, ok, [
    { type: "send", id: "700000000000000001", channel: "100000000000000001", message: { layout: [{ type: "text", content: "panel" }] } },
    { type: "send", id: "700000000000000002", channel: "100000000000000001", message: { content: "plain" } },
    { type: "edit", channel: "100000000000000001", messageId: "700000000000000003", message: { layout: [{ type: "text", content: "now a panel" }] } },
  ]);
  assert.deepEqual(await Promise.all(["700000000000000001", "700000000000000002", "700000000000000003", "2"].map(id => previewLayout(db, "dice", id))), [true, false, true, false]);
  assert.equal(await previewLayout(db, "quiz", "700000000000000001"), false);
  const unfinished = await runs.start({ bot: "dice", owner: "ana", actor: "person", code: "saved", request: { kind: "command", command: "panel", options: {} } });
  assert.equal(await previewLayout(db, "dice", "700000000000000009"), false, `run ${unfinished} has no actions yet`);
  // The bot's own messages, for its edits and deletes: what it sent or replied, not what it only edited, nor another bot's.
  assert.deepEqual(await Promise.all(["700000000000000001", "700000000000000002", "700000000000000003"].map(id => previewSent(db, "dice", id))), [true, true, false]);
  assert.equal(await previewSent(db, "quiz", "700000000000000001"), false);
});

test("the transcript: runs as they start and end, news waited for, kept to the newest, and told to the builder once", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo')");
  await db.query("insert into app_bots (bot, owner) values ('dice', 'ana'), ('quiz', 'ana'), ('bos', 'bo')");
  await db.query("insert into discord_bots (bot, name) values ('dice', 'dice'), ('quiz', 'quiz'), ('bos', 'bos')");
  await db.query("insert into builder_agents (owner, agent, setup) values ('ana', 'agent-ana', '{}')");
  const runs = new PreviewRuns(db);
  const ok = { ok: true, wallMs: 2, logs: [] };

  // A run shows as running, then as what came of it: a reader asking after the last rev it saw gets the change.
  const seq = await runs.start({ bot: "dice", owner: "ana", actor: "person", code: "saved", request: { kind: "command", command: "roll", options: {} }, clientId: "c1" });
  const first = await runs.since("dice", 0);
  assert.deepEqual(first.runs.map(run => [run.seq, run.actor, run.code, run.clientId, run.outcome]), [[seq, "person", "saved", "c1", null]]);
  const finished = await runs.finish("dice", seq, ok, [{ type: "reply", id: "2", message: { content: "🎲 4" } }]);
  assert.deepEqual([finished.outcome, finished.actions?.length], [ok, 1]);
  const second = await runs.since("dice", first.rev);
  assert.deepEqual(second.runs.map(run => [run.seq, run.outcome?.ok]), [[seq, true]]);
  assert.equal((await runs.since("dice", second.rev)).runs.length, 0);
  // Another bot's runs are not this one's.
  assert.equal((await runs.since("quiz", 0)).runs.length, 0);



  // A reader waiting for news gets it as soon as it is written here; one that waits for none gives up at its time.
  const waiting = runs.since("dice", second.rev, { waitMs: 10_000 });
  const startedAt = Date.now();
  await new Promise(resolve => setTimeout(resolve, 50));
  const builderRun = await runs.start({ bot: "dice", owner: "ana", actor: "builder", code: "draft", request: { kind: "message", content: "dice, roll", mentionsBot: true } });
  const woken = await waiting;
  assert.ok(Date.now() - startedAt < 2_000);
  assert.deepEqual(woken.runs.map(run => [run.seq, run.actor, run.code]), [[builderRun, "builder", "draft"]]);
  const idle = Date.now();
  assert.equal((await runs.since("dice", woken.rev, { waitMs: 300 })).runs.length, 0);
  assert.ok(Date.now() - idle >= 290);
  // ... or when its reader goes away.
  const gone = new AbortController();
  const abandoned = runs.since("dice", woken.rev, { waitMs: 10_000, signal: gone.signal });
  gone.abort();
  assert.equal((await abandoned).runs.length, 0);
  await runs.finish("dice", builderRun, ok, []);

  // The builder's transcript: both people's runs, oldest first, with which code ran.
  const transcript = await runs.transcript("dice", 10);
  assert.deepEqual(transcript, {
    lines: [`#${seq} the person used /roll [saved code] → replied (message 2): “🎲 4”`, `#${builderRun} you said “dice, roll” [draft] → no reply`],
    more: false,
  });
  assert.deepEqual((await runs.transcript("dice", 1)).more, true);
  assert.deepEqual((await runs.transcript("dice", 5, builderRun)).lines.length, 1);

  // News: the person's own runs and resets (not the builder's), by bot, once.
  const quizRun = await runs.start({ bot: "quiz", owner: "ana", actor: "person", code: "saved", request: { kind: "command", command: "ask", options: {} } });
  await runs.finish("quiz", quizRun, { ok: false, reason: "code", error: "TypeError: x is undefined", wallMs: 1, logs: [] }, []);
  const reset = await runs.reset("quiz", "ana", "person");
  const news = await runs.news("ana");
  assert.equal(news, [
    "<preview-news>",
    "Since your last message, the person tried their bots in the test channel (saved code):",
    "@dice:",
    `- #${seq} the person used /roll → replied (message 2): “🎲 4”`,
    "@quiz:",
    `- #${quizRun} the person used /ask → error (code): TypeError: x is undefined`,
    `- #${reset.seq} the person reset the test data`,
    "</preview-news>",
  ].join("\n"));
  assert.equal(await runs.news("ana"), null);
  // A run still running is told once it ends; another person's never.
  const later = await runs.start({ bot: "dice", owner: "ana", actor: "person", code: "saved", request: { kind: "message", content: "hi", mentionsBot: false } });
  assert.equal(await runs.news("ana"), null);
  await runs.finish("dice", later, ok, []);
  assert.match(await runs.news("ana") ?? "", /said “hi” → no reply \(the message didn't address the bot/);
  const bos = await runs.start({ bot: "bos", owner: "bo", actor: "person", code: "saved", request: { kind: "command", command: "x", options: {} } });
  await runs.finish("bos", bos, ok, []);
  assert.equal(await runs.news("ana"), null);

  // A run whose node went away is shown as cut short.
  const stuck = await runs.start({ bot: "quiz", owner: "ana", actor: "person", code: "saved", request: { kind: "command", command: "ask", options: {} } });
  await db.query("update preview_runs set at = now() - interval '10 minutes' where seq = $1", [stuck]);
  const [cut] = (await runs.recent("quiz", 1));
  assert.deepEqual([cut.seq, cut.outcome?.reason], [stuck, "interrupted"]);

  // Only the newest runs are kept per bot.
  for (let i = 0; i < PREVIEW_KEEP + 5; i++) await runs.reset("quiz", "ana", "builder");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await db.query("select count(*)::int as n from preview_runs where bot = 'quiz'")).rows[0].n <= PREVIEW_KEEP + 1, true);
  assert.equal((await db.query("select count(*)::int as n from preview_runs where bot = 'dice'")).rows[0].n, 3);
  // A deleted bot's transcript goes with it.
  await db.query("delete from discord_bots where bot = 'dice'");
  await db.query("delete from app_bots where bot = 'dice'");
  assert.equal((await db.query("select count(*)::int as n from preview_runs where bot = 'dice'")).rows[0].n, 0);
});

test("a run whose bot wrote half an emoji (a reply cut with slice) is saved, the half shown as U+FFFD", async () => {
  // Postgres refuses a lone surrogate in jsonb ("invalid input syntax for type json"): the run failed after it had run.
  const half = "🎉".slice(0, 1), other = "🎉".slice(1);
  assert.equal(jsonb({ a: `x${half}y`, b: other }), '{"a":"x\\ufffdy","b":"\\ufffd"}');
  // A whole emoji stays, and so does a backslash before the text "ud83d".
  assert.deepEqual(JSON.parse(jsonb({ a: "🎉", b: "\\ud83d" })), { a: "🎉", b: "\\ud83d" });

  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('ana', 'Ana')");
  await db.query("insert into app_bots (bot, owner) values ('dice', 'ana')");
  await db.query("insert into discord_bots (bot, name) values ('dice', 'dice')");
  const runs = new PreviewRuns(db);
  const seq = await runs.start({ bot: "dice", owner: "ana", actor: "builder", code: "draft", request: { kind: "message", content: half } });
  const finished = await runs.finish("dice", seq, { ok: true, wallMs: 1, logs: [{ level: "info", message: `cut ${half}`, at: 1 }] }, [{ type: "reply", id: "1", message: { content: half } }]);
  assert.deepEqual([finished.request?.content, finished.outcome?.logs[0]?.message, finished.actions?.[0]], ["\ufffd", "cut \ufffd", { type: "reply", id: "1", message: { content: "\ufffd" } }]);
});

test("a run whose bot wrote a NUL (its logs, a reply, a command's option) is saved, the NUL shown as U+FFFD", async () => {
  // Postgres refuses \u0000 in jsonb ("unsupported Unicode escape sequence"): the run failed after it had run.
  assert.equal(jsonb({ a: "x\0y", [`k\0`]: ["\0"] }), '{"a":"x\\ufffdy","k\\ufffd":["\\ufffd"]}');
  // A backslash before the text "u0000" is not a NUL, and stays as it was.
  assert.deepEqual(JSON.parse(jsonb({ a: "\\u0000", b: "\\\0" })), { a: "\\u0000", b: "\\\ufffd" });

  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('ana', 'Ana')");
  await db.query("insert into app_bots (bot, owner) values ('dice', 'ana')");
  await db.query("insert into discord_bots (bot, name) values ('dice', 'dice')");
  const runs = new PreviewRuns(db);
  const seq = await runs.start({ bot: "dice", owner: "ana", actor: "builder", code: "draft", request: { kind: "command", command: "roll", options: { note: "a\0b" } } });
  await runs.progress("dice", seq, [{ type: "send", id: "2", channel: "1", message: { content: "\0" } }]);
  const done = await runs.finish("dice", seq, { ok: true, wallMs: 1, logs: [{ level: "info", message: "log\0line", at: 1 }] }, [{ type: "reply", id: "3", message: { content: "🎲\0" } }]);
  assert.deepEqual([done.request?.options, done.outcome?.logs, done.actions?.[0]], [{ note: "a\ufffdb" }, [{ level: "info", message: "log\ufffdline", at: 1 }], { type: "reply", id: "3", message: { content: "🎲\ufffd" } }]);
});

test("an agent's stream in a preview: its Discord calls become the run's messages, saved as they change", async () => {
  const saved: PreviewAction[][] = [];
  let actions: PreviewAction[] = [{ type: "reply", id: "1", message: { content: "an earlier stream" } }];
  const runs = {
    get: async () => ({ actions }),
    progress: async (_bot: string, _seq: number, next: PreviewAction[]) => { actions = structuredClone(next); saved.push(actions); },
  };
  // A reply in a channel: posted, edited as it grows, a follow-up, one deleted when the answer came out shorter.
  const rest = new PreviewRest(runs, "dice", 7);
  assert.deepEqual(await rest.post("/channels/9/typing"), {});
  const first = await rest.post<{ id: string }>("/channels/9/messages", { body: { content: "Let me", message_reference: { message_id: "5" } } });
  await rest.patch(`/channels/9/messages/${first.id}`, { body: { content: "Let me look." } });
  const second = await rest.post<{ id: string }>("/channels/9/messages", { body: { content: "more" } });
  await rest.delete(`/channels/9/messages/${second.id}`);
  await rest.patch(`/channels/9/messages/${first.id}`, { files: [{ name: "a.png", data: new Uint8Array(3), contentType: "image/png" }] });
  assert.deepEqual(actions, [
    { type: "reply", id: "1", message: { content: "an earlier stream" } },
    { type: "reply", id: first.id, message: { content: "Let me look.", files: [{ name: "a.png", contentType: "image/png", size: 3 }] } },
  ]);
  assert.equal(saved.length, 5);

  // An interaction's: its response is the first message, made by the first write; follow-ups after it.
  actions = [];
  const hook = new PreviewRest(runs, "dice", 8);
  const original = await hook.patch<{ id: string }>("/webhooks/preview/preview/messages/@original", { body: { content: "Thinking" } });
  await hook.patch("/webhooks/preview/preview/messages/@original", { body: { content: "Thinking harder" } });
  const followUp = await hook.post<{ id: string }>("/webhooks/preview/preview", { body: { content: "and more", flags: 64 } });
  assert.deepEqual(actions, [
    { type: "reply", id: original.id, message: { content: "Thinking harder" } },
    { type: "reply", id: followUp.id, message: { content: "and more", ephemeral: true } },
  ]);
});
