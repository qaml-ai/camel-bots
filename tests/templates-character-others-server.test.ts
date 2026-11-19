// Replies a day in a server someone else added the bot to (`ctx.othersServer`: a public link, or a stranger's server
// on the bot's own app): the character answers no more than OTHERS_DAILY_REPLIES there, whatever the setting says, and
// the page refuses a higher value there in plain words. Events that aren't this server's own use the ceiling too.
// Stand-ins check the ownership rules; the rig fires real starter alarms and counts decisions on named messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Ctx } from "camel-bots";
import type { PageCaller } from "../templates/lib/core/index.ts";
import { OTHERS_DAILY_REPLIES } from "../templates/lib/character/config.ts";
import { PAGE } from "../templates/lib/character/copy.ts";
import { dashboardUi } from "../templates/lib/character/dashboard.ts";
import type { CharacterCore, CharacterSettings } from "../templates/lib/character/settings.ts";
import { HOUR, MINUTE, dailyCap, othersServer, ownEvent, utcDay } from "../templates/lib/character/store.ts";
import { IDS, type TemplateRig } from "./template-harness.ts";
import { characterRig, ok, options, ready, setStored } from "./templates-character-page-rig.ts";

const others = { othersServer: true } as unknown as Ctx, own = {} as Ctx, ownSaid = { othersServer: false } as unknown as Ctx;
const settings = (dailyReplies: number) => ({ dailyReplies }) as CharacterSettings;

test("in someone else's server it answers at most OTHERS_DAILY_REPLIES a day; in the owner's own, its Replies a day", () => {
  assert.equal(OTHERS_DAILY_REPLIES, 800);
  assert.deepEqual([othersServer(others), othersServer(own), othersServer(ownSaid)], [true, false, false]);
  assert.equal(dailyCap(others, settings(2_000)), 800);
  assert.equal(dailyCap(others, settings(300)), 300);
  for (const ctx of [own, ownSaid]) assert.equal(dailyCap(ctx, settings(2_000)), 2_000);
});

test("event ownership uses eventGuild when known, otherwise only per-server storage; other events use the ceiling", () => {
  for (const storage of ["bot", "server"] as const) {
    for (const [eventGuild, expected] of [[IDS.guildA, true], [IDS.guildB, false], [null, false], [undefined, storage === "server"]] as const) {
      const core = { storage, eventGuild } as unknown as CharacterCore;
      const isOwn = ownEvent(core, IDS.guildA), label = `${storage}, eventGuild=${eventGuild}`;
      assert.equal(isOwn, expected, label);
      for (const ctx of [own, ownSaid, others]) {
        assert.equal(dailyCap(ctx, settings(2_000), isOwn), expected && ctx !== others ? 2_000 : 800, label);
        assert.equal(dailyCap(ctx, settings(300), isOwn), 300, label);
      }
    }
    assert.equal(ownEvent({ storage } as CharacterCore, IDS.guildA), storage === "server", "older cores have no eventGuild");
  }
});

test("the page refuses Replies a day above it in someone else's server, in plain words, before any check or write; not in the owner's", async () => {
  const run = dashboardUi.methods!.set!.run;
  const who = { guild: { id: "100000000000000001", name: "Guild A" }, user: { id: "300000000000000001", name: "Ada" }, refuse(words: string): never { throw new Error(words); } } as PageCaller;
  // core says no to anything, so a refusal in core's words means the cap check let the value through to it.
  const checked: unknown[] = [];
  const core = { settings: async () => ({ dailyReplies: 800, serverNotes: "" }), setSetting: async () => { assert.fail("nothing is stored"); },
    checkSetting: (key: string, value: unknown) => { checked.push(value); return { ok: false, words: "Replies a day takes a whole number from 20 to 20,000." }; },
  } as unknown as CharacterCore;
  const words = PAGE.othersDailyReplies(800);
  assert.equal(words, "In this server the bot's owner allows up to 800 replies a day.");
  await assert.rejects(async () => run({ dailyReplies: 900 }, who, others, core), { message: words });
  assert.deepEqual(checked, [], "refused before core's check");
  await assert.rejects(async () => run({ dailyReplies: 800 }, who, others, core), { message: "Replies a day takes a whole number from 20 to 20,000." });
  await assert.rejects(async () => run({ dailyReplies: 900 }, who, own, core), { message: "Replies a day takes a whole number from 20 to 20,000." });
  assert.deepEqual(checked, [800, 900], "800 there, and 900 in the owner's own server, reach core's check");
});

/** The starter sees a quiet first chat channel, recent talk elsewhere and 14:00 in the server's time zone. */
async function prepareStarter(rig: TemplateRig, replies: number): Promise<void> {
  await ready(rig);
  setStored(rig, { dailyReplies: 2_000, chatChannels: [IDS.levels] });
  const chat = await rig.message("hi all", { channel: IDS.levels });
  ok(chat);
  assert.equal(chat.agentSends.length, 1, "the chat arms the starter");
  ok(await rig.agent({ key: `c:${IDS.levels}`, text: "hello!" }));
  ok(await rig.message("anyone around?", { channel: IDS.general }));
  const due = rig.query<{ due: number }>("select due from core_timers where module = 'character' and kind = 'starter'")[0]!.due;
  const offset = ((14 - new Date(due).getUTCHours() + 36) % 24) - 12;
  const timezone = offset === 0 ? "UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value",
    IDS.guildA, JSON.stringify({ timezone }));
  rig.exec("update character_convos set last_human_at = ? where guild_id = ? and key = ?", due - 7 * HOUR, IDS.guildA, `c:${IDS.levels}`);
  rig.exec("update character_convos set last_human_at = ? where guild_id = ? and key = ?", due - 10 * MINUTE, IDS.guildA, `c:${IDS.general}`);
  rig.exec("update character_servers set replies = ?, day = ? where guild_id = ?", replies, utcDay(Date.now()), IDS.guildA);
}

for (const [storage, replies, sent] of [["bot", 800, false], ["bot", 799, true], ["server", 800, true]] as const) {
  test(`the starter with ${storage} storage and ${replies} replies ${sent ? "sends" : "rests"} below a setting of 2,000`, options, async () => {
    const rig = await characterRig(storage);
    try {
      await prepareStarter(rig, replies);
      // Legacy timers have no event server, so the platform's othersServer fact is false even for a stranger's server.
      rig.othersServer = storage === "bot";
      const alarm = await rig.alarm("core:timer", storage === "bot" ? null : IDS.guildA);
      assert.ok(alarm, "the starter alarm was armed");
      ok(alarm);
      assert.deepEqual(alarm.agentSends.map(send => [send.options.stream, send.options.data?.kind]),
        sent ? [[{ channel: IDS.levels }, "starter"]] : []);
      assert.equal(rig.query<{ replies: number }>("select replies from character_servers where guild_id = ?", IDS.guildA)[0]!.replies,
        replies + (sent ? 1 : 0), "a resting reply is given back; a sent one is counted");
      const convo = rig.query<{ starter_at: number | null }>("select starter_at from character_convos where guild_id = ? and key = ?", IDS.guildA, `c:${IDS.levels}`)[0]!;
      assert.equal(convo.starter_at !== null, sent, "only a sent starter is marked as spoken");
      if (!sent) assert.ok(alarm.sql.some(sql => sql.includes("replies = max(0, replies - 1)")), "say gives back the capped reply");
    } finally { rig.close(); }
  });
}

for (const [elsewhere, cap] of [[false, 2_000], [true, 800]] as const) {
  test(`chat say is its server's own event and ${elsewhere ? "keeps someone else's ceiling" : "uses the owner's Replies a day"}`, options, async () => {
    const rig = await characterRig("bot");
    try {
      await ready(rig);
      setStored(rig, { dailyReplies: 2_000 });
      rig.othersServer = elsewhere;
      rig.exec("insert into character_servers (guild_id, day, replies) values (?, ?, 800)", IDS.guildA, utcDay(Date.now()));
      const said = await rig.command("chat say", { what: "movie night at 8" });
      ok(said);
      assert.equal(said.agentSends.length, elsewhere ? 0 : 1);
      assert.equal(rig.query<{ replies: number }>("select replies from character_servers where guild_id = ?", IDS.guildA)[0]!.replies,
        elsewhere ? 800 : 801);
    } finally { rig.close(); }
  });

  test(`a named message spends no decide at or above ${elsewhere ? "someone else's ceiling" : "Replies a day"}, and does below it`, options, async () => {
    const rig = await characterRig("bot");
    try {
      await ready(rig);
      setStored(rig, { dailyReplies: 2_000 });
      rig.othersServer = elsewhere;
      let decisions = 0;
      const decide = rig.decide;
      rig.decide = async (request, config) => { decisions++; return decide(request, config); };
      for (const replies of [cap, cap + 1, cap - 1]) {
        rig.exec("insert into character_servers (guild_id, day, replies) values (?, ?, ?) on conflict (guild_id) do update set day = excluded.day, replies = excluded.replies",
          IDS.guildA, utcDay(Date.now()), replies);
        const named = await rig.message("what do you think mochi", { channel: IDS.general, mentionsBot: false });
        ok(named);
        assert.equal(decisions, replies < cap ? 1 : 0, `${replies} replies, cap ${cap}`);
        assert.deepEqual(named.agentSends, [], "the default decision says it wasn't addressed");
        assert.equal(rig.query<{ replies: number }>("select replies from character_servers where guild_id = ?", IDS.guildA)[0]!.replies, replies);
      }
    } finally { rig.close(); }
  });
}
