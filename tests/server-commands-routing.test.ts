// Pure edge and preview routing: no database or Discord requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BotModal } from "../src/types.ts";
import type { RawInteraction } from "../src/discord/api.ts";
import { MemoryBotDirectory, type BotDirectory } from "../src/discord/directory.ts";
import { FORM_CHANGED, FORM_GONE, NOT_AVAILABLE, route, routeApp } from "../src/discord/interactions.ts";
import { formCustomId, parseFormCustomId, revisionFormCustomId, toDiscordMessage } from "../src/discord/validate.ts";
import { ServerCommands, invalidateServerCommands, type ServerCommandRow } from "../src/discord/server-commands.ts";
import type { Db } from "../src/db.ts";
import { previewServerManifest } from "../src/app/preview-server-commands.ts";
import { commandModal } from "../src/discord/modals.ts";

const bot = { id: "b0000000000000001", name: "mochi" };
const guild = "100000000000000001", other = "100000000000000002", app = "300000000000000001";
const form: BotModal = { title: "This server's form", fields: [{ id: "question", label: "Question" }] };
const manifestForm = { ...form, title: "Manifest form" };
const base: RawInteraction = { id: "110000000000000001", application_id: app, type: 2, token: "test", guild_id: guild, channel_id: "400000000000000001",
  member: { user: { id: "200000000000000001", username: "Ana" }, permissions: "0" } };
async function fixture() {
  const directory: BotDirectory = new MemoryBotDirectory();
  await directory.createBot(bot); await directory.bind(bot.id, guild, []); await directory.bind(bot.id, other, []);
  await directory.setManifest(bot.id, { commands: [{ name: "fixed", description: "Fixed", modal: "ticket", ephemeral: true }], modals: { ticket: manifestForm } });
  let row: ServerCommandRow | null = { commands: [{ name: "rules", description: "Rules", ephemeral: true }, { name: "apply", description: "Apply", form: "ticket", ephemeral: true }], forms: { ticket: form, custom: form }, revision: 42,
    updated_at: new Date(), updated_by: "Ana", synced_at: null, sync_error: null };
  directory.serverCommands = { get: async (_bot: string, server: string) => server === guild ? row : null,
    read: async (_bot: string, server: string) => server === guild && row ? structuredClone(row) : { commands: [], forms: {} } } as unknown as ServerCommands;
  return { directory, get: () => row!, set: (value: ServerCommandRow | null) => { row = value; } };
}
const shared = (name: string): RawInteraction => ({ ...base, data: { name: "mochi", options: [{ type: 1, name }] } });
const own = (name: string, server = guild): RawInteraction => ({ ...base, guild_id: server, data: { name, guild_id: server } });
const click = (name = "ticket", customId = "open"): RawInteraction => ({ ...base, type: 3, data: { custom_id: formCustomId(bot.id, name, customId) }, message: { id: "500000000000000001" } });
const submit = (opened: any, from?: RawInteraction): RawInteraction => ({ ...base, type: 5, ...(from?.message ? { message: from.message } : {}), data: { custom_id: opened.modal.data.custom_id, components: [{ type: 18, component: { type: 4, custom_id: "question", value: "Answer" } }] } });

test("shared and own apps route saved commands only in their server, with ephemeral and no options", async () => {
  const { directory } = await fixture();
  for (const result of [await route(directory, shared("rules")), await routeApp(directory, bot, { ...own("rules"), data: { ...own("rules").data, options: [{ name: "stale", type: 3, value: "ignored" }] } })]) {
    assert.ok(result.ok && "event" in result);
    if (!result.ok || !("event" in result) || result.event.kind !== "command") assert.fail();
    assert.equal(result.event.name, "rules"); assert.equal(result.event.interaction.ephemeral, true); assert.deepEqual(result.event.options, {}); assert.equal(result.event.group, undefined);
  }
  assert.deepEqual(await routeApp(directory, bot, own("rules", other)), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await routeApp(directory, bot, own("foreign")), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await routeApp(directory, bot, own("fixed")), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await routeApp(directory, bot, { ...own("rules"), data: { name: "rules" } }), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await route(directory, { ...shared("rules"), guild_id: other }), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await route(directory, shared("deleted")), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await routeApp(directory, bot, { ...own("rules"), data: { name: "rules", guild_id: other } }), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await routeApp(directory, bot, { ...own("rules"), authorizing_integration_owners: { "1": base.member!.user!.id } }), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await routeApp(directory, bot, { ...own("rules"), guild_id: undefined, user: base.member!.user }), { ok: false, message: NOT_AVAILABLE });
});

test("a cached command cannot open an old form with a new revision, or reopen after deletion", async () => {
  for (const ownApp of [false, true]) {
    const { directory, get, set } = await fixture();
    const stale = structuredClone(get());
    directory.serverCommands!.read = async () => stale;
    set({ ...get(), revision: 43, commands: [{ name: "apply", description: "Apply", form: "custom" }], forms: { ...get().forms, custom: { ...form, title: "New questions" } } });
    const routeCommand = () => ownApp ? routeApp(directory, bot, own("apply")) : route(directory, shared("apply"));
    const opened = await routeCommand();
    assert.ok(opened.ok && "modal" in opened);
    if (!opened.ok || !("modal" in opened)) assert.fail();
    assert.equal(opened.modal.data.title, "New questions");
    assert.equal(parseFormCustomId(opened.modal.data.custom_id, true)?.revision, 43);
    const result = ownApp ? await routeApp(directory, bot, submit(opened)) : await route(directory, submit(opened));
    assert.ok(result.ok && "event" in result && result.event.kind === "interaction");
    if (!result.ok || !("event" in result) || result.event.kind !== "interaction") assert.fail();
    assert.equal(result.event.modal, "custom");
    assert.equal(result.event.interaction.ephemeral, false, "submit uses the command from the opened revision, not a cached older one");
    set(null);
    assert.deepEqual(await routeCommand(), { ok: false, message: NOT_AVAILABLE });
  }
});

test("manifest wins routing clashes and trims page commands in both app scopes", async () => {
  const { directory, get, set } = await fixture();
  set({ ...get(), commands: [{ name: "fixed", description: "Cannot override rights" }, ...get().commands] });
  await directory.setManifest(bot.id, { commands: [{ name: "fixed", description: "Staff only", requires: ["manageMessages"] }] });
  assert.deepEqual(await route(directory, shared("fixed")), { ok: false, message: "You need Manage Messages to use this command." });
  assert.deepEqual(await routeApp(directory, bot, own("fixed")), { ok: false, message: NOT_AVAILABLE });
  await directory.setManifest(bot.id, { commands: Array.from({ length: 25 }, (_, i) => ({ name: `fixed${i}`, description: "Fixed" })) });
  assert.deepEqual(await route(directory, shared("rules")), { ok: false, message: NOT_AVAILABLE });
  assert.deepEqual(await routeApp(directory, bot, own("rules")), { ok: false, message: NOT_AVAILABLE });
});

test("stored forms override manifest forms, including command forms, and bind submits to the opened revision", async () => {
  for (const kind of ["shared", "own", "manifest", "own manifest", "button", "select"] as const) {
    const { directory, get, set } = await fixture();
    const input = kind === "shared" ? shared("apply") : kind === "own" ? own("apply") : kind === "manifest" ? shared("fixed") : kind === "own manifest" ? { ...base, data: { name: "fixed" } } : click();
    if (kind === "select") input.data!.values = ["one", "two"];
    const routeInput = (input: RawInteraction) => kind.startsWith("own") ? routeApp(directory, bot, input) : route(directory, input);
    const opened = await routeInput(input);
    assert.ok(opened.ok && "modal" in opened);
    if (!opened.ok || !("modal" in opened)) assert.fail();
    assert.equal(opened.modal.data.title, form.title);
    assert.ok(opened.modal.data.custom_id.length <= 100);
    assert.equal(parseFormCustomId(opened.modal.data.custom_id, true)?.revision, 42);
    const posted = submit(opened, input);
    const result = await routeInput(posted);
    assert.ok(result.ok && "event" in result);
    if (!result.ok || !("event" in result) || result.event.kind !== "interaction") assert.fail();
    assert.equal(result.event.modal, "ticket"); assert.deepEqual(result.event.fields, { question: "Answer" });
    assert.equal(result.event.customId, kind.includes("manifest") ? "fixed" : kind === "shared" || kind === "own" ? "/apply" : "open");
    if (kind === "select") assert.deepEqual(result.event.values, ["one", "two"]);
    if (!input.message) assert.equal(result.event.interaction.ephemeral, true);
    set({ ...get(), revision: 43, forms: { ticket: { ...form, title: "Replacement" } } });
    assert.deepEqual(await routeInput(posted), { ok: false, message: FORM_CHANGED });
    set(null);
    assert.deepEqual(await route(directory, posted), { ok: false, message: FORM_CHANGED });
  }
});

test("a page command form submit cannot impersonate a button with the same name and form", async () => {
  for (const ownApp of [false, true]) for (const stored of [false, true]) {
    const { directory, get, set } = await fixture();
    set({ ...get(), commands: [{ name: "approve", description: "Approve", form: "ticket" }], forms: stored ? get().forms : {} });
    const routeInput = (input: RawInteraction) => ownApp ? routeApp(directory, bot, input) : route(directory, input);
    for (const command of [false, true]) {
      const input = command ? ownApp ? own("approve") : shared("approve") : click("ticket", "approve");
      const opened = await routeInput(input);
      assert.ok(opened.ok && "modal" in opened);
      if (command) {
        assert.deepEqual(parseFormCustomId(opened.modal.data.custom_id, true), { bot: bot.id, modal: "ticket", revision: 42, id: "approve" });
      }
      const result = await routeInput(submit(opened, input));
      assert.ok(result.ok && "event" in result && result.event.kind === "interaction");
      const event = result.event;
      assert.equal(event.customId, command ? "/approve" : "approve");
      assert.equal(event.modal, "ticket");
      assert.deepEqual(event.fields, { question: "Answer" });
      assert.equal(event.group, undefined);
      assert.deepEqual(event.message, command ? undefined : input.message);
    }
  }
});

test("grouped manifest commands using stored forms keep their bare name and group on submit", async () => {
  for (const ownApp of [false, true]) {
    const { directory } = await fixture();
    await directory.setManifest(bot.id, { commands: ["staff", "review"].map(group => ({ name: "approve", group, description: "Approve", modal: "ticket" })) });
    const routeInput = (input: RawInteraction) => ownApp ? routeApp(directory, bot, input) : route(directory, input);
    for (const group of ["staff", "review"]) {
      const sub = { name: "approve", type: 1 };
      const input = { ...base, data: ownApp ? { name: group, options: [sub] }
        : { name: "mochi", options: [{ name: group, type: 2, options: [sub] }] } };
      const opened = await routeInput(input);
      assert.ok(opened.ok && "modal" in opened);
      assert.equal(parseFormCustomId(opened.modal.data.custom_id, true)?.id, `${group} approve`);
      const result = await routeInput(submit(opened));
      assert.ok(result.ok && "event" in result && result.event.kind === "interaction");
      assert.equal(result.event.customId, "approve");
      assert.equal(result.event.group, group);
      assert.equal(result.event.modal, "ticket");
      assert.equal(result.event.message, undefined);
    }
  }
});

test("forms do not leak across servers and an overlong revision id is refused with words", async () => {
  const { directory } = await fixture();
  const inOther = await route(directory, { ...click(), guild_id: other });
  assert.ok(inOther.ok && "modal" in inOther);
  if (inOther.ok && "modal" in inOther) assert.equal(inOther.modal.data.title, manifestForm.title);
  assert.deepEqual(await route(directory, { ...click("custom"), guild_id: other }), { ok: false, message: FORM_GONE });
  const tooLong = await route(directory, click("ticket", "x".repeat(100 - `f:${bot.id}:ticket:`.length)));
  assert.deepEqual(tooLong, { ok: false, message: "This form's command or button id is too long. Shorten its name or customId." });
  const max = revisionFormCustomId(bot.id, "x".repeat(32), 2147483647, "y".repeat(32));
  assert.ok(max.length <= 100);
  assert.deepEqual(await route(directory, { ...click(), data: { ...click().data, values: ["x".repeat(100)] } }),
    { ok: false, message: "This form's button id and choices are too long. Shorten the button's customId or its values." });
});

test("page commands using a manifest form still carry their row revision, including after a rejoin", async () => {
  const { directory, get, set } = await fixture();
  set({ ...get(), forms: {} });
  const opened = await route(directory, shared("apply"));
  assert.ok(opened.ok && "modal" in opened);
  if (!opened.ok || !("modal" in opened)) assert.fail();
  assert.equal(opened.modal.data.title, manifestForm.title);
  assert.equal(parseFormCustomId(opened.modal.data.custom_id, true)?.revision, 42);
  const posted = submit(opened);
  const result = await route(directory, posted);
  assert.ok(result.ok && "event" in result && result.event.kind === "interaction");
  if (result.ok && "event" in result && result.event.kind === "interaction") assert.equal(result.event.modal, "ticket");
  set({ ...get(), revision: 44 }); // Same names after leaving and joining: still a different revision.
  assert.deepEqual(await route(directory, posted), { ok: false, message: FORM_CHANGED });
  set({ ...get(), revision: 42 });
  assert.deepEqual(await route(directory, { ...posted, guild_id: other }), { ok: false, message: FORM_CHANGED });
});

test("manifest command submits omit modal; manifest buttons and selects still name their form", async () => {
  for (const ownApp of [false, true]) {
    const { directory, set } = await fixture();
    set(null);
    const routeInput = (input: RawInteraction) => ownApp ? routeApp(directory, bot, input) : route(directory, input);
    for (const kind of ["command", "button", "select"]) {
      const input = kind === "command" ? ownApp ? { ...base, data: { name: "fixed" } } : shared("fixed") : click();
      if (kind === "select") input.data!.values = ["one"];
      const opened = await routeInput(input);
      assert.ok(opened.ok && "modal" in opened);
      const result = await routeInput(submit(opened, input));
      assert.ok(result.ok && "event" in result && result.event.kind === "interaction");
      if (!result.ok || !("event" in result) || result.event.kind !== "interaction") assert.fail();
      if (kind === "command") assert.ok(!Object.hasOwn(result.event, "modal"));
      else assert.equal(result.event.modal, "ticket");
    }
  }
});

test("form opens reuse cached absent rows; stored names and page commands read fresh revisions", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { directory, get } = await fixture();
  let reads = 0, row: ServerCommandRow | null = null;
  const db = { query: async () => { reads++; return { rows: row ? [structuredClone(row)] : [] }; } } as unknown as Db;
  directory.serverCommands = new ServerCommands(db);
  const openAll = async () => {
    for (const input of [shared("fixed"), click(), { ...click(), data: { ...click().data, values: ["one"] } }]) {
      const opened = await route(directory, input);
      assert.ok(opened.ok && "modal" in opened);
    }
    const own = await routeApp(directory, bot, { ...base, data: { name: "fixed" } });
    assert.ok(own.ok && "modal" in own);
  };
  await directory.serverCommands.read(bot.id, guild); // The first cache miss discovers that no row exists.
  assert.equal(reads, 1);
  await openAll(); await openAll();
  assert.equal(reads, 1, "opens do not read rows for a bot whose empty set is cached");
  t.mock.timers.tick(10_000);
  await openAll(); assert.equal(reads, 2, "absence expires after the same ten seconds");
  row = get();
  invalidateServerCommands(db, bot.id, guild); // The same invalidation used by replace/delete/leave.
  await directory.serverCommands.read(bot.id, guild);
  const cachedReads = reads;
  row = { ...row, revision: 43, forms: { ticket: { ...form, title: "Fresh revision" } } };
  for (const input of [click(), shared("fixed"), shared("apply")]) {
    const before: number = reads;
    const opened = await route(directory, input);
    assert.ok(opened.ok && "modal" in opened);
    if (!opened.ok || !("modal" in opened)) assert.fail();
    assert.equal(reads, before + 1); assert.equal(opened.modal.data.title, "Fresh revision");
    assert.equal(parseFormCustomId(opened.modal.data.custom_id, true)?.revision, 43);
  }
  assert.equal(reads, cachedReads + 3);
  row = null; invalidateServerCommands(db, bot.id, guild);
  await openAll(); const afterDelete = reads;
  await openAll(); assert.equal(reads, afterDelete);
});

test("buttons accept the current server's stored names; previews merge the same commands and forms", async () => {
  const { directory, get } = await fixture();
  const message = { content: "Open it", components: [{ type: "row" as const, components: [{ type: "button" as const, label: "Open", customId: "open", modal: "custom" }] }] };
  assert.doesNotThrow(() => toDiscordMessage(message, { bot: bot.id, allowEphemeral: false, modals: new Set(["ticket"]), serverModals: new Set(["custom"]) }));
  assert.throws(() => toDiscordMessage(message, { bot: bot.id, allowEphemeral: false, modals: new Set(["ticket"]), serverModals: new Set() }), /has no modal "custom"/);
  const preview = previewServerManifest((await directory.manifest(bot.id))!, get());
  assert.equal(preview.commands?.find(command => command.name === "rules")?.ephemeral, true);
  const apply = preview.commands?.find(command => command.name === "apply");
  assert.equal(commandModal(preview, apply?.modal)?.title, form.title);
  assert.equal(preview.modals?.custom, form);
});

test("manifest button ids beginning with digits and a colon are not mistaken for stored revisions", async () => {
  const { directory } = await fixture();
  for (const customId of ["42:ticket", "0:ticket"]) {
    const input = { ...click("ticket", customId), guild_id: other };
    const opened = await route(directory, input);
    const routed = await route(directory, { ...submit(opened, input), guild_id: other });
    assert.ok(routed.ok && "event" in routed && routed.event.kind === "interaction");
    if (routed.ok && "event" in routed && routed.event.kind === "interaction") assert.equal(routed.event.customId, customId);
  }
});
