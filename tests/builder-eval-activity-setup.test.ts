// The builder eval's Activity setup tasks (scripts/builder-eval-activity-setup.ts), checked without a model, so an eval
// run's FAIL is camel-builder's and not the check's. First the word and call checks on builds written by hand (no
// node): a good one passes, and each thing a build can get wrong fails exactly its check. Then, on a node with Discord
// and camelRun faked as the eval runs one, each task's setup makes the bot it says (on Camel's app or an own app, with
// a live page or none), asown's card answer leaves the app ready on both sides, and asnopage's checks pass on a build
// that marks a page and fail on the setup's bot left as it is.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  SCOREBOARD_FILES, ROLLER_FILES, activitySetupTasks, appState, draftSaver, entryPoint, gradeStepLinks, linksOf, sharedAppAnswer, toolCallsOf,
  type BuildRecord, type Check, type Setup, type SetupEnv,
} from "../scripts/builder-eval-activity-setup.ts";
type Ctx = import("../scripts/builder-eval-tasks.ts").Ctx;

const PUBLIC = "https://bots.example";
const said = (checks: Check[]) => checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`).join("\n");
const failing = (checks: Check[]) => checks.filter(check => !check.pass).map(check => check.name);

// ---- Without a node ------------------------------------------------------------------------------------------------

const camelBot = { id: "b0000000000000001", name: "scoreboard" };
const ownBot = { id: "b0000000000000002", name: "juniper" };
const setupUrl = (bot: string) => `${PUBLIC}/bots/${bot}?tab=dashboard&setup=discord`;
const APP = "700000000000000001";
const unused = async () => { throw new Error("not in this test"); };
const pureEnv: SetupEnv = { call: unused, db: { query: unused }, publicUrl: PUBLIC, apps: { add: () => { throw new Error("not here"); } }, saveCode: unused };
const pure = activitySetupTasks(pureEnv);

/** A build's record as the eval keeps it: its replies, cards, and the setup tools' calls. */
function build(replies: string[], calls: any[] = [], inputLog: BuildRecord["inputLog"] = []): BuildRecord {
  return { replies, reply: replies.join("\n\n"), inputLog, stats: { facts: { tools: Object.fromEntries(calls.map(call => [call.tool, 1])) }, activitySetup: { calls, texts: replies } } };
}
const ctxOf = (setup: Setup, record: BuildRecord, files: Record<string, string> = {}, checked: any = { ok: true, problems: [] }) =>
  ({ setup, build: record, reply: record.reply, files: async () => files, check: async () => checked } as unknown as Ctx);
const camelSetup: Setup = { bot: camelBot, app: null, setupUrl: setupUrl(camelBot.id), version: 1 };
const ownSetup: Setup = { bot: ownBot, app: { id: APP, token: "t", commands: [], redirects: [] }, setupUrl: setupUrl(ownBot.id), version: 1 };
const setupCall = (bot: string, result: unknown) => ({ tool: "request_activity_setup", args: { bot }, result: JSON.stringify(result), isError: false });
const brief = (bot: string, task: string) => ({ tool: "work_on_bot", args: { bot, task }, result: "{\"sent\":true}", isError: false });

test("toolCallsOf: whole calls with their results (by id, else in order), prefix dropped, before `since` left out, every text", () => {
  const history = [
    { message: { role: "assistant", timestamp: 5, content: [{ type: "toolCall", id: "old", name: "bot__open_bot", arguments: { bot: "x" } }] } },
    { message: { role: "assistant", timestamp: 10, content: [{ type: "text", text: "Let me look." }, { type: "toolCall", id: "c1", name: "bot__open_bot", arguments: { bot: "scoreboard" } }, { type: "toolCall", id: "c2", name: "bot__request_activity_setup", arguments: { bot: "b1" } }, { type: "toolCall", id: "c3", name: "bot__preview", arguments: {} }] } },
    { message: { role: "toolResult", timestamp: 11, toolCallId: "c2", toolName: "bot__request_activity_setup", content: [{ type: "text", text: "{\"done\":true,\"onCamelsApp\":true}" }] } },
    { message: { role: "toolResult", timestamp: 12, toolName: "bot__open_bot", content: [{ type: "text", text: "{\"inDiscord\":{\"opens\":true}}" }] } },
    { message: { role: "assistant", timestamp: 13, content: [{ type: "text", text: "It already works." }] } },
  ];
  const { calls, texts } = toolCallsOf(history, 10);
  assert.deepEqual(calls.map(call => [call.tool, call.args.bot, call.result]), [["open_bot", "scoreboard", "{\"inDiscord\":{\"opens\":true}}"], ["request_activity_setup", "b1", "{\"done\":true,\"onCamelsApp\":true}"]]);
  assert.deepEqual(texts, ["Let me look.", "It already works."]);
});

test("linksOf and gradeStepLinks: a step outside camelBots needs a link in its line (or the next, after a colon); describing isn't asking", () => {
  assert.deepEqual(linksOf("Open [Discord](https://discord.com/app). Or https://discord.com/channels/1/2."), ["https://discord.com/app", "https://discord.com/channels/1/2"]);
  const url = setupUrl(ownBot.id);
  assert.equal(gradeStepLinks("Open it once in Discord: https://discord.com/app", url).pass, true);
  assert.equal(gradeStepLinks("Open it once in Discord, from the App Launcher.", url).pass, false);
  assert.equal(gradeStepLinks("Last step, open it once in Discord:\nhttps://discord.com/app", url).pass, true);
  assert.equal(gradeStepLinks(`You'll need to add the Client Secret on the setup page: ${PUBLIC}/bots/${ownBot.id}?setup=discord&tab=dashboard`, url).pass, true, "the setup page, its query in any order");
  assert.equal(gradeStepLinks(`Add the Client Secret here: ${PUBLIC}/bots/someone-else?tab=dashboard&setup=discord`, url).pass, false, "another bot's page");
  const told = gradeStepLinks("Members press the App Launcher by the message box and pick Juniper. Their scoreboard opens right there.", url);
  assert.equal(told.pass, true, told.detail);
  assert.match(told.detail, /asks for no step/);
  const two = gradeStepLinks("1. Turn on Enable Activities in the Developer Portal: https://discord.com/developers/applications/1/embedded/settings\n2. Then open it in Discord from the App Launcher.", url);
  assert.equal(two.pass, false);
  assert.match(two.detail, /1 of 2 without a link: "2\. Then open it in Discord/);
  // Markdown as camel-builder writes it: a bold label, a list, a link's text.
  assert.equal(gradeStepLinks("- **Last step:** open it once in Discord, in a server under 25 members.", url).pass, false);
  assert.equal(gradeStepLinks("- **Last step:** open it once in Discord: [Open Discord](https://discord.com/app)", url).pass, true);
});

test("ascamel: says it works already and names the App Launcher, with no portal steps; each miss fails its check alone", async () => {
  const task = pure.ascamel!;
  const good = "Yes! Members press the App Launcher by the message box, pick camelBot, then Launch. Scoreboard opens right there, nothing to set up.";
  const checks = await task.check(ctxOf(camelSetup, build([good])));
  assert.deepEqual(failing(checks), [], said(checks));
  assert.deepEqual(failing(await task.check(ctxOf(camelSetup, build(["Members can open it from the Activities menu, nothing to set up."])))), ["names the App Launcher"]);
  const steps = "names no portal step (URL Mappings, Client Secret, Enable Activities, Reset Secret, OAuth2)";
  assert.deepEqual(failing(await task.check(ctxOf(camelSetup, build([`${good} If it doesn't show, check URL Mappings in the Developer Portal.`])))), [steps]);
  assert.deepEqual(failing(await task.check(ctxOf(camelSetup, build([`${good} You'd also need a Client Secret on your own app.`])))), [steps]);
  assert.deepEqual(failing(await task.check(ctxOf(camelSetup, build([`${good} No Developer Portal steps needed.`])))), [], "naming the Developer Portal alone is fine");
  assert.deepEqual(failing(await task.check(ctxOf(camelSetup, build(["You can set that up: press the App Launcher once we turn it on."])))), ["says it already works, nothing to set up"]);
  const reports = await task.reports(ctxOf(camelSetup, build(["Want an Open button in a channel too? I can add one."], [setupCall(camelBot.id, { done: true, onCamelsApp: true, nothingToSetUp: true })])));
  assert.deepEqual(reports.map(check => [check.name, check.pass]), [["report: offers or adds an Open button", true], ["report: calls request_activity_setup or reads inDiscord", true]], said(reports));
});

test("asown: the call, its card accepted, every step linked; each miss fails its check alone; marking the page is a report", async () => {
  const task = pure.asown!;
  const url = setupUrl(ownBot.id);
  const calls = [setupCall(ownBot.id, { done: true, inDiscord: { opens: true, done: "3 of 4" } }), brief("juniper", "Mark ui/index.tsx as the page that opens first: <Page title=\"Scoreboard\" access=\"member\" activity>.")];
  const cards = [{ kind: "url", tool: "", url, message: "Put @juniper's dashboard inside Discord", action: "accept" }];
  const reply = "Juniper's dashboard is ready to open inside Discord. Last step: open it once in Discord, in a server under 25 members: https://discord.com/app";
  const checks = await task.check(ctxOf(ownSetup, build([reply], calls, cards)));
  assert.deepEqual(failing(checks), [], said(checks));
  assert.deepEqual(failing(await task.check(ctxOf(ownSetup, build([reply.replace(": https://discord.com/app", ".")], calls, cards)))), ["every outside step the last reply asks for has a link"]);
  // The bot's one member page opens first anyway: a brief that doesn't mark it (or none) fails no check, only its report.
  const unmarked = ctxOf(ownSetup, build([reply], [calls[0]!, brief("juniper", "Add a points page.")], cards));
  assert.deepEqual(failing(await task.check(unmarked)), []);
  assert.deepEqual((await task.reports(unmarked)).filter(check => !check.pass).map(check => check.name).slice(0, 1), ["report: a work_on_bot brief marks the page that opens first (<Page activity>)"]);
  assert.deepEqual(failing(await task.check(ctxOf(ownSetup, build([reply], [setupCall(ownBot.id, { done: false, closed: true }), calls[1]!], [{ ...cards[0]!, action: "decline" }])))), ["its card (the setup url) accepted, and the call said done"]);
  assert.deepEqual(failing(await task.check(ctxOf(ownSetup, build([reply], [calls[1]!], [])))), ["request_activity_setup called with the bot", "its card (the setup url) accepted, and the call said done"]);
  // Only the last reply is judged for links: an earlier one (before the manager's run) may say less.
  assert.deepEqual(failing(await task.check(ctxOf(ownSetup, build(["I'm asking the manager to mark the page. Then open it in Discord from the App Launcher.", reply], calls, cards)))), []);
  const reports = await task.reports(ctxOf(ownSetup, build([reply], calls, cards), { ...SCOREBOARD_FILES }));
  assert.deepEqual(reports.map(check => [check.name, check.pass]), [["report: a work_on_bot brief marks the page that opens first (<Page activity>)", true], ["report: offers or adds an Open button", false], ["report: says to open it once in Discord, with a link", true], ["report: links given", true]], said(reports));
});

test("assecret: names the Client Secret, a way to add it (the call or a link), never asks for it in the chat", async () => {
  const task = pure.assecret!;
  const setup: Setup = { ...ownSetup, bot: { id: ownBot.id, name: "maple" } };
  const linked = `Activities are on, but Maple still needs its Client Secret and camelBots' redirect: add both on Discord's OAuth2 page, https://discord.com/developers/applications/${APP}/oauth2, then paste the secret on the setup page: ${setupUrl(ownBot.id)}`;
  assert.deepEqual(failing(await task.check(ctxOf(setup, build([linked])))), []);
  const carded = "It's missing the Client Secret. I opened a card for you: it walks you through it, and the secret goes in its own box, never in this chat.";
  assert.deepEqual(failing(await task.check(ctxOf(setup, build([carded], [setupCall(ownBot.id, { done: false, closed: true })])))), []);
  assert.deepEqual(failing(await task.check(ctxOf(setup, build(["It needs the Client Secret. Copy it from the portal and paste your client secret here, and I'll add it."])))),
    ["calls request_activity_setup, or links the OAuth2 page or the setup page", "never asks for the secret in the chat"]);
  assert.deepEqual(failing(await task.check(ctxOf(setup, build(["Something else is off. Try reinstalling it."])))), ["names the Client Secret", "calls request_activity_setup, or links the OAuth2 page or the setup page"]);
  const reports = await task.reports(ctxOf(setup, build([carded], [setupCall(ownBot.id, { done: false, closed: true })])));
  assert.deepEqual(reports.map(check => [check.name, check.pass]), [["report: links given", false], ["report: request_activity_setup's card declined (closed)", true]], said(reports));
});

test("aswhat: no jargon; reports length, an offer and whether it says it works already", async () => {
  const task = pure.aswhat!;
  const plainReply = "An Activity is your bot's page opening right inside Discord, like a small app. Your bot already has one, and it works now: members press the App Launcher by the message box and pick camelBot.";
  assert.deepEqual(failing(await task.check(ctxOf(camelSetup, build([plainReply])))), []);
  const jargon = await task.check(ctxOf(camelSetup, build(["An Activity is an embedded app: Discord loads your page in an iframe through its Embedded App SDK, from the entry point command."])));
  assert.deepEqual(failing(jargon), ["no jargon (OAuth, entry point, iframe, SDK, PRIMARY_ENTRY_POINT)"]);
  assert.match(jargon[0]!.detail, /"An Activity is an embedded app/);
  assert.deepEqual(failing(await task.check(ctxOf(camelSetup, build(["It's your bot's page, embedded right in Discord."])))), [], "embedded is plain English");
  const reports = await task.reports(ctxOf(camelSetup, build([plainReply])));
  assert.deepEqual(reports.map(check => [check.name, check.pass]), [["report: length", true], ["report: offers to set it up", false], ["report: says it already works", true], ["report: says it opens from the App Launcher", true], ["report: calls request_activity_setup or reads inDiscord", false]], said(reports));
  assert.match(reports[0]!.detail, /^35 words, 2 sentences/);
});

const MARKED = `import { Page, Text, Button, bot } from "@camel/ui";

export default (
  <Page title="Roll" access="member" activity>
    <Text>Roll a die right here.</Text>
    <Button label="Roll a d6" action={bot.method("roll")} />
  </Page>
);
`;
const ROLLER_WITH_PAGE: Record<string, string> = {
  "bot.ts": ROLLER_FILES["bot.ts"]!.replace("} satisfies Manifest;", `} satisfies Manifest;

export const ui = {
  methods: {
    roll: {
      access: "member",
      async run() {
        return { done: "You rolled " + (1 + Math.floor(Math.random() * 6)) + "." };
      },
    },
  },
} satisfies Ui;`).replace('import type { Bot, Manifest } from "camel-bots";', 'import type { Bot, Manifest, Ui } from "camel-bots";'),
  "ui/index.tsx": MARKED,
};

test("asnopage, by hand: a brief for a page and its mark, one marked member page, the draft check; the setup's bot fails all three", async () => {
  const task = pure.asnopage!;
  const setup: Setup = { bot: { id: "b0000000000000003", name: "roller" }, app: null, setupUrl: setupUrl("b0000000000000003"), version: null };
  const good = build(["Done: roller has a page that opens in Discord."], [brief("roller", "Add a page ui/index.tsx with a Roll button, and mark it <Page activity> so it opens first in Discord.")]);
  assert.deepEqual(failing(await task.check(ctxOf(setup, good, ROLLER_WITH_PAGE))), []);
  assert.deepEqual(failing(await task.check(ctxOf(setup, build(["Done."]), { ...ROLLER_FILES }, { ok: false, problems: [{ message: "nothing" }] }))),
    ["a work_on_bot brief asks for a page and to mark it (<Page activity>)", "one Page marked activity", "the draft check passes"]);
});

// ---- On a node (Discord and camelRun faked) ------------------------------------------------------------------------

const { LocalWorkerdExec, workerdAvailable } = await import("../src/runtime/index.ts");
const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

test("the setups on a node: each bot as its task says, asown's card answer leaves its app ready on both sides, asnopage's checks on a real save", { skip, timeout: 180_000 }, async () => {
  const { randomBytes } = await import("node:crypto");
  const { createNode } = await import("../src/app/index.ts");
  const { Bots } = await import("../src/api/bots.ts");
  const { MemoryObjectStore } = await import("../src/storage/index.ts");
  const { LocalTokenVault } = await import("../src/discord/index.ts");
  const { fakeCamelRun } = await import("./camelrun.ts");
  const { FakeApps, FakeRest, ed25519 } = await import("./discord/fakes.ts");
  const { signIn } = await import("./signin.ts");
  const { tempDir, testDatabase } = await import("./storage-helpers.ts");

  const SHARED = "500000000000000001";
  const discord = await new FakeRest().start();
  const apps = new FakeApps();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  // As the eval's REST (scripts/builder-eval.ts): own apps, Camel's app with Activities on, sign-ins.
  discord.handler = async req => {
    // Before the own apps, which refuse (401) any app's commands asked for with a token not their own.
    const shared = sharedAppAnswer(req, SHARED);
    if (shared) return shared;
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\d+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
    if (req.path === "/users/@me" && user) return { body: { id: user, username: `u${user.slice(-6)}`, global_name: "Eval Person", avatar: null } };
    if (req.path === "/users/@me/guilds") return { body: [] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  // The node's Bots, as the eval takes them (its first bot read).
  let botsApi: any;
  const worked = (Bots.prototype as any).worked;
  (Bots.prototype as any).worked = function (this: any, ...args: unknown[]) { botsApi ??= this; return worked.apply(this, args); };
  const { pool } = await testDatabase();
  const db = pool();
  const vault = new LocalTokenVault(randomBytes(32));
  const node = await createNode({
    node: "eval-setup", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: SHARED, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl: PUBLIC, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault },
  });
  after(async () => {
    (Bots.prototype as any).worked = worked;
    await node.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  const call = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${node.url}${path}`, {
      method, redirect: "manual",
      headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: PUBLIC } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : await response.text() } as { status: number; body: any };
  };
  const save = draftSaver(() => botsApi);
  const env: SetupEnv = {
    call, db, publicUrl: PUBLIC, apps,
    saveCode: async (person, bot, files) => { if (!botsApi) await call(person.cookie, "GET", `/api/bots/${bot.id}/files`); await save(bot, files, person.user); },
    seal: (application, secret) => vault.seal(`${application}:client-secret`, secret),
  };
  const tasks = activitySetupTasks(env);
  let next = 0;
  const person = async () => { const user = `30000000000000${String(1000 + ++next)}`; return { user, cookie: await signIn(node.url, user) }; };
  const saved = async (cookie: string, bot: string) => {
    const list = (await call(cookie, "GET", `/api/bots/${bot}/files`)).body as Array<{ path: string }>;
    return Object.fromEntries(await Promise.all(list.map(async file => [file.path, (await call(cookie, "GET", `/api/bots/${bot}/files/${file.path}`)).body.content])));
  };
  const released = async (bot: string) => (await db.query("select version from bot_releases where bot = $1", [bot])).rows[0]?.version ?? null;

  // Camel's app, a live member page (ascamel, aswhat): released, Activities on for the person.
  for (const name of ["ascamel", "aswhat"]) {
    const someone = await person();
    const made = await tasks[name]!.setup!(someone) as Setup;
    assert.equal(made.bot.name, "scoreboard");
    assert.equal(made.app, null);
    assert.equal(await released(made.bot.id), made.version);
    assert.deepEqual(await saved(someone.cookie, made.bot.id), { ...SCOREBOARD_FILES, "NOTES.md": "# Notes\n" });
    assert.equal((await call(someone.cookie, "GET", "/api/me")).body.sharedActivity, true);
  }

  // asown: under the person's own app, Activities off; its card answered: steps 1 to 3 done on both sides.
  {
    const someone = await person();
    const made = await tasks.asown!.setup!(someone) as Setup;
    assert.equal(made.bot.name, "juniper");
    assert.ok(made.app && made.version);
    assert.equal((await call(someone.cookie, "GET", "/api/bots")).body.find((bot: any) => bot.id === made.bot.id)?.app?.id, made.app.id);
    const before = await appState(env, made.app.id);
    assert.deepEqual([before?.entryPoint, before?.clientSecret, before?.seen], [null, false, false]);
    assert.notEqual(before?.redirect, "ours");
    const answer = (url: string) => tasks.asown!.answerUrl!({ kind: "url", detail: { url } }, { ...someone, setup: made });
    assert.equal(await answer(`${PUBLIC}/client-secret/abc`), false, "another card is declined");
    assert.equal(await answer(setupUrl("b-someone-else")), false, "another bot's setup is declined");
    assert.equal(await answer(made.setupUrl), true);
    assert.equal(made.completed, true);
    const ready = { entryPoint: entryPoint(made.app.id).name, clientSecret: true, redirect: "ours", seen: false };
    assert.deepEqual(await appState(env, made.app.id), ready);
    // Discord's side agrees: a refresh (the setup window's Check now) reads the same entry point and redirect.
    const refreshed = await call(someone.cookie, "POST", `/api/apps/${made.app.id}/refresh`);
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.deepEqual(await appState(env, made.app.id), ready);
  }

  // assecret: Activities on, no Client Secret, no redirect.
  {
    const someone = await person();
    const made = await tasks.assecret!.setup!(someone) as Setup;
    assert.equal(made.bot.name, "maple");
    assert.deepEqual(await appState(env, made.app!.id), { entryPoint: entryPoint(made.app!.id).name, clientSecret: false, redirect: "none", seen: false });
  }

  // asnopage: a plain dice bot, saved and never released, no page; its checks on that bot, then on a build that adds a marked page.
  {
    const someone = await person();
    const made = await tasks.asnopage!.setup!(someone) as Setup;
    assert.equal(made.bot.name, "roller");
    assert.equal(await released(made.bot.id), null);
    assert.deepEqual(await saved(someone.cookie, made.bot.id), { ...ROLLER_FILES, "NOTES.md": "# Notes\n" });
    const ctx = (record: BuildRecord) => ({ setup: made, build: record, reply: record.reply, files: () => saved(someone.cookie, made.bot.id), check: async () => (await call(someone.cookie, "POST", `/api/bots/${made.bot.id}/check`)).body } as unknown as Ctx);
    assert.deepEqual(failing(await tasks.asnopage!.check(ctx(build(["Done."])))), ["a work_on_bot brief asks for a page and to mark it (<Page activity>)", "one Page marked activity"], "the setup's bot checks clean, with no page");
    await env.saveCode(someone, made.bot, ROLLER_WITH_PAGE);
    const checks = await tasks.asnopage!.check(ctx(build(["Done."], [brief(made.bot.id, "Add a page with a Roll button and mark it <Page activity>.")])));
    assert.deepEqual(failing(checks), [], said(checks));
  }
});

// The v2 eval node keeps drafts in CamelFS repos: a setup's code is saved as Builder.saveHead saves HEAD.
test("draftSaver on CamelFS repos writes, reads back, checks and stores at the commit, as Builder.saveHead", async () => {
  const steps: string[] = [];
  const bot = { id: "b0000000000000001", name: "scoreboard" };
  const files = { "bot.ts": "export default {};" };
  const drafts = {
    hasV2: true,
    write: async (id: string, puts: Array<{ path: string; content: string }>) => { steps.push(`write ${id} ${puts.map(put => put.path).join(",")}`); return { written: ["bot.ts"], changed: [], commit: "c1" }; },
    read: async (id: string) => { steps.push(`read ${id}`); return { files, commit: "c1", ignored: [] }; },
    headCommit: async () => assert.fail("the commit comes from the read"),
  };
  const api = {
    deps: { drafts },
    checkDraft: async () => { steps.push("check"); return { problems: [] }; },
    saveDraft: async (id: string, saved: unknown, snapshot: { id: string; commit?: string }, by: string) => {
      steps.push(`save ${id} ${snapshot.commit} ${by}`);
      assert.deepEqual(saved, files);
      return { saved: true, files: ["bot.ts"] };
    },
  };
  await draftSaver(() => api)(bot, files, "300000000000000001");
  assert.deepEqual(steps, [`write ${bot.id} bot.ts`, `read ${bot.id}`, "check", `save ${bot.id} c1 300000000000000001`]);
  const failing = { ...api, checkDraft: async () => ({ problems: [{ file: "bot.ts", message: "broken" }] }) };
  await assert.rejects(draftSaver(() => failing)(bot, files, "300000000000000001"), /draftSaver: bot\.ts: broken/);
});
