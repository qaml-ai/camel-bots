// A message posted as a bot from the server (src/discord/post-as.ts, a bot's hello): only where the bot is added (one of
// its channels, a thread under one, a server where it hears every channel), never a forum or a server its app left,
// checked against its role first, mentioning no one, with a nonce; as its look (a webhook persona) where camel bots share
// the server, and through its own app when it has one. Discord is faked at its boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DiscordRest, Permissions } from "../src/discord/index.ts";
import type { Persona } from "../src/discord/personas.ts";
import { postAsBot, postNonce, type PostAsDeps } from "../src/discord/post-as.ts";
import { FakeRest } from "./discord/fakes.ts";

const GUILD = "100000000000000002";
const GENERAL = "200000000000000002";
const THREAD = "200000000000000009";
const FORUM = "200000000000000010";
const OTHER = "200000000000000011";
const SHARED_SELF = "500000000000000001";
const OWN_APP = "500000000000000077";
const OWN_SELF = "500000000000000078";
const ALL = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.SEND_MESSAGES_IN_THREADS;

test("a post as a bot: only where it's added, checked first, mentioning no one, with a nonce; in a thread; as its look; on its own app", async () => {
  const shared = await new FakeRest().start();
  const own = await new FakeRest().start();
  after(() => Promise.all([shared.stop(), own.stop()]));
  /** What @everyone may do in the server; whether the app's member is there. */
  let everyone = ALL;
  let member = true;
  const channels: Record<string, object> = {
    [GENERAL]: { id: GENERAL, type: 0, guild_id: GUILD, permission_overwrites: [] },
    [THREAD]: { id: THREAD, type: 11, guild_id: GUILD, parent_id: GENERAL },
    [FORUM]: { id: FORUM, type: 15, guild_id: GUILD, permission_overwrites: [] },
    [OTHER]: { id: OTHER, type: 0, guild_id: GUILD, permission_overwrites: [] },
  };
  for (const [fake, self] of [[shared, SHARED_SELF], [own, OWN_SELF]] as const) {
    fake.handler = req => {
      if (req.path === "/users/@me") return { body: { id: self } };
      const channel = /^\/channels\/(\d+)$/.exec(req.path)?.[1];
      if (req.method === "GET" && channel) return channels[channel] ? { body: channels[channel] } : { status: 404, body: { code: 10003, message: "Unknown Channel" } };
      if (req.path === `/guilds/${GUILD}/roles`) return { body: [{ id: GUILD, permissions: String(everyone) }] };
      if (req.path === `/guilds/${GUILD}/members/${self}`) return member ? { body: { roles: [] } } : { status: 404, body: { code: 10007, message: "Unknown Member" } };
      return undefined;
    };
  }
  // pip: in #general (on the shared app); all: every channel of the server; crowded: shares the server with other
  // camel bots (its look, a persona); mine: on its own app; forum: added to a forum.
  const bound: Record<string, string[]> = { pip: [GENERAL], crowded: [GENERAL], mine: [GENERAL], forum: [FORUM] };
  const recorded: Array<[string, string, string]> = [];
  const personaSends: Array<{ persona: Persona; body: unknown; nonce: string | undefined }> = [];
  const deps: PostAsDeps = {
    rest: new DiscordRest({ token: "bot-token", baseUrl: shared.url }),
    apps: { client: async app => ({ rest: new DiscordRest({ token: `own-${app}`, baseUrl: own.url }), botUserId: OWN_SELF }) },
    directory: {
      bot: async id => ({ app: id === "mine" ? OWN_APP : null }),
      recordSent: async (bot, channel, message) => void recorded.push([bot, channel, message]),
      isBoundChannel: async (bot, channel) => (bound[bot] ?? []).includes(channel),
      allChannelGuilds: async bot => (bot === "all" ? [GUILD] : []),
    },
    personas: {
      persona: async (bot, _guild, channel) => bot === "crowded"
        ? { bot, guild: GUILD, webhook: "600000000000000001", token: "hook", channel, thread: null, username: "crowded", avatarUrl: "https://cdn.example/a.png" } : null,
      send: async (persona, body, _files, nonce) => {
        personaSends.push({ persona, body, nonce });
        return "900000000000000001";
      },
    },
  };
  const sends = (fake: FakeRest, channel: string) => fake.requests.filter(req => req.method === "POST" && req.path === `/channels/${channel}/messages`);

  // One of its channels: posted, mentioning no one, with its nonce, recorded as its message.
  const posted = await postAsBot(deps, "pip", GENERAL, "Hi @everyone, I'm pip.", "claim-1");
  assert.ok("posted" in posted);
  assert.deepEqual(sends(shared, GENERAL).map(req => req.body), [{ content: "Hi @everyone, I'm pip.", allowed_mentions: { parse: [] }, nonce: postNonce("pip", GENERAL, "Hi @everyone, I'm pip.", "claim-1"), enforce_nonce: true }]);
  assert.deepEqual(recorded, [["pip", GENERAL, posted.posted]]);
  // One post's nonce (its claim's): the same post sent twice is one message; the same words later, a new one.
  assert.equal(postNonce("pip", GENERAL, "Hi", "claim-1"), postNonce("pip", GENERAL, "Hi", "claim-1"));
  assert.notEqual(postNonce("pip", GENERAL, "Hi", "claim-1"), postNonce("pip", GENERAL, "Hi", "claim-2"));
  assert.notEqual(postNonce("pip", GENERAL, "Hi", "claim-1"), postNonce("tick", GENERAL, "Hi", "claim-1"));
  assert.ok(postNonce("pip", GENERAL, "Hi", "claim-1").length <= 25);

  // A channel it isn't added to (another owner's bot's, on the shared app): nothing sent, whatever its role may do.
  assert.deepEqual(await postAsBot(deps, "pip", OTHER, "Hi"), { cannot: "not_added" });
  assert.deepEqual(await postAsBot(deps, "pip", "200000000000000099", "Hi"), { cannot: "not_added" });
  assert.equal(sends(shared, OTHER).length, 0);
  // Where it hears every channel, any of them.
  assert.ok("posted" in await postAsBot(deps, "all", OTHER, "Hi"));

  // A thread under one of its channels: Send Messages in Threads, from the parent's overwrites.
  everyone = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
  assert.deepEqual(await postAsBot(deps, "pip", THREAD, "Hi"), { refused: ["Send Messages in Threads"] });
  assert.equal(sends(shared, THREAD).length, 0);
  everyone = ALL;
  assert.ok("posted" in await postAsBot(deps, "pip", THREAD, "Hi"));
  assert.equal(sends(shared, THREAD).length, 1);

  // Its role can't: nothing sent, saying what it lacks.
  everyone = Permissions.VIEW_CHANNEL;
  assert.deepEqual(await postAsBot(deps, "pip", GENERAL, "Again"), { refused: ["Send Messages"] });
  everyone = 0n;
  assert.deepEqual(await postAsBot(deps, "pip", GENERAL, "Again"), { refused: ["View Channel", "Send Messages"] });
  everyone = ALL;
  // A forum (or a category) takes no message; the app left the server: said so, no 500.
  assert.deepEqual(await postAsBot(deps, "forum", FORUM, "Hi"), { cannot: "not_text" });
  member = false;
  assert.deepEqual(await postAsBot(deps, "pip", GENERAL, "Again"), { cannot: "not_in_server" });
  member = true;
  assert.equal(sends(shared, GENERAL).length, 1);

  // Its look where camel bots share the server: through its webhook persona, with the nonce, not as camelBot.
  const crowded = await postAsBot(deps, "crowded", GENERAL, "Hi, I'm crowded.", "claim-2");
  assert.deepEqual(crowded, { posted: "900000000000000001", guild: GUILD });
  assert.deepEqual(personaSends.map(entry => [entry.persona.bot, entry.body, entry.nonce]), [["crowded", { content: "Hi, I'm crowded.", allowed_mentions: { parse: [] } }, postNonce("crowded", GENERAL, "Hi, I'm crowded.", "claim-2")]]);
  // The same words again later (another claim, or none): a nonce of its own, so personas.ts never hands back the
  // earlier message (which may be deleted) for it.
  await postAsBot(deps, "crowded", GENERAL, "Hi, I'm crowded.", "claim-3");
  await postAsBot(deps, "crowded", GENERAL, "Hi, I'm crowded.");
  assert.equal(new Set(personaSends.map(entry => entry.nonce)).size, 3);
  assert.equal(sends(shared, GENERAL).length, 1);

  // On its own app: its app's client and member, never the shared app's.
  const mine = await postAsBot(deps, "mine", GENERAL, "Hi, I'm mine.");
  assert.ok("posted" in mine);
  assert.deepEqual(sends(own, GENERAL).map(req => [req.body.content, req.headers.authorization]), [["Hi, I'm mine.", `Bot own-${OWN_APP}`]]);
  assert.ok(own.requests.some(req => req.path === `/guilds/${GUILD}/members/${OWN_SELF}`));
  assert.equal(sends(shared, GENERAL).length, 1);
  assert.deepEqual(recorded.at(-1), ["mine", GENERAL, mine.posted]);
});
