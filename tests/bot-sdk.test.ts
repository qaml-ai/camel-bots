// The bot SDK's types (src/runtime/bot-sdk.d.ts) against the contract's (src/types.ts), and `check`'s typechecking.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { TEMPLATE } from "../src/api/bots.ts";
import { readFileSync } from "node:fs";
import { typecheck } from "../src/runtime/build.ts";

test("the SDK's types are the contract's, as a bot sees them", () => {
  const sdk = fileURLToPath(new URL("../src/runtime/bot-sdk.d.ts", import.meta.url));
  const types = fileURLToPath(new URL("../src/types.ts", import.meta.url));
  const probe = fileURLToPath(new URL("./bot-sdk-probe.ts", import.meta.url));
  const source = `
    import type * as Host from ${JSON.stringify(types)};
    import type * as Sdk from "camel-bots";
    type Same<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false;
    type Visible<K> = Extract<Host.BotVisibleEvent, { kind: K }>;
    type WithoutFiles<M> = M extends unknown ? Omit<M, "files"> : never;
    // The host's call is plain data; the sandbox adds refuse to the call a handler gets.
    export const pageCall: Same<Host.PageCall, Omit<Sdk.PageCall, "refuse">> = true;
    export const pageSchema: Same<Host.JsonSchema, Sdk.JsonSchema> = true;
    export const pageSpec: Same<Host.PageHandlerSpec, Sdk.PageHandlerSpec> = true;
    export const botRoleArgs: Same<Parameters<Host.BotHost["discord"]["botRole"]>, Parameters<Sdk.Ctx["discord"]["botRole"]>> = true;
    export const botRoleResult: Same<Awaited<ReturnType<Host.BotHost["discord"]["botRole"]>>, Awaited<ReturnType<Sdk.Ctx["discord"]["botRole"]>>> = true;
    export const checks: [
      // Files cross as handles: the host gets their bytes.
      Same<WithoutFiles<Host.OutgoingMessage>, WithoutFiles<Sdk.OutgoingMessage>>,
      Same<Host.LayoutComponent, Sdk.LayoutComponent>,
      Same<Host.ImageRequest["size"] | Host.ImageRequest["quality"], Sdk.ImageRequest["size"] | Sdk.ImageRequest["quality"]>,
      // tools and ui come from their exports, never the author-written manifest.
      Same<Omit<Host.BotManifest, "tools" | "ui">, Sdk.Manifest>,
      Same<Host.BotAgentConfig, Sdk.AgentConfig>,
      Same<Visible<"agent">, Sdk.AgentEvent>,
      Same<Host.ToolEvent["call"] & Pick<Host.ToolEvent, "guild" | "channel" | "user">, Sdk.ToolCall>,
      Same<Host.AgentSendOptions["data"], Sdk.AgentSendOptions["data"]>,
      Same<Visible<"message">, Sdk.MessageEvent>,
      Same<Visible<"command">, Sdk.CommandEvent>,
      Same<Visible<"interaction">, Sdk.InteractionEvent>,
      Same<Visible<"feed">, Sdk.FeedEvent>,
      Same<Visible<"configChanged">, Sdk.ConfigChangedEvent>,
      Same<Awaited<ReturnType<NonNullable<Host.BotHost["config"]>>>, Host.ConfigValues>,
      Same<Host.Feeds, Sdk.Feeds>,
      Same<Visible<"schedule">, Sdk.ScheduleEvent>,
      Same<Visible<"reaction">, Sdk.ReactionEvent>,
      Same<Visible<"member">, Sdk.MemberEvent>,
      Same<Visible<"voice">, Sdk.VoiceEvent>,
      Same<Visible<"boost">, Sdk.BoostEvent>,
      Same<Visible<"audit">, Sdk.AuditEvent>,
      Same<Visible<"recording">, Sdk.RecordingEvent>,
      Same<Host.VoiceRecording, Awaited<ReturnType<Sdk.Ctx["voice"]["record"]["stop"]>>>,
      Same<Host.AuditEntry, Sdk.AuditEntry>,
      Same<Host.ServerInfo, Awaited<ReturnType<Sdk.Ctx["discord"]["getServer"]>>>,
      Same<Host.Invite[], Awaited<ReturnType<Sdk.Ctx["discord"]["listInvites"]>>>,
      Same<Host.MemberListOptions, NonNullable<Parameters<Sdk.Ctx["discord"]["listMembers"]>[1]>>,
      Same<Host.AuditLogOptions, NonNullable<Parameters<Sdk.Ctx["discord"]["fetchAuditLog"]>[1]>>,
      Same<Host.SqlValue, Sdk.SqlValue>,
      Same<Host.Transcript, Sdk.Transcript>,
      Same<Awaited<ReturnType<NonNullable<Host.BotHost["commandPrefix"]>>>, Sdk.Ctx["commandPrefix"]>,
      Same<Awaited<ReturnType<NonNullable<Host.BotHost["othersServer"]>>>, Sdk.Ctx["othersServer"]>,
      Same<Awaited<ReturnType<Host.BotHost["ai"]>>, Awaited<ReturnType<Sdk.Ctx["ai"]>>>,
      Same<Awaited<ReturnType<Host.BotHost["sql"]["exec"]>>, Awaited<ReturnType<Sdk.Sql["exec"]>>>,
      Same<Parameters<Host.BotHost["schedule"]["every"]>, Parameters<Sdk.Ctx["schedule"]["every"]>>,
      // A Date crosses as its ISO string.
      Same<Parameters<Host.BotHost["schedule"]["at"]>, [string, Exclude<Parameters<Sdk.Ctx["schedule"]["at"]>[1], Date>, Sdk.Json?]>,
      Same<Host.Json, Sdk.Json>,
      Same<Omit<Host.ThreadOptions, "post">, Omit<Sdk.ThreadOptions, "post">>,
      Same<WithoutFiles<Exclude<NonNullable<Host.ThreadOptions["post"]>, string>>, WithoutFiles<Exclude<NonNullable<Sdk.ThreadOptions["post"]>, string>>>,
      Same<Host.ChannelOptions, Sdk.ChannelOptions>,
      Same<Host.FetchedMessage, Sdk.FetchedMessage>,
      Same<Host.PinnedMessage, Sdk.PinnedMessage>,
      Same<Host.MessageSticker, Sdk.MessageSticker>,
      Same<Host.ServerEmoji, Sdk.ServerEmoji>,
      Same<Host.ServerSticker, Sdk.ServerSticker>,
      Same<Host.ScheduledEvent, Sdk.ScheduledEvent>,
      Same<Host.ThreadEdit, Parameters<Sdk.Ctx["discord"]["editThread"]>[1]>,
      Same<Parameters<Host.BotHost["discord"]["addMember"]>, Parameters<Sdk.Ctx["discord"]["addMember"]>>,
      Same<Host.FetchOptions, NonNullable<Parameters<Sdk.Ctx["discord"]["fetchMessages"]>[1]>>,
      Same<Host.ChannelPermissions, Sdk.ChannelPermissions>,
      Same<Host.PermissionTarget, Parameters<Sdk.Ctx["discord"]["setPermissions"]>[1]>,
      Same<Host.RolePermission, Sdk.RolePermission>,
      Same<Host.RoleOptions, Sdk.RoleOptions>,
      Same<Host.RoleEdit, Parameters<Sdk.Ctx["discord"]["editRole"]>[1]>,
      Same<Host.GuildRole, Sdk.GuildRole>,
      Same<Host.GuildMember | null, Awaited<ReturnType<Sdk.Ctx["discord"]["fetchMember"]>>>,
      Same<Awaited<ReturnType<Host.BotHost["discord"]["memberPermissions"]>>, Awaited<ReturnType<Sdk.Ctx["discord"]["memberPermissions"]>>>,
      Same<Host.ChannelInfo[], Awaited<ReturnType<Sdk.Ctx["discord"]["listChannels"]>>>,
      Same<Host.ModerationOptions, Sdk.ModerationOptions>,
      Same<Host.BanOptions, NonNullable<Parameters<Sdk.Ctx["discord"]["ban"]>[2]>>,
      // A Date crosses as its ISO string.
      Same<Parameters<Host.BotHost["discord"]["timeout"]>[2], Exclude<Parameters<Sdk.Ctx["discord"]["timeout"]>[2], Date>>,
      Same<Parameters<Host.BotHost["discord"]["addRole"]>, [Snowflake, Snowflake, Snowflake, Sdk.ModerationOptions]>,
      // And it tells shapes apart.
      Same<Host.OutgoingMessage, Sdk.Embed>,
    ] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true,
      true, true, true, true, true, true, true, true, true, true, true, true,
      true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, false];
    type Snowflake = string;`;
  const host = ts.createCompilerHost({});
  const read = host.readFile.bind(host);
  host.readFile = name => name === probe ? source : read(name);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, language) => name === probe ? ts.createSourceFile(name, source, language) : getSourceFile(name, language);
  host.fileExists = (exists => (name: string) => name === probe || exists(name))(host.fileExists.bind(host));
  const program = ts.createProgram([sdk, probe], {
    strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true, lib: ["lib.es2023.d.ts"], types: [],
  }, host);
  const problems = ts.getPreEmitDiagnostics(program).filter(diagnostic => diagnostic.file?.fileName === probe)
    .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  assert.deepEqual(problems, []);
});

test("a voice bot typechecks: Discord and Voice interfaces keep speech, audio and recording files", async () => {
  const source = `
    import type { Bot, Discord, Voice, VoiceAudio, VoiceOutput, VoiceRecording, Manifest } from "camel-bots";
    export const manifest = { listen: true, speak: true, playAudio: true, recordVoice: true, commands: [{ name: "stop", description: "Stop recording" }] } satisfies Manifest;
    export default {
      async command(event, ctx) {
        const discord: Discord = ctx.discord;
        const voice: Voice = ctx.voice;
        const output: VoiceOutput = voice;
        await discord.send(event.channel, "Recording starts now");
        await voice.join();
        await ctx.voice.say("Recording starts now");
        await output.prompt("Welcome everyone");
        await ctx.voice.record.start({ tracks: "speakers", maxMinutes: 30 });
        const rec: VoiceRecording = await ctx.voice.record.stop();
        await voice.play(rec.files[0]!);
        const audio: VoiceAudio = await voice.audio.state();
        await voice.audio.volume(audio.volume);
        const { text } = await ctx.transcribe(rec.files[0]!);
        await ctx.ai({ prompt: "Summarize", audio: rec.files });
        await ctx.reply({ content: text, files: rec.files });
      },
      async recording(event, ctx) { await ctx.reply({ content: event.recording.endedBy, files: event.recording.files }); },
    } satisfies Bot;`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
});

test("server configuration declarations and scoped change notifications typecheck against the SDK", async () => {
  const source = `
    import type { Bot, Manifest } from "camel-bots";
    export const manifest = { config: {
      greeting: { type: "text", label: "Greeting", default: "Hello", scope: "guild" },
      enabled: { type: "boolean", label: "Enabled", default: true, scope: "bot" },
      logs: { type: "channel", label: "Logs", default: "", channelTypes: ["text", "announcement"], empty: "No logs" },
      watched: { type: "channels", label: "Watched", default: [], max: 5 },
      staff: { type: "role", label: "Staff", default: "" },
      pinged: { type: "roles", label: "Pinged", default: [] },
      every: { type: "duration", label: "Every", default: 600000, min: 60000 },
      zone: { type: "timezone", label: "Zone", default: "UTC" },
      motto: { type: "text", label: "Motto", default: "", max: 100 }
    } } satisfies Manifest;
    export default {
      configChanged(event, ctx) {
        const scope: "bot" | "guild" = event.scope;
        const guild: string | null = event.guild;
        const revision: number = event.baseRevision;
        // A channels or roles setting's value is an array of ids.
        const value: string | number | boolean | string[] = ctx.config.greeting;
        ctx.log(scope, guild, revision, value);
      }
    } satisfies Bot;
  `;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
});

test("check typechecks a bot against the SDK, quickly, with no DOM and no Node", async () => {
  assert.deepEqual(await typecheck({ "bot.ts": TEMPLATE }), []);
  const source = `
    import type { Bot, Manifest } from "camel-bots";
    import { greet } from "./lib";
    export const manifest = { commands: [{ name: "hi", description: "Hi", options: [{ name: "n", description: "N", type: "integer" }] }] } satisfies Manifest;
    export default {
      async command(event, ctx) {
        const [row] = await ctx.sql.query<{ n: number }>("select 1 as n");
        await ctx.reply({ content: greet(String(row.n + Number(event.options.n))), ephemeral: true });
        const count = await ctx.kv.get<number>("count");
        await ctx.kv.set("count", (count ?? 0) + 1);
      },
      async interaction(event, ctx) { if (event.message) { await ctx.discord.edit(event.message.id, "edited"); await ctx.discord.delete(event.message.id); } },
    } satisfies Bot;`;
  const lib = { "lib.ts": "export const greet = (name: string): string => `hi ${name}`;", "notes.js": "export const x = y;" };
  const started = performance.now();
  assert.deepEqual(await typecheck({ "bot.ts": source, ...lib }), []);
  const broken = source
    .replace("row.n + ", "row.m + ")
    .replace(`await ctx.reply({`, `setTimeout(() => {}, 1); process.exit(1); document.title; await ctx.reply({`)
    .replace(`await ctx.kv.set("count", (count ?? 0) + 1);`, `await ctx.kv.set("count", () => 1);`)
    .replace(`type: "integer"`, `type: "float"`);
  const problems = await typecheck({ "bot.ts": broken, ...lib });
  assert.deepEqual(problems.map(problem => [problem.line, problem.message.split("\n")[0].replace(/\. (Do|Try) .*/, "")]), [
    [4, `Type '"float"' is not assignable to type '"string" | "number" | "boolean" | "integer" | "user" | "channel" | "role" | "mentionable" | "attachment"'.`],
    [8, "Cannot find name 'setTimeout'."],
    [8, "Cannot find name 'process'"],
    [8, "Cannot find name 'document'"],
    [8, "Property 'm' does not exist on type '{ n: number; }'."],
    [10, "Argument of type '() => number' is not assignable to parameter of type 'Json'."],
  ]);
  assert.ok(problems.every(problem => problem.file === "bot.ts"));
  assert.ok(performance.now() - started < 1_000, `${Math.round(performance.now() - started)} ms`);
});

test("the manifest's dmChat (chatting in DMs with the camel app) is a boolean, and the SDK says what it does", async () => {
  const source = `
    import type { Bot, Manifest } from "camel-bots";
    export const manifest = { dmChat: true } satisfies Manifest;
    export default { async message(event, ctx) { if (!event.guild) await ctx.reply("hi in DMs"); } } satisfies Bot;`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
  const problems = await typecheck({ "bot.ts": source.replace("dmChat: true", `dmChat: "on"`) });
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0]!.message, /Type 'string' is not assignable to type 'boolean \| undefined'/);
  const sdk = readFileSync(new URL("../src/runtime/bot-sdk.d.ts", import.meta.url), "utf8");
  assert.match(sdk, /dmChat\?: boolean;/);
  assert.match(sdk, /Talk to/);
});

test("a Chat in DMs button (dm: true) needs no label or customId, takes no url or form, and its click says dmOpened", async () => {
  const source = `
    import type { Bot, Manifest } from "camel-bots";
    export const manifest = { dmChat: true } satisfies Manifest;
    export default {
      async message(event, ctx) {
        await ctx.reply({ content: "The tavern is quiet.", components: [{ type: "row", components: [{ type: "button", dm: true }, { type: "button", dm: true, label: "Talk privately", customId: "scene", style: "secondary" }] }] });
        await ctx.reply({ layout: [{ type: "section", text: "Aria waits.", accessory: { type: "button", dm: true } }] });
      },
      async interaction(event, ctx) {
        const opened: true | undefined = event.dmOpened;
        if (opened && event.user) await ctx.discord.dm(event.user.id, "Where were we?");
      },
    } satisfies Bot;`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
  for (const [wrong, pattern] of [
    [`{ type: "button", dm: true }`, `{ type: "button", dm: true, url: "https://x.test" }`],
    [`{ type: "button", dm: true }`, `{ type: "button", dm: true, modal: "apply" }`],
    // A plain button still needs its label.
    [`{ type: "button", dm: true }`, `{ type: "button", customId: "x" }`],
  ].map(([from, to]) => [source.replace(from!, to!), to])) {
    assert.ok((await typecheck({ "bot.ts": wrong! })).length > 0, pattern);
  }
  const sdk = readFileSync(new URL("../src/runtime/bot-sdk.d.ts", import.meta.url), "utf8");
  assert.match(sdk, /export interface DmButton \{ type: "button"; dm: true;/);
  assert.match(sdk, /dmOpened\?: true;/);
});

test("layout messages typecheck, and the SDK catches mixing them with content, a misplaced component, or a misspelt field", async () => {
  const source = `
    import type { Bot, LayoutComponent, OutgoingMessage } from "camel-bots";
    const panel = (open: number): LayoutComponent[] => [{ type: "container", accentColor: 0x5865f2, components: [
      { type: "section", text: ["## Tickets", \`\${open} open\`], accessory: { type: "button", customId: "open", label: "Open", style: "success" } },
      { type: "separator", spacing: "large" },
      { type: "gallery", items: [{ url: "attachment://chart.png", description: "This week" }] },
      { type: "row", components: [{ type: "select", customId: "topic", disabled: false, options: [{ label: "Bug", value: "bug", emoji: "🐛", default: true }, { label: "VIP", value: "vip", emoji: "<:crown:123456789012345678>" }] }] },
      { type: "file", url: "attachment://log.txt", spoiler: true },
    ] }, { type: "text", content: "-# updated hourly" }];
    export const manifest = {
      modals: {
        ticket: {
          title: "New ticket",
          fields: [
            { id: "cat", label: "Category", type: "select", options: [{ label: "Support", value: "support", emoji: "📁", default: true }] },
            { id: "prio", label: "Priority", type: "radio", options: [{ label: "Low", value: "low" }, { label: "High", value: "high" }] },
          ],
        },
      },
    } satisfies import("camel-bots").Manifest;
    export default {
      async command(event, ctx) {
        const files = [{ name: "chart.png", data: new Uint8Array([1]) }, { name: "log.txt", data: "aGk=" }];
        const { id } = await ctx.discord.send(event.channel, { layout: panel(1), files });
        await ctx.discord.edit(id, { layout: panel(2), files });
        let message: OutgoingMessage = {};
        message.content = "still a content message";
        await ctx.reply({ layout: [{ type: "text", content: "done" }], ephemeral: true });
      },
    } satisfies Bot;`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
  const fails = async (from: string, to: string, pattern: RegExp) => {
    const problems = await typecheck({ "bot.ts": source.replace(from, to) });
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0]!.message, pattern);
  };
  await fails(`{ layout: [{ type: "text", content: "done" }], ephemeral: true }`, `{ layout: [{ type: "text", content: "done" }], content: "and text" }`, /is not assignable to type 'undefined'/);
  await fails(`{ type: "separator", spacing: "large" }`, `{ type: "thumbnail", url: "https://x.test/a.png" }`, /"thumbnail"/);
  await fails(`accentColor: 0x5865f2`, `accent_color: 0x5865f2`, /'accent_color' does not exist/);
  await fails(`{ label: "Low", value: "low" }`, `{ label: "Low", value: "low", emoji: "🔥" }`, /'emoji' does not exist/);
});

test("the builder's example module typechecks as it is", async () => {
  const docs = readFileSync(new URL("../docs/guides.md", import.meta.url), "utf8");
  const example = /```ts\n(import type \{ Bot, Manifest, Tools \}[\s\S]*?)```/.exec(docs)![1];
  assert.deepEqual(await typecheck({ "bot.ts": example }), []);
});

test("ctx.decide's answers are typed by their questions, single and batch", async () => {
  const source = `
    import type { Bot, Questions } from "camel-bots";
    const shared = { spam: { type: "noul", instructions: "This message is spam." } } satisfies Questions;
    export default {
      async message(event, ctx) {
        const { answers } = await ctx.decide({ state: event.message.content, questions: {
          spam: { type: "noul", instructions: "This message is spam." },
          topic: { type: "choice", instructions: "The topic.", criteria: { billing: "payments", bug: "something broken", other: "" } },
          toxicity: { type: "score", instructions: "How abusive.", criteria: ["not at all", "rude", "hateful"] },
        } });
        const spam: number = answers.spam.noul;
        const topic: "billing" | "bug" | "other" = answers.topic.choice;
        const level: number = answers.toxicity.score + answers.topic.probabilities.bug + spam;
        const { results } = await ctx.decide({ items: ["a", "b"].map(state => ({ state, questions: shared })) });
        for (const result of results) if (!result.error && result.answers.spam.noul > 0.9 && topic && level >= 0) await ctx.reply("spam");
        await ctx.decide({ state: { author: "alex", text: "hi" }, questions: shared });
      },
    } satisfies Bot;`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
  for (const [from, to] of [
    ["answers.topic.choice", "answers.topic.noul"],
    ['"bug" | "other" = answers', '"bug" | "nope" = answers'],
    [`type: "noul", instructions: "This message is spam." },\n          topic`, `type: "yesno", instructions: "This message is spam." },\n          topic`],
    ["result.answers.spam.noul", "result.answers.ham.noul"],
  ] as const) {
    assert.ok(source.includes(from), from);
    assert.ok((await typecheck({ "bot.ts": source.replace(from, to) })).length > 0, to);
  }
});

test("the support agent and draw bot examples typecheck against the SDK (tsconfig leaves them to this)", async () => {
  for (const example of ["support-agent", "draw-bot"]) {
    const source = readFileSync(new URL(`../examples/${example}/bot.ts`, import.meta.url), "utf8");
    assert.deepEqual(await typecheck({ "bot.ts": source }), [], example);
  }
});

test("the ctx.decide moderation bot (examples/decide-moderation, which tsconfig leaves to this) typechecks against the SDK", async () => {
  const code = readFileSync(new URL("../examples/decide-moderation/bot.ts", import.meta.url), "utf8");
  assert.deepEqual(await typecheck({ "bot.ts": code.replace("<mod-log channel id>", "200000000000000002") }), []);
});

test("the decide guide's exact shapes (single and items) typecheck, answers as the comments say", async () => {
  const guide = readFileSync(new URL("../docs/guides.md", import.meta.url), "utf8");
  const section = guide.split(/^## /m).find(part => part.startsWith("Deciding with ctx.decide"))!;
  const shapes = [...section.matchAll(/```ts\n([\s\S]*?)```/g)].map(block => block[1]!).find(block => block.includes("{ items: ["));
  assert.ok(shapes, "the guide shows the shapes");
  assert.match(shapes, /\{ items: \[/);
  assert.match(shapes, /→ \{ results: \[\{ answers:/);
  const code = `import type { Bot, Questions } from "camel-bots";
const RULES = { spam: { type: "noul", instructions: "Spam." } } satisfies Questions;
export default {
  async message(event, ctx) {
    ${shapes}
    const { answers } = await ctx.decide({ state: "x", questions: { topic: { type: "choice", instructions: "t", criteria: { a: "", b: "" } }, urgency: { type: "score", instructions: "u", criteria: ["low", "high"] } } });
    const choice: "a" | "b" = answers.topic.choice; const p: number = answers.topic.probabilities.a + answers.urgency.score + answers.urgency.probabilities[0]!;
    const { results } = await ctx.decide({ items: [{ state: "x", questions: RULES }] });
    const first = results[0]!;
    if (!first.error) ctx.log(first.answers.spam.noul, choice, p);
  },
} satisfies Bot;
`;
  assert.deepEqual(await typecheck({ "bot.ts": code }), []);
});

test("games has its own typed namespace and normalized result", async () => {
  const source = `import type { Bot, Games, GameStatus } from "camel-bots";
    export const manifest = {};
    export default { async message(event, ctx) {
      const games: Games = ctx.games;
      const status: GameStatus = await games.status({ kind: "minecraft", host: "play.example.com" });
      await ctx.reply(String(status.players.online));
    } } satisfies Bot;`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
  assert.ok((await typecheck({ "bot.ts": source.replace('kind: "minecraft"', 'kind: "unsupported"') })).length > 0);
});

test("page handlers typecheck with trusted call context and @camel/ui props", async () => {
  const source = `import type { Ui, PageCall } from "camel-bots";
    import { Page, Section, Text, Stat, Table, List, Chart, Form, Field, Button, Tabs, Tab, Image, Settings, bot, config } from "@camel/ui";
    // A helper that says no takes the call by the name a handler's call has: PageCall.
    const staffOnly = (call: PageCall) => { if (call.rights === "member") call.refuse("You need Manage Server"); };
    export const ui = { data: { count: { access: "member", input: { type: "object" }, async run(args, ctx, call) {
      const trusted: PageCall = call;
      const rows = await ctx.sql.query("select count(*) as count from users where guild = ?", trusted.guild.id);
      return { count: Number(rows[0].count) };
    } } }, methods: { join: { async run(args, ctx, call) { staffOnly(call); await ctx.kv.set(call.user.id, true); return null; } } } } satisfies Ui;
    Page({ title: config.title, access: "member", refresh: "off", children: [
      Section({ columns: 2, title: "Stats", children: Text({ tone: "muted", size: "sm", format: "number", children: bot.data("count") }) }),
      Stat({ label: "Users", value: 1, hint: "Today", format: "number" }),
      Table({ of: bot.data("count"), columns: [{ key: "count", label: "Count", align: "end", format: "number" }], numbered: true, empty: "None", limit: 10 }),
      List({ of: bot.data("count"), children: row => Text({ children: row.count }) }),
      Chart({ of: bot.data("count"), kind: "bar", x: "day", y: ["count"], label: "Users", format: "number" }),
      Form({ action: bot.method("join"), submit: "Join", confirm: "Sure?", args: {}, children: Field({ name: "name", label: "Name", type: "text", default: "", choices: [], min: 0, max: 10, multiline: true, required: true }) }),
      Button({ action: bot.method("join"), label: "Join", tone: "danger", args: {}, confirm: "Sure?" }),
      Tabs({ children: Tab({ title: "One" }) }), Image({ src: "https://cdn.discordapp.com/x", alt: "Image", width: 10, height: 10 }), Settings({ fields: ["title"] })
    ] });`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
  // JSX stays out of the backend typecheck; the page compiler owns its diagnostics.
  assert.deepEqual(await typecheck({ "bot.ts": "export default {};", "ui/index.tsx": "deliberately invalid JSX" }), []);
});

test("@camel/ui prop names and required props match the page compiler's component table", () => {
  const parse = (path: string) => ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const compiler = parse("../src/shared/pages/compile.ts");
  const sdk = parse("../src/runtime/bot-sdk.d.ts");
  const rules = compiler.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations]).find(node => node.name.getText(compiler) === "RULES")!.initializer! as ts.ObjectLiteralExpression;
  const ui = sdk.statements.find(node => ts.isModuleDeclaration(node) && node.name.getText(sdk) === '"@camel/ui"') as ts.ModuleDeclaration;
  const interfaces = (ui.body as ts.ModuleBlock).statements.filter(ts.isInterfaceDeclaration);
  for (const component of rules.properties as ts.NodeArray<ts.PropertyAssignment>) {
    const name = component.name.getText(compiler);
    const table = (component.initializer as ts.ObjectLiteralExpression).properties.find(node => ts.isPropertyAssignment(node) && node.name.getText(compiler) === "props") as ts.PropertyAssignment;
    const props = (table.initializer as ts.ObjectLiteralExpression).properties as ts.NodeArray<ts.PropertyAssignment>;
    const type = interfaces.find(node => node.name.text === `${name}Props`)!;
    assert.ok(type, name);
    const members = type.members.filter(ts.isPropertySignature).filter(node => node.name.getText(sdk) !== "children");
    assert.deepEqual(members.map(node => node.name.getText(sdk)).sort(), props.map(node => node.name.getText(compiler)).sort(), name);
    for (const prop of props) {
      const required = ts.isObjectLiteralExpression(prop.initializer) && prop.initializer.properties.some(node => ts.isPropertyAssignment(node) && node.name.getText(compiler) === "required" && node.initializer.kind === ts.SyntaxKind.TrueKeyword);
      const member = members.find(node => node.name.getText(sdk) === prop.name.getText(compiler))!;
      assert.equal(!member.questionToken, required, `${name}.${prop.name.getText(compiler)}`);
    }
  }
});

test("efficiency primitives (ctx.timeLeftMs, ctx.sql.batch, ctx.shared.sql.batch, scope: 'guild' schedules) typecheck cleanly", async () => {
  const source = `
    import type { Bot, Manifest, SqlBatchResult, SqlBatchStatement } from "camel-bots";
    export const manifest = {
      storage: "server",
      schedules: [{ name: "guild_sync", every: 3_600_000, scope: "guild" }],
    } satisfies Manifest;
    export default {
      async schedule(event, ctx) {
        const left: number = ctx.timeLeftMs();
        const stmts: SqlBatchStatement[] = [
          { sql: "insert into log (msg) values (?)", params: ["hi"] },
          { sql: "select count(*) as n from log" },
        ];
        const results: SqlBatchResult[] = await ctx.sql.batch(stmts);
        const sharedResults: SqlBatchResult[] = await ctx.shared.sql.batch([{ sql: "select 1 as ok" }]);
        if (left < 5_000 && results.length && sharedResults.length) {
          await ctx.schedule.at("job:continue", 1_000, { guild: event.guild });
        }
      },
    } satisfies Bot;`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
  const badScope = await typecheck({ "bot.ts": source.replace(`scope: "guild"`, `scope: "channel"`) });
  assert.ok(badScope.length > 0);
});
