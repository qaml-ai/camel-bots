// First real users' tips (src/ops/first-user-notices.ts; docs/operations/owner-notices.md, "First real users"): the
// day-3 follow-up (the test arm, once per bot, at the owner's usual hour, only when nobody else used the bot and its
// hello was neither posted nor copied; a DM, or an email when the DM doesn't go), the first user besides the owner
// (everyone, bots that went live after it shipped, right away but not in the owner's quiet hours, with an idea from one
// small model call or without), one a day per owner, names as words in DMs, their buttons, and "Tips for getting my
// bots used" (Stop these, the account menu, an email's link). A real node on Postgres, with Discord and camelRun faked
// at their boundaries.
import { AppDmStops, AppDmsStopped } from "../src/discord/dm-stops.ts";
import { expireDmStop } from "./discord/dm-stops.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { userAgentKey } from "../src/api/builder.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { InteractionType, LocalTokenVault, Permissions } from "../src/discord/index.ts";
import { firstUsersArm, type HelloDraft } from "../src/api/first-users.ts";
import { TERMS_VERSION } from "../src/shared/legal.ts";
import type { OutgoingMail } from "../src/api/issue-reports.ts";
import {
  FIRST_USER_LIMITS, IDEA_INSTRUCTIONS, camelRunIdeas, firstUseLine, firstUserNotice, followUpDue, followUpNotice, ideaInput, ideaOf, quiet, untilAwake, usualHour,
} from "../src/ops/first-user-notices.ts";
import { signIn } from "./signin.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519, signRequest, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

/** Waits for `check` (one that reads the database) to hold. */
async function eventually(check: () => Promise<boolean>, timeoutMs = 5_000) {
  for (const deadline = Date.now() + timeoutMs; !(await check()); await new Promise(resolve => setTimeout(resolve, 20))) {
    if (Date.now() > deadline) throw new Error("timed out");
  }
}

test("an owner's usual hour is the one most of their activity is in; their quiet hours are the 9 farthest from it", () => {
  assert.equal(usualHour([]), null);
  assert.equal(usualHour([20, 21, 21, 22]), 21);
  assert.equal(usualHour([23, 1, 1]), 1);
  // A tie: the latest's.
  assert.equal(usualHour([9, 9, 21, 21]), 21);
  assert.equal(usualHour([21, 21, 9, 9]), 9);
  assert.equal(FIRST_USER_LIMITS.quietHours, 8);
  assert.deepEqual(Array.from({ length: 24 }, (_, hour) => hour).filter(hour => quiet(hour, 20)), [4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(Array.from({ length: 24 }, (_, hour) => hour).filter(hour => quiet(hour, 2)), [10, 11, 12, 13, 14, 15, 16, 17, 18]);
  // A ping found in their quiet hours goes when those end; found otherwise, at once.
  assert.equal(untilAwake(new Date("2026-10-20T06:30:00Z"), 20).toISOString(), "2026-10-20T13:00:00.000Z");
  assert.equal(untilAwake(new Date("2026-10-20T14:10:00Z"), 20).toISOString(), "2026-10-20T14:10:00.000Z");
  assert.equal(untilAwake(new Date("2026-10-20T12:00:00Z"), 20).toISOString(), "2026-10-20T13:00:00.000Z");
});

test("the follow-up is due at the owner's usual hour, three days after its go-live or the first one after", () => {
  const live = new Date("2026-10-20T10:30:00Z");
  assert.equal(followUpDue(live, 20).toISOString(), "2026-10-23T20:00:00.000Z");
  assert.equal(followUpDue(live, 11).toISOString(), "2026-10-23T11:00:00.000Z");
  assert.equal(followUpDue(live, 10).toISOString(), "2026-10-24T10:00:00.000Z");
  assert.equal(followUpDue(new Date("2026-10-20T10:00:00Z"), 10).toISOString(), "2026-10-23T10:00:00.000Z");
});

test("the idea: from the bot's own words and commands, kept only as a short noun phrase", () => {
  const input = ideaInput({ name: "pip", description: "Rolls dice for our D&D group", commands: [{ name: "roll", description: "Roll dice" }] });
  assert.equal(input, "The bot: pip\nWhat it's for: Rolls dice for our D&D group\nIts commands:\n- /roll: Roll dice");
  assert.match(IDEA_INSTRUCTIONS, /2 to 5 words/);
  // Its example is neutral: nothing about dice (or any one kind of bot) leads the model.
  assert.match(IDEA_INSTRUCTIONS, /like: custom welcome messages$/);
  assert.equal(ideaOf("advantage rolls"), "advantage rolls");
  assert.equal(ideaOf("Add advantage rolls."), "advantage rolls");
  assert.equal(ideaOf("“Dice roll history”\nIt would help."), "dice roll history");
  for (const wrong of ["", "rolls", "a really long idea that goes on and on", "roll: dice", "<b>bold</b> ideas", null]) assert.equal(ideaOf(wrong), null, String(wrong));
});

test("the tips' words: the follow-up's and the first user's, by DM with their buttons and by email", () => {
  const draft: HelloDraft = { bot: { id: "b0000000000000001", name: "pip" }, appName: null, text: "Hi, I'm pip.\n- /pip roll · Roll dice", guild: { id: "100000000000000002", name: "Dice Goblins" }, channel: { id: "200000000000000002", name: "general" } };
  const follow = followUpNotice(draft, "https://bots.example", "https://bots.example/auth/tips/stop?t=x");
  assert.equal(follow.dm.content, "**About pip in Dice Goblins.** pip's ready whenever your group is. Want it to say hi in <#200000000000000002>?\n> Hi, I'm pip.\n> - /pip roll · Roll dice");
  assert.deepEqual((follow.dm.components[0] as any).components.map((button: any) => [button.label, button.custom_id]), [
    ["Post it", "fu:f:p:b0000000000000001"], ["Not now", "fu:f:n:b0000000000000001"], ["Stop these", "fu:s:f:b0000000000000001"],
  ]);
  assert.equal(follow.email.subject, "About pip in Dice Goblins");
  assert.equal(follow.email.text, [
    "About pip in Dice Goblins. pip's ready whenever your group is. Want it to say hi in #general?", "", "Hi, I'm pip.\n- /pip roll · Roll dice", "",
    "Post it: https://bots.example/bots/b0000000000000001?ask=say+hi+in+%23general", "",
    "You get this because you made @pip on camel bots. Stop these tips: https://bots.example/auth/tips/stop?t=x",
  ].join("\n"));
  assert.match(follow.email.html, /Post it/);

  const line = firstUseLine({ name: "pip" }, { kind: "command", name: "roll" }, "Dice Goblins");
  assert.equal(line, "Someone in Dice Goblins just used /pip roll.");
  assert.equal(firstUseLine({ name: "pip", appName: "Pip" }, { kind: "command", name: "ban", group: "mod" }, null), "Someone just used /mod ban.");
  assert.equal(firstUseLine({ name: "pip" }, { kind: "interaction", name: "roll-again" }, "Dice Goblins"), "Someone in Dice Goblins just used one of pip's buttons.");
  assert.equal(firstUseLine({ name: "pip" }, { kind: "message", name: null }, "Dice Goblins"), "Someone in Dice Goblins just used pip.");
  // Held through quiet hours (or the day's one tip): "earlier", not "just".
  assert.equal(firstUseLine({ name: "pip" }, { kind: "command", name: "roll" }, "Dice Goblins", false), "Someone in Dice Goblins used /pip roll earlier.");
  const first = firstUserNotice(draft.bot, line, "advantage rolls", "https://bots.example", null);
  assert.equal(first.dm.content, "**Someone in Dice Goblins just used /pip roll. That's pip's first user besides you.** Want to add something next, like advantage rolls?");
  // The idea's button opens camel-builder on the web with it typed in, not sent.
  assert.deepEqual((first.dm.components[0] as any).components.map((button: any) => [button.label, button.custom_id ?? button.url]), [
    ["Add advantage rolls", "https://bots.example/bots/b0000000000000001?ask=add+advantage+rolls"], ["Something else", "fu:u:o:b0000000000000001"], ["Stop these", "fu:s:u:b0000000000000001"],
  ]);
  assert.match(first.email.text, /^Add advantage rolls: https:\/\/bots\.example\/bots\/b0000000000000001\?ask=add\+advantage\+rolls$/m);
  assert.match(first.email.text, /turn off "Tips for getting my bots used"\.$/);
  // No idea: "Want to add something next?" and camel-builder.
  const plain = firstUserNotice(draft.bot, line, null, "https://bots.example", null);
  assert.equal(plain.dm.content, "**Someone in Dice Goblins just used /pip roll. That's pip's first user besides you.** Want to add something next?");
  assert.deepEqual((plain.dm.components[0] as any).components.map((button: any) => [button.label, button.custom_id]), [["Open camel-builder", "fu:u:o:b0000000000000001"], ["Stop these", "fu:s:u:b0000000000000001"]]);

  // A server's name is words in camelBot's DMs, never markdown: "[Claim Nitro](https://…)" is no masked link. The
  // email's HTML escapes it.
  const phishy: HelloDraft = { ...draft, guild: { id: "100000000000000002", name: "[Claim Nitro](https://nitro.example)" } };
  const followPhishy = followUpNotice(phishy, "https://bots.example", null);
  assert.equal(followPhishy.dm.content.split("\n")[0], "**About pip in \\[Claim Nitro\\]\\(https\\://nitro.example\\).** pip's ready whenever your group is. Want it to say hi in <#200000000000000002>?");
  assert.ok(!followPhishy.email.html.includes('href="https://nitro.example'));
  const firstPhishy = firstUserNotice(draft.bot, firstUseLine({ name: "pip" }, { kind: "command", name: "roll" }, phishy.guild.name), null, "https://bots.example", null);
  assert.ok(firstPhishy.dm.content.startsWith("**Someone in \\[Claim Nitro\\]\\(https\\://nitro.example\\) just used /pip roll."));
  assert.ok(!firstPhishy.dm.content.includes("[Claim Nitro]("));
  assert.ok(!firstPhishy.email.html.includes('href="https://nitro.example'));
});

test("the idea's model call: one small run on the bots' model, on no one's budget; a failure or an answer that won't do is none", async () => {
  const camelRun = await fakeCamelRun();
  after(() => camelRun.close());
  const ideas = camelRunIdeas({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch, model: "azure/gpt-6-luna" });
  const bot = { name: "pip", description: "Rolls dice", commands: [{ name: "roll", description: "Roll dice" }] };
  camelRun.settings.runReply = () => ({ text: "Advantage rolls." });
  assert.equal(await ideas(bot), "advantage rolls");
  const run = camelRun.runs.at(-1);
  assert.deepEqual([run.model, run.systemPrompt, run.subject, run.bucket, run.codeMode, run.spendLimit, run.dataCollection], ["azure/gpt-6-luna", IDEA_INSTRUCTIONS, undefined, undefined, false, { usd: FIRST_USER_LIMITS.idea.usd }, "deny"]);
  camelRun.settings.runReply = () => ({ status: "failed", text: "", error: { code: "runtime_error", message: "no" } });
  assert.equal(await ideas(bot), null);
  camelRun.settings.runReply = () => ({ text: "I would suggest adding many different things to this bot!" });
  assert.equal(await ideas(bot), null);
  camelRun.settings.runReply = undefined;
});

/** Users in the test's arms (firstUsersArm of each id). */
const USERS = {
  ana: { id: "300000000000000020", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000022", username: "bo", global_name: "Bo", avatar: null },
  di: { id: "300000000000000025", username: "di", global_name: "Di", avatar: null, email: "di@example.com", verified: true },
  ev: { id: "300000000000000027", username: "ev", global_name: "Ev", avatar: null },
  fa: { id: "300000000000000028", username: "fa", global_name: "Fa", avatar: null },
  gi: { id: "300000000000000029", username: "gi", global_name: "Gi", avatar: null },
} as const;
type Name = keyof typeof USERS;
const OTHER = "300000000000000099";

test("the tips: the day-3 follow-up and the first user besides the owner, their buttons, and turning them off", { skip, timeout: 240_000 }, async () => {
  assert.deepEqual(Object.values(USERS).map(user => firstUsersArm(user.id)), ["test", "control", "test", "test", "test", "test"]);
  const APP = "500000000000000001";
  const GUILD = "100000000000000002";
  const GENERAL = "200000000000000002";
  const publicUrl = "https://bots.example";
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 1 });
  const keys = ed25519();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  const dmAnswer: Record<string, "ok" | "no_mutual"> = {};
  discord.handler = async req => {
    if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
    const signedIn = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as Name | undefined;
    if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
    if (req.path === "/users/@me" && req.headers.authorization === "Bot bot-token") return { body: { id: APP, username: "camelBot" } };
    if (req.path === "/users/@me/guilds" && signedIn) return { body: [{ id: GUILD, name: "Dice Goblins", icon: null, owner: true }] };
    if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: GENERAL, name: "general", type: 0, position: 0 }] };
    if (req.method === "GET" && req.path === `/channels/${GENERAL}`) return { body: { id: GENERAL, type: 0, guild_id: GUILD, permission_overwrites: [] } };
    if (req.path === `/guilds/${GUILD}/roles`) return { body: [{ id: GUILD, permissions: String(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES) }] };
    if (req.path === `/guilds/${GUILD}/members/${APP}`) return { body: { roles: [] } };
    if (req.method === "POST" && req.path === "/users/@me/channels") return { body: { id: `9${req.body.recipient_id}` } };
    const dm = /^\/channels\/9(\d+)\/messages$/.exec(req.path)?.[1];
    if (req.method === "POST" && dm && dmAnswer[dm] === "no_mutual") return { status: 403, body: { code: 50278, message: "Cannot send messages to this user due to having no mutual guilds" } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const sent: OutgoingMail[] = [];
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "tips-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    issueReports: { to: "support@example.com", from: "camel-bots@mail.example.com", mailer: { async send(message: OutgoingMail) { sent.push(message); } } },
    ownerNotices: { send: true, watch: false },
  });
  const notices = node.ownerNotices!;
  const base = node.url;
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Dice Goblins', true)", [GUILD]);
  const cookies = Object.fromEntries(await Promise.all(Object.keys(USERS).map(async name => [name, await signIn(base, name)]))) as Record<Name, string>;
  const api = async (name: Name, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie: cookies[name], ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  /** A bot of `name`'s, live in #general: its first go-live, `days` ago. */
  const goLive = async (name: Name, bot: string, days = 0) => {
    const id = (await api(name, "POST", "/api/bots", { name: bot, description: "Rolls dice for our group" })).body.id as string;
  await db.query("update app_bots set own_app_required = false where bot = $1", [id]); // Legacy shared-bot fixture.
    assert.equal((await api(name, "POST", `/api/bots/${id}/release`, {})).status, 200);
    assert.equal((await api(name, "POST", `/api/bots/${id}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
    await db.query("update bot_go_lives set live_at = live_at - make_interval(secs => $2) where bot = $1", [id, days * 86_400]);
    return id;
  };
  /** A use of `bot` by `user`, `minutes` ago. */
  const used = (bot: string, user: string, minutes = 0, kind = "command", name: string | null = "hello") => db.query(`
    insert into bot_events (bot, version, kind, ok, wall_ms, node, name, user_id, guild, channel, acted, worked, at)
    values ($1, 1, $2, true, 1, 'n', $3, $4, $5, $6, true, false, now() - make_interval(mins => $7))`, [bot, kind, name, user, GUILD, GENERAL, minutes]);
  /** Messages to camel-builder at `hour` (UTC) on the last days: when they're active. */
  const activeAt = async (name: Name, hour: number, times = 20) => {
    for (let n = 1; n <= times; n++) {
      await db.query("insert into ops_events (kind, subject, at) values ('builder_send', $1, date_trunc('day', now()) - make_interval(days => $2) + make_interval(hours => $3))", [USERS[name].id, n % 7 + 1, hour]);
    }
  };
  const rows = async (bot: string) => (await db.query("select kind, via, result, idea, answer from first_user_notices where bot = $1 order by kind, via", [bot])).rows;
  const dmsTo = (user: string) => discord.requests.filter(req => req.method === "POST" && req.path === `/channels/9${user}/messages`);
  /** The tips among them (not the hello at go-live, nor camel-builder's messages): their buttons say so. */
  const tipsTo = (user: string) => dmsTo(user).filter(req => /"fu:[fus]:/.test(JSON.stringify(req.body.components ?? [])));
  const run = () => notices.run();
  /** A day later for `name`: their day's one tip is behind them. */
  const nextDay = (name: Name) => db.query("update users set tips_at = null where id = $1", [USERS[name].id]);
  const tips = (node as any).ownerNotices.options.tips;
  const now = new Date();
  const hour = now.getUTCHours();
  // Everyone is usually active now (the hour they signed in), but Fa, at the other end of the day.
  await activeAt("fa", (hour + 12) % 24);

  // --- The day-3 follow-up ---
  const pip = await goLive("ana", "pip", 3.05);
  const hello = (name: string) => `Hi, I'm ${name}. Here's what I can do:\n- /${name} hello · Say hello\nOr start a message with my name, like “${name}, hi”.`;
  discord.requests.length = 0;
  await run();
  const follow = tipsTo(USERS.ana.id);
  assert.equal(follow.length, 1);
  assert.equal(follow[0]!.body.content, `**About pip in Dice Goblins.** pip's ready whenever your group is. Want it to say hi in <#${GENERAL}>?\n> ${hello("pip").split("\n").join("\n> ")}`);
  assert.deepEqual(follow[0]!.body.components[0].components.map((button: any) => button.custom_id), [`fu:f:p:${pip}`, `fu:f:n:${pip}`, `fu:s:f:${pip}`]);
  assert.deepEqual(follow[0]!.body.allowed_mentions, { parse: [] });
  assert.deepEqual(await rows(pip), [{ kind: "follow_up", via: "dm", result: "sent", idea: null, answer: null }]);
  // Once per bot, ever.
  await run();
  assert.equal(tipsTo(USERS.ana.id).length, 1);

  // Its buttons: only the owner's; Post it posts the hello as the bot, and says where.
  const click = async (user: Name, customId: string, token: string, content = "card") => {
    const body = JSON.stringify({
      id: "800000000000000001", application_id: APP, type: InteractionType.MESSAGE_COMPONENT, token, channel_id: `9${USERS[user].id}`,
      user: USERS[user], message: { id: "1", content }, data: { custom_id: customId, component_type: 2 },
    });
    const response = await fetch(`${base}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    assert.equal(((await response.json()) as { type: number }).type, 6);
  };
  const settled = (token: string) => discord.requests.find(req => req.method === "PATCH" && req.path === `/webhooks/${APP}/${token}/messages/@original`)?.body;
  await click("bo", `fu:f:p:${pip}`, "t-1");
  await until(() => discord.requests.some(req => req.path === `/webhooks/${APP}/t-1`));
  assert.equal(discord.requests.find(req => req.path === `/webhooks/${APP}/t-1`)!.body.content, "This isn't yours to answer.");
  await click("ana", `fu:f:p:${pip}`, "t-2");
  await until(() => !!settled("t-2"));
  const posts = discord.requests.filter(req => req.method === "POST" && req.path === `/channels/${GENERAL}/messages`);
  assert.equal(posts.length, 1);
  const { nonce, ...body } = posts[0]!.body;
  assert.deepEqual(body, { content: hello("pip"), allowed_mentions: { parse: [] }, enforce_nonce: true });
  assert.match(nonce, /^[\w-]{25}$/);
  assert.match(settled("t-2").content, new RegExp(`^card\n✅ Posted in <#${GENERAL}>\\.\nhttps://discord\\.com/channels/${GUILD}/${GENERAL}/\\d+$`));
  assert.deepEqual(settled("t-2").components, []);
  assert.deepEqual((await rows(pip))[0].answer, "posted");
  // Answered: a second click says so.
  await click("ana", `fu:f:n:${pip}`, "t-3");
  await until(() => !!settled("t-3"));
  assert.equal(settled("t-3").content, "card\n-# Already answered.");

  // One tip a day: Ana's second bot's follow-up, due the same day, moves a day (same hour), then goes.
  const kiwi = await goLive("ana", "kiwi", 3.05);
  await run();
  assert.deepEqual(await rows(kiwi), []);
  assert.equal(tipsTo(USERS.ana.id).length, 1);
  const moved = (await db.query("select follow_up_due_at from bot_go_lives where bot = $1", [kiwi])).rows[0].follow_up_due_at as Date;
  assert.ok(moved.getTime() > now.getTime() + 20 * 3_600_000 && moved.getUTCMinutes() === 0);
  assert.equal(await tips.deliver(new Date(now.getTime() + 25 * 3_600_000)), 1);
  assert.deepEqual(await rows(kiwi), [{ kind: "follow_up", via: "dm", result: "sent", idea: null, answer: null }]);
  assert.equal(tipsTo(USERS.ana.id).length, 2);

  // None: someone else used it; its hello was posted at go-live, or copied; the control arm; not three days yet; past
  // its day.
  const used3 = await goLive("ev", "quill", 3.05);
  await used(used3, OTHER, 60 * 24);
  const posted = await goLive("ev", "rook", 3.05);
  await db.query("update bot_go_lives set posted_at = now() where bot = $1", [posted]);
  const copied = await goLive("ev", "lark", 3.05);
  await db.query("update bot_go_lives set copied_at = now() where bot = $1", [copied]);
  const control = await goLive("bo", "sage", 3.05);
  const young = await goLive("ev", "tock", 2);
  const late = await goLive("ev", "umber", 4.95);
  await run();
  assert.deepEqual([await rows(used3), await rows(posted), await rows(copied), await rows(control), await rows(young)], [[], [], [], [], []]);
  assert.deepEqual(await rows(late), [{ kind: "follow_up", via: "dm", result: "missed", idea: null, answer: null }]);
  assert.equal(tipsTo(USERS.ev.id).length + tipsTo(USERS.bo.id).length, 0);

  // A stop uses the one attempt and leaves the person reachable. Only a recipient refusal uses the email fallback.
  const stoppedBot = await goLive("di", "cloud", 3.05);
  await assert.rejects(new AppDmStops(node.db, "camel").stop(340002), AppDmsStopped);
  const opens = discord.find("POST", "/users/@me/channels").length;
  await run();
  await expireDmStop(node.db);
  await run();
  assert.deepEqual(await rows(stoppedBot), [{ kind: "follow_up", via: "dm", result: "failed", idea: null, answer: null }]);
  assert.equal(discord.find("POST", "/users/@me/channels").length, opens);
  await nextDay("di");

  // A DM Discord won't deliver: by email, whose Post it opens camel-builder with the hello asked for, and whose link
  // stops these tips (it asks first: a mail scanner opening it changes nothing).
  dmAnswer[USERS.di.id] = "no_mutual";
  const sol = await goLive("di", "sol", 3.05);
  sent.length = 0;
  await run();
  assert.deepEqual(await rows(sol), [{ kind: "follow_up", via: "dm", result: "unreachable", idea: null, answer: null }, { kind: "follow_up", via: "email", result: "sent", idea: null, answer: null }]);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0]!.to, sent[0]!.subject], [["di@example.com"], "About sol in Dice Goblins"]);
  assert.match(sent[0]!.text, new RegExp(`^Post it: ${publicUrl}/bots/${sol}\\?ask=say\\+hi\\+in\\+%23general$`, "m"));
  const stop = /Stop these tips: (\S+)$/m.exec(sent[0]!.text)![1]!;
  // A mail client's one-click unsubscribe (RFC 8058) posts to the same link.
  assert.deepEqual(sent[0]!.headers, { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  const asked = await fetch(stop.replace(publicUrl, base));
  assert.equal(asked.status, 200);
  assert.match(await asked.text(), /Stop these tips\?[\s\S]*<form method="post" action="\/auth\/tips\/stop">/);
  assert.equal((await db.query("select notify_tips from users where id = $1", [USERS.di.id])).rows[0].notify_tips, true);
  assert.equal((await fetch(`${base}/auth/tips/stop?t=tips:${USERS.di.id}.forged`)).status, 400);
  // A forged token posted: refused, nothing changed.
  const forged = await fetch(`${base}/auth/tips/stop`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${encodeURIComponent(`tips:${USERS.di.id}.forged`)}` });
  assert.equal(forged.status, 400);
  assert.equal((await db.query("select notify_tips from users where id = $1", [USERS.di.id])).rows[0].notify_tips, true);
  const stopped = await fetch(stop.replace(publicUrl, base), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
  assert.equal(stopped.status, 200);
  assert.match(await stopped.text(), /Tips are off/);
  assert.equal((await api("di", "GET", "/api/me")).body.notifyTips, false);
  // Tips off: the next one is skipped, never sent.
  const tide = await goLive("di", "tide", 3.05);
  await run();
  assert.deepEqual(await rows(tide), [{ kind: "follow_up", via: "dm", result: "skipped", idea: null, answer: null }]);

  // --- The first user besides the owner ---
  camelRun.settings.runReply = body => body.name === "camelBots first-user idea" ? { text: "Advantage rolls" } : undefined;
  const vex = await goLive("gi", "vex");
  // Its owner's own use isn't one.
  await used(vex, USERS.gi.id);
  await run();
  assert.deepEqual(await rows(vex), []);
  await used(vex, OTHER, 0, "command", "hello");
  discord.requests.length = 0;
  await run();
  const first = tipsTo(USERS.gi.id);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.body.content, "**Someone in Dice Goblins just used /vex hello. That's vex's first user besides you.** Want to add something next, like advantage rolls?");
  assert.deepEqual(first[0]!.body.components[0].components.map((button: any) => [button.label, button.custom_id ?? button.url]), [
    ["Add advantage rolls", `${publicUrl}/bots/${vex}?ask=add+advantage+rolls`], ["Something else", `fu:u:o:${vex}`], ["Stop these", `fu:s:u:${vex}`],
  ]);
  assert.deepEqual(await rows(vex), [{ kind: "first_user", via: "dm", result: "sent", idea: "advantage rolls", answer: null }]);
  const idea = camelRun.runs.find((entry: any) => entry.name === "camelBots first-user idea");
  assert.match(idea.input, /What it's for: Rolls dice for our group\nIts commands:\n- \/hello: Say hello/);
  // Once: another user later says nothing more.
  await used(vex, "300000000000000098");
  await run();
  assert.equal(tipsTo(USERS.gi.id).length, 1);

  // Something else, clicked twice at once: answered once, and camel-builder asks what to add next, in the DM, once.
  // Nothing goes to camel-builder for them, and no /camel create run is counted (the bio test's).
  await db.query("insert into terms_agreements (user_id, version, via) values ($1, $2, 'dialog') on conflict do nothing", [USERS.gi.id, TERMS_VERSION]);
  await Promise.all([click("gi", `fu:u:o:${vex}`, "t-4"), click("gi", `fu:u:o:${vex}`, "t-4b")]);
  await until(() => !!settled("t-4") && !!settled("t-4b"));
  assert.deepEqual([settled("t-4").content, settled("t-4b").content].sort(), ["card\n-# Already answered.", "card\n-# Asked camel-builder, below."]);
  const asksVex = () => dmsTo(USERS.gi.id).filter(req => req.body.content === "What should @vex do next? Tell me here, and I'll build it.");
  await until(() => asksVex().length === 1);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(asksVex().length, 1);
  assert.deepEqual((await rows(vex))[0].answer, "other");
  assert.ok(!camelRun.agent(userAgentKey(publicUrl, USERS.gi.id))?.prompts.length);
  assert.equal((await db.query("select count(*)::int as n from camel_create_runs")).rows[0].n, 0);

  // The model's idea fails: "Want to add something next?" with Open camel-builder, which asks in the DM (a day later:
  // Gi's tip today was vex's).
  await nextDay("gi");
  camelRun.settings.runReply = body => body.name === "camelBots first-user idea" ? { status: "failed", text: "", error: { code: "runtime_error", message: "no" } } : undefined;
  const wisp = await goLive("gi", "wisp");
  await used(wisp, OTHER, 0, "interaction", "again");
  await run();
  const plain = dmsTo(USERS.gi.id).find(req => req.body.content?.includes("wisp's first user"))!;
  assert.equal(plain.body.content, "**Someone in Dice Goblins just used one of wisp's buttons. That's wisp's first user besides you.** Want to add something next?");
  assert.deepEqual(plain.body.components[0].components.map((button: any) => button.label), ["Open camel-builder", "Stop these"]);
  await click("gi", `fu:u:o:${wisp}`, "t-5");
  await until(() => dmsTo(USERS.gi.id).some(req => req.body.content === "What should @wisp do next? Tell me here, and I'll build it."));
  assert.deepEqual((await rows(wisp))[0].answer, "other");

  // Quiet hours: it waits, then goes once they're over.
  camelRun.settings.runReply = undefined;
  const yarn = await goLive("fa", "yarn");
  await used(yarn, OTHER);
  await run();
  assert.equal((await db.query("select first_other_at is not null as found from bot_go_lives where bot = $1", [yarn])).rows[0].found, true);
  assert.deepEqual(await rows(yarn), []);
  assert.equal(tipsTo(USERS.fa.id).length, 0);
  assert.equal(await tips.deliver(new Date(now.getTime() + 12 * 3_600_000)), 1);
  // Held: it says "earlier", not "just".
  assert.match(tipsTo(USERS.fa.id)[0]!.body.content, /^\*\*Someone in Dice Goblins used \/yarn hello earlier\. That's yarn's first user besides you\.\*\*/);

  // Found long after it happened (the round was stopped): kept, not told. Before these notices shipped: never told.
  const zinc = await goLive("gi", "zinc");
  await used(zinc, OTHER, 3 * 60);
  const old = await goLive("gi", "oak");
  await db.query("update bot_go_lives set notices = false where bot = $1", [old]);
  await used(old, OTHER);
  await db.query("update bot_go_lives set live_at = live_at - interval '4 hours' where bot = $1", [zinc]);
  // Used again now: the round finds it, and its first use is three hours old.
  await used(zinc, "300000000000000098");
  await run();
  assert.deepEqual(await rows(zinc), [{ kind: "first_user", via: "dm", result: "missed", idea: null, answer: null }]);
  assert.deepEqual(await rows(old), []);
  assert.equal((await db.query("select first_other_at is not null as found from bot_go_lives where bot = $1", [old])).rows[0].found, true);

  // Stop these: off for good, and the next tip is skipped.
  const card = tipsTo(USERS.fa.id)[0]!;
  await click("fa", `fu:s:u:${yarn}`, "t-6", card.body.content);
  await until(() => !!settled("t-6"));
  assert.match(settled("t-6").content, /\n-# You won't get these tips anymore\. To turn them back on, open camel bots and click your avatar\.$/);
  assert.deepEqual((await rows(yarn))[0].answer, "stopped");
  assert.equal((await api("fa", "GET", "/api/me")).body.notifyTips, false);
  const after2 = await goLive("fa", "acorn");
  await used(after2, OTHER);
  await run();
  await tips.deliver(new Date(now.getTime() + 12 * 3_600_000));
  assert.deepEqual(await rows(after2), [{ kind: "first_user", via: "dm", result: "skipped", idea: null, answer: null }]);

  // The account menu's switch: on and off, apart from "Tell me when a bot has a problem".
  assert.deepEqual([(await api("fa", "PATCH", "/api/me", { notifyTips: true })).body.notifyTips, (await api("fa", "GET", "/api/me")).body.notifyOffline], [true, true]);
  assert.deepEqual([(await api("fa", "PATCH", "/api/me", { notifyOffline: false })).body.notifyTips, (await api("fa", "GET", "/api/me")).body.notifyOffline], [true, false]);

  // The dry run lists what waits, and sends nothing.
  const quietOne = await goLive("fa", "birch");
  await used(quietOne, OTHER);
  await tips.findFirstUsers();
  const told = tipsTo(USERS.fa.id).length;
  const plan = await tips.plan();
  assert.ok(plan.some((tip: any) => tip.kind === "first_user" && tip.bot.id === quietOne && tip.quiet === true));
  assert.equal(tipsTo(USERS.fa.id).length, told);
  assert.deepEqual(await rows(quietOne), []);

  // Two of Ev's bots get their first users at once: one tip goes, the other waits for the next day. The hello's DM card
  // at a go-live counts too.
  camelRun.settings.runReply = undefined;
  const fig = await goLive("ev", "fig"), gum = await goLive("ev", "gum");
  await db.query("update first_users_owners set hello_dm_at = now() where user_id = $1", [USERS.ev.id]);
  await used(fig, OTHER);
  await used(gum, OTHER);
  await run();
  assert.equal(tipsTo(USERS.ev.id).length, 0);
  await db.query("update first_users_owners set hello_dm_at = null where user_id = $1", [USERS.ev.id]);
  await run();
  const firstOf = async () => [(await rows(fig)).length, (await rows(gum)).length];
  assert.deepEqual((await firstOf()).sort(), [0, 1]);
  assert.equal(tipsTo(USERS.ev.id).length, 1);
  await run();
  assert.equal(tipsTo(USERS.ev.id).length, 1);
  assert.equal(await tips.deliver(new Date(now.getTime() + 25 * 3_600_000)), 1);
  assert.deepEqual(await firstOf(), [1, 1]);
  assert.match(tipsTo(USERS.ev.id)[1]!.body.content, /^\*\*Someone in Dice Goblins used \/(fig|gum) hello earlier\./);
});
