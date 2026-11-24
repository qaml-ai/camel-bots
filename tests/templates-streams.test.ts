// streams (templates/lib/streams/, docs/templates/streams.md): Twitch go-live alerts and YouTube new-video posts, run
// through the real runtime as a preview runs a bot (tests/template-harness.ts). Twitch is answered by the rig's fake
// through ctx.twitch and camel's feed watching through ctx.feeds (tests/templates-streams-rig.ts), so nothing reaches
// the network, and Twitch's and camel's own words are what a test makes them throw. Numbers in test names are the
// spec's acceptance scenarios (streams.md 13); "server A" is IDS.guildA, owned by Ada.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DiscordHeldError } from "../src/discord/invalid-requests.ts";
import { IDS, lastMessage, textOf, type Run } from "./template-harness.ts";
import { LEFT_CHECKS } from "../templates/lib/streams/config.ts";
import { OVER_SHARE } from "../templates/lib/streams/store.ts";
import { call, logs, PAGE, pageBot, putKv, read, RETRO, seedTwitchShare, seedYouTubeRows, streamsHosts } from "./templates-streams-page-rig.ts";
import {
  addChannels, addRow, ALERTS, answer, bareBot, bo, budgetFiles, cy, DAY, edits, events, feedUrl, fireAll, held, HOUR, kv, MEMBERS, mentions, ok, PING,
  pool, problems, QUIET, rowFor, rows, sent, sends, serverReads, setStreams, setup, skip, streamsBot, streamsFiles, streamsSettings, sweep, timers,
  UC, videoLine, YT, YT_ALL, YT_SHORTS,
} from "./templates-streams-rig.ts";

test.after(() => pool.close());

const OTHER = "200000000000000043", OTHER_ROLE = "100000000000000012";
/** The go-live the spec's server sees: Sam, title "Speedruns", game "Minecraft", one stream id. */
const live = { id: "st-sam-1", name: "Sam", title: "Speedruns", game: "Minecraft" } as const;

/** A message's text with its lines: what a test matches on (the layout's texts, buttons and all). */
const said = (run: Run) => textOf(lastMessage(run));

// --- Adding and setup (13, 1-9) -----------------------------------------------------------------------------------

test("1. Add channels with twitch.tv/sam follows Sam once, saves a staff row, and sets the Alerts channel to where setup was opened", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" });
    const card = await setup(rig);
    assert.match(said(card.run), /Stream alerts[\s\S]*Alerts go to the server's system channel\. They ping nobody\./);
    assert.match(said(card.run), /Channels\*\* \(0 of 25\)[\s\S]*No channels yet\./);
    const added = await addChannels(rig, ["twitch.tv/sam"], { messageId: card.id });
    assert.match(answer(added), /Following \*\*Sam\*\* on Twitch\. I'll post in <#200000000000000001> when they go live\./);
    assert.match(answer(added), /Alerts go to this channel\./);
    assert.deepEqual(twitch.follows, ["sam"]);
    const row = rowFor(rig, "twitch", "sam")!;
    assert.equal(row.source, "staff");
    assert.equal(row.name, "Sam");
    assert.equal(row.ext_id, "tw-sam");
    assert.equal(row.state, "on");
    assert.equal(streamsSettings(rig).channel, IDS.general);
    // The setup card it was pressed on is edited in place with the channel on it.
    assert.match(textOf(edits(added)[0]!.message), /🟣 \*\*Sam\*\* · twitch\.tv\/sam/);
  } finally { rig.close(); }
});

test("2. Four lines add Sam and Jo and Sam Plays, say which Twitch login isn't there, and 12 lines add the first 10 and say so", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch, feeds } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).know("jo", { name: "Jo" });
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    const added = await addChannels(rig, ["sam", "twitch.tv/jo", "samm", `youtube.com/channel/${UC}`]);
    assert.match(answer(added), /Following \*\*Sam\*\* and \*\*Jo\*\* on Twitch/);
    assert.match(answer(added), /Twitch has no channel called \*\*samm\*\*\. Check the spelling\./);
    assert.match(answer(added), /Following \*\*Sam Plays\*\* on YouTube/);
    assert.deepEqual(twitch.follows, ["sam", "jo"]);
    assert.deepEqual(rows(rig).map(row => `${row.platform}:${row.key}`).sort(), ["twitch:jo", "twitch:sam", `youtube:${UC}`].sort());
    // A login or link it can't read at all.
    const bad = await addChannels(rig, ["not a channel at all!"]);
    assert.match(answer(bad), /I can't read \*\*not a channel at all!\*\*/);
    // 12 known logins on 12 lines: 10 added, and the answer says the rest wait for another form.
    const many = Array.from({ length: 12 }, (_, i) => `streamer${i}`);
    for (const login of many) twitch.know(login);
    const twelve = await addChannels(rig, many);
    ok(twelve);
    assert.match(answer(twelve), /I added the first 10\. Add the rest in another form\./);
    assert.deepEqual(rows(rig).filter(row => row.platform === "twitch").length, 12);
  } finally { rig.close(); }
});

test("3. Adding SAM again follows nothing new and changes where its alerts go and who they ping", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" });
    ok(await addChannels(rig, ["sam"]));
    const again = await addChannels(rig, ["twitch.tv/SAM"], { where: ALERTS, ping: PING });
    assert.match(answer(again), /\*\*Sam\*\* is already on the list\. I changed where it posts and who it pings\./);
    assert.deepEqual(twitch.follows, ["sam"]);
    const row = rowFor(rig, "twitch", "sam")!;
    assert.equal(row.post_channel, ALERTS);
    assert.equal(row.ping_role, PING);
    // Asking again with nothing to change says just that, and changes nothing.
    const bare = await addChannels(rig, ["sam"]);
    assert.match(answer(bare), /\*\*Sam\*\* is already on the list\.$/m);
  } finally { rig.close(); }
});

test("4. Add channels refuses a 26th channel here and a bot at camel's 100 Twitch channels, adding no row", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    for (let i = 0; i < 25; i++) addRow(rig, { platform: "twitch", key: `here${i}`, name: `Here ${i}` });
    twitch.know("newone");
    const full = await addChannels(rig, ["twitch.tv/newone"]);
    assert.match(answer(full), /This server follows 25 channels, the most it can\. Remove one first\./);
    assert.equal(rowFor(rig, "twitch", "newone"), undefined);
    assert.deepEqual(twitch.follows, []);
  } finally { rig.close(); }
  const second = await streamsBot();
  try {
    second.twitch.know("sam").fail("follow", "a bot hears 100 Twitch channels at most, and this one would hear 101: unfollow some (ctx.twitch.unfollow)");
    const refused = await addChannels(second.rig, ["twitch.tv/sam"]);
    assert.match(answer(refused), /This bot follows 100 Twitch channels, the most camel allows\. Remove one first\./);
    assert.equal(rowFor(second.rig, "twitch", "sam"), undefined);
    // A rate limit on the follow: nothing added, and the same add again follows once when Twitch answers.
    second.twitch.pass("follow").fail("follow", "Twitch's rate limit for follows is used up: try again in 30 s");
    const limited = await addChannels(second.rig, ["twitch.tv/sam"]);
    assert.match(answer(limited), /Twitch didn't answer just now\. Try again in a minute\./);
    assert.equal(rowFor(second.rig, "twitch", "sam"), undefined);
    second.twitch.pass("follow");
    ok(await addChannels(second.rig, ["twitch.tv/sam"]));
    assert.deepEqual(second.twitch.follows, ["sam"]);
    assert.equal(rows(second.rig).length, 1);
  } finally { second.rig.close(); }
});

test("5. A YouTube channel is added by one read of its uploads feed and one watch, with no fetch, and one that isn't there is refused", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    const added = await addChannels(rig, [`youtube.com/channel/${UC}`]);
    assert.match(answer(added), /Following \*\*Sam Plays\*\* on YouTube\. New videos go to <#200000000000000001>/);
    assert.deepEqual(feeds.watches, [YT]);
    assert.deepEqual(feeds.reads, [YT]);
    assert.deepEqual(rig.fetches, []);
    assert.deepEqual(sends(added), [], "nothing is posted when a channel is added");
    assert.deepEqual(kv(rig, `streams:yt:${UC}`), { feed: "uploads", shorts: false, fails: 0 });
    // Its uploads feed is a 404 and so is its channel feed: no such channel.
    const gone = await addChannels(rig, ["youtube.com/channel/UCnope"]);
    assert.match(answer(gone), /I can't find that YouTube channel\. Paste its link, like youtube\.com\/channel\/UC…/);
    assert.equal(rowFor(rig, "youtube", "UCnope"), undefined);
  } finally { rig.close(); }
});

for (const others of [false, true]) {
  test(`Add and turning Shorts on ${others ? "leave existing watches alone in another server" : "claim the server's feeds in an owner's server"}`, { skip, timeout: 120_000 }, async () => {
    const { rig, feeds } = await pageBot();
    try {
      const guild = IDS.guildB, fallback = feedUrl(RETRO, "all");
      rig.othersServer = true;
      setStreams(rig, { shorts: true });
      feeds.serve(YT).serve(fallback);
      ok(await addChannels(rig, [UC, RETRO]));
      assert.deepEqual(feeds.watches, [YT, YT_SHORTS, fallback]);

      rig.othersServer = others;
      feeds.clear();
      ok(await addChannels(rig, [UC, RETRO], { guild }));
      assert.equal(rows(rig, guild).length, 2);
      assert.deepEqual(feeds.watches, others ? [] : [YT, fallback]);
      assert.deepEqual(feeds.reads, []);

      feeds.clear();
      const listed = await addChannels(rig, [UC], { guild });
      assert.match(answer(listed), /is already on the list\.$/);
      assert.deepEqual(feeds.watches, others ? [] : [YT]);

      feeds.clear();
      const panel = ok(await rig.command("settings", {}, { guild }));
      ok(await rig.click("core:s:flip:streams:shorts", { guild, messageId: rig.lastMessageId(panel) }));
      assert.equal(rowFor(rig, "youtube", UC, guild)?.shorts, 1);
      assert.deepEqual(feeds.watches, others ? [] : [YT_SHORTS]);

      feeds.clear();
      const moved = await addChannels(rig, [UC], { guild, where: OTHER });
      assert.match(answer(moved), /is already on the list\. I changed where it posts and who it pings\./);
      assert.deepEqual(feeds.watches, others ? [] : [YT, YT_SHORTS]);

      // The dashboard Add uses the server's Shorts setting too.
      ok(await rig.click("streams:remove", { guild, values: [`youtube:${UC}`] }));
      feeds.clear();
      await call(rig, "add", { links: UC }, "owner", { guild });
      assert.equal(rowFor(rig, "youtube", UC, guild)?.shorts, 1);
      assert.deepEqual(feeds.watches, others ? [] : [YT, YT_SHORTS]);
      assert.deepEqual(feeds.reads, []);
    } finally { rig.close(); }
  });
}

test("an owner's Add with Shorts on claims the existing feed and starts one Shorts watch", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    rig.othersServer = true;
    feeds.serve(YT);
    ok(await addChannels(rig, [UC]));
    assert.deepEqual(feeds.watches, [YT]);

    rig.othersServer = false;
    setStreams(rig, { shorts: true }, IDS.guildB);
    feeds.clear();
    ok(await addChannels(rig, [UC], { guild: IDS.guildB }));
    assert.deepEqual(feeds.watches, [YT, YT_SHORTS]);
    assert.deepEqual(kv(rig, `streams:yt:${UC}`), { feed: "uploads", shorts: true, fails: 0 });
  } finally { rig.close(); }
});

test("an owner's Add of a listed channel with no recorded feed state makes no watch call", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    addRow(rig, { platform: "youtube", key: UC, shorts: 1 });
    assert.match(answer(await addChannels(rig, [UC])), /is already on the list\.$/);
    assert.deepEqual(feeds.calls, []);
    // The kv table is made at the module's first kv call, so it is read after the Add: no state was ever recorded.
    assert.equal(kv(rig, `streams:yt:${UC}`), undefined);
  } finally { rig.close(); }
});

test("an owner's Add claims a FEATURED channel's existing Shorts watch and skips its manifest uploads", { skip, timeout: 120_000 }, async () => {
  const files = await streamsFiles();
  const entries = [{ platform: "youtube", id: UC }];
  files["lib/streams/config.ts"] = files["lib/streams/config.ts"]!.replace(/(export const FEATURED:[^\n]* = )\[\];/, `$1${JSON.stringify(entries)};`);
  const { rig, feeds } = await streamsBot(files);
  try {
    feeds.watching.add(YT); // The manifest's uploads watch.
    feeds.serve(YT);
    rig.othersServer = true;
    await setup(rig);
    ok(await rig.click("streams:remove", { values: [`youtube:${UC}`] }));
    setStreams(rig, { shorts: true });
    ok(await addChannels(rig, [UC]));
    assert.ok(feeds.watching.has(YT_SHORTS));

    rig.othersServer = false;
    setStreams(rig, { shorts: true }, IDS.guildB);
    await setup(rig, IDS.guildB);
    ok(await rig.click("streams:remove", { guild: IDS.guildB, values: [`youtube:${UC}`] }));
    feeds.clear();
    ok(await addChannels(rig, [UC], { guild: IDS.guildB }));
    assert.deepEqual(feeds.watches, [YT_SHORTS]);
  } finally { rig.close(); }
});

test("Add channels stops at ten YouTube channels in someone else's server, including during one form", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await pageBot();
  try {
    rig.othersServer = true;
    await setup(rig);
    seedYouTubeRows(rig, 9);
    feeds.serve(YT).serve(feedUrl(RETRO));
    const batch = answer(await addChannels(rig, [UC, RETRO]));
    assert.ok(batch.includes(OVER_SHARE), batch);
    assert.equal(rows(rig).length, 10);
    assert.equal(rowFor(rig, "youtube", UC)?.source, "staff");
    assert.equal(rowFor(rig, "youtube", RETRO), undefined);
    assert.equal(answer(await addChannels(rig, [RETRO])), OVER_SHARE);
    assert.deepEqual(feeds.reads, [YT]);
    assert.deepEqual(feeds.watches, [YT]);
    assert.equal(kv(rig, `streams:own:${IDS.guildA}`), undefined);

    rig.othersServer = false;
    seedYouTubeRows(rig, 10, IDS.guildB);
    ok(await addChannels(rig, [RETRO], { guild: IDS.guildB, channel: OTHER }));
    assert.equal(rowFor(rig, "youtube", RETRO, IDS.guildB)?.source, "staff");
    assert.equal(rows(rig, IDS.guildB).length, 11);
    assert.ok(kv(rig, `streams:own:${IDS.guildB}`));
  } finally { rig.close(); }
});

test("card Add takes back the owner note and refuses the eleventh feed after a server changes hands", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await pageBot();
  try {
    rig.othersServer = false;
    const card = await setup(rig);
    const note = `streams:own:${IDS.guildA}`;
    assert.ok(kv(rig, note));
    addRow(rig, { platform: "youtube", key: UC });
    seedYouTubeRows(rig, 9, IDS.guildB);
    assert.equal(kv(rig, `streams:own:${IDS.guildB}`), undefined);
    feeds.serve(feedUrl(RETRO));

    rig.othersServer = true;
    assert.equal(answer(await addChannels(rig, [RETRO], { messageId: card.id })), OVER_SHARE);
    assert.equal(kv(rig, note), undefined);
    assert.equal(rowFor(rig, "youtube", RETRO), undefined);
    assert.deepEqual(feeds.calls, []);
  } finally { rig.close(); }
});

test("at fifty Twitch channels Add channels and Link my channel refuse, and a blocked row frees a slot", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await pageBot();
  try {
    rig.othersServer = true;
    await setup(rig);
    seedTwitchShare(rig);
    setStreams(rig, { memberAdds: true });
    twitch.know("bo_live");
    assert.equal(answer(await addChannels(rig, ["bo_live"])), OVER_SHARE);
    ok(await rig.click("streams:link", { user: bo }));
    const link = () => rig.click("streams:linkform", { user: bo, modal: "streams-link", fields: { link: "bo_live" } });
    assert.equal(answer(await link()), OVER_SHARE);
    assert.equal(kv(rig, `streams:proof:${IDS.guildA}:${IDS.bo}`), undefined);
    assert.equal(rowFor(rig, "twitch", "bo_live"), undefined);
    assert.deepEqual(twitch.calls, []);

    ok(await rig.click("streams:remove", { values: ["twitch:member_0"] }));
    assert.equal(rowFor(rig, "twitch", "member_0")?.state, "blocked");
    const proof = said(ok(await link()));
    const code = /Add \*\*(cb-[A-Z0-9]{5})\*\*/.exec(proof)?.[1];
    assert.ok(code, proof);
    twitch.know("bo_live", { description: code }).know("last_slot");
    ok(await addChannels(rig, ["last_slot"], { guild: IDS.guildB, channel: OTHER }));
    assert.equal(answer(await addChannels(rig, ["member_0"])), OVER_SHARE);
    assert.equal(rowFor(rig, "twitch", "member_0")?.state, "blocked");
    assert.equal(answer(await rig.click("streams:proof", { user: bo })), OVER_SHARE);
    assert.deepEqual(twitch.follows, ["last_slot"]);
    assert.equal(rowFor(rig, "twitch", "bo_live"), undefined);

    ok(await rig.click("streams:remove", { guild: IDS.guildB, values: ["twitch:last_slot"] }));
    rig.exec("delete from core_cooldowns where name = 'check'");
    ok(await rig.click("streams:proof", { user: bo }));
    assert.equal(rowFor(rig, "twitch", "bo_live")?.member_id, IDS.bo);
    assert.equal(rows(rig).filter(row => row.state !== "blocked").length, 50);
  } finally { rig.close(); }
});

test("6. A YouTube @name without YOUTUBE_KEY asks for the channel ID, with no fetch", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    const asked = await addChannels(rig, ["@samplays"]);
    assert.match(answer(asked), /Copy channel ID/);
    assert.deepEqual(rig.fetches, []);
    assert.deepEqual(rows(rig), []);
  } finally { rig.close(); }
});

test("A camel-bots server with no Twitch app and no feeds says so, and adds no row", { skip, timeout: 120_000 }, async () => {
  const rig = await bareBot();
  try {
    const twitch = await addChannels(rig, ["twitch.tv/sam"]);
    assert.match(answer(twitch), /Twitch alerts aren't available right now\. YouTube channels work\./);
    const youtube = await addChannels(rig, [`youtube.com/channel/${UC}`]);
    assert.match(answer(youtube), /YouTube didn't answer just now\. Try again in a minute\./);
    assert.deepEqual(rows(rig), []);
  } finally { rig.close(); }
});

test("5b. A YouTube channel whose watch camel refuses for the feed cap says which cap it hit, adding no row", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    // camel says a cap was hit; which one the module says by the bot's own watches: 20 is this bot's.
    for (let i = 0; i < 20; i++) feeds.watching.add(`https://www.youtube.com/feeds/videos.xml?channel_id=UCother${i}`);
    feeds.fail("watch", "Feed limit: 20 per bot and 100 per owner");
    const refused = await addChannels(rig, [`youtube.com/channel/${UC}`]);
    assert.match(answer(refused), /This bot follows 20 YouTube feeds, the most camel allows\. Remove a YouTube channel first\./);
    assert.equal(rowFor(rig, "youtube", UC), undefined);
    // Under its own cap, it is the owner's 100.
    feeds.watching.clear();
    const owner = await addChannels(rig, [`youtube.com/channel/${UC}`]);
    assert.match(answer(owner), /Your bots follow 100 feeds together, the most camel allows\./);
  } finally { rig.close(); }
});

test("Camel's Twitch and feed limits in another server give only the owner's next step", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch, feeds } = await streamsBot();
  try {
    const limited = "The bot can't follow more channels right now. Ask its owner.";
    await setup(rig);
    twitch.know("nova");
    for (const [error, owner] of [
      ["a bot hears 100 Twitch channels at most", "This bot follows 100 Twitch channels, the most camel allows. Remove one first."],
      ["a person's bots hear 300 Twitch channels at most", "Your bots follow 300 Twitch channels together, the most camel allows."],
    ]) {
      twitch.fail("follow", error);
      rig.othersServer = true;
      assert.equal(answer(await addChannels(rig, ["nova"], { guild: IDS.guildB })), limited);
      rig.othersServer = false;
      assert.equal(answer(await addChannels(rig, ["nova"])), owner);
    }
    rig.othersServer = true;
    feeds.serve(YT).fail("watch", "Feed limit: 20 per bot and 100 per owner");
    assert.equal(answer(await addChannels(rig, [UC], { guild: IDS.guildB })), limited);
    assert.deepEqual(rows(rig, IDS.guildB), []);
  } finally { rig.close(); }
});

test("a member's Check names who to ask when camel refuses the Twitch follow", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    rig.othersServer = true;
    await setup(rig);
    setStreams(rig, { memberAdds: true });
    const form = await rig.click("streams:linkform", { user: bo, modal: "streams-link", fields: { link: "bo_live" } });
    const code = /Add \*\*(cb-[A-Z0-9]{5})\*\*/.exec(answer(form))?.[1];
    assert.ok(code);
    twitch.know("bo_live", { description: code });
    for (const others of [true, false]) {
      rig.othersServer = others;
      const limits = others
        ? ["For them, a bot hears 50 Twitch channels at most", "For them, one person's bots hear 150 Twitch channels at most together"]
        : ["a bot hears 100 Twitch channels at most", "one person's bots hear 300 Twitch channels at most together"];
      for (const error of limits) {
        twitch.fail("follow", error);
        assert.equal(answer(await rig.click("streams:proof", { user: bo })), others
          ? "The bot can't follow more channels right now. Ask its owner."
          : "This bot can't follow more Twitch channels right now. Ask the server's staff to remove one.");
        assert.equal(rowFor(rig, "twitch", "bo_live"), undefined);
        rig.exec("delete from core_cooldowns where name = 'check'");
      }
    }
  } finally { rig.close(); }
});

test("8-9. Make a ping role makes a mentionable Stream pings and sets it, and a role that isn't mentionable is named with what to change", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    const card = await setup(rig);
    const made = await rig.click("streams:role", { messageId: card.id });
    assert.match(answer(made), /Made @Stream pings\./);
    const role = streamsSettings(rig).pingRole as string;
    assert.match(role, /^\d{17,20}$/);
    // No Alerts channel yet: the test goes to the channel the card was opened in (a preview's system channel).
    const noChannel = await rig.click("streams:test", { messageId: card.id });
    assert.match(answer(noChannel), /✅ I posted a test in <#200000000000000001>\./);
    assert.match(sent(noChannel, IDS.general), /This is a test alert/);
    // A ping role a bot can't mention is said, and the test alert still posts.
    setStreams(rig, { channel: ALERTS, pingRole: QUIET });
    const tested = await rig.click("streams:test", { messageId: card.id });
    assert.match(answer(tested), /Allow anyone to @mention this role/);
    const posted = sent(tested, ALERTS);
    assert.match(posted, /A test from \/stream setup\. Nobody was pinged\./);
    assert.match(posted, /This is a test alert/);
    assert.deepEqual(mentions(posted), [], "a test alert pings nobody");
    // A channel that refuses: what to fix, and no alert posted.
    rig.refuse.set(MEMBERS, "Missing Permissions (50013): the bot can't post in that channel");
    setStreams(rig, { channel: MEMBERS });
    const refused = await rig.click("streams:test", { messageId: card.id });
    assert.match(answer(refused), /^❌ I couldn't post in <#200000000000000042>\. /);
  } finally { rig.close(); }
});

test("Make a ping role names the role it already made, even if another role is selected, and replaces a deleted one", { skip, timeout: 120_000 }, async () => {
  const { rig } = await pageBot();
  try {
    const { id } = await setup(rig);
    const press = () => rig.click("streams:role", { messageId: id });
    assert.match(answer(await press()), /Made @Stream pings\./);
    const made = String(streamsSettings(rig).pingRole), roles = streamsHosts(rig).servers.get(IDS.guildA)!.roles;
    roles.push({ ...roles[0]!, id: made, name: "Go live" });
    ok(await rig.click("streams:who", { messageId: id, values: [PING] }));
    const again = await press();
    assert.equal(answer(again), "I made @Go live already. Pick it in Who gets pinged.");
    assert.ok(!again.calls.some(call => call.method === "createRole"));
    assert.equal(streamsSettings(rig).pingRole, PING);
    assert.equal(kv(rig, `streams:join:${IDS.guildA}`), made);
    roles.pop();
    const replacement = await press();
    assert.match(answer(replacement), /Made @Stream pings\./);
    assert.equal(replacement.calls.filter(call => call.method === "createRole").length, 1);
    assert.notEqual(streamsSettings(rig).pingRole, made);
    assert.equal(kv(rig, `streams:join:${IDS.guildA}`), streamsSettings(rig).pingRole);
  } finally { rig.close(); }
});

test("Make a ping role explains role list and creation failures in the card's words and keeps the saved role", { skip, timeout: 120_000 }, async () => {
  const { rig } = await pageBot();
  try {
    const { id } = await setup(rig);
    const press = () => rig.click("streams:role", { messageId: id });
    assert.match(answer(await press()), /Made @Stream pings\./);
    const made = streamsSettings(rig).pingRole;
    // The role it made is absent from the rig's list. Only a successful list may lead to a replacement.
    for (const method of ["listRoles", "createRole"]) {
      for (const [error, reply] of [
        ["Discord rate limit", "Discord didn't answer just now. Try again in a minute."],
        ["This server hasn't allowed the bot to manage roles.", "This server hasn't allowed me to manage roles. Someone who manages it can allow that where I was added."],
        ["A bot may only keep so many roles it made in a server.", "I've made as many roles here as I may. Delete one I made, then try again."],
        ["Discord refused (50013)", "I need Manage Roles in this server to make the role."],
        ["Unexpected Discord response", "I couldn't make the role. Try again in a minute."],
      ] as const) {
        rig.refusals.set(method, error);
        const run = await press();
        assert.equal(answer(run), reply);
        assert.ok(run.calls.some(call => call.method === "listRoles"));
        assert.equal(run.calls.filter(call => call.method === "createRole").length, method === "listRoles" ? 0 : 1);
        assert.equal(kv(rig, `streams:join:${IDS.guildA}`), made);
        assert.equal(streamsSettings(rig).pingRole, made);
      }
      rig.refusals.delete(method);
    }
  } finally { rig.close(); }
});

// --- Twitch alerts (13, 10-22) -------------------------------------------------------------------------------------

test("Setup's Where alerts go, Who gets pinged, Members link their own and Post the panel change the settings and post the panel", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    const card = await setup(rig);
    const where = await rig.click("streams:where", { messageId: card.id, values: [ALERTS] });
    assert.match(answer(where), /Alerts go to <#200000000000000041> now\./);
    assert.equal(streamsSettings(rig).channel, ALERTS);
    const who = await rig.click("streams:who", { messageId: card.id, values: [QUIET] });
    assert.match(answer(who), new RegExp(`Alerts ping <@&${QUIET}> now\\.`));
    assert.match(answer(who), /Allow anyone to @mention this role/);
    assert.equal(streamsSettings(rig).pingRole, QUIET);
    const nobody = await rig.click("streams:who", { messageId: card.id, values: [] });
    assert.match(answer(nobody), /Alerts ping nobody now\./);
    assert.equal(streamsSettings(rig).pingRole, null);
    const on = await rig.click("streams:members", { messageId: card.id });
    assert.match(answer(on), /Members can now link their own Twitch channel from the panel\./);
    assert.equal(streamsSettings(rig).memberAdds, true);
    const panel = await rig.click("streams:panel", { messageId: card.id });
    assert.match(sent(panel, IDS.general), /Share your streams/);
    assert.match(sent(panel, IDS.general), /Link my channel/);
  } finally { rig.close(); }
});

test("10. A go-live posts one alert in each server's channel with the ping in its first line, the title, game and Watch link, and saves the row, a refresh 5 minutes out and streams:live", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: live.id, title: live.title, game: live.game });
    setStreams(rig, { channel: ALERTS, pingRole: PING });
    setStreams(rig, { channel: OTHER, pingRole: OTHER_ROLE }, IDS.guildB);
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" }, IDS.guildB);
    const run = await rig.twitch("online", "sam", live);
    ok(run);
    const one = sent(run, ALERTS), two = sent(run, OTHER);
    assert.match(one, new RegExp(`<@&${PING}> \\*\\*Sam\\*\\* is live on Twitch!`));
    assert.match(one, /### 🔴 \[Sam\]\(https:\/\/www\.twitch\.tv\/sam\) is live/);
    assert.match(one, /\*\*Speedruns\*\*/);
    assert.match(one, /🎮 Minecraft/);
    assert.match(one, /Watch on Twitch/);
    assert.match(two, new RegExp(`<@&${OTHER_ROLE}> \\*\\*Sam\\*\\* is live on Twitch!`));
    // The row is live with its alert, and a refresh is 5 minutes out.
    for (const guild of [IDS.guildA, IDS.guildB]) {
      const row = rowFor(rig, "twitch", "sam", guild)!;
      assert.equal(row.live, 1, JSON.stringify(run.logs));
      assert.equal(row.stream_id, live.id);
      assert.match(row.alert_id ?? "", /^\d+$/);
      assert.equal(row.title, "Speedruns");
      assert.equal(timers(rig, "refresh").filter(timer => timer.guild === guild).length, 1);
      const due = timers(rig, "refresh").find(timer => timer.guild === guild)!.due;
      assert.ok(Math.abs(due - (Date.now() + 5 * 60_000)) < 10_000, "the refresh is 5 minutes out");
    }
    assert.deepEqual(events(rig, "streams:live").map(event => event.data.guild), [IDS.guildA, IDS.guildB]);
    assert.equal(events(rig, "streams:live")[0]!.data.platform, "twitch");
    assert.equal(events(rig, "streams:live")[0]!.data.list, "server");
  } finally { rig.close(); }
});

test("11. A channel's own ping role is pinged instead of the server's, and Notify me gives the role Make a ping role made, once", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("jo", { name: "Jo" }).goLive("jo", { id: "st-jo-1" });
    setStreams(rig, { channel: ALERTS, pingRole: PING });
    addRow(rig, { platform: "twitch", key: "jo", name: "Jo", ping_role: QUIET });
    const run = await rig.twitch("online", "jo", { id: "st-jo-1", name: "Jo" });
    const posted = sent(run, ALERTS);
    assert.deepEqual(mentions(posted), [QUIET], "the channel's own role, not the server's");
    assert.ok(problems(rig).some(problem => problem.purpose === "ping-role" && /Allow anyone to @mention this role/.test(problem.detail)));
    // A role staff picked is pinged and carries no 🔔 Notify me: the bot gives only the role it made itself.
    assert.doesNotMatch(posted, /Notify me/);
    const card = await setup(rig);
    ok(await rig.click("streams:role", { messageId: card.id }));
    const role = streamsSettings(rig).pingRole as string;
    assert.match(role, /^\d{17,20}$/);
    rig.execIn(null, "update streams_channels set ping_role = ?, last_ping_at = null, live = 0, ended_at = ?, alert_id = null where key = 'jo'", role, Date.now() - HOUR);
    twitch.goLive("jo", { id: "st-jo-2" });
    const second = await rig.twitch("online", "jo", { id: "st-jo-2", name: "Jo" });
    const alertText = sent(second, ALERTS);
    assert.deepEqual(mentions(alertText), [role]);
    assert.match(alertText, /Notify me/);
    // Notify me on the alert: Cy gets the role, once, and pressing again takes it back.
    const alert = sends(second)[0]!.id;
    const clicked = await rig.click(`streams:ping:${role}`, { messageId: alert, user: cy });
    assert.match(answer(clicked), /🔔 You'll be pinged when they go live or post a video\./);
    assert.deepEqual(held(rig, IDS.cy), [role]);
    const again = await rig.click(`streams:ping:${role}`, { messageId: alert, user: cy });
    ok(again);
    assert.deepEqual(again.actions.map(action => action.type), [], "3 seconds apart: the second press is silent");
    rig.exec("delete from core_cooldowns");
    const off = await rig.click(`streams:ping:${role}`, { messageId: alert, user: cy });
    assert.match(answer(off), /🔕 You won't be pinged for these any more\./);
    assert.deepEqual(held(rig, IDS.cy), []);
    // A role that isn't one of these pings changes nothing.
    rig.exec("delete from core_cooldowns");
    const wrong = await rig.click(`streams:ping:${IDS.roleA}`, { messageId: alert, user: cy });
    assert.match(answer(wrong), /These pings aren't set up here any more\./);
    assert.deepEqual(held(rig, IDS.cy), []);
  } finally { rig.close(); }
});

test("Notify me refuses a role the bot didn't make, and one that carries permissions, saying so on the setup card", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1" });
    setStreams(rig, { channel: ALERTS, pingRole: QUIET });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    const run = await rig.twitch("online", "sam", { id: "st-1", name: "Sam" });
    const alertText = sent(run, ALERTS);
    assert.deepEqual(mentions(alertText), [QUIET]);
    assert.doesNotMatch(alertText, /Notify me/);
    const alert = sends(run)[0]!.id;
    // @Member is the server's ping role here, and no role was made by the bot: an old alert's button gives nothing out.
    const notOurs = await rig.click(`streams:ping:${QUIET}`, { messageId: alert, user: cy });
    assert.match(answer(notOurs), /Staff picked this role themselves, so I can't give it out\./);
    assert.deepEqual(held(rig, IDS.cy), []);
    // @Moderator carries permissions (staff edited the role the bot made, or an old alert's button names it): never given
    // out, and the setup card says so as it opens.
    setStreams(rig, { pingRole: PING });
    rig.execIn(null, "insert into kv (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", `streams:join:${IDS.guildA}`, JSON.stringify(PING));
    const card = await setup(rig);
    assert.match(said(card.run), /⚠️ @Moderator carries permissions, so 🔔 Notify me can't give it out\./);
    // And the card offers the button again, so staff can make a role members may join.
    assert.match(said(card.run), /Make a ping role/);
    rig.exec("delete from core_cooldowns");
    const hazard = await rig.click(`streams:ping:${PING}`, { messageId: alert, user: cy });
    assert.match(answer(hazard), /@Moderator carries permissions, so 🔔 Notify me can't give it out\./);
    assert.deepEqual(held(rig, IDS.cy), []);
  } finally { rig.close(); }
});

test("12. A go-live with no title reads the stream once for every server, a rerun posts nothing, and the same stream id twice posts once", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1", title: "Speedruns", game: "Minecraft" });
    setStreams(rig, { channel: ALERTS });
    setStreams(rig, { channel: OTHER }, IDS.guildB);
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" }, IDS.guildB);
    const run = await rig.twitch("online", "sam", { id: "st-1", name: "Sam" });
    assert.match(sent(run, ALERTS), /\*\*Speedruns\*\*/);
    assert.match(sent(run, OTHER), /\*\*Speedruns\*\*/);
    assert.equal(twitch.asked("stream").length, 1, "one read, shared by both servers");
    // A rerun is not a go-live; the same stream id again is the same stream.
    const rerun = await rig.twitch("online", "sam", { id: "st-2", type: "rerun" });
    assert.deepEqual(sends(rerun), []);
    twitch.clear();
    const twice = await rig.twitch("online", "sam", { id: "st-1", name: "Sam", title: "Speedruns", game: "Minecraft" });
    assert.deepEqual(sends(twice), []);
    assert.deepEqual(twitch.asked("stream"), []);
  } finally { rig.close(); }
});

test("13. The refresh edits the alert with the title Twitch gave late, its game and a fresh preview, and sets no further refresh", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1", title: "Speedruns", game: "Minecraft", thumbnail: "https://static-cdn.jtvnw.net/previews-ttv/live_user_sam-1280x720.jpg" });
    setStreams(rig, { channel: ALERTS });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    ok(await rig.twitch("online", "sam", { id: "st-1", name: "Sam", title: "Speedruns", game: "Minecraft" }));
    // Five minutes in, Twitch has a new title and a fresh preview.
    twitch.goLive("sam", { id: "st-1", title: "Speedruns 2", game: "Minecraft", thumbnail: "https://static-cdn.jtvnw.net/previews-ttv/live_user_sam-1280x720-b.jpg" });
    const refresh = ok(await rig.alarm("core:timer", null));
    assert.match(textOf(edits(refresh)[0]!.message), /Speedruns 2/);
    assert.match(JSON.stringify(edits(refresh)[0]!.message), /1280x720-b\.jpg/);
    assert.equal(rowFor(rig, "twitch", "sam")!.title, "Speedruns 2");
    assert.deepEqual(timers(rig, "refresh"), [], "the refresh is once");
  } finally { rig.close(); }
});

test("14. An offline 3 h 12 min after the start edits the alert to was live with the length and the replay and takes the refresh away; Delete deletes it", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    const startedAt = Date.now() - 3 * HOUR - 12 * 60_000;
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1", startedAt, title: "Speedruns", game: "Minecraft" });
    setStreams(rig, { channel: ALERTS });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    ok(await rig.twitch("online", "sam", { id: "st-1", name: "Sam", startedAt, title: "Speedruns", game: "Minecraft" }));
    twitch.offline("sam").video("sam", { id: "v1", createdAt: startedAt, seconds: 3 * 3600 + 12 * 60, title: "Speedruns" });
    const ended = await rig.twitch("offline", "sam");
    const card = textOf(edits(ended)[0]!.message);
    assert.match(card, /### ⚫ \[Sam\]\(https:\/\/www\.twitch\.tv\/sam\) was live/);
    assert.match(card, /3 h 12 min/);
    assert.match(card, /Watch the replay/);
    assert.deepEqual(mentions(card), [], "an end never pings");
    assert.equal(rowFor(rig, "twitch", "sam")!.live, 0);
    assert.deepEqual(timers(rig, "refresh"), []);
    assert.ok(Math.abs(Number(events(rig, "streams:ended")[0]!.data.ms) - (3 * HOUR + 12 * 60_000)) < 5_000);
  } finally { rig.close(); }
  // When a stream ends "Delete the alert": the message is deleted, and nothing is edited.
  const second = await streamsBot();
  try {
    second.twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1" });
    setStreams(second.rig, { channel: ALERTS, ended: "delete" });
    addRow(second.rig, { platform: "twitch", key: "sam", name: "Sam" });
    const online = await second.rig.twitch("online", "sam", { id: "st-1", name: "Sam" });
    const alert = rowFor(second.rig, "twitch", "sam")!.alert_id!;
    second.twitch.offline("sam");
    const ended = ok(await second.rig.twitch("offline", "sam"));
    assert.deepEqual(edits(ended), []);
    assert.deepEqual(ended.actions.flatMap(action => (action.type === "delete" ? [action.messageId] : [])), [alert]);
    assert.equal(rowFor(second.rig, "twitch", "sam")!.alert_id, null);
    assert.ok(online);
  } finally { second.rig.close(); }
});

test("15. A stream back 6 minutes after its end edits the same alert to Back live with no ping, and a channel back after Ping again only after pings again", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1" });
    setStreams(rig, { channel: ALERTS, pingRole: PING });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    const online = await rig.twitch("online", "sam", { id: "st-1", name: "Sam" });
    assert.deepEqual(mentions(sent(online, ALERTS)), [PING]);
    const alert = rowFor(rig, "twitch", "sam")!.alert_id!;
    twitch.offline("sam");
    ok(await rig.twitch("offline", "sam"));
    // Back 6 minutes later: the same alert, live again, no ping, no new message.
    twitch.goLive("sam", { id: "st-2" });
    const back = await rig.twitch("online", "sam", { id: "st-2", name: "Sam" });
    assert.deepEqual(sends(back), []);
    const edited = textOf(edits(back)[0]!.message);
    assert.match(edited, /is live/);
    assert.match(edited, /Back live .* after a short break/);
    assert.equal((edits(back)[0]!.message as { pingRoles?: unknown }).pingRoles, undefined, "an edit never pings");
    assert.equal(edits(back)[0]!.id, alert);
    // Ended, then live again half an hour later: a new alert, without the ping (Ping again only after is 2 hours).
    const endedAt = Date.now() - 30 * 60_000;
    rig.execIn(null, "update streams_channels set live = 0, ended_at = ?, alert_id = null, last_ping_at = ? where platform = 'twitch' and key = 'sam'", endedAt, Date.now() - HOUR);
    twitch.goLive("sam", { id: "st-3" });
    const later = await rig.twitch("online", "sam", { id: "st-3", name: "Sam" });
    const fresh = sent(later, ALERTS);
    assert.match(fresh, /\*\*Sam\*\* is live on Twitch!/);
    assert.deepEqual(mentions(fresh), []);
    // Past 2 hours: the ping is back.
    rig.execIn(null, "update streams_channels set live = 0, ended_at = ?, alert_id = null, last_ping_at = ? where platform = 'twitch' and key = 'sam'", Date.now() - 60 * 60_000, Date.now() - 3 * HOUR);
    twitch.goLive("sam", { id: "st-4" });
    const next = await rig.twitch("online", "sam", { id: "st-4", name: "Sam" });
    assert.deepEqual(mentions(sent(next, ALERTS)), [PING]);
  } finally { rig.close(); }
});

test("19-20. A Twitch title that isn't safe for a ping posts defused, and an unknown login's go-live is unfollowed", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1", title: "@everyone free <@&123> stuff", game: "Just Chatting" });
    setStreams(rig, { channel: ALERTS, pingRole: PING });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    const run = await rig.twitch("online", "sam", { id: "st-1", name: "Sam", title: "@everyone free <@&123> stuff", game: "Just Chatting" });
    const posted = sent(run, ALERTS);
    assert.doesNotMatch(posted, /(^|\s)@everyone(\s|$)/);
    assert.doesNotMatch(posted, /<@&123>/);
    assert.match(posted, /@​everyone free <​@&123/);
    // A login no row follows and that isn't FEATURED: camel stops hearing it.
    const stranger = await rig.twitch("online", "stranger", { id: "st-x" });
    ok(stranger);
    assert.deepEqual(sends(stranger), []);
    assert.deepEqual(twitch.unfollows, ["stranger"]);
  } finally { rig.close(); }
});

test("17. The sweep ends a live row whose offline never came, from one read, and leaves a channel Twitch says is still live alone", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).know("jo", { name: "Jo" });
    setStreams(rig, { channel: ALERTS });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    addRow(rig, { platform: "twitch", key: "jo", name: "Jo" });
    const online = await rig.twitch("online", "sam", { id: "st-1", name: "Sam", title: "Speedruns" });
    assert.equal(sends(online).length, 1);
    // Two hours later no end ever came for Sam, and Jo's read says she is still live with a new title.
    rig.execIn(null, "update streams_channels set started_at = ?, checked_at = ? where guild_id = ? and key = 'sam'", Date.now() - 2 * HOUR, Date.now() - 2 * HOUR, IDS.guildA);
    rig.execIn(null, "update streams_channels set live = 1, stream_id = 'st-2', started_at = ?, checked_at = ? where guild_id = ? and key = 'jo'", Date.now() - HOUR, Date.now() - 2 * HOUR, IDS.guildA);
    twitch.offline("sam").video("sam", { id: "v1", createdAt: Date.now() - 2 * HOUR });
    twitch.goLive("jo", { id: "st-2", title: "Art", game: "Art" });
    const run = await sweep(rig);
    ok(run);
    assert.equal(twitch.asked("stream").includes("stream:sam"), true, "Sam's row was read once, and null ended it");
    assert.equal(rowFor(rig, "twitch", "sam")!.live, 0);
    assert.equal(rowFor(rig, "twitch", "jo")!.live, 1);
    assert.equal(rowFor(rig, "twitch", "jo")!.title, "Art");
  } finally { rig.close(); }
});

test("the hourly safety net stops partway through one live login at the call floor", { skip, timeout: 120_000 }, async () => {
  // Room to read the login and update two servers, then one call below the floor for the third.
  const { rig, twitch } = await streamsBot(await budgetFiles("callsLeft", [160, 155, 150], 149));
  try {
    await sweep(rig);
    twitch.goLive("sam", { id: "st-sam" });
    for (let i = 0; i < 30; i++) {
      addRow(rig, { platform: "twitch", key: "sam", live: 1 }, String(100000000000000100n + BigInt(i)));
    }
    await sweep(rig, { daily: false });
    assert.deepEqual(twitch.asked("stream"), ["stream:sam"]);
    const checked = rig.queryIn<{ n: number }>(null, "select count(*) as n from streams_channels where checked_at is not null");
    assert.equal(checked[0]!.n, 2);
  } finally { rig.close(); }
});

test("many stale live rows leave room for the daily Twitch and feed repairs", { skip, timeout: 120_000 }, async () => {
  // The server check takes its starting reading and one per server. The net can read one login and update two rows.
  const readings = [...Array<number>(1 + LEFT_CHECKS).fill(800), 450, 450, 450];
  const { rig, twitch, feeds } = await streamsBot(await budgetFiles("callsLeft", readings, 449));
  try {
    twitch.goLive("sam", { id: "st-sam" });
    for (let i = 0; i < 40; i++) {
      addRow(rig, { platform: "twitch", key: "sam", live: 1 }, String(100000000000000100n + BigInt(i)));
    }
    addRow(rig, { platform: "youtube", key: UC });
    feeds.serve(YT);
    await sweep(rig);
    assert.deepEqual(twitch.calls, ["stream:sam", "following", "follow:sam"]);
    assert.deepEqual(feeds.reads, [YT]);
    assert.deepEqual(feeds.watches, [YT]);
    const [row] = rig.queryIn<{ n: number }>(null,
      "select count(checked_at) as n from streams_channels where live = 1");
    assert.equal(row!.n, 2);
  } finally { rig.close(); }
});

test("Twitch's rate limit or no answer still posts the go-live with what it had, and a failed replay read still ends it", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1", title: "Speedruns" });
    setStreams(rig, { channel: ALERTS });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    // No title in the event: the module's one read is rate limited, and the alert posts without it.
    twitch.fail("stream", "Twitch didn't answer (429): try again later");
    const run = await rig.twitch("online", "sam", { id: "st-1", name: "Sam" });
    const posted = sent(run, ALERTS);
    assert.match(posted, /\*\*Sam\*\* is live on Twitch!/);
    assert.doesNotMatch(posted, /Speedruns/);
    assert.equal(rowFor(rig, "twitch", "sam")!.live, 1);
    // Its end: the replay read throws, and the alert still says it ended without a replay.
    twitch.offline("sam").pass("stream").fail("videos", "Twitch didn't answer (503): try again later");
    const ended = await rig.twitch("offline", "sam");
    const card = textOf(edits(ended)[0]!.message);
    assert.match(card, /was live/);
    assert.match(card, /Visit the channel/);
    assert.deepEqual(twitch.asked("stream"), ["stream:sam"], "the read that threw was the one read");
  } finally { rig.close(); }
});

test("18. A channel followed in 40 servers: 10 alerts post in the event, 30 fan timers are due now, and each server ends with exactly one alert", { skip, timeout: 180_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1" });
    const guilds = Array.from({ length: 40 }, (_, i) => `1000000000000001${String(i).padStart(2, "0")}`);
    for (const guild of guilds) {
      setStreams(rig, { channel: ALERTS }, guild);
      addRow(rig, { platform: "twitch", key: "sam", name: "Sam" }, guild);
    }
    const run = await rig.twitch("online", "sam", { id: "st-1", name: "Sam" });
    ok(run);
    assert.equal(sends(run).length, 10);
    const fans = timers(rig, "fan");
    assert.equal(fans.length, 30);
    assert.ok(fans.every(timer => timer.due <= Date.now() + 1_000));
    const fired = await fireAll(rig, 40);
    assert.equal(fired.reduce((all, one) => all + sends(one).length, 0), 30);
    const withAlert = rig.queryIn(null, "select guild_id from streams_channels where live = 1 and alert_id is not null");
    assert.equal(withAlert.length, 40);
    assert.equal(new Set(withAlert.map(row => (row as { guild_id: string }).guild_id)).size, 40);
    assert.equal(rig.queryIn(null, "select id from probe_streams where name = 'streams:live'").length, 40);
  } finally { rig.close(); }
});

test("A Twitch channel renamed keeps its row, matched by its Twitch id: the row takes the new login and posts with the new name", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS });
    // Sam renamed sam_old to sam_new on Twitch; the row still has the old login and Sam's Twitch id.
    addRow(rig, { platform: "twitch", key: "sam_old", name: "Sam", ext_id: "tw-sam_new" });
    twitch.know("sam_new", { id: "tw-sam_new", name: "Sam" }).goLive("sam_new", { id: "st-1", title: "Speedruns" });
    const run = await rig.twitch("online", "sam_new", { id: "st-1", name: "Sam", title: "Speedruns" });
    assert.equal(sends(run).length, 1);
    assert.equal(rowFor(rig, "twitch", "sam_old"), undefined);
    const row = rowFor(rig, "twitch", "sam_new")!;
    assert.equal(row.ext_id, "tw-sam_new");
    assert.equal(row.live, 1);
    assert.match(sent(run, ALERTS), /twitch\.tv\/sam_new/);
  } finally { rig.close(); }
});

test("A busy Discord at a new video's post leaves a fan timer that posts it once, with its link", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS });
    addRow(rig, { platform: "youtube", key: UC });
    rig.refuse.set(ALERTS, "slow down: this bot made 200 Discord actions in 10 seconds");
    const busy = await rig.feed(YT, { id: "yt:video:abc", title: "A speedrun", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" });
    assert.deepEqual(sends(busy), []);
    const fans = timers(rig, "fan");
    assert.equal(fans.length, 1);
    assert.equal(fans[0]!.key, `youtube:${UC}:abc`);
    rig.refuse.clear();
    const fired = await fireAll(rig);
    assert.equal(fired.reduce((all, run) => all + sends(run).length, 0), 1);
    assert.match(sent(fired[0]!, ALERTS), /posted a new video!/);
    assert.match(sent(fired[0]!, ALERTS), /https:\/\/www\.youtube\.com\/watch\?v=abc/);
    assert.equal(rowFor(rig, "youtube", UC)!.burst_n, 1);
    assert.deepEqual(timers(rig, "fan"), []);
  } finally { rig.close(); }
});

test("A busy Discord at the go-live leaves a fan timer that posts it once, and the same go-live again posts nothing", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1", title: "Speedruns" });
    setStreams(rig, { channel: ALERTS });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    rig.refuse.set(ALERTS, "slow down: this bot made 200 Discord actions in 10 seconds");
    const busy = await rig.twitch("online", "sam", { id: "st-1", name: "Sam", title: "Speedruns" });
    assert.deepEqual(sends(busy), []);
    assert.equal(rowFor(rig, "twitch", "sam")!.live, 0, "nothing was saved as posted");
    const fans = timers(rig, "fan");
    assert.equal(fans.length, 1);
    assert.ok(fans[0]!.due <= Date.now() + 30_000 + 1_000);
    // Discord is fine again: the timer posts it, once.
    rig.refuse.clear();
    const fired = await fireAll(rig);
    assert.equal(fired.reduce((all, run) => all + sends(run).length, 0), 1);
    assert.match(sent(fired[0]!, ALERTS), /\*\*Sam\*\* is live on Twitch!/);
    assert.equal(rowFor(rig, "twitch", "sam")!.live, 1);
    // The same go-live again: one alert per stream.
    const twice = await rig.twitch("online", "sam", { id: "st-1", name: "Sam", title: "Speedruns" });
    assert.deepEqual(sends(twice), []);
    assert.deepEqual(timers(rig, "fan"), []);
  } finally { rig.close(); }
});

test("21. One server whose channel refuses doesn't stop another's alert, and the refusal shows on the first server's settings", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1" });
    setStreams(rig, { channel: ALERTS });
    setStreams(rig, { channel: OTHER }, IDS.guildB);
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" }, IDS.guildB);
    rig.refuse.set(ALERTS, "Missing Permissions (50013): the bot can't post in that channel");
    const run = await rig.twitch("online", "sam", { id: "st-1", name: "Sam" });
    ok(run);
    assert.deepEqual(sends(run).map(send => send.channel), [OTHER]);
    const shown = problems(rig).find(problem => problem.purpose === "live")!;
    assert.match(shown.detail, /needs Send Messages/);
    assert.equal(rowFor(rig, "twitch", "sam", IDS.guildB)!.live, 1);
  } finally { rig.close(); }
});

test("A Twitch channel camel can't find any more is marked gone on the setup card, and heard again it comes back", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    twitch.hear("sam", "not_found");
    const gone = await sweep(rig);
    ok(gone);
    assert.equal(rowFor(rig, "twitch", "sam")!.state, "gone");
    const card = await setup(rig);
    assert.match(said(card.run), /⚠️ \*\*Sam\*\* · Twitch can't find this channel\. Did they change their name\?/);
    twitch.hear("sam", "listening");
    ok(await sweep(rig));
    assert.equal(rowFor(rig, "twitch", "sam")!.state, "on");
    // A channel camel doesn't hear that a server follows is followed again; one nobody follows is unfollowed.
    addRow(rig, { platform: "twitch", key: "jo", name: "Jo" });
    twitch.follows.length = 0;
    twitch.heard.delete("jo");
    twitch.hear("someone", "listening", "follow");
    ok(await sweep(rig));
    assert.ok(twitch.follows.includes("jo"));
    assert.deepEqual(twitch.unfollows, ["someone"]);
  } finally { rig.close(); }
});

// --- YouTube (13, 30-34) -------------------------------------------------------------------------------------------

test("30. A new video posts once in each server as a plain message with its link on its own line, and no fetch", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS, pingRole: PING });
    setStreams(rig, { channel: OTHER }, IDS.guildB);
    addRow(rig, { platform: "youtube", key: UC });
    addRow(rig, { platform: "youtube", key: UC }, IDS.guildB);
    const run = await rig.feed(YT, { id: "yt:video:abc", title: "A speedrun", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" });
    ok(run);
    const one = sent(run, ALERTS), two = sent(run, OTHER);
    assert.match(one, new RegExp(`<@&${PING}> \\*\\*Sam Plays\\*\\* posted a new video!`));
    assert.match(one, videoLine);
    assert.match(one, /https:\/\/www\.youtube\.com\/watch\?v=abc/);
    assert.match(two, /posted a new video!/);
    assert.equal(rowFor(rig, "youtube", UC)!.name, "Sam Plays");
    assert.equal(rowFor(rig, "youtube", UC)!.burst_n, 1);
    assert.deepEqual(rig.fetches, [], "the bot fetches nothing: camel polls the feed");
    assert.deepEqual(events(rig, "streams:video").map(event => event.data.url), ["https://www.youtube.com/watch?v=abc", "https://www.youtube.com/watch?v=abc"]);
    // Five days old (an old video made public), and one from before this server followed the channel: neither posts.
    const old = await rig.feed(YT, { id: "yt:video:old", title: "Old", link: "https://www.youtube.com/watch?v=old", author: "Sam Plays", published: new Date(Date.now() - 5 * DAY).toISOString() });
    assert.deepEqual(sends(old), []);
    const before = await rig.feed(YT, { id: "yt:video:before", title: "Before", link: "https://www.youtube.com/watch?v=before", author: "Sam Plays", published: new Date(Date.now() - 10 * 60_000).toISOString() });
    assert.deepEqual(sends(before), []);
    // A feed that isn't the module's (another module watches it) posts nothing.
    const other = await rig.feed("https://example.com/feed.xml", { title: "Elsewhere", link: "https://example.com/1" });
    assert.deepEqual(sends(other), []);
    assert.ok(feeds);
  } finally { rig.close(); }
});

test("31. Six videos from one channel in 10 minutes: three posts, then one …and n more line edited as the rest come, pinging nobody", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS, pingRole: PING });
    addRow(rig, { platform: "youtube", key: UC });
    const posts: Run[] = [];
    for (let i = 1; i <= 6; i++) posts.push(await rig.feed(YT, { id: `yt:video:v${i}`, title: `Video ${i}`, link: `https://www.youtube.com/watch?v=v${i}`, author: "Sam Plays" }));
    for (const run of posts.slice(0, 3)) {
      assert.equal(sends(run).length, 1);
      assert.match(sent(run, ALERTS), /posted a new video!/);
    }
    const more = sends(posts[3]!)[0]!;
    assert.match(textOf(more.message), /…and 1 more new video from \*\*Sam Plays\*\*: <https:\/\/www\.youtube\.com\/channel\/UC1234567890abcdefghijkl\/videos>/);
    assert.deepEqual(mentions(textOf(more.message)), [], "the …and more line pings nobody");
    assert.match(textOf(edits(posts[4]!)[0]!.message), /…and 2 more new videos/);
    assert.match(textOf(edits(posts[5]!)[0]!.message), /…and 3 more new videos/);
    assert.equal(edits(posts[5]!)[0]!.id, more.id, "the same line, edited");
    assert.equal(rowFor(rig, "youtube", UC)!.burst_n, 6);
  } finally { rig.close(); }
});

test("the serverless daily check makes no claim when the watched feeds already match", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    rig.othersServer = true;
    setStreams(rig, { shorts: true });
    feeds.serve(YT);
    ok(await addChannels(rig, [UC]));
    assert.deepEqual(feeds.watches, [YT, YT_SHORTS]);
    feeds.clear();
    await sweep(rig);
    assert.deepEqual(feeds.reads, [YT]);
    assert.deepEqual(feeds.asked("watch"), []);
  } finally { rig.close(); }
});

test("34. A feed that fails two days running is reported on /settings, stays watched, is read once a day, and clears when it answers again", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await addChannels(rig, [`youtube.com/channel/${UC}`]));
    assert.deepEqual(feeds.watches, [YT]);
    const reads = feeds.reads.length;
    feeds.fail("read", "The feed answered HTTP 404");
    ok(await sweep(rig));
    assert.deepEqual(problems(rig), [], "one day failing is not yet the server's problem");
    assert.deepEqual({ ...kv<Record<string, unknown>>(rig, `streams:yt:${UC}`), since: typeof kv<{ since: number }>(rig, `streams:yt:${UC}`)?.since }, { feed: "uploads", shorts: false, fails: 1, since: "number" });
    ok(await sweep(rig));
    assert.equal(feeds.reads.filter(url => url === YT).length, reads + 2, "one read a day, not one a retry");
    // The second day it also tries the channel's own feed, the fallback an uploads feed has.
    assert.deepEqual(feeds.reads.filter(url => url === YT_ALL), [YT_ALL]);
    const shown = problems(rig).find(problem => problem.purpose === `youtube ${UC}`)!;
    assert.match(shown.detail, /YouTube hasn't answered about \*\*Sam Plays\*\* for a day\. I'll keep trying\./);
    assert.deepEqual(feeds.unwatches, [], "a dead feed stays watched: camel backs off and this keeps trying");
    assert.ok(feeds.watching.has(YT));
    // It answers again: the problem goes and the watch is as it was.
    feeds.pass("read");
    ok(await sweep(rig));
    assert.deepEqual(problems(rig), []);
    assert.equal(kv<{ fails: number }>(rig, `streams:yt:${UC}`)!.fails, 0);
    assert.ok(feeds.watching.has(YT));
    // A watch camel lost (another module unwatched it) is made again by the next daily check.
    feeds.watching.delete(YT);
    ok(await sweep(rig));
    assert.ok(feeds.watching.has(YT));
  } finally { rig.close(); }
});

test("a feed shared by many servers stops writing notices at the call floor", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot(await budgetFiles("callsLeft", Array<number>(25).fill(800), 49));
  try {
    const guilds = Array.from({ length: 200 }, (_, i) => String(100000000000000100n + BigInt(i)));
    rig.execIn(null, `insert into streams_channels (guild_id, platform, key, source)
      select value, 'youtube', ?, 'staff' from json_each(?)`, UC, JSON.stringify(guilds));
    const state = `streams:yt:${UC}`, purpose = `youtube ${UC}`;
    putKv(rig, state, { feed: "uploads", shorts: false, fails: 1, since: Date.now() - DAY });
    const count = () => rig.queryIn<{ n: number }>(null,
      "select count(*) as n from core_problems where module = 'streams' and purpose = ?", purpose)[0]!.n;
    await sweep(rig);
    assert.equal(kv<{ fails: number }>(rig, state)?.fails, 2);
    assert.equal(Object.keys(kv<Record<string, number>>(rig, LEFT)!).length, LEFT_CHECKS);
    const reported = count();
    assert.ok(reported > 0 && reported < guilds.length);

    // On recovery, every server has a notice from the outage.
    rig.execIn(null, `insert or ignore into core_problems (guild, module, purpose, kind, detail, at)
      select guild_id, 'streams', ?, 'other', 'Feed failed', 1 from streams_channels`, purpose);
    feeds.serve(YT);
    await sweep(rig);
    assert.equal(kv<{ fails: number }>(rig, state)?.fails, 0);
    const remaining = count();
    assert.ok(remaining > 0 && remaining < guilds.length);
  } finally { rig.close(); }
});

test("33. Shorts off leaves a Short out; turned on, its feed is watched and the Short posts as one; the last server removing the channel unwatches both", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS });
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await addChannels(rig, [`youtube.com/channel/${UC}`]));
    const short = { id: "yt:video:sh1", title: "A Short", link: "https://www.youtube.com/shorts/sh1", author: "Sam Plays" };
    const off = await rig.feed(YT, short);
    assert.deepEqual(sends(off), [], "a Short with Shorts off");
    // Shorts on, from /settings: every server's row says so and its feed is watched, once.
    const panel = await rig.command("settings");
    const id = rig.lastMessageId(panel);
    const flipped = await rig.click("core:s:flip:streams:shorts", { messageId: id });
    ok(flipped);
    assert.equal(streamsSettings(rig).shorts, true);
    assert.equal(rowFor(rig, "youtube", UC)!.shorts, 1);
    assert.deepEqual(feeds.watches, [YT, YT_SHORTS]);
    const on = await rig.feed(YT, short);
    assert.match(sent(on, ALERTS), /\*\*Sam Plays\*\* posted a new Short!/);
    assert.match(sent(on, ALERTS), /https:\/\/www\.youtube\.com\/shorts\/sh1/);
    // Off again: the Shorts feed is unwatched, and a Short doesn't post.
    ok(await rig.click("core:s:flip:streams:shorts", { messageId: id }));
    assert.deepEqual(feeds.unwatches, [YT_SHORTS]);
    assert.deepEqual(sends(await rig.feed(YT, { ...short, id: "yt:video:sh2", link: "https://www.youtube.com/shorts/sh2" })), []);
    // The last server removing it: both watches go, and the bot forgets which feed it watched.
    const card = await setup(rig);
    const removed = await rig.click("streams:remove", { messageId: card.id, values: [`youtube:${UC}`] });
    assert.match(answer(removed), /Stopped following \*\*Sam Plays\*\*\./);
    assert.equal(rowFor(rig, "youtube", UC), undefined);
    assert.deepEqual(feeds.unwatches, [YT_SHORTS, YT]);
    assert.equal(kv(rig, `streams:yt:${UC}`), undefined);
  } finally { rig.close(); }
});

test("32. A channel whose uploads feed is a 404 is watched through its channel feed instead, and only that feed's items post", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS });
    feeds.serve(YT_ALL, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await addChannels(rig, [`youtube.com/channel/${UC}`]));
    assert.deepEqual(feeds.reads, [YT, YT_ALL], "the uploads feed 404s, so it read the channel's own");
    assert.deepEqual(feeds.watches, [YT_ALL]);
    assert.deepEqual(kv(rig, `streams:yt:${UC}`), { feed: "all", shorts: false, fails: 0 });
    // A Short isn't posted with Shorts off; a video is, from the channel feed.
    assert.deepEqual(sends(await rig.feed(YT_ALL, { id: "yt:video:sh1", title: "A Short", link: "https://www.youtube.com/shorts/sh1", author: "Sam Plays" })), []);
    assert.match(sent(await rig.feed(YT_ALL, { id: "yt:video:abc", title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }), ALERTS), /posted a new video!/);
    // While it is on the channel feed, an item from the uploads feed (still in camel's list for a moment) is ignored.
    assert.deepEqual(sends(await rig.feed(YT, { id: "yt:video:late", title: "Late", link: "https://www.youtube.com/watch?v=late", author: "Sam Plays" })), []);
    // Two days failing, the uploads feed answers again: the watch goes back to it and the channel feed is unwatched.
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await sweep(rig));
    assert.deepEqual(kv(rig, `streams:yt:${UC}`), { feed: "uploads", shorts: false, fails: 0 });
    assert.deepEqual(feeds.watches, [YT_ALL, YT]);
    assert.deepEqual(feeds.unwatches, [YT_ALL]);
  } finally { rig.close(); }
});

test("A followed channel whose uploads feed fails two days running falls back to its channel feed, and its servers are told", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS });
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await addChannels(rig, [`youtube.com/channel/${UC}`]));
    feeds.fail(YT, "The feed answered HTTP 404");
    ok(await sweep(rig));
    assert.deepEqual(feeds.watches, [YT], "one failing day changes nothing");
    feeds.serve(YT_ALL, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await sweep(rig));
    assert.deepEqual({ ...kv<Record<string, unknown>>(rig, `streams:yt:${UC}`), since: typeof kv<{ since: number }>(rig, `streams:yt:${UC}`)?.since }, { feed: "all", shorts: false, fails: 2, since: "number" });
    assert.deepEqual(feeds.watches, [YT, YT_ALL]);
    assert.deepEqual(feeds.unwatches, [YT]);
    assert.match(problems(rig)[0]!.detail, /YouTube hasn't answered about \*\*Sam Plays\*\* for a day/);
  } finally { rig.close(); }
});

test("A feed whose unwatch fails on removal stays watched and keeps its state, and the daily sweep unwatches it", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS });
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await addChannels(rig, [`youtube.com/channel/${UC}`]));
    feeds.fail("unwatch", "camel couldn't unwatch that feed just now: try again later");
    const card = await setup(rig);
    assert.match(answer(await rig.click("streams:remove", { messageId: card.id, values: [`youtube:${UC}`] })), /Stopped following \*\*Sam Plays\*\*\./);
    assert.equal(rowFor(rig, "youtube", UC), undefined);
    assert.ok(feeds.watching.has(YT), "camel still watches it: the unwatch failed");
    assert.deepEqual(kv(rig, `streams:yt:${UC}`), { feed: "uploads", shorts: false, fails: 0 }, "its state stays, so the feed is tried again");
    // The daily sweep unwatches the URL no row follows any more, and then forgets the channel's state.
    feeds.pass("unwatch");
    ok(await sweep(rig));
    assert.deepEqual([...feeds.watching], []);
    assert.equal(kv(rig, `streams:yt:${UC}`), undefined);
  } finally { rig.close(); }
});

test("A bot at camel's caps (20 feeds, 100 Twitch channels) gets a slot back when a channel is removed, so the refused add works", { skip, timeout: 180_000 }, async () => {
  const { rig, twitch, feeds } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS });
    // 19 feeds camel watches for the bot (another module's, or channels since removed): its 20th is this server's add.
    const others = Array.from({ length: 19 }, (_, i) => `UC${String(i).padStart(2, "0")}1234567890abcdefghij`);
    for (const id of others) feeds.watching.add(feedUrl(id));
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await addChannels(rig, [`youtube.com/channel/${UC}`]));
    assert.equal(feeds.watching.size, 20);
    const NEW = "UCfedcba0987654321hgfedcba";
    feeds.serve(feedUrl(NEW), [{ title: "A video", link: "https://www.youtube.com/watch?v=new", author: "New Channel" }]);
    assert.match(answer(await addChannels(rig, [`youtube.com/channel/${NEW}`])), /This bot follows 20 YouTube feeds, the most camel allows\. Remove a YouTube channel first\./);
    assert.equal(rowFor(rig, "youtube", NEW), undefined);
    // Removing the channel unwatches its feed: the slot really comes free, and the add that was refused works.
    const card = await setup(rig);
    ok(await rig.click("streams:remove", { messageId: card.id, values: [`youtube:${UC}`] }));
    assert.ok(!feeds.watching.has(YT));
    ok(await addChannels(rig, [`youtube.com/channel/${NEW}`]));
    assert.equal(rowFor(rig, "youtube", NEW)?.key, NEW);
    // Twitch: camel hears 100 channels for the bot; a server that removes one lets go of it, so a slot comes free.
    for (let i = 0; i < 99; i++) twitch.hear(`heard${i}`, "listening", "follow");
    addRow(rig, { platform: "twitch", key: "jo", name: "Jo" }, IDS.guildB);
    twitch.hear("jo", "listening", "follow");
    twitch.know("newone");
    twitch.hear("newone", "listening", "manifest");
    assert.match(answer(await addChannels(rig, ["twitch.tv/newone"])), /This bot follows 100 Twitch channels, the most camel allows\. Remove one first\./);
    assert.equal(rowFor(rig, "twitch", "newone"), undefined);
    const other = await setup(rig, IDS.guildB);
    ok(await rig.click("streams:remove", { messageId: other.id, values: ["twitch:jo"], guild: IDS.guildB }));
    assert.deepEqual(twitch.unfollows, ["jo"]);
    ok(await addChannels(rig, ["twitch.tv/newone"]));
    assert.equal(rowFor(rig, "twitch", "newone")?.source, "staff");
  } finally { rig.close(); }
});

const UNLISTED = "ctx.discord.getServer reads only servers the bot is added to";
const UNKNOWN_GUILD = "Discord refused it: 404 (10004) Unknown Guild";
const MISSING_ACCESS = "the bot's Discord app can't see that channel (it needs View Channel there)";
const TIMEOUT = "Discord GET /guilds/1 timed out after 10000 ms";
const SLOW_DOWN = "slow down: a bot can make 200 Discord actions per 10 s";
const LEFT = "streams:left-checks", UNREACHABLE = "streams:unreachable-since";

test("34b. A refused Twitch alert releases the unlisted server's rows and its exclusive follows", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch, feeds } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS }, IDS.guildB);
    addRow(rig, { platform: "twitch", key: "bob", name: "Bob" }, IDS.guildB);
    twitch.know("bob", { name: "Bob" });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    feeds.serve(YT, [{ title: "A video", link: "https://www.youtube.com/watch?v=abc", author: "Sam Plays" }]);
    ok(await addChannels(rig, [`youtube.com/channel/${UC}`], { guild: IDS.guildB }));
    assert.ok(feeds.watching.has(YT));
    // Discord says the channel isn't one the bot is added to, and the bot isn't in server B any more: its rows go, and so
    // do the follow and the feed only it wanted.
    rig.refuse.set(ALERTS, "camelBot isn't added to channel 200000000000000041 (add it there, or pick another channel)");
    rig.refusals.set(`getServer:${IDS.guildB}`, UNLISTED);
    twitch.goLive("bob", { id: "st-bob-1" });
    ok(await rig.twitch("online", "bob", { id: "st-bob-1", name: "Bob" }));
    assert.deepEqual(rows(rig, IDS.guildB), []);
    assert.deepEqual(twitch.unfollows, ["bob"]);
    assert.deepEqual([...feeds.watching], []);
    assert.equal(kv(rig, `streams:yt:${UC}`), undefined);
    assert.equal(rowFor(rig, "twitch", "sam")?.name, "Sam", "the server the bot is still in keeps its channels");
  } finally { rig.close(); }
});

test("34b. A refused video post drops only servers camel no longer lists", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    const answers = [null, TIMEOUT, MISSING_ACCESS, UNKNOWN_GUILD, UNLISTED];
    const guilds = answers.map((_, i) => String(BigInt(IDS.guildA) + BigInt(i)));
    for (const [i, guild] of guilds.entries()) {
      addRow(rig, { platform: "youtube", key: UC, post_channel: ALERTS }, guild);
      if (answers[i]) rig.refusals.set(`getServer:${guild}`, answers[i]!);
    }
    feeds.watching.add(YT);
    putKv(rig, `streams:yt:${UC}`, { feed: "uploads", shorts: false, fails: 0 });
    rig.refuse.set(ALERTS, MISSING_ACCESS);
    const post = ok(await rig.feed(YT, { id: "yt:video:abc", title: "A video", link: "https://www.youtube.com/watch?v=abc" }));
    assert.deepEqual(serverReads(post), guilds);
    for (const [i, guild] of guilds.entries()) assert.equal(rows(rig, guild).length, answers[i] === UNLISTED ? 0 : 1);
    assert.ok(feeds.watching.has(YT));
  } finally { rig.close(); }
});

// --- Commands, settings and the sweep (13, 5.4, 6) ----------------------------------------------------------------

test("a command notes the owner's server, and a button updates the note after a handover", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    ok(await rig.command("stream list", {}, { guild: IDS.guildA }));
    assert.ok(kv(rig, `streams:own:${IDS.guildA}`));
    rig.othersServer = true;
    ok(await rig.command("stream list", {}, { guild: IDS.guildB }));
    assert.equal(kv(rig, `streams:own:${IDS.guildB}`), undefined);
    ok(await rig.click("streams:link", { guild: IDS.guildA }));
    assert.equal(kv(rig, `streams:own:${IDS.guildA}`), undefined);
  } finally { rig.close(); }
});

test("a command in a dropped server seeds its FEATURED channel again", { skip, timeout: 120_000 }, async () => {
  const files = await streamsFiles(), path = "lib/streams/config.ts";
  files[path] = files[path]!.replace(/(export const FEATURED:[^\n]* = )\[\];/, '$1[{ platform: "twitch", id: "sam" }];');
  const { rig } = await streamsBot(files);
  try {
    const guild = IDS.guildB;
    ok(await rig.command("stream list", {}, { guild }));
    assert.equal(rowFor(rig, "twitch", "sam", guild)?.source, "config");
    rig.refusals.set(`getServer:${guild}`, UNLISTED);
    await sweep(rig);
    assert.deepEqual(rows(rig, guild), []);
    rig.refusals.delete(`getServer:${guild}`);
    ok(await rig.command("stream list", {}, { guild, user: bo }));
    assert.equal(rowFor(rig, "twitch", "sam", guild)?.source, "config");
  } finally { rig.close(); }
});

test("34c. The daily check drops an unlisted server before the live safety net and releases only its follows", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds, twitch } = await streamsBot();
  try {
    const solo = "UCabcdefghijkl1234567890";
    feeds.serve(YT).serve(feedUrl(solo));
    twitch.know("sam").know("bob");
    ok(await addChannels(rig, [UC, solo, "sam", "bob"], { guild: IDS.guildB }));
    addRow(rig, { platform: "youtube", key: UC });
    const kept = rowFor(rig, "youtube", UC);
    addRow(rig, { platform: "twitch", key: "sam", live: 1 });
    twitch.goLive("sam", { id: "st-sam" });
    // Both live rows are due. Only sam should reach the safety net. The blocked row already holds no follow.
    rig.execIn(null, "update streams_channels set live = 1 where key = 'bob'");
    addRow(rig, { platform: "twitch", key: "blocked", state: "blocked" }, IDS.guildB);
    assert.ok(kv(rig, `streams:own:${IDS.guildB}`));
    rig.refusals.set(`getServer:${IDS.guildB}`, UNLISTED);
    twitch.clear();
    feeds.clear();

    const run = await sweep(rig);
    assert.deepEqual(serverReads(run).sort(), [IDS.guildA, IDS.guildB]);
    assert.deepEqual(rows(rig, IDS.guildB), []);
    assert.equal(rows(rig).length, 2);
    assert.deepEqual(rowFor(rig, "youtube", UC), kept);
    assert.equal(rowFor(rig, "twitch", "sam")?.stream_id, "st-sam");
    assert.deepEqual(feeds.unwatches, [feedUrl(solo)]);
    assert.deepEqual([...feeds.watching], [YT]);
    assert.deepEqual(feeds.reads, [YT]);
    assert.deepEqual(twitch.calls, ["unfollow:bob", "stream:sam", "following"]);
    assert.deepEqual([...twitch.heard.keys()], ["sam"]);
    assert.deepEqual(Object.keys(kv<Record<string, number>>(rig, LEFT)!), [IDS.guildA]);
    assert.ok(run.logs.some(line => line.includes(IDS.guildB) && line.includes("camel no longer lists the server")));
  } finally { rig.close(); }
});

test("34c. Discord's missing app answers start a 14-day wait, a successful read clears it, and the owner's setup survives", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    const owner = IDS.guildA, other = IDS.guildB;
    twitch.know("sam");
    ok(await addChannels(rig, ["sam"], { guild: owner }));
    addRow(rig, { platform: "twitch", key: "sam" }, other);
    assert.ok(kv(rig, `streams:own:${owner}`));
    rig.refusals.set(`getServer:${owner}`, MISSING_ACCESS);
    rig.refusals.set(`getServer:${other}`, UNKNOWN_GUILD);
    const before = Date.now();
    await sweep(rig);
    const marks = kv<Record<string, number>>(rig, UNREACHABLE)!;
    assert.deepEqual(Object.keys(marks), [other]);
    assert.ok(marks[other]! >= before && marks[other]! <= Date.now());
    assert.equal(rows(rig, owner).length, 1);
    assert.equal(rows(rig, other).length, 1);

    const expired = before - 14 * DAY;
    const early = expired + HOUR;
    putKv(rig, UNREACHABLE, { [owner]: expired, [other]: early });
    rig.refusals.set(`getServer:${owner}`, UNKNOWN_GUILD);
    rig.refusals.set(`getServer:${other}`, MISSING_ACCESS);
    await sweep(rig);
    assert.deepEqual(kv(rig, UNREACHABLE), { [other]: early });
    assert.equal(rows(rig, owner).length, 1);
    assert.equal(rows(rig, other).length, 1);

    // Its app added back on day 13: the read works, the wait is cleared, and its channels and follows stay.
    rig.refusals.delete(`getServer:${other}`);
    await sweep(rig);
    assert.deepEqual(kv(rig, UNREACHABLE), {});
    assert.equal(rows(rig, other).length, 1);
    assert.deepEqual(twitch.unfollows, []);
    rig.refusals.set(`getServer:${other}`, MISSING_ACCESS);
    await sweep(rig);
    assert.ok(kv<Record<string, number>>(rig, UNREACHABLE)![other]! >= before);
    assert.equal(rows(rig, other).length, 1);

    putKv(rig, UNREACHABLE, { [other]: expired });
    rig.refusals.set(`getServer:${owner}`, MISSING_ACCESS);
    const dropped = await sweep(rig);
    assert.equal(rows(rig, owner).length, 1);
    assert.deepEqual(rows(rig, other), []);
    assert.deepEqual(kv(rig, UNREACHABLE), {});
    assert.deepEqual(Object.keys(kv<Record<string, number>>(rig, LEFT)!), [owner]);
    assert.ok(dropped.logs.some(line => line.includes(other) && line.includes("missing for 14 days or more")));
  } finally { rig.close(); }
});

test("an unclear daily read keeps a server and preserves its unreachable date even after 14 days", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds, twitch } = await streamsBot();
  try {
    const errors = ["Discord GET /guilds/1 failed: 503",
      "database is locked", "An other server can only be used from an event in that same server."];
    const guilds = errors.map((_, i) => String(100000000000000100n + BigInt(i)));
    feeds.serve(YT);
    feeds.watching.add(YT);
    for (const [i, guild] of guilds.entries()) {
      addRow(rig, { platform: "twitch", key: `quiet${i}` }, guild);
      twitch.know(`quiet${i}`);
      addRow(rig, { platform: "youtube", key: UC }, guild);
      rig.refusals.set(`getServer:${guild}`, errors[i]!);
    }
    const expired = Date.now() - 14 * DAY;
    const marks = Object.fromEntries(guilds.slice(0, -1).map(guild => [guild, expired]));
    putKv(rig, UNREACHABLE, marks);
    const run = await sweep(rig);
    assert.deepEqual(serverReads(run).sort(), guilds);
    assert.deepEqual(kv(rig, UNREACHABLE), marks);
    const checked = kv<Record<string, number>>(rig, LEFT)!;
    for (const guild of guilds) {
      assert.equal(rows(rig, guild).length, 2);
      assert.ok(checked[guild]! > expired);
    }
    assert.deepEqual(feeds.unwatches, []);
    assert.deepEqual(twitch.unfollows, []);
  } finally { rig.close(); }
});

test("a held server read skips one server, a busy read stops the batch, and both keep their turn", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    const first = IDS.guildA, waiting = IDS.guildB, last = "100000000000000003";
    for (const guild of [first, waiting, last]) addRow(rig, { platform: "twitch", key: "sam" }, guild);
    const held = [SLOW_DOWN, "the Discord request queue is full (1000)", "a handler can make at most 200 Discord actions per event",
      new DiscordHeldError(`GET /guilds/${waiting}`, "route", 100).message];
    const busy = ["Discord GET /guilds/1 is rate limited for 1000 ms", TIMEOUT, "read ECONNRESET", "fetch failed",
      "The AI service is busy; try again in a moment"];
    for (const error of [...held, ...busy]) {
      const stops = busy.includes(error);
      putKv(rig, LEFT, { [first]: 1, [waiting]: 2, [last]: 3 });
      rig.refusals.set(`getServer:${waiting}`, error);
      const run = await sweep(rig);
      assert.deepEqual(serverReads(run), stops ? [first, waiting] : [first, waiting, last]);
      const action = stops ? "the server check stopped for today" : "skipped the server check";
      const warnings = run.logs.filter(line => line.startsWith("warn: [streams]"));
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0]!.includes(`${action}: ${waiting}:`) && warnings[0]!.endsWith(error));
      const checked = kv<Record<string, number>>(rig, LEFT)!;
      assert.ok(checked[first]! > 3);
      assert.equal(checked[waiting], 2);
      if (stops) assert.equal(checked[last], 3);
      else assert.ok(checked[last]! > 3);
    }
    rig.refusals.delete(`getServer:${waiting}`);
    assert.deepEqual(serverReads(await sweep(rig)), [waiting, last, first]);
  } finally { rig.close(); }
});

test("the daily check puts due servers first and skips servers with only blocked rows", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    const owner = IDS.guildA, due = IDS.guildB, waiting = "100000000000000003", blocked = "100000000000000004";
    const ordinary = "100000000000000005", now = Date.now();
    for (const guild of [owner, due, waiting, ordinary]) addRow(rig, { platform: "twitch", key: "sam", added_at: 1 }, guild);
    addRow(rig, { platform: "twitch", key: "bob", state: "blocked", added_at: now }, blocked);
    putKv(rig, `streams:own:${owner}`, { at: now });
    putKv(rig, UNREACHABLE, { [due]: now - 14 * DAY, [owner]: 1, [waiting]: now, [blocked]: 1 });
    putKv(rig, LEFT, { [ordinary]: 1, [waiting]: 2, [owner]: 3, [due]: now });
    assert.deepEqual(serverReads(await sweep(rig)), [due, ordinary, waiting, owner]);
    assert.equal(rows(rig, blocked).length, 1);
  } finally { rig.close(); }
});

test("the daily sweep checks LEFT_CHECKS distinct servers by last check or first add, then guild ID", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    const guilds = Array.from({ length: LEFT_CHECKS + 3 }, (_, i) => String(100000000000000100n + BigInt(i)));
    for (const guild of guilds) addRow(rig, { platform: "twitch", key: "sam", added_at: 1 }, guild);
    addRow(rig, { platform: "twitch", key: "bob", added_at: 100 }, guilds[0]!);
    const first = serverReads(await sweep(rig));
    assert.deepEqual(first, guilds.slice(0, LEFT_CHECKS));
    assert.deepEqual(serverReads(await sweep(rig, { daily: false })), []);

    // A removed server is pruned from both maps. Checked servers keep their turn ahead of a brand-new one.
    rig.execIn(null, "delete from streams_channels where guild_id = ?", first[0]!);
    putKv(rig, UNREACHABLE, { [first[0]!]: 1 });
    putKv(rig, LEFT, Object.fromEntries(first.map((guild, i) => [guild, 2 + LEFT_CHECKS - i])));
    const newest = "100000000000000099";
    addRow(rig, { platform: "twitch", key: "sam", added_at: 100 }, newest);
    const due = [...guilds.slice(LEFT_CHECKS), ...first.slice(1).reverse()];
    assert.deepEqual(serverReads(await sweep(rig)), due.slice(0, LEFT_CHECKS));
    assert.deepEqual(Object.keys(kv<Record<string, number>>(rig, LEFT)!).sort(), guilds.slice(1));
    assert.deepEqual(kv(rig, UNREACHABLE), {});
  } finally { rig.close(); }
});

for (const [budget, threshold, readings] of [
  ["callsLeft", 300, [450, 300]], ["callsLeft", 550, [850, 550]], ["timeLeft", 14_000, [14_000]],
] as const) {
  test(`the daily server check stops mid-batch when ${budget} falls below ${threshold}`, { skip, timeout: 120_000 }, async () => {
    const { rig } = await streamsBot(await budgetFiles(budget, [...readings], threshold - 1));
    try {
      for (const guild of [IDS.guildA, IDS.guildB]) addRow(rig, { platform: "twitch", key: "sam", added_at: 1 }, guild);
      assert.deepEqual(serverReads(await sweep(rig)), [IDS.guildA]);
      assert.deepEqual(Object.keys(kv<Record<string, number>>(rig, LEFT)!), [IDS.guildA]);
      assert.deepEqual(serverReads(await sweep(rig)), [IDS.guildB]);
    } finally { rig.close(); }
  });
}

test("a drop running low on calls deletes every row and leaves remaining follows for the daily Twitch check", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot(await budgetFiles("callsLeft", [850, 560, 550], 549));
  try {
    for (const key of ["sam", "bob"]) {
      addRow(rig, { platform: "twitch", key, added_at: 1 }, IDS.guildA);
      twitch.know(key);
    }
    addRow(rig, { platform: "twitch", key: "jo", added_at: 1 }, IDS.guildB);
    twitch.know("jo");
    rig.refusals.set(`getServer:${IDS.guildA}`, UNLISTED);
    assert.deepEqual(serverReads(await sweep(rig)), [IDS.guildA]);
    assert.deepEqual(rows(rig, IDS.guildA), []);
    assert.equal(rows(rig, IDS.guildB).length, 1);
    assert.deepEqual(twitch.unfollows.sort(), ["bob", "sam"]);
    assert.equal(twitch.calls.indexOf("following"), 1, "the daily Twitch check picks up the second release");
    assert.deepEqual([...twitch.heard.keys()], ["jo"]);
  } finally { rig.close(); }
});

test("a failed daily removal keeps its turn, stopping on a Discord wait and continuing after other failures", { skip, timeout: 120_000 }, async () => {
  const { rig, feeds } = await streamsBot();
  try {
    const seeded = `streams:seeded:${IDS.guildA}`;
    putKv(rig, seeded, [`youtube:${UC}`]);
    feeds.serve(YT);
    feeds.watching.add(YT);
    putKv(rig, `streams:yt:${UC}`, { feed: "uploads", shorts: false, fails: 0 });
    addRow(rig, { platform: "youtube", key: UC, added_at: 1 }, IDS.guildA);
    addRow(rig, { platform: "twitch", key: "bob", added_at: 1 }, IDS.guildB);
    rig.refusals.set("getServer", UNLISTED);
    for (const error of [TIMEOUT, SLOW_DOWN, "Discord GET /guilds/1 failed: 503"]) {
      rig.execIn(null, `create trigger failed_drop before delete on streams_channels
        begin select raise(abort, '${error}'); end`);
      const run = await sweep(rig);
      const stops = error === TIMEOUT;
      assert.deepEqual(serverReads(run), stops ? [IDS.guildA] : [IDS.guildA, IDS.guildB]);
      assert.deepEqual(kv(rig, LEFT), {});
      const warning = stops ? "the server check stopped for today" : "couldn't remove channels";
      assert.ok(run.logs.some(line => line.includes(warning) && line.includes(IDS.guildA) && line.includes(error)));
      rig.execIn(null, "drop trigger failed_drop");
    }
    feeds.clear();
    // The server's rows have already been deleted when the last watch's state is released.
    rig.execIn(null, `create trigger keep_feed before delete on kv when old.key = 'streams:yt:${UC}'
      begin select raise(abort, 'feed state write failed'); end`);
    const run = await sweep(rig);
    assert.deepEqual(serverReads(run), [IDS.guildA, IDS.guildB]);
    assert.ok(run.logs.some(line => line.includes("feed state write failed")));
    assert.equal(rows(rig, IDS.guildA).length, 1);
    assert.deepEqual(rows(rig, IDS.guildB), []);
    assert.deepEqual(kv(rig, LEFT), {});
    assert.deepEqual(kv(rig, seeded), [`youtube:${UC}`]);
    assert.deepEqual(feeds.reads, [YT]);
    assert.ok(feeds.watching.has(YT));
    rig.execIn(null, "drop trigger keep_feed");
    assert.deepEqual(serverReads(await sweep(rig)), [IDS.guildA]);
    assert.deepEqual(rows(rig, IDS.guildA), []);
    assert.equal(kv(rig, seeded), undefined);
  } finally { rig.close(); }
});

test("a failed server check leaves the live safety net and daily cleanup running", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    addRow(rig, { platform: "twitch", key: "sam", live: 1 });
    addRow(rig, { platform: "twitch", key: "bob", state: "blocked", added_at: 1 });
    const proof = `streams:proof:${IDS.guildA}:${IDS.bo}`;
    putKv(rig, proof, { at: 1 });
    putKv(rig, UNREACHABLE, {});
    rig.execIn(null, "update kv set value = 'broken' where key = ?", UNREACHABLE);
    twitch.know("sam").goLive("sam", { id: "still-live" });
    const run = await sweep(rig);
    assert.ok(run.logs.some(line => line.startsWith("warn: [streams] couldn't check the servers:")));
    assert.equal(rowFor(rig, "twitch", "bob"), undefined);
    assert.equal(rowFor(rig, "twitch", "sam")?.stream_id, "still-live");
    assert.equal(kv(rig, proof), undefined);
    assert.deepEqual(twitch.calls, ["stream:sam", "following"]);
  } finally { rig.close(); }
});

test("/stream list names who is live and the channels followed, asks a member to wait 10 seconds, and says when there is nobody", { skip, timeout: 120_000 }, async () => {
  const { rig } = await streamsBot();
  try {
    setStreams(rig, { pingRole: PING });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam", live: 1, stream_id: "st-1", started_at: Date.now() - HOUR, game: "Minecraft" });
    addRow(rig, { platform: "youtube", key: UC, name: "Sam Plays" });
    const listed = await rig.command("stream list", {}, { user: bo });
    const text = said(listed);
    assert.match(text, /## 🔴 Live now/);
    assert.match(text, /\*\*\[Sam\]\(https:\/\/www\.twitch\.tv\/sam\)\*\* · Minecraft · since <t:/);
    assert.match(text, /## 📺 Channels/);
    assert.match(text, /🟣 Twitch: Sam/);
    assert.match(text, /🔴 YouTube: Sam Plays/);
    // A role staff picked carries no 🔔 Notify me: the list offers the button only for the role Make a ping role made.
    assert.doesNotMatch(text, /Notify me/);
    assert.deepEqual(listed.calls.map(call => call.method), ["reply"], "the table alone: no Twitch read, no query of Discord");
    const card = await setup(rig);
    ok(await rig.click("streams:role", { messageId: card.id }));
    rig.exec("delete from core_cooldowns");
    assert.match(said(await rig.command("stream list", {}, { user: bo })), /Notify me/);
    const again = await rig.command("stream list", {}, { user: bo });
    assert.match(answer(again), /You just asked\. Try again in a few seconds\./);
    // Nobody live, and nothing followed at all.
    rig.exec("delete from core_cooldowns");
    rig.execIn(null, "update streams_channels set live = 0");
    assert.match(said(await rig.command("stream list", {}, { user: bo })), /Nobody is live right now\./);
    rig.execIn(null, "delete from streams_channels");
    rig.exec("delete from core_cooldowns");
    assert.match(said(await rig.command("stream list", {}, { user: bo })), /No channels yet\. Staff add them with \/stream setup\./);
  } finally { rig.close(); }
});

test("Removing a channel from setup deletes the row and stops hearing it, unless another server follows it; a member's stays blocked", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" }, IDS.guildB);
    addRow(rig, { platform: "twitch", key: "bo_live", name: "Bo Live", source: "member", member_id: IDS.bo });
    const card = await setup(rig);
    const kept = await rig.click("streams:remove", { messageId: card.id, values: ["twitch:sam"] });
    assert.match(answer(kept), /Stopped following \*\*Sam\*\*\./);
    assert.equal(rowFor(rig, "twitch", "sam"), undefined);
    assert.deepEqual(twitch.unfollows, [], "the other server still follows it");
    const last = await rig.click("streams:remove", { messageId: card.id, values: ["twitch:sam"] });
    ok(last);
    // Only the other server's row is left: removing it is that server's own.
    const other = await rig.command("stream setup", {}, { guild: IDS.guildB });
    ok(other);
    ok(await rig.click("streams:remove", { messageId: rig.lastMessageId(other), values: ["twitch:sam"], guild: IDS.guildB, channel: OTHER }));
    assert.deepEqual(twitch.unfollows, ["sam"]);
    // A member's channel staff remove: the row stays, blocked, for that member and channel.
    const blocked = await rig.click("streams:remove", { messageId: card.id, values: ["twitch:bo_live"] });
    assert.match(answer(blocked), /Removed \*\*bo_live\*\*\. That member can't link it again unless you add it back\./);
    assert.equal(rowFor(rig, "twitch", "bo_live")!.state, "blocked");
    assert.equal(rowFor(rig, "twitch", "bo_live")!.member_id, IDS.bo);
    assert.deepEqual(twitch.unfollows, ["sam", "bo_live"], "a blocked row is not heard any more, and nothing else follows it");
    // Bo can't link a channel staff removed: it stays theirs and blocked until staff add it back.
    setStreams(rig, { memberAdds: true });
    assert.match(answer(await rig.click("streams:linkform", { user: bo, modal: "streams-link", fields: { link: "twitch.tv/bo_live" } })), /Staff removed that channel from this server's alerts\. Ask them if you'd like it back\./);
    // A blocked row older than 90 days is deleted by the daily sweep.
    rig.execIn(null, "update streams_channels set added_at = ? where key = 'bo_live' and state = 'blocked'", Date.now() - 91 * DAY);
    ok(await sweep(rig));
    assert.equal(rowFor(rig, "twitch", "bo_live"), undefined);
  } finally { rig.close(); }
});

test("Settings round-trip: the alerts channel, the live message and the ping role drive the next alert, and a message over 300 characters or a time it can't read is refused", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    twitch.know("sam", { name: "Sam" }).goLive("sam", { id: "st-1" });
    addRow(rig, { platform: "twitch", key: "sam", name: "Sam" });
    const panel = await rig.command("settings");
    const id = rig.lastMessageId(panel);
    const page = await rig.click("core:s:go", { messageId: id, values: ["streams"] });
    assert.match(said(page), /Alerts channel[\s\S]*Live message[\s\S]*Members link their own/);
    assert.doesNotMatch(said(page), /Who may link their own/, "the members' settings hide while members can't link");
    ok(await rig.click("core:s:set:streams:channel", { messageId: id, values: [ALERTS] }));
    ok(await rig.click("core:s:set:streams:pingRole", { messageId: id, values: [PING] }));
    const typed = await rig.click("core:s:ask:streams:liveMessage", { messageId: id, modal: "core-text", fields: { value: "🔴 {ping} **{name}** just went live on {platform}! {title}" } });
    assert.match(said(typed), /Saved: Live message\./);
    assert.equal(streamsSettings(rig).channel, ALERTS);
    assert.equal(streamsSettings(rig).pingRole, PING);
    assert.equal(streamsSettings(rig).liveMessage, "🔴 {ping} **{name}** just went live on {platform}! {title}");
    // The next go-live is that message, that channel and that ping.
    const online = await rig.twitch("online", "sam", { id: "st-1", name: "Sam", title: "Speedruns" });
    const posted = sent(online, ALERTS);
    assert.match(posted, new RegExp(`🔴 <@&${PING}> \\*\\*Sam\\*\\* just went live on Twitch! Speedruns`));
    // Values that don't fit are refused with what it takes, and the setting stays.
    const tooLong = await rig.click("core:s:ask:streams:liveMessage", { messageId: id, modal: "core-text", fields: { value: "x".repeat(301) } });
    assert.match(said(tooLong), /Live message takes text, 300 characters at most\./);
    const badTime = await rig.click("core:s:ask:streams:quietFor", { messageId: id, modal: "core-value", fields: { value: "soon" } });
    assert.match(said(badTime), /Ping again only after takes a time like 30s, 5m, 2h or 1d/);
    assert.equal(streamsSettings(rig).liveMessage, "🔴 {ping} **{name}** just went live on {platform}! {title}");
    assert.equal(streamsSettings(rig).quietFor, undefined);
    // Members switched on: their four settings show, and the panel says so.
    const on = await rig.click("core:s:flip:streams:memberAdds", { messageId: id });
    assert.match(said(on), /Who may link their own/);
    assert.equal(streamsSettings(rig).memberAdds, true);
  } finally { rig.close(); }
});

test("The daily check respects the event's call budget when many feeds are due: it stops before spending it, and reads every one when it has room", { skip, timeout: 180_000 }, async () => {
  // A bot near the end of its event's calls: the module's own guard (core.callsLeft() < 150) is what stops the loop.
  const files = await streamsFiles();
  files["lib/streams/youtube.ts"] = files["lib/streams/youtube.ts"]!.replace("core.callsLeft() < 150", "core.callsLeft() < 99_999");
  const short = await streamsBot(files);
  try {
    const ids = Array.from({ length: 20 }, (_, i) => `UC${String(i).padStart(2, "0")}1234567890abcdefghij`);
    for (const id of ids) {
      short.feeds.serve(feedUrl(id), [{ title: "A video", link: `https://www.youtube.com/watch?v=${id}`, author: `Channel ${id.slice(2, 4)}` }]);
      addRow(short.rig, { platform: "youtube", key: id });
    }
    ok(await sweep(short.rig));
    assert.equal(short.feeds.reads.length, 0, "no room: nothing is read this run");
    assert.deepEqual(problems(short.rig), []);
  } finally { short.rig.close(); }
  // With the room it has, twenty feeds due in one sweep are all read, once each.
  const full = await streamsBot();
  try {
    const ids = Array.from({ length: 20 }, (_, i) => `UC${String(i).padStart(2, "0")}1234567890abcdefghij`);
    for (const id of ids) {
      full.feeds.serve(feedUrl(id), [{ title: "A video", link: `https://www.youtube.com/watch?v=${id}`, author: `Channel ${id.slice(2, 4)}` }]);
      addRow(full.rig, { platform: "youtube", key: id });
    }
    const run = await sweep(full.rig);
    assert.equal(full.feeds.reads.length, 20);
    assert.equal(new Set(full.feeds.reads).size, 20);
    assert.equal(full.rig.queryIn<{ n: number }>(null, "select count(*) as n from streams_channels where platform = 'youtube'")[0]!.n, 20);
    assert.ok(run.outcome.ok);
  } finally { full.rig.close(); }
});

// --- Members' own channels (13, 23-29), with the module's switches on ----------------------------------------------

for (const missing of ["throws", "returns offline"]) test(`a member's 18+ status is unknown when the Twitch read ${missing}`, { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await pageBot();
  try {
    setStreams(rig, { memberAdds: true, memberChannel: MEMBERS, memberMature: false });
    addRow(rig, { platform: "twitch", key: "bo_live", source: "member", member_id: IDS.bo });
    twitch.know("bo_live");
    if (missing === "throws") twitch.fail("stream", "Twitch timed out");
    const stream = { title: "Tonight's game", game: "Celeste" };
    const held = ok(await rig.twitch("online", "bo_live", { ...stream, id: "first" }));
    assert.deepEqual(sends(held), []);
    assert.equal(rowFor(rig, "twitch", "bo_live")?.skipped, "unchecked");
    const [entry] = logs(rig);
    assert.equal(entry.why, "unchecked");
    assert.equal(entry.title, undefined);
    const [member] = (await read(rig, "channels", { scope: "members" })).rows;
    assert.equal(member.status, PAGE.heldTag.unchecked);
    assert.equal(member.held_line, PAGE.heldLine("unchecked"));
    assert.match(answer(await rig.click("streams:link", { user: bo })), /I couldn't check whether it's for adults/);

    setStreams(rig, { memberMature: true });
    const allowed = ok(await rig.twitch("online", "bo_live", { ...stream, id: "second" }));
    assert.deepEqual(sends(allowed).map(post => post.channel), [MEMBERS]);
    assert.equal(rowFor(rig, "twitch", "bo_live")?.skipped, null);
    assert.deepEqual(twitch.asked("stream"), ["stream:bo_live", "stream:bo_live"]);
  } finally { rig.close(); }
});

test("23-29. With members link their own on, Bo proves his channel with a code in its bio; his go-live posts in the members' channel with no ping, and a mature, unsafe or role-gated one is held back", { skip, timeout: 120_000 }, async () => {
  const { rig, twitch } = await streamsBot();
  try {
    setStreams(rig, { channel: ALERTS, memberAdds: true, memberChannel: MEMBERS });
    const form = await rig.click("streams:linkform", { user: bo, modal: "streams-link", fields: { link: "twitch.tv/bo_live" } });
    const card = said(form);
    const code = /Add \*\*(cb-[A-Z0-9]{5})\*\*/.exec(card)?.[1];
    assert.ok(code, card);
    assert.ok(kv(rig, `streams:own:${IDS.guildA}`), "a member's link notes the owner's server");
    // Nothing is read from Twitch until Check, and a bio without the code isn't theirs.
    assert.deepEqual(twitch.asked("channel"), []);
    twitch.know("bo_live", { name: "Bo Live" });
    const notYet = await rig.click("streams:proof", { user: bo });
    rig.exec("delete from core_cooldowns");
    assert.match(answer(notYet), new RegExp(`I don't see \\*\\*${code}\\*\\* in your bio yet\\.`));
    // The code is in the bio now: the channel is followed and theirs here.
    twitch.channels.get("bo_live")!.description = `Minecraft and ${code}`;
    const done = await rig.click("streams:proof", { user: bo });
    assert.match(answer(done), /Done\. I'll post in <#200000000000000042> when \*\*bo_live\*\* goes live\./);
    assert.deepEqual(twitch.follows, ["bo_live"]);
    assert.equal(kv(rig, `streams:lookups:${IDS.guildA}`), undefined);
    assert.equal(kv(rig, "streams:lookups:others"), undefined);
    const row = rowFor(rig, "twitch", "bo_live")!;
    assert.equal(row.source, "member");
    assert.equal(row.member_id, IDS.bo);
    // Cy can't take a channel that is Bo's; a code older than 30 minutes has run out.
    rig.exec("delete from core_cooldowns");
    const taken = await rig.click("streams:linkform", { user: cy, modal: "streams-link", fields: { link: "twitch.tv/bo_live" } });
    assert.match(answer(taken), /That channel is already linked to another member here\. If it's yours, ask the staff\./);
    ok(await rig.click("streams:linkform", { user: cy, modal: "streams-link", fields: { link: "twitch.tv/cy_live" } }));
    rig.execIn(null, "update kv set value = ? where key = ?", JSON.stringify({ login: "cy_live", code: "cb-ABCDE", at: Date.now() - 31 * 60_000 }), `streams:proof:${IDS.guildA}:${IDS.cy}`);
    assert.match(answer(await rig.click("streams:proof", { user: cy })), /That code ran out\. Press Link my channel to start again\./);
    // His go-live: the members' channel, no ping and no Notify me, and streams:live says it is a member's.
    twitch.goLive("bo_live", { id: "st-bo-1", title: "Minecraft with viewers" });
    const online = await rig.twitch("online", "bo_live", { id: "st-bo-1", name: "Bo Live", title: "Minecraft with viewers", game: "Minecraft" });
    assert.deepEqual(sends(online).map(send => send.channel), [MEMBERS]);
    assert.deepEqual(mentions(sent(online, MEMBERS)), []);
    assert.doesNotMatch(sent(online, MEMBERS), /Notify me/);
    assert.equal(events(rig, "streams:live").at(-1)!.data.list, "members");
    // Twitch marks his next one mature and the server doesn't post those: held back, and his card says why.
    twitch.goLive("bo_live", { id: "st-bo-2", mature: true, title: "Late night" });
    rig.execIn(null, "update streams_channels set live = 0, ended_at = ? where key = 'bo_live'", Date.now() - HOUR);
    const mature = await rig.twitch("online", "bo_live", { id: "st-bo-2", name: "Bo Live", title: "Late night", game: "Minecraft" });
    assert.deepEqual(sends(mature), []);
    assert.equal(rowFor(rig, "twitch", "bo_live")!.skipped, "mature");
    const mine = await rig.click("streams:link", { user: bo });
    assert.match(said(mine), /Twitch marks it for mature audiences, and this server doesn't post those/);
    // An AI look at the title that says it breaks the rules holds it back, and Bo's card says so.
    rig.execIn(null, "update streams_channels set live = 0, ended_at = ?, skipped = null where key = 'bo_live'", Date.now() - HOUR);
    rig.decide = async () => ({ answers: { unsafe: { type: "noul" as const, noul: 0.95 } } });
    twitch.goLive("bo_live", { id: "st-bo-3", title: "Something awful" });
    const unsafe = await rig.twitch("online", "bo_live", { id: "st-bo-3", name: "Bo Live", title: "Something awful", game: "Minecraft" });
    assert.deepEqual(sends(unsafe), []);
    assert.equal(rowFor(rig, "twitch", "bo_live")!.skipped, "unsafe");
    assert.match(said(await rig.click("streams:link", { user: bo })), /Its title or name looked against the rules here\./);
    // A topic the server asks about: the AI says it doesn't fit, so it's held back and Bo's card says what it wanted.
    rig.execIn(null, "update streams_channels set live = 0, ended_at = ?, skipped = null where key = 'bo_live'", Date.now() - HOUR);
    setStreams(rig, { memberTopic: "Minecraft on our server" });
    rig.decide = async () => ({ answers: { unsafe: { type: "noul" as const, noul: 0.01 }, fits: { type: "noul" as const, noul: 0.2 } } });
    twitch.goLive("bo_live", { id: "st-bo-5", title: "A different game" });
    assert.deepEqual(sends(await rig.twitch("online", "bo_live", { id: "st-bo-5", name: "Bo Live", title: "A different game" })), []);
    assert.equal(rowFor(rig, "twitch", "bo_live")!.skipped, "topic");
    assert.match(said(await rig.click("streams:link", { user: bo })), /It didn't seem to be about Minecraft on our server\./);
    // The AI out of budget or busy: the alert still posts, without the title.
    rig.execIn(null, "update streams_channels set live = 0, ended_at = ?, skipped = null where key = 'bo_live'", Date.now() - HOUR);
    rig.decide = async () => { throw new Error("This bot has used today's AI budget ($2.00); it resets at midnight UTC"); };
    twitch.goLive("bo_live", { id: "st-bo-6", title: "Minecraft on our server" });
    const untitled = await rig.twitch("online", "bo_live", { id: "st-bo-6", name: "Bo Live", title: "Minecraft on our server" });
    assert.equal(sends(untitled).length, 1);
    assert.doesNotMatch(sent(untitled, MEMBERS), /Minecraft on our server/);
    assert.equal(rowFor(rig, "twitch", "bo_live")!.title, null);
    // And the role the server asks for: Bo doesn't hold it, so his next stream is held back too.
    rig.exec("delete from core_cooldowns");
    ok(await rig.click("streams:link", { user: bo }));
    setStreams(rig, { memberRole: PING });
    rig.execIn(null, "update streams_channels set live = 0, ended_at = ?, skipped = null where key = 'bo_live'", Date.now() - HOUR);
    twitch.goLive("bo_live", { id: "st-bo-4", title: "Minecraft" });
    const gated = await rig.twitch("online", "bo_live", { id: "st-bo-4", name: "Bo Live", title: "Minecraft", game: "Minecraft" });
    assert.deepEqual(sends(gated), []);
    assert.equal(rowFor(rig, "twitch", "bo_live")!.skipped, "role");
    const heldTitles = logs(rig).filter(entry => entry.kind === "held").map(entry => [entry.why, entry.title]);
    assert.deepEqual(Object.fromEntries(heldTitles), { mature: undefined, unsafe: undefined, topic: "A different game", role: undefined });
    // Their card won't even open: the gate says the role they need (a member who lost it after linking sees it on their card).
    assert.match(said(await rig.click("streams:link", { user: bo })), /Only members with @Moderator can link a channel here\./);
  } finally { rig.close(); }
});
