// camelBot, the shared app's own Discord user (src/api/camel-bot.ts): read with the shared app's token, kept an hour,
// tried again a minute after Discord fails.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CamelBot } from "../src/api/camel-bot.ts";
import type { DiscordRest } from "../src/discord/index.ts";

const USER = "1400000000000000001";

function fakeRest(answers: Record<string, () => unknown>) {
  const asked: string[] = [];
  const rest = {
    async get(path: string) {
      asked.push(path);
      const answer = answers[path];
      if (!answer) throw new Error(`unexpected ${path}`);
      return answer();
    },
  } as unknown as DiscordRest;
  return { rest, asked };
}

test("camelBot as Discord shows it: its name, its tag, its pictures, and the app's description when the user has no bio", async () => {
  const { rest, asked } = fakeRest({
    "/users/@me": () => ({ id: USER, username: "camelBot", discriminator: "8972", global_name: null, avatar: "a1", banner: "b1" }),
    "/applications/@me": () => ({ description: "The easiest way to build a full scale Discord bot. Get started bots.camelai.com" }),
  });
  let now = 0;
  const camel = new CamelBot(rest, () => now);
  assert.deepEqual(await camel.view(), {
    name: "camelBot", tag: "camelBot#8972",
    avatarUrl: `https://cdn.discordapp.com/avatars/${USER}/a1.png?size=256`, bannerUrl: `https://cdn.discordapp.com/banners/${USER}/b1.png?size=600`,
    bio: "The easiest way to build a full scale Discord bot. Get started bots.camelai.com",
  });
  // Kept an hour: Discord isn't asked again until then.
  now = 59 * 60_000;
  await camel.view();
  assert.equal(asked.length, 2);
  now = 61 * 60_000;
  await camel.view();
  assert.equal(asked.length, 4);
});

test("a user's own bio wins; a name without a discriminator is just the username; a failure waits a minute", async () => {
  let fail = true;
  const { rest } = fakeRest({
    "/users/@me": () => {
      if (fail) throw new Error("Discord is down");
      return { id: USER, username: "camelbot", discriminator: "0", global_name: "camelBot", avatar: null, banner: null, bio: "Its own words" };
    },
  });
  let now = 0;
  const camel = new CamelBot(rest, () => now);
  await assert.rejects(camel.view(), /Discord is down/);
  fail = false;
  await assert.rejects(camel.view(), /trying again shortly/);
  now = 61_000;
  assert.deepEqual(await camel.view(), { name: "camelBot", tag: "camelbot", avatarUrl: null, bannerUrl: null, bio: "Its own words" });
});
