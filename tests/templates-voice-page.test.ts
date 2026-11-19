// Voice's reads and compiled page. Actions and callers have their own files; private notes and transcripts never
// belong in any of these answers. Both storage modes run the same fixtures through the real page runtime.
import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, prunePage, resolvePath, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import type { ChannelInfo, CommandPermission } from "../src/types.ts";
import { checkBotClean, IDS, TemplateRig, type PagePerson, type Run } from "./template-harness.ts";
import { voiceUi } from "../templates/lib/voice/dashboard.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const options = { skip, timeout: 180_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => { mock.restoreAll(); pool.close(); });
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE, GUILD = IDS.guildA;
const GAMES = "200000000000000022", SELF = "300000000000000007", LEFT = "300000000000000008";
const PRIVATE = ["quartzNoteAda", "saffronNoteBo", "cobaltNoteLeft", "juniperRawSpeech", "SelfTuneOutCanary", "tangerineRawBo", "indigoRawCy"];
const HIDDEN = "Some summaries are of channels you can't see.";
type Args = Record<string, unknown>;
type Answer = Record<string, any>;
const DATA: Array<[string, Args]> = [["overview", {}], ["calls", {}], ["people", { view: "memory" }], ["people", { view: "tuned" }]];

// TemplateRig has no channel inventory. Supply these channels, retaining the host's real server permissions.
const host = RecordingDiscordHost.prototype, permissions = host.memberPermissions;
mock.method(host, "memberPermissions", function (this: RecordingDiscordHost, guild: string, user: string) {
  return permissions.call(this, guild, user, null);
});
mock.method(host, "listChannels", async (guild: string) => [
  [IDS.lounge, "**Lo\u0000u\u202enge**"], [GAMES, "Games"], [IDS.general, "call-notes"],
].map(([id, name]): ChannelInfo => ({ id, name, guild, type: "voice", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] })));

function answer(run: Run, rig: TemplateRig, name: string): Answer {
  assert.equal(run.outcome.ok, true, `${name}: ${run.outcome.reason}: ${run.outcome.error}`);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[`voice_${name}`]!.output!, run.outcome.result), null, name);
  const text = JSON.stringify(run.outcome.result);
  for (const secret of PRIVATE) assert.ok(!text.includes(secret), `${name} revealed ${secret}`);
  assert.deepEqual(run.actions, []);
  assert.ok(!run.sql.some(sql => /\bfrom voice_lines\b/i.test(sql)), "reads never fetch transcripts");
  return run.outcome.result as Answer;
}
const lit = (prop: PageProp | undefined) => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const valueOf = (prop: PageProp | undefined, data: unknown[]): unknown =>
  prop && "lit" in prop ? prop.lit : prop && "data" in prop ? resolvePath(data[prop.data], prop.path) : undefined;

for (const storage of ["bot", "server"] as const) describe(`voice page: ${storage} storage`, () => {
  const opened: TemplateRig[] = [];
  test.after(() => { for (const rig of opened) rig.close(); });
  let source: Promise<Record<string, string>> | undefined;
  const files = () => source ??= (async () => {
    const { files, modules } = await assembleTemplate(["voice"]);
    return { ...files, "bot.ts": botTs(modules, true, storage) };
  })();
  async function fresh() {
    const rig = await TemplateRig.start(await files(), pool);
    opened.push(rig);
    return rig;
  }
  const read = async (rig: TemplateRig, name: string, args: Args = {}, who: PagePerson = "owner", preview = false) =>
    answer(await rig.pageAs(who, "data", `voice_${name}`, args, { preview }), rig, name);
  let checking: ReturnType<typeof checkBotClean> | undefined;
  const compiled = async () => {
    const checked = await (checking ??= files().then(files => checkBotClean(files, { pool })));
    assert.deepEqual([checked.problems, checked.warnings], [[], []]);
    const page = checked.pages?.find(page => page.id === "voice");
    assert.ok(page);
    return { checked, page };
  };
  async function seeded() {
    const rig = await fresh(), now = Date.now();
    rig.calls.set(GUILD, { channel: IDS.lounge, speaks: true, since: now - MINUTE });
    assert.equal((await rig.speech("Hello Mochi")).outcome.ok, true);
    rig.exec("update voice_calls set started = ? where guild_id = ?", now - MINUTE, GUILD);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?)", GUILD, JSON.stringify({ notes: true, notesChannel: IDS.general }));
    rig.exec("update voice_people set name = ?, spoke_at = ? where guild_id = ? and user_id = ?", "**A\u0001d\u202ea**", now, GUILD, IDS.ada);
    for (const [id, name, ignored, spoke] of [[IDS.bo, "__Bo__", 2, now - 2 * DAY], [IDS.cy, "Cy", 0, now], [SELF, PRIVATE[4]!, 1, 0]] as const) {
      rig.exec("insert into voice_people (guild_id, user_id, name, ignored, ignored_at, spoke_at) values (?, ?, ?, ?, ?, ?)", GUILD, id, name, ignored, now, spoke);
    }
    for (const [user, id, text] of [[IDS.ada, 1, PRIVATE[0]!], [IDS.ada, 2, PRIVATE[0]!], [IDS.bo, 1, PRIVATE[1]!], [LEFT, 1, PRIVATE[2]!]] as const) {
      rig.exec("insert into voice_notes (guild_id, user_id, id, text, at) values (?, ?, ?, ?, ?)", GUILD, user, id, text, now - id);
    }
    for (const [user, text] of [[IDS.ada, PRIVATE[3]!], [IDS.bo, PRIVATE[5]!], [IDS.cy, PRIVATE[6]!]]) {
      rig.exec("insert into voice_lines (guild_id, at, user_id, started, name, channel_id, text) values (?, ?, ?, ?, 'Speaker', ?, ?)", GUILD, now, user, now - MINUTE, IDS.lounge, text);
    }
    const starts = [now - DAY, now - 2 * DAY, now - 3 * DAY, now - 8 * DAY];
    for (const [index, started] of starts.entries()) {
      rig.exec("insert into voice_summaries (guild_id, started, channel_id, ended_at, people, sections, posted) values (?, ?, ?, ?, ?, ?, 1)",
        GUILD, started, index % 2 ? GAMES : IDS.lounge, started + 30 * MINUTE, index + 1,
        JSON.stringify([`Topic ${index}. <@${IDS.ada}> <@&${IDS.roleA}> <#${IDS.general}> <t:1700000000:R> </join:123456789012345678> ${IDS.cy} [Details](https://example.test/private) https://example.test/more`]));
    }
    return { rig, now, starts };
  }

  test("the compiled page checks clean, prunes for members, keeps admin windows, and prefixes checked Fields", options, async () => {
    const { checked, page } = await compiled(), ui = checked.manifest!.ui!;
    assert.deepEqual([page.access, page.refresh, lit(page.title)], ["guildAdmin", "live", "Voice"]);
    assert.deepEqual(Object.keys(ui.data).sort(), ["voice_calls", "voice_overview", "voice_people"]);
    assert.deepEqual([...page.methods].sort(), ["voice_forget", "voice_leave", "voice_listen", "voice_settings"]);
    assert.equal(checked.manifest!.roles, undefined, "a page reads its own caller's permissions with no manifest flag");
    const access = {
      data: Object.fromEntries(Object.entries(ui.data).map(([name, spec]) => [name, spec.access])),
      methods: Object.fromEntries(Object.entries(ui.methods).map(([name, spec]) => [name, spec.access])),
    };
    assert.equal(prunePage(page, "member", access), null);
    for (const viewer of ["guildAdmin", "owner"] as const) {
      const tree = prunePage(page, viewer, access);
      assert.ok(tree);
      assert.deepEqual([tree.data, tree.methods], [page.data, page.methods]);
      for (const opener of [...nodes(tree.root)].filter(node => node.p?.opens)) {
        const window = [...nodes(tree.root)].find(node => node.t === "Window" && lit(node.p?.id) === lit(opener.p?.opens));
        assert.ok(window?.row, "every opener keeps its window");
        assert.ok([...nodes(window.row)].some(node => JSON.stringify(node.c).includes('"summary"')), "the window has its summary");
      }
    }
    const checkedTypes = new Set(["duration", "channel", "role", "member", "date", "datetime", "color", "emoji", "time", "FieldList"]);
    const fields = [...nodes(page.root)].filter(node => node.t === "Field" || node.t === "FieldList");
    assert.deepEqual(fields.map(node => lit(node.p?.name)), ["voice_idle_leave", "server_notes", "voice_idle_leave", "voice_notes_channel", "voice_member"]);
    for (const field of fields) if (checkedTypes.has(String(lit(field.p?.type))) || field.t === "FieldList" || lit(field.p?.multiple)) {
      assert.match(String(lit(field.p?.name)), /^voice_/, "a checked Field must carry its module prefix");
    }
    const notesButtons = [...nodes(page.root)].filter(node => node.t === "Button" && node.p?.args && "args" in node.p.args && lit(node.p.args.args.key) === "notes");
    assert.deepEqual(notesButtons.map(node => node.p!.args && "args" in node.p!.args ? lit(node.p!.args.args.enable) : undefined), [true, false]);
  });

  test("a server with no tables answers each declared empty without creating tables", options, async () => {
    const rig = await fresh();
    for (const [name, args] of DATA) {
      const run = await rig.page("data", `voice_${name}`, args);
      assert.deepEqual(answer(run, rig, name), voiceUi.data![name]!.empty);
      assert.deepEqual([run.sql, run.calls, run.voice], [["select module, count from core_migrations"], [], []]);
    }
  });

  test("seeded answers fit their schemas, count people, clean names, and show only the last week's summaries", options, async () => {
    const { rig, starts } = await seeded();
    const overview = await read(rig, "overview");
    assert.deepEqual([overview.now, overview.in_call, overview.speakers, overview.remembered, overview.tuned_out], ["In a call", true, 2, 3, 2]);
    assert.deepEqual([overview.call_channel, overview.call_channel_name, overview.notes_on, overview.notes_off], [IDS.lounge, "Lounge", true, false]);
    assert.equal(overview.call_line, "In a call for 1 minute. 2 people have talked to it. It leaves on its own after 15 minutes of quiet.");
    assert.deepEqual([overview.name_title, overview.who_line, overview.wake_line], ["Mochi", "Mochi, a cheerful cat who loves fish, naps and gossip.", "In a group call it answers when someone says mochi. Alone with one person, it just talks."]);
    assert.equal(overview.notes_line, "Call notes are on. Summaries go to call-notes. Summaries are kept for 7 days.");
    assert.equal(overview.join_line, "It joins when someone starts a voice call, or when asked with /join.");
    assert.equal(overview.tuned_line, "People staff told it not to listen to. 1 more turned it off for themselves; their names stay private.");
    assert.deepEqual([overview.idle_leave, overview.memory_here, overview.shows_memory], [15 * MINUTE, true, true]);
    assert.deepEqual([overview.text_replies, overview.shows_text_replies, overview.memory, overview.hint, overview.server_notes], [true, true, true, true, ""]);
    const memory = await read(rig, "people", { view: "memory" });
    assert.equal(memory.total, 3);
    assert.deepEqual(memory.rows.map((row: Answer) => [row.name, row.notes]), [["Ada", 2], ["Bo", 1], ["Someone who left", 1]]);
    const tuned = await read(rig, "people", { view: "tuned" });
    assert.deepEqual(tuned.rows.map((row: Answer) => [row.user_id, row.name]), [[IDS.bo, "Bo"]]);
    for (const row of [...memory.rows, ...tuned.rows]) {
      assert.equal(row.id, row.user_id);
      assert.match(row.avatar, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/);
      assert.doesNotMatch(row.name, /[*_~|\\`\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    }
    const calls = await read(rig, "calls");
    assert.equal(calls.total, 3);
    assert.deepEqual(calls.rows.map((row: Answer) => row.id), starts.slice(0, 3).map(String));
    assert.deepEqual(calls.rows.map((row: Answer) => row.title), ["Call in Lounge", "Call in Games", "Call in Lounge"]);
    for (const row of calls.rows) {
      assert.match(row.when_line, /^(Today|Yesterday|\d+ days ago), 30 minutes$/);
      assert.match(row.people_line, /spoke in this call\.$/);
      assert.doesNotMatch(row.summary, /<@|<#|<t:|<\/|https?:|\]\(|\d{15,}/);
      assert.match(row.summary, /Details/);
    }
  });

  test("every compiled fetch previews for owner and manager; members get no data; form defaults and live previews work", options, async () => {
    const { rig } = await seeded(), { page } = await compiled();
    for (const who of ["owner", "manager"] as const) {
      const data: unknown[] = [];
      for (const fetch of page.data) {
        const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, valueOf(value, data)]));
        data.push(await read(rig, fetch.name.slice(6), args, who, true));
        const denied = await rig.pageAs("member", "data", fetch.name, args, { preview: true });
        assert.deepEqual([denied.outcome.ok, denied.outcome.reason, denied.sql, denied.calls], [false, "request", [], []]);
      }
      for (const form of [...nodes(page.root)].filter(node => node.t === "Form")) {
        const base = form.p?.args;
        const args: Args = Object.fromEntries(Object.entries(base && "args" in base ? base.args : {}).map(([key, prop]) => [key, valueOf(prop, data)]));
        for (const field of (form.c ?? []).filter(isPageNode).filter(node => node.t === "Field")) args[String(lit(field.p?.name))] = valueOf(field.p?.default, data);
        for (const live of (form.c ?? []).filter(isPageNode).filter(node => node.t === "Message" && lit(node.p?.live))) {
          const of = live.p?.of;
          assert.ok(of && "data" in of);
          const fetch = page.data[of.data]!;
          await read(rig, fetch.name.slice(6), { ...Object.fromEntries(Object.entries(fetch.args).map(([key, prop]) => [key, valueOf(prop, data)])), ...args }, who, true);
        }
        const saved = await rig.pageAs(who, "method", String(lit(form.p?.action)), args, { preview: true });
        assert.equal(saved.outcome.ok, true, saved.outcome.error);
      }
    }
  });

  test("people search is bound, percent and underscore are literal, both lists paginate and clamp at 25", options, async () => {
    const rig = await fresh();
    assert.equal((await rig.command("help")).outcome.ok, true);
    for (let i = 0; i < 31; i++) {
      const id = String(310000000000000000n + BigInt(i)), name = i === 0 ? "100%" : i === 1 ? "under_score" : `Person ${i}`;
      rig.exec("insert into voice_people (guild_id, user_id, name, ignored, ignored_at) values (?, ?, ?, 2, ?)", GUILD, id, name, i + 1);
      rig.exec("insert into voice_notes (guild_id, user_id, id, text, at) values (?, ?, 1, ?, ?)", GUILD, id, PRIVATE[0]!, i + 1);
    }
    for (const view of ["memory", "tuned"]) {
      const first = await read(rig, "people", { view, limit: 1000 }), second = await read(rig, "people", { view, limit: 1000, page: 2 });
      assert.deepEqual([first.total, first.rows.length, second.rows.length], [31, 25, 6]);
      assert.equal(new Set([...first.rows, ...second.rows].map((row: Answer) => row.id)).size, 31);
      assert.equal((await read(rig, "people", { view, q: "Person 2" })).total, 11);
      for (const [q, name] of [["%", "100%"], ["_", "underscore"]]) assert.deepEqual((await read(rig, "people", { view, q })).rows.map((row: Answer) => row.name), [name]);
      const q = "' OR 1=1 --", run = await rig.page("data", "voice_people", { view, q });
      assert.deepEqual(answer(run, rig, "people"), { rows: [], total: 0 });
      assert.ok(run.sql.every(sql => !sql.includes(q)), "q is a bound parameter");
      assert.deepEqual(await read(rig, "people", { view, page: 1_000_000 }), { rows: [], total: 31 });
    }
  });

  test("summaries check ten distinct channels once each, omit the rest, and paginate only visible rows", options, async t => {
    const rig = await fresh(), now = Date.now();
    assert.equal((await rig.command("help")).outcome.ok, true);
    t.mock.method(host, "memberPermissions", async (): Promise<CommandPermission[]> => ["view"]);
    for (let i = 0; i < 24; i++) {
      const channel = String(220000000000000000n + BigInt(Math.floor(i / 2)));
      rig.exec("insert into voice_summaries (guild_id, started, channel_id, ended_at, people, sections, posted) values (?, ?, ?, ?, 2, ?, 1)", GUILD, now - i * MINUTE - 2 * DAY, channel, now - DAY, JSON.stringify([`Summary ${i}.`]));
    }
    for (const page of [1, 2, 3]) {
      const run = await rig.page("data", "voice_calls", { page, limit: 999 });
      const result = answer(run, rig, "calls"), reads = run.calls.filter(call => call.method === "memberPermissions");
      assert.equal(reads.length, 10);
      assert.equal(new Set(reads.map(call => call.args[2])).size, 10);
      assert.ok(reads.every(call => call.args[0] === GUILD && call.args[1] === IDS.ada));
      assert.deepEqual([result.total, result.rows.length, result.hidden_line], [20, page < 3 ? 10 : 0, HIDDEN]);
      assert.deepEqual(result.rows.map((row: Answer) => row.id), Array.from({ length: page < 3 ? 10 : 0 }, (_, i) => String(now - ((page - 1) * 10 + i) * MINUTE - 2 * DAY)));
    }
  });

  test("the module's newest problem shows as one plain line, with no Discord markup", options, async () => {
    const rig = await fresh(), now = Date.now();
    assert.equal((await rig.command("help")).outcome.ok, true);
    assert.equal((await read(rig, "overview")).problem_line, undefined);
    rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'voice', 'notes', ?, 3, 'gone', ?, ?)",
      GUILD, IDS.general, `It couldn't post call notes in <#${IDS.general}>.`, now);
    const line = (await read(rig, "overview")).problem_line;
    assert.equal(typeof line, "string");
    assert.doesNotMatch(line, /<#|<@|\d{15,}/);
    assert.match(line, /call notes/);
  });

  test("a self tune-out with older saved notes stays unnamed in every data answer", options, async () => {
    const { rig, now } = await seeded();
    rig.exec("insert into voice_notes (guild_id, user_id, id, text, at) values (?, ?, 1, ?, ?)", GUILD, SELF, PRIVATE[0]!, now);
    // ignore-me leaves saved notes intact: that must not make the private tune-out's name reappear in Memory.
    for (const [name, args] of DATA) await read(rig, name, args);
  });
});
