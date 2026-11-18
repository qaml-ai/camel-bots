// Replies a day in a server someone else added the bot to (`ctx.othersServer`: a public link, or a stranger's server
// on the bot's own app): the character answers no more than OTHERS_DAILY_REPLIES there, whatever the setting says, and
// the page refuses a higher value there in plain words. The owner's own servers are unchanged. ctx.othersServer comes
// from the platform builder, so these call the module's functions with a stand-in ctx.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Ctx } from "camel-bots";
import type { PageCaller } from "../templates/lib/core/index.ts";
import { OTHERS_DAILY_REPLIES } from "../templates/lib/character/config.ts";
import { PAGE } from "../templates/lib/character/copy.ts";
import { dashboardUi } from "../templates/lib/character/dashboard.ts";
import type { CharacterCore, CharacterSettings } from "../templates/lib/character/settings.ts";
import { dailyCap, othersServer } from "../templates/lib/character/store.ts";

const others = { othersServer: true } as unknown as Ctx, own = {} as Ctx, ownSaid = { othersServer: false } as unknown as Ctx;
const settings = (dailyReplies: number) => ({ dailyReplies }) as CharacterSettings;

test("in someone else's server it answers at most OTHERS_DAILY_REPLIES a day; in the owner's own, its Replies a day", () => {
  assert.equal(OTHERS_DAILY_REPLIES, 800);
  assert.deepEqual([othersServer(others), othersServer(own), othersServer(ownSaid)], [true, false, false]);
  assert.equal(dailyCap(others, settings(2_000)), 800);
  assert.equal(dailyCap(others, settings(300)), 300);
  for (const ctx of [own, ownSaid]) assert.equal(dailyCap(ctx, settings(2_000)), 2_000);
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
