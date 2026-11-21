import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi, API_ROUTES } from "../src/api/api.ts";
import { Bots, CONFIG_LABELS_MS, PICKER_REREAD_MS } from "../src/api/bots.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { ApiError } from "../src/api/http.ts";
import { PAGE_ARGS_BYTES, PageGuard, PageRoutes } from "../src/api/page-routes.ts";
import { DiscordApiError } from "../src/discord/rest.ts";
import { jsonValueProblem, type JsonSchema } from "../src/shared/bot-ui.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";

const G = "100000000000000001", C = "200000000000000001", U = "300000000000000001", R = "800000000000000001", E = "900000000000000001";
const field = (name: string, type: string, extra: object = {}): PageNode => ({ t: "Field", p: { name: { lit: name }, type: { lit: type }, ...extra } });
const form = (...c: PageNode[]): PageNode => ({ t: "Form", p: { action: { lit: "save" } }, c });
const list = (...c: PageNode[]): PageNode => ({ t: "FieldList", p: { name: { lit: "questions" }, min: { lit: 0 }, max: { lit: 3 } }, c });
let sourceHash = 0;
const tree = (...c: PageNode[]): PageTree => ({ v: 1, kit: 4, id: "index", title: { lit: "Test" }, access: "member", refresh: "off", data: [{ name: "read", args: {} }], methods: ["save"], configKeys: [], sourceHash: `kit4-${++sourceHash}`, root: { t: "Page", c } });
const session = { id: "kit4-session", user: { id: U, name: "Owner", avatarUrl: null } };
const invalid = (field?: string, message?: string) => (error: any) => error.status === 400 && error.code === "field_invalid" && error.field === field && (!message || error.message === message);

function serving() {
  const state = { rights: "manager" as "owner" | "manager" | "member", pages: [] as PageTree[], events: [] as any[], result: null as unknown,
    lists: [] as Array<[string, readonly string[]]>, people: [] as string[], fail: "", access: "member" as "owner" | "guildAdmin" | "member" };
  const listed = <T>(kind: string, ids: readonly string[], result: T): T => {
    state.lists.push([kind, ids]);
    if (state.fail === kind) throw new ApiError(503, "discord_unavailable", "No answer.");
    if (state.fail === "gone") throw new ApiError(409, "app_not_installed", "Gone.");
    return result;
  };
  const channels = [{ id: C, name: "general", kind: "text", category: null, everyoneCanView: true }, { id: `${BigInt(C) + 1n}`, name: "staff", kind: "text", category: null, everyoneCanView: false }];
  const roles = [{ id: R, name: "Helpers", color: 0x123456 }], emojis = [{ id: E, name: "party", animated: false }];
  const bots = {
    setPageAuthorizer() {}, worked: async () => {},
    pageBuild: async () => ({ version: 1, manifest: { ui: { methods: { save: { access: state.access } }, data: { read: { access: "member" } } } }, pages: state.pages, config: {}, guild: { id: G, name: "Server" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: any) => { state.events.push(event); return { ok: true, result: event.op === "method" ? event.args : state.result }; },
    pickerChannels: async (_guild: string, _bot: string, ids: string[]) => listed("channels", ids, channels),
    pickerRoles: async (_guild: string, _bot: string, ids: string[]) => listed("roles", ids, roles),
    pickerEmojis: async (_guild: string, _bot: string, ids: string[]) => listed("emojis", ids, emojis),
    pageRoles: async () => listed("displayRoles", [], roles),
    pageMember: async (_event: unknown, _manifest: unknown, id: string): Promise<string | null> => { state.people.push(id); return `Person ${id}`; },
    previewConfigTargets: async () => ({ channels, roles, displayRoles: roles, emojis, members: [] }),
  };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: state.rights, guild: { id: G, name: "Server" }, version: 1 }) };
  const routes = new PageRoutes(bots as any, access as any);
  let n = 0;
  const call = (args: Record<string, unknown>, extra: object = {}) => routes.call(session, "bot", { guild: G, preview: false, version: 1, id: `kit4-call-${++n}`, method: "save", args, ...extra });
  const read = (args: Record<string, unknown> = {}, scope: object = {}) => routes.data(session, "bot", { guild: G, preview: false, version: 1, ...scope, fetches: [{ name: "read", args }] });
  return { state, call, read, bots, access, routes };
}

test("a stale tab missing a FieldList or sending chips as text is refused before the method", async () => {
  const { state, call } = serving();
  state.pages = [tree(form(list(field("label", "text")), field("words", "text", { multiple: { lit: true } })))];
  await assert.rejects(call({ words: [] }), invalid(undefined, "This page changed. Reload it to save."));
  await assert.rejects(call({ questions: [], words: "old tab" }), invalid("words", "This page changed. Reload it to save."));
  for (const questions of [null, "bad", [null], [[]], [{ unexpected: "bad" }], [{}, {}, {}, {}]]) await assert.rejects(call({ questions }), invalid("questions"));
  assert.equal(state.events.length, 0);
  assert.deepEqual(await call({ questions: [], words: ["new"] }), { ok: true, result: { questions: [], words: ["new"] } });
});

test("row pickers check paths, other servers and member rights with one channel and role list per call", async () => {
  const { state, call } = serving();
  state.pages = [tree(form(list(field("channel", "channel"), field("role", "role"), field("color", "color"))))];
  await assert.rejects(call({ questions: [{ channel: C }, { channel: C }, { channel: R }] }), invalid("questions.2.channel"));
  assert.equal(state.events.length, 0);
  state.lists.length = 0;
  const args = { questions: [{ channel: C, role: R }, { channel: C, role: R }] };
  await call(args);
  assert.deepEqual(state.lists.map(([kind]) => kind), ["channels", "roles"]);
  await assert.rejects(call({ questions: [{ color: "#bad" }] }), invalid("questions.0.color", "Pick a colour."));
  state.rights = "member";
  const before = state.events.length;
  await assert.rejects(call(args), (error: any) => error.status === 403 && error.code === "page_forbidden");
  assert.equal(state.events.length, before);
  state.rights = "manager"; state.fail = "channels";
  await assert.rejects(call(args), (error: any) => error.status === 503 && error.code === "page_unavailable");
  state.fail = "gone";
  await assert.rejects(call(args), invalid(undefined, "The bot isn't in this server any more."));
});

test("row people share the call's 25-person budget and look up each person once", async () => {
  const { state, call } = serving();
  state.pages = [tree(form(list(field("people", "member", { multiple: { lit: true } })), field("person", "member")))];
  const ids = Array.from({ length: 25 }, (_, i) => String(BigInt(U) + BigInt(i)));
  await assert.rejects(call({ questions: [{ people: ids }, { people: [E] }] }), invalid("questions.1.people", "Pick at most 25 people."));
  assert.deepEqual(state.people, []);
  await call({ questions: [{ people: ids.slice(0, 15) }, { people: ids.slice(10) }], person: ids[0] });
  assert.deepEqual(state.people, ids);
});

test("hidden top-level fields and row cells are removed before even a member's picker check", async () => {
  const { state, call } = serving();
  const channel = field("channel", "channel", { showIf: { lit: { key: "action", equals: "post" } } });
  state.pages = [tree(form(field("action", "text"), channel, list(field("action", "text"), channel)))];
  state.rights = "member";
  const args = { action: "nothing", channel: "stale", questions: [{ action: "nothing", channel: R }] };
  assert.deepEqual((await call(args)).result, { action: "nothing", questions: [{ action: "nothing" }] });
  assert.equal(args.channel, "stale"); assert.equal(args.questions[0].channel, R);
  assert.deepEqual(state.lists, []);
  await assert.rejects(call({ action: "post", channel: C, questions: [] }), (error: any) => error.status === 403);
  // A staff-only offering cannot keep a hidden picker in the member's submitted args.
  state.pages.push({ ...tree(form(field("channel", "channel"))), access: "guildAdmin" });
  assert.deepEqual((await call(args)).result, { action: "nothing", questions: [{ action: "nothing" }] });
});

test("Switch and reorder calls require the method's rights and check boolean and ids shapes", async () => {
  const { state, call } = serving();
  state.pages = [tree({ t: "Switch", p: { action: { lit: "save" }, name: { lit: "enabled" } } })];
  state.access = "guildAdmin"; state.rights = "member";
  await assert.rejects(call({ enabled: true }), (error: any) => error.status === 403);
  state.access = "member";
  await assert.rejects(call({ enabled: "yes" }), invalid("enabled", "Choose on or off."));
  assert.deepEqual((await call({ enabled: false })).result, { enabled: false });
  state.pages = [tree({ t: "Table", p: { reorder: { lit: "save" } } })];
  state.access = "guildAdmin";
  await assert.rejects(call({ ids: ["a"] }), (error: any) => error.status === 403);
  state.rights = "manager";
  for (const ids of [undefined, "a", ["a", "a"], [true], Array.from({ length: 201 }, (_, i) => i)]) await assert.rejects(call({ ids }), invalid("ids", "Send up to 200 different row ids."));
  assert.deepEqual((await call({ ids: ["a", 1] })).result, { ids: ["a", 1] });
});

test("emoji fields allow members, check custom ids once, fail closed, and preview uses its test list", async () => {
  const { state, call } = serving();
  state.rights = "member";
  state.pages = [tree(form(field("emoji", "emoji"), list(field("emoji", "emoji"))))];
  await call({ emoji: "👩🏽‍💻", questions: [] });
  assert.deepEqual(state.lists, []);
  const args = { emoji: `<:party:${E}>`, questions: [{ emoji: `<:party:${E}>` }] };
  await call(args);
  assert.deepEqual(state.lists, [["emojis", [E, E]]]);
  await assert.rejects(call({ questions: [{ emoji: `<:elsewhere:${R}>` }] }), invalid("questions.0.emoji", "Pick an emoji from the list."));
  state.fail = "emojis";
  await assert.rejects(call(args), (error: any) => error.status === 503 && error.code === "page_unavailable");
  assert.deepEqual((await call(args, { guild: null, preview: true, as: "member" })).result, args);
});

test("markdown and role data answers retain member channel privacy and use the display role list", async () => {
  const { state, read } = serving();
  state.rights = "member";
  state.pages = [tree({ t: "Text", p: { format: { lit: "markdown" } }, c: [{ data: 0, path: ["words"] }] },
    { t: "Table", p: { of: { data: 0, path: ["rows"] }, columns: { lit: [{ key: "role", label: "Role", format: "role" }] } } })];
  state.result = { words: `<@${U}> <#${C}> <#${BigInt(C) + 1n}>`, rows: [{ role: R }] };
  const answer = (await read())[0];
  assert.ok(answer.ok);
  assert.deepEqual(answer.mentions, { users: { [U]: `Person ${U}` }, roles: { [R]: { name: "Helpers", color: 0x123456 } }, channels: { [C]: "general", [`${BigInt(C) + 1n}`]: null } });
  assert.deepEqual(state.lists, [["displayRoles", []], ["channels", []]]);
  assert.deepEqual(answer.value, state.result);
});

test("role names reach data answers for mentions and lists as well as bare ids", async () => {
  for (const role of [R, `<@&${R}>`, [R], [`<@&${R}>`], [R, `<@&${R}>`]]) {
    const { state, read } = serving();
    state.rights = "member";
    state.pages = [tree({t:"Table", p:{of:{data:0,path:["rows"]}, columns:{lit:[{key:"role",label:"Role",format:"role"}]}}})];
    state.result = { rows: [{role}] };
    const answer = (await read())[0];
    assert.ok(answer.ok);
    assert.deepEqual(answer.mentions?.roles, { [R]: {name:"Helpers",color:0x123456} });
    assert.deepEqual(state.lists, [["displayRoles", []]]);
  }
});

test("channel format names Text and Table ids and mentions according to the viewer's rights", async () => {
  const privateChannel = String(BigInt(C) + 1n), unknown = String(BigInt(C) + 2n);
  for (const rights of ["member", "manager", "owner"] as const) for (const table of [false, true]) {
    for (const channel of [C, `<#${C}>`, [C], [`<#${C}>`], [C, `<#${privateChannel}>`, unknown]]) {
      const { state, read } = serving();
      state.rights = rights;
      state.pages = [tree(table
        ? { t: "Table", p: { of: { data: 0, path: ["rows"] }, columns: { lit: [{ key: "channel", label: "Channel", format: "channel" }] } } }
        : { t: "Text", p: { format: { lit: "channel" } }, c: [{ data: 0, path: ["channel"] }] })];
      state.result = table ? { rows: [{ channel }] } : { channel };
      const answer = (await read())[0];
      assert.ok(answer.ok);
      assert.deepEqual(answer.mentions, { channels: { [C]: "general", ...(Array.isArray(channel) && channel.length === 3 ? { [privateChannel]: rights === "member" ? null : "staff", [unknown]: null } : {}) } });
      assert.deepEqual(answer.value, state.result, "ids stay in the data answer");
      assert.deepEqual(state.lists, [["channels", []]], "one cached list, without forcing a reread for unknown ids");
      assert.deepEqual(state.people, []);
    }
  }
});

test("channel format uses preview visibility and leaves names null when Discord is unavailable", async () => {
  const { state, read } = serving();
  const privateChannel = String(BigInt(C) + 1n);
  state.pages = [tree({ t: "Text", p: { format: { lit: "channel" } }, c: [{ data: 0, path: ["channels"] }] })];
  state.result = { channels: [C, privateChannel, R] };
  for (const as of ["member", "admin", "owner"]) {
    const answer = (await read({}, { guild: null, preview: true, as }))[0];
    assert.ok(answer.ok);
    assert.deepEqual(answer.mentions?.channels, { [C]: "general", [privateChannel]: as === "member" ? null : "staff", [R]: null });
  }
  assert.deepEqual(state.lists, []);
  state.fail = "channels";
  const answer = (await read())[0];
  assert.ok(answer.ok);
  assert.deepEqual(answer.mentions?.channels, { [C]: null, [privateChannel]: null, [R]: null });
});

test("channel format and markdown share the data answer's 50-channel cap", async () => {
  const { state, read } = serving();
  state.pages = [tree(
    { t: "Text", p: { format: { lit: "markdown" } }, c: [{ data: 0, path: ["words"] }] },
    { t: "Table", p: { of: { data: 0, path: ["rows"] }, columns: { lit: [{ key: "channels", label: "Channels", format: "channel" }] } } },
  )];
  const channels = Array.from({ length: 60 }, (_, i) => String(BigInt(C) + BigInt(i)));
  state.result = { words: `<#${C}>`, rows: channels.map((channel, i) => ({ channels: [i % 2 ? `<#${channel}>` : channel] })) };
  const answer = (await read())[0];
  assert.ok(answer.ok);
  assert.deepEqual(Object.keys(answer.mentions!.channels!), channels.slice(0, 50));
  assert.deepEqual(state.lists, [["channels", []]]);
});

test("emoji lists use the bot's app and share the 30-second copy and 5-second reread, including failures", async t => {
  let now = Date.now(), calls = 0, error: unknown;
  t.mock.method(Date, "now", () => now);
  const emoji = { id: E, name: "party", animated: true, roles: [R], user: { id: U } };
  const reads: string[] = [];
  const rest = {
    get: async (path: string) => { calls++; reads.push(path); if (error) throw error; return [emoji]; },
    within: () => rest,
  };
  const bots = new Bots({ db: {}, rest: { get: async () => { throw new Error("Must use the bot's app."); } },
    admin: { directory: { bot: async () => ({ app: "own" }) }, apps: { client: async () => ({ rest }) } } } as any);
  const answer = [{ id: E, name: "party", animated: true }];
  assert.deepEqual(await bots.pickerEmojis(G, "bot", [E], () => {}), answer);
  await bots.pickerEmojis(G, "bot", [R], () => {});
  assert.equal(calls, 1);
  now += PICKER_REREAD_MS + 1;
  await Promise.all(Array.from({ length: 10 }, () => bots.pickerEmojis(G, "bot", [R], () => {})));
  assert.equal(calls, 2);
  now += CONFIG_LABELS_MS + 1;
  error = new DiscordApiError("GET", `/guilds/${G}/emojis`, 404, { message: "Unknown Guild", code: 10004 });
  await assert.rejects(bots.pickerEmojis(G, "bot", [E], () => {}), (e: any) => e.code === "app_not_installed");
  const failed = calls;
  await assert.rejects(bots.pickerEmojis(G, "bot", [E], () => {})); assert.equal(calls, failed);
  now += PICKER_REREAD_MS + 1; error = undefined;
  assert.deepEqual(await bots.pickerEmojis(G, "bot", [E], () => {}), answer);
  assert.ok(reads.every(path => path === `/guilds/${G}/emojis`));
});

test("role display includes managed roles without adding them to the pickers' copy", async () => {
  const rest = { get: async () => [{ id: G, name: "@everyone" }, { id: R, name: "Helpers", color: 1 }, { id: E, name: "Managed", managed: true, color: 2 }], within: () => rest };
  const bots = new Bots({ db: {}, rest, admin: { directory: { bot: async () => ({ app: null }) } } } as any);
  assert.deepEqual((await bots.pageRoles(G, "bot", () => {})).map(r => r.id).sort(), [G, R, E].sort());
  assert.deepEqual((await bots.configRoles(G, "bot")).map(r => r.id), [R]);
  assert.deepEqual((await bots.pickerRoles(G, "bot", [E], () => {})).map(r => r.id), [R]);
});

test("the emoji route shares role-picker authorization and its OpenAPI shape", async () => {
  const result = [{ id: E, name: "party", animated: false }];
  let allowed = true, inServer = true, rights: "owner" | "manager" = "manager", reads = 0;
  const access = new GuildAccess({ db: {} as any, auth: {} as any, targets: { pickerEmojis: async (guild: string, bot: string, ids: string[]) => {
    assert.deepEqual(ids, []);
    reads++; assert.deepEqual([guild, bot], [G, "bot"]); return result;
  } } as any });
  access.authorize = async () => { if (!allowed) throw new ApiError(403, "not_a_manager", "You can't open this in that server."); return { actor: { kind: "camel", id: U, rights }, guildName: "Server" }; };
  access.memberGuilds = async () => inServer ? [{ id: G, permissions: "0" }] : [];
  const api = createApi({ publicUrl: "https://example.test", auth: { session: async () => session }, guildAccess: access, bots: { setPageAuthorizer() {} } } as any);
  const read = async () => { const response = (await api(new Request(`https://example.test/api/servers/${G}/bots/bot/emojis`)))!; return { status: response.status, body: await response.json() as any }; };
  assert.deepEqual(await read(), { status: 200, body: { emojis: result } });
  allowed = false; assert.equal((await read()).body.error.code, "not_a_manager"); assert.equal(reads, 1);
  allowed = true; rights = "owner"; inServer = false;
  assert.equal((await read()).body.error.code, "not_in_server"); assert.equal(reads, 1);
  inServer = true; assert.equal((await read()).status, 200);
  const route = API_ROUTES.find(route => route.path === "/api/servers/{guildId}/bots/{botId}/emojis");
  assert.equal(route?.method, "GET");
  assert.deepEqual(route?.response?.parse({ emojis: result }), { emojis: result });
  const preview = API_ROUTES.find(route => route.path === "/api/bots/{id}/config/preview-targets");
  assert.deepEqual(preview?.response?.parse({ channels: [], roles: [], members: [], emojis: result }), { channels: [], roles: [], members: [], emojis: result });
  const { openapi } = await import("../scripts/openapi.ts");
  const schema = openapi().components.schemas;
  assert.ok(schema.PreviewConfigTargets.required?.includes("emojis"));
  assert.deepEqual(schema.ConfigEmoji.required, ["id", "name", "animated"]);
});

test("checkDraft reports type errors beside page refusals when its JS bundled, but skips failed JS", async () => {
  const bots = Object.create(Bots.prototype) as any;
  const page = { file: "ui/index.tsx", message: "Use Text.", code: "unknown_part", part: "Label" };
  const type = { file: "bot.ts", message: "Type string is not assignable to number." };
  const sources = { "bot.ts": "const n: number = 'wrong';", "ui/index.tsx": "<Label />" };
  let checked = 0, built = true;
  bots.deps = {};
  bots.bundle = async () => ({ ok: false, problems: [page], ...(built ? { built: { script: "", manifest: {}, handlers: [] } } : {}) });
  bots.types = async (files: object) => { checked++; assert.deepEqual(files, { "bot.ts": sources["bot.ts"] }); return [type]; };
  assert.deepEqual((await bots.checkDraft({ files: sources, problems: [], ignored: [] })).problems, [page, type]);
  assert.equal(checked, 1);
  built = false;
  await bots.checkDraft({ files: sources, problems: [], ignored: [] }); assert.equal(checked, 1);
});

test("members may send a boolean Field also offered as a Switch on a manager page", async () => {
  const { state, call } = serving();
  state.pages = [{ ...tree({ t: "Switch", p: { action: { lit: "save" }, name: { lit: "enabled" } } }), access: "guildAdmin" },
    tree(form(field("enabled", "boolean")))];
  state.rights = "member";
  assert.deepEqual((await call({ enabled: true })).result, { enabled: true });
  await assert.rejects(call({ enabled: "true" }), invalid("enabled", "Choose on or off."));
});

test("literal field names that look like row paths cannot bypass nested checks or member refusal", async () => {
  for (const reversed of [false, true]) {
    const { state, call } = serving();
    const fields = [list(field("channel", "channel")), field("questions[].channel", "channel")];
    state.pages = [tree(form(...(reversed ? fields.reverse() : fields)))];
    await assert.rejects(call({ questions: [{ channel: R }] }), invalid("questions.0.channel"));
    await assert.rejects(call({ questions: [], "questions[].channel": R }), invalid("questions[].channel"));
    state.rights = "member";
    await assert.rejects(call({ questions: [{ channel: C }] }), (error: any) => error.status === 403);
    assert.equal(state.events.length, 0);
  }
});


test("stored conflicting field declarations fail closed before hidden fields, rights or Discord checks", async () => {
  const reorder: PageNode = { t: "List", p: { reorder: {lit:"save"} } };
  for (const conflict of [field("ids", "channel", {multiple:{lit:true}}), field("ids", "select", {multiple:{lit:true}, choices:{lit:[{label:"One",value:"one"}]}}), field("ids", "text")]) {
    for (const reversed of [false, true]) {
      const { state, call } = serving();
      const parts = [form(conflict), reorder];
      state.pages = [tree(...(reversed ? parts.reverse() : parts))];
      for (const rights of ["manager", "member"] as const) {
        state.rights = rights;
        await assert.rejects(call({ids:[R]}), invalid(undefined, "This page changed. Reload it to save."));
        await assert.rejects(call({}), invalid(undefined, "This page changed. Reload it to save."));
      }
      assert.deepEqual(state.events, []);
      assert.deepEqual(state.lists, []);
    }
  }
  const { state, call } = serving();
  state.pages = [tree(form(field("enabled", "boolean"))), {...tree(form(field("enabled", "channel"))), access:"owner"}];
  await assert.rejects(call({}), invalid(undefined, "This page changed. Reload it to save."));
  state.pages = [tree(form(field("enabled", "select", {multiple:{lit:true}}), field("enabled", "select")))];
  await assert.rejects(call({enabled:[]}), invalid(undefined, "This page changed. Reload it to save."));
});

test("old tab colour strings become integers at top level and in FieldList rows", async () => {
  const { state, call } = serving();
  state.pages = [tree(form(field("color", "color"), list(field("color", "color"))))];
  for (const value of ["#AAbB00", "aabb00", 0xaabb00, "11188992"]) {
    const args = {color:value, questions:[{color:value}]};
    const before = JSON.stringify(args);
    assert.deepEqual((await call(args)).result, {color:0xaabb00, questions:[{color:0xaabb00}]});
    assert.equal(JSON.stringify(args), before);
  }
  for (const value of ["#abc", "red", "16777216", "-1", "123.0", "#123456\n"]) await assert.rejects(call({color:value, questions:[]}), invalid("color", "Pick a colour."));
});

test("args over 32 KiB are refused before any visibility or picker work, while 500 short chips fit", async () => {
  const { state, call, bots } = serving();
  const originalBuild = bots.pageBuild;
  let loaded = 0;
  bots.pageBuild = async () => { loaded++; return originalBuild(); };
  state.pages = [tree(form(field("tags", "select", {multiple:{lit:true}}), field("target", "channel", {showIf:{lit:{key:"tags",equals:Array.from({length:25}, (_,i) => i)}}})))];
  await assert.rejects(call({tags:Array(500_000).fill(0)}), invalid(undefined, "That's too much to save at once."));
  await assert.rejects(call({tags:"é".repeat(PAGE_ARGS_BYTES / 2)}), invalid(undefined, "That's too much to save at once."));
  assert.equal(loaded, 0);
  assert.deepEqual(state.events, []); assert.deepEqual(state.lists, []);
  // `padding` is a plain text Field's, so only its size is checked: a name the page doesn't send is refused first.
  state.pages = [tree(form(field("words", "text", {multiple:{lit:true},max:{lit:500}}), field("padding", "text")))];
  const args = {words:Array.from({length:500}, (_,i) => `word${i}`.padEnd(20, "x"))};
  assert.deepEqual((await call(args)).result, args);
  const schema = {type:"object",properties:{words:{type:"array",items:{type:"string"},maxItems:500}}} as JsonSchema;
  assert.equal(jsonValueProblem(schema, args), null, "the runtime accepts the same size as the route");
  const exact = {padding:"x".repeat(PAGE_ARGS_BYTES - Buffer.byteLength(JSON.stringify({padding:""})))};
  await call(exact);
  await assert.rejects(call({padding:exact.padding+"x"}), invalid(undefined, "That's too much to save at once."));
});

test("live Message mentions charge uncached names before asking and share the name cache", async t => {
  t.mock.method(Date, "now", () => 1000);
  const { state, read } = serving();
  state.pages = [tree(form({t:"Message",p:{of:{data:0,path:[]},live:{lit:true}}}))];
  const ids = Array.from({length:60}, (_,i) => String(BigInt(U)+BigInt(i)));
  state.result = ids.slice(0,50).map(id => `<@${id}>`).join(" ");
  assert.ok((await read())[0]!.ok);
  assert.deepEqual(state.people, ids.slice(0,50));
  assert.ok((await read())[0]!.ok, "cached names cost no more tokens");
  assert.equal(state.people.length, 50);
  state.result = ids.slice(50).map(id => `<@${id}>`).join(" ");
  const answer = (await read())[0]!;
  assert.equal(answer.ok, true, "a completed handler is never wasted by its name lookup charge");
  assert.equal(state.people.length, 60);
  await assert.rejects(read(), (error: any) => error.code === "page_rate_limited");
});

test("only live Message handlers charge mention names, deduped across fetches and capped by the cache", async t => {
  const charges: number[] = [];
  t.mock.method(PageGuard.prototype, "take", (_bot: string, _user: string, count = 1) => {charges.push(count);});
  let named = 0;
  t.mock.method(PageGuard.prototype, "charge", (_bot: string, _user: string, count = 1) => {named += count;});
  const { state, read, routes } = serving();
  state.pages = [tree({t:"Message",p:{of:{data:0,path:[]}}})];
  state.result = `<@${U}>`;
  await read();
  assert.deepEqual(charges, [1]);
  state.pages = [tree(form({t:"Message",p:{of:{data:0,path:[]},live:{lit:true}}}))];
  const ids = Array.from({length:110}, (_,i) => String(BigInt(U)+BigInt(i)));
  state.result = ids.slice(0,50).map(id => `<@${id}>`).join(" ");
  await routes.data(session,"bot",{guild:G,preview:false,version:1,fetches:[{name:"read",args:{}},{name:"read",args:{}}]});
  assert.deepEqual(charges, [1,2]);
  assert.equal(named, 49);
  assert.equal(state.people.length, 50);
  state.result = ids.slice(50,100).map(id => `<@${id}>`).join(" ");
  await read();
  state.result = ids.slice(100).map(id => `<@${id}>`).join(" ");
  await read();
  assert.deepEqual(charges, [1,2,1,1]);
  assert.equal(named, 99);
  assert.equal(state.people.length, 100);
});

test("emoji route is pages-gated and charges one page token per request, including cached requests", async t => {
  t.mock.method(Date, "now", () => 1000);
  let reads = 0;
  const config = {publicUrl:"https://example.test",auth:{session:async()=>session},guildAccess:{emojis:async()=>{reads++; return {emojis:[]};}},bots:{setPageAuthorizer(){}}};
  const request = () => new Request(`https://example.test/api/servers/${G}/bots/bot/emojis`);
  const off = createApi({...config,pagesEnabled:false} as any);
  const disabled = (await off(request()))!;
  assert.equal(disabled.status,404); assert.equal((await disabled.json() as any).error.code,"pages_off");
  assert.equal(reads,0);
  const api = createApi({...config,pagesEnabled:true} as any);
  for (let i=0;i<60;i++) assert.equal((await api(request()))!.status,200);
  const limited = (await api(request()))!;
  assert.equal(limited.status,429); assert.equal((await limited.json() as any).error.code,"page_rate_limited");
  assert.equal(reads,60);
});

test("emoji route and picker share in-flight reads and briefly cache failures", async t => {
  let now=1000, reads=0, reject=false;
  t.mock.method(Date,"now",()=>now);
  const rest = {get:async()=>{reads++; if(reject) throw new ApiError(503,"discord_unavailable","No answer."); return [{id:E,name:"party",animated:false}];},within:()=>rest};
  const bots = new Bots({db:{},rest,admin:{directory:{bot:async()=>({app:null})}}} as any);
  const access = new GuildAccess({db:{} as any,auth:{} as any,targets:bots});
  access.authorize=async()=>({actor:{kind:"camel",id:U,rights:"manager"},guildName:"Server"});
  await Promise.all([...Array.from({length:20},()=>access.emojis(session,G,"bot")),bots.pickerEmojis(G,"bot",[E],()=>{})]);
  assert.equal(reads,1);
  now+=PICKER_REREAD_MS+1;
  await bots.pickerEmojis(G,"bot",[R],()=>{});
  await access.emojis(session,G,"bot"); assert.equal(reads,2);
  now+=CONFIG_LABELS_MS+1; reject=true;
  for(let i=0;i<3;i++) await assert.rejects(access.emojis(session,G,"bot"));
  assert.equal(reads,3);
  now+=PICKER_REREAD_MS+1; reject=false;
  assert.deepEqual((await access.emojis(session,G,"bot")).emojis,[{id:E,name:"party",animated:false}]);
  assert.equal(reads,4);
});

test("emoji fields accept RGI sequences and refuse an impostor custom name", async () => {
  const {state,call}=serving();
  state.pages=[tree(form(field("emoji","emoji")))];
  for(const emoji of ["🇺🇸","1️⃣","👩🏽‍💻","👍🏿","👨‍👩‍👧‍👦","❤️"]) assert.deepEqual((await call({emoji})).result,{emoji});
  await assert.rejects(call({emoji:`<:impostor:${E}>`}),invalid("emoji","Pick an emoji from the list."));
  assert.deepEqual((await call({emoji:`<:party:${E}>`})).result,{emoji:`<:party:${E}>`});
});


test("all-digit colour text from old tabs stays decimal, including row cells", async () => {
  const {state,call} = serving();
  state.pages = [tree(form(field("color","color"), list(field("color","color"))))];
  for (const [color, expected] of [["657930",657930],["#657930",0x657930],["5865f2",0x5865f2],["0",0],["16777215",0xffffff]] as const) {
    assert.deepEqual((await call({color,questions:[{color}]})).result, {color:expected,questions:[{color:expected}]});
  }
});

test("oversized lists and showIf controllers are refused before hidden-field walks", async () => {
  const {state,call} = serving();
  const hide = {showIf:{lit:{key:"mode",equals:"pick"}}};
  state.pages = [tree(form(field("mode","text",{max:{lit:4}}), field("words","text",{multiple:{lit:true},max:{lit:2},...hide}),
    field("roles","role",{multiple:{lit:true},max:{lit:2},...hide}), list(field("mode","select",{multiple:{lit:true},max:{lit:2}}),field("channel","channel",hide))))];
  for (const args of [{mode:Array(16000).fill(0)},{mode:"12345"},{mode:"hide",words:["a","b","c"]},{mode:"hide",roles:[R,R,R]},
    {questions:[{mode:[1,2,3]}]}, {questions:Array(16000).fill(0)}]) await assert.rejects(call(args), (error:any) => error.code === "field_invalid");
  assert.deepEqual(state.events, []); assert.deepEqual(state.people, []); assert.deepEqual(state.lists, []);
});

test("live fetches validate form pickers, scalar types, chips and rows before running, in every scope", async () => {
  for (const scope of [{},{preview:true,guild:null,as:"admin"}]) {
    const {state,read} = serving();
    state.pages = [tree(form(field("channel","channel"),field("role","role"),field("person","member"),field("emoji","emoji"),
      field("color","color"),field("time","time"),field("words","text",{multiple:{lit:true},max:{lit:2}}),
      list(field("channel","channel")),{t:"Message",p:{of:{data:0,path:[]},live:{lit:true}}}))];
    for (const args of [{channel:R},{role:C},{emoji:`<:elsewhere:${R}>`},{emoji:`<a:party:${E}>`},{color:"bad"},{time:"25:10"},
      {words:["a","b","c"]},{questions:[{channel:R}]},{questions:Array(16000).fill(0)}]) {
      const answer = (await read({questions:[],...args},scope))[0]!;
      assert.equal(answer.ok,false,JSON.stringify(args));
      if (!answer.ok) assert.equal(answer.error.code,"field_invalid");
    }
    assert.equal(state.events.length,0);
    state.result = "Preview";
    assert.ok((await read({questions:[{channel:C}],channel:C,role:R,emoji:`<:party:${E}>`,color:"657930",time:"18:30",words:["hi"]},scope))[0]!.ok);
    assert.equal(state.events[0].args.color,657930);
  }
});

test("live fetches keep member rights, same-server checks, hidden dropping and the 25-person budget", async () => {
  const {state,read,bots} = serving();
  state.pages=[tree(form(field("mode","text"),field("channel","channel",{showIf:{lit:{key:"mode",equals:"pick"}}}),
    field("people","member",{multiple:{lit:true}}),list(field("person","member")),{t:"Message",p:{of:{data:0,path:[]},live:{lit:true}}}))];
  const ids=Array.from({length:25},(_,i)=>String(BigInt(U)+BigInt(i)));
  const tooMany=(await read({questions:[{person:E}],people:ids}))[0]!;
  assert.ok(!tooMany.ok); if(!tooMany.ok) assert.equal(tooMany.error.message,"Pick at most 25 people.");
  assert.deepEqual(state.people,[]); assert.equal(state.events.length,0);
  bots.pageMember=async (_event:unknown,_manifest:unknown,id:string)=>{state.people.push(id);return id===U ? "Here" : null;};
  const elsewhere=(await read({questions:[{person:E}]}))[0]!;
  assert.ok(!elsewhere.ok); if(!elsewhere.ok) assert.equal(elsewhere.error.code,"field_invalid");
  state.rights="member";
  assert.ok((await read({questions:[],mode:"hide",channel:R}))[0]!.ok);
  assert.deepEqual(state.events[0].args,{questions:[],mode:"hide"});
  const denied=(await read({questions:[],mode:"pick",channel:C}))[0]!;
  assert.ok(!denied.ok); if(!denied.ok) assert.equal(denied.error.status,403);
});

test("name limits are shared across servers and previews, but cached membership never crosses a server", async t => {
  let now=1000;
  t.mock.method(Date,"now",()=>now);
  const {state,read,access,bots}=serving();
  access.pageRights=async (_session?:unknown,_bot?:unknown,guild?:string)=>({rights:state.rights,guild:{id:guild??G,name:"Server"},version:1});
  bots.pageMember=async (event:any,_manifest:unknown,id:string)=>{state.people.push(id);return `${event.guild}:${id}`;};
  state.pages=[tree({t:"Message",p:{of:{data:0,path:[]}}})];
  const ids=Array.from({length:110},(_,i)=>String(BigInt(U)+BigInt(i)));
  state.result=ids.slice(0,50).map(id=>`<@${id}>`).join(" ");
  const first=(await read())[0]!;
  const other=(await read({}, {guild:C}))[0]!;
  assert.ok(first.ok && other.ok);
  assert.notDeepEqual(first.mentions,other.mentions);
  assert.equal(state.people.length,100);
  state.result=ids.slice(50).map(id=>`<@${id}>`).join(" ");
  for(const scope of [{guild:R},{preview:true,guild:null},{}]) {
    const answer=(await read({},scope))[0]!;
    assert.ok(answer.ok); assert.equal(answer.mentions,undefined);
  }
  assert.equal(state.people.length,100);
  now+=60_001;
  assert.ok((await read())[0]!.ok); assert.equal(state.people.length,150);
});

test("the last lookup slots are shared synchronously across concurrent fetches", async t => {
  t.mock.method(Date,"now",()=>1000);
  const {state,read,routes}=serving();
  state.pages=[tree({t:"Message",p:{of:{data:0,path:[]}}})];
  const ids=Array.from({length:120},(_,i)=>String(BigInt(U)+BigInt(i)));
  state.result=ids.slice(0,50).map(id=>`<@${id}>`).join(" "); await read();
  state.result=ids.slice(50,95).map(id=>`<@${id}>`).join(" "); await read();
  state.result=ids.slice(95).map(id=>`<@${id}>`).join(" ");
  const answers=await routes.data(session,"bot",{guild:G,preview:false,version:1,fetches:[{name:"read",args:{}},{name:"read",args:{}}]});
  assert.ok(answers.every(answer=>answer.ok)); assert.equal(state.people.length,100);
  for(const answer of answers) if(answer.ok) assert.equal(Object.keys(answer.mentions!.users!).length,5);
});

test("custom emoji animation must match for methods and live previews", async () => {
  const {state,call,read,bots}=serving();
  state.pages=[tree(form(field("emoji","emoji"),{t:"Message",p:{of:{data:0,path:[]},live:{lit:true}}}))];
  await assert.rejects(call({emoji:`<a:party:${E}>`}),invalid("emoji","Pick an emoji from the list."));
  assert.ok(!(await read({emoji:`<a:party:${E}>`}))[0]!.ok);
  bots.pickerEmojis=async()=>[{id:E,name:"party",animated:true}];
  await assert.rejects(call({emoji:`<:party:${E}>`}),invalid("emoji","Pick an emoji from the list."));
  assert.deepEqual((await call({emoji:`<a:party:${E}>`})).result,{emoji:`<a:party:${E}>`});
});
