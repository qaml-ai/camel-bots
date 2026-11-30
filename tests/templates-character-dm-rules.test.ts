// Camel's explicit DM refusals skip the character's own lines; other failures still fail the event. AI answers are
// streamed by the host. The rig refuses the same reply, send and dm calls without changing the shared harness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { camelRuleMessage, hasDmInvite } from "../src/discord/camel-app-rules.ts";
import { introCard } from "../templates/lib/character/cards.ts";
import { PER_PERSON } from "../templates/lib/character/config.ts";
import { PAGE, SAY } from "../templates/lib/character/copy.ts";
import { CHARACTER } from "../templates/lib/character/persona.ts";
import { SETTINGS } from "../templates/lib/character/settings.ts";
import { utcDay } from "../templates/lib/character/store.ts";
import { IDS, textOf, type Run, type TemplateRig } from "./template-harness.ts";
import { characterFiles, characterRig, DM, dm, ok, options, person, place, ready, readyDms, send } from "./templates-character-page-rig.ts";

const PAUSED = "Not sent: Discord isn't letting Camel's app send DMs right now. Try again later.";
const LOG = "[character] a DM line wasn't sent: ";
const FAILED = "Discord request failed";
/** compose's private answer to a click that threw (templates/lib/core/compose.ts). */
const SOMETHING_WRONG = "Something went wrong with that. Try again in a moment; if it keeps happening, tell the server's staff.";

function rest(rig: TemplateRig): void {
  rig.execIn(null, "create table if not exists kv (key text primary key not null, value text not null)");
  rig.execIn(null, "insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + 3_600_000));
}
function skipped(run: Run, words = PAUSED): void {
  ok(run);
  assert.deepEqual(run.actions, []);
  assert.deepEqual(run.agentSends, []);
  assert.ok(run.logs.some(line => line.includes(LOG + words)), run.logs.join("\n"));
}
/**
 * The module's part failed as before: compose undoes its writes, logs it with the module's id and counts it. A message
 * event itself still succeeds (the other modules go on); a click fails, after compose's private "Something went wrong".
 */
function failed(run: Run, words: string): void {
  assert.ok(!run.logs.some(line => line.includes(LOG)), run.logs.join("\n"));
  if (run.outcome.ok) {
    assert.ok(run.logs.some(line => line.includes("[character] message failed") && line.includes(words)), run.logs.join("\n"));
    assert.deepEqual(run.actions, []);
  } else {
    assert.ok(run.outcome.error?.includes(words), run.outcome.error);
    assert.deepEqual(run.actions.map(action => action.type === "reply" ? textOf(action.message) : action.type), [SOMETHING_WRONG]);
  }
}

test("a refused DM rest line is logged and skipped; an unrelated reply failure still fails", options, async () => {
  const rig = await characterRig("server");
  try {
    await readyDms(rig);
    rest(rig);
    rig.refusals.set("reply", FAILED);
    failed(await dm(rig), FAILED);
    rig.refusals.set("reply", PAUSED);
    const run = await dm(rig);
    skipped(run);
    const reply = run.calls.find(call => call.method === "reply");
    assert.ok(reply, "the rig refused ctx.reply directly");
    assert.equal(reply.args[1], SAY.outOfAi);
  } finally { rig.close(); }
});

test("the same rest-line refusal in a server channel still fails the event", options, async () => {
  const rig = await characterRig("server");
  try {
    await ready(rig);
    rest(rig);
    rig.refusals.set("reply", PAUSED);
    const run = await rig.message("mochi, hello", { mentionsBot: true });
    failed(run, PAUSED);
    assert.ok(run.calls.some(call => call.method === "reply"));
  } finally { rig.close(); }
});

test("DM limit, busy and failed-AI lines all skip an explicit DM refusal", options, async () => {
  for (const kind of ["hour", "day", "cap", "busy", "think"] as const) {
    const rig = await characterRig("server");
    try {
      await readyDms(rig);
      const now = Date.now();
      if (kind === "hour" || kind === "day") {
        person(rig, null, IDS.bo);
        rig.execIn(null, "update character_people set hour_at = ?, hour_count = ?, day_count = ?, last_day = ? where guild_id = '' and user_id = ?",
          now, kind === "hour" ? PER_PERSON.hour : 0, kind === "day" ? PER_PERSON.day : 0, utcDay(now), IDS.bo);
      } else if (kind === "cap") {
        rig.execIn(null, "insert into character_servers (guild_id, day, replies) values ('', ?, ?)", utcDay(now), SETTINGS.dailyReplies.default);
      } else {
        rig.refusals.set("agent.send", kind === "busy" ? "This bot has 4 agent turns running; try again when one ends" : "The AI service returned an error");
      }
      rig.refusals.set("reply", PAUSED);
      const run = await dm(rig);
      skipped(run);
      const reply = run.calls.find(call => call.method === "reply");
      assert.ok(reply, kind);
      const expected = { hour: SAY.hourBreak, day: SAY.dayBreak, cap: SAY.serverBreak, busy: SAY.dmBusy, think: SAY.cantThink }[kind];
      assert.ok(String(reply.args[1]).startsWith(expected.split("{")[0]!), kind);
    } finally { rig.close(); }
  }
});

test("a queued DM's rest line when its turn ends goes through core.post, which never throws: a refused DM is quiet", options, async () => {
  const rig = await characterRig("server");
  try {
    await readyDms(rig);
    const first = await dm(rig); ok(first);
    assert.equal(first.agentSends.length, 1);
    ok(await dm(rig, "and one more thing"));
    const pending = () => rig.queryIn(null, "select id from character_pending where guild_id = ''");
    assert.equal(pending().length, 1);
    rest(rig);
    rig.refuse.set(DM, PAUSED);
    const run = await rig.agent({ text: "Hello!" });
    ok(run);
    assert.ok(run.calls.some(call => call.method === "send" && call.args[0] === DM), "the rest line was tried");
    assert.deepEqual(run.actions, []);
    assert.deepEqual(pending(), [], "what waited is dropped, as when it goes to rest");
  } finally { rig.close(); }
});

for (const storage of ["bot", "server"] as const) for (const mode of ["on", "off", "off while resting"] as const) {
  test(`a queued DM when its turn ends with DM_CHAT ${mode}, ${storage} storage`, options, async () => {
    const rig = await characterRig(storage);
    try {
      await readyDms(rig);
      const first = await dm(rig); ok(first);
      assert.equal(first.agentSends.length, 1);
      const queued = await dm(rig, "and one more thing"); ok(queued);
      assert.deepEqual(queued.agentSends, []);
      const pending = () => rig.queryIn(place(rig, null), "select id from character_pending where guild_id = ''");
      assert.equal(pending().length, 1);
      // A release can disable DM chat while the first turn is still running.
      if (mode !== "on") await rig.update(await characterFiles(storage, [["export const DM_CHAT: boolean = true;", "export const DM_CHAT: boolean = false;"]]));
      if (mode === "off while resting") rest(rig);
      const ended = await rig.agent({ text: "Hello!" }); ok(ended);
      assert.deepEqual(ended.actions, []);
      assert.ok(!ended.calls.some(call => ["send", "reply", "dm"].includes(call.method)), "no DM line");
      if (mode === "on") {
        assert.equal(ended.agentSends.length, 1);
        assert.ok(ended.agentSends[0]!.text.includes("and one more thing"));
      } else assert.deepEqual(ended.agentSends, []);
      assert.deepEqual(pending(), []);
    } finally { rig.close(); }
  });
}

test("Chat in DMs answers privately when Camel refuses the DM, but other errors still fail", options, async () => {
  const rig = await characterRig("server");
  try {
    await ready(rig);
    let next = 780000000000000000n;
    const click = () => send(rig, { kind: "interaction", guild: IDS.guildA, channel: IDS.general, user: { id: IDS.bo, name: "Bo" },
      customId: "character:dm", dmOpened: true, interaction: { id: String(++next), token: "rig" },
    });
    for (const [words, expected] of [[camelRuleMessage.camel_app_dm_invite, SAY.dmCantSend], [PAUSED, SAY.dmCantOpen]] as const) {
      rig.refusals.set("dm", words);
      const run = await click(); ok(run);
      assert.ok(run.calls.some(call => call.method === "dm" && call.args[0] === IDS.bo));
      assert.equal(run.actions.length, 1);
      const reply = run.actions[0]!;
      assert.ok(reply.type === "reply");
      assert.equal(reply.message.ephemeral, true);
      assert.equal(textOf(reply.message), expected);
      assert.ok(run.logs.some(line => line.includes(LOG + words)));
    }
    rig.refusals.set("dm", FAILED);
    failed(await click(), FAILED);
  } finally { rig.close(); }
});

test("DM_CHAT off answers old Chat in DMs clicks privately without sending a DM", options, async () => {
  const rig = await characterRig("server", [["export const DM_CHAT: boolean = true;", "export const DM_CHAT: boolean = false;"]]);
  try {
    await ready(rig);
    let next = 780000000000000000n;
    for (const dmOpened of [false, true]) {
      const run = await send(rig, { kind: "interaction", guild: IDS.guildA, channel: IDS.general, user: { id: IDS.bo, name: "Bo" },
        customId: "character:dm", ...(dmOpened ? { dmOpened: true } : {}), interaction: { id: String(++next), token: "rig" },
      });
      ok(run);
      assert.deepEqual(run.agentSends, []);
      assert.ok(!run.calls.some(call => call.method === "dm"));
      assert.equal(run.actions.length, 1);
      const reply = run.actions[0]!;
      assert.ok(reply.type === "reply");
      assert.equal(reply.message.ephemeral, true);
      assert.equal(textOf(reply.message), SAY.dmOff);
    }
  } finally { rig.close(); }
});

test("the intro card and every PAGE and SAY line contain no DM invite link", () => {
  const noInvites = (value: unknown, path: string): void => {
    if (typeof value === "string") assert.equal(hasDmInvite({ content: value }), false, path);
    else if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) noInvites(child, `${path}.${key}`);
    else assert.notEqual(typeof value, "function", `supply examples of ${path}`);
  };
  for (const chat of [false, true]) for (const pictures of [false, true]) noInvites(introCard(chat, pictures), "introCard");
  noInvites(SAY, "SAY");
  noInvites([CHARACTER.dmGreeting, CHARACTER.restText], "CHARACTER");
  const counts = [0, 1, 2];
  const after: Array<Parameters<typeof PAGE.forgetPersonLine>[1]> = [
    { next: "new", command: "memories" }, { next: "theyOff" }, { next: "serverOff" },
  ];
  noInvites({ ...PAGE,
    memoriesLine: PAGE.memoriesLine("memories"),
    forgetPersonLine: counts.flatMap(n => after.map(next => PAGE.forgetPersonLine(n, next))), forgotPerson: counts.map(PAGE.forgotPerson),
    forgetServerLine: counts.flatMap(n => [false, true].map(memoryOn => PAGE.forgetServerLine(n, n, memoryOn))),
    forgotServer: counts.map(n => PAGE.forgotServer(n, n)),
    changedServer: counts.map(n => PAGE.changedServer(n, n)),
    othersDailyReplies: PAGE.othersDailyReplies(800),
    restingLine: PAGE.restingLine("This bot is out of AI for now."),
    log: { ...PAGE.log,
      turned: [PAGE.log.turned("Memory", true), PAGE.log.turned("Memory", false)],
      changed: PAGE.log.changed(Object.values(SETTINGS).map(setting => setting.label)),
      forgotPerson: counts.map(PAGE.log.forgotPerson), forgotServer: counts.map(n => PAGE.log.forgotServer(n, n)),
    },
  }, "PAGE");
});
