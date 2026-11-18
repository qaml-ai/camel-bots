// Postgres preview integration: run remotely. Bundle and execution are stubbed; the API and stores are real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Bots, PREVIEW_GUILD, type BotsDeps } from "../src/api/bots.ts";
import type { PreviewRequest, PreviewResult } from "../src/app/dispatcher.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { PreviewServerCommands } from "../src/app/preview-server-commands.ts";
import { PreviewServer } from "../src/app/preview-server.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import type { BotManifest, BotModal, PageEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const BOT = "b0000000000000001", OTHER_GUILD = "100000000000000099";
const USER = { id: "200000000000000001", name: "Ana" };
const form: BotModal = { title: "Stored form", fields: [{ id: "question", label: "Question" }] };

test("page preview writes feed command events, form submits, buttons and default suggestions in that generation", async t => {
  const db = (await testDatabase()).pool();
  await db.query("insert into users (id, name) values ($1, $2)", [USER.id, USER.name]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, USER.id]);
  const directory = new PgBotDirectory(db);
  await directory.createBot({ id: BOT, name: "mochi" });
  const requests: PreviewRequest[] = [];
  const previews = new PreviewServerCommands(db);
  const manifest: BotManifest = { commands: [], modals: { ticket: { title: "Manifest", fields: [{ id: "old", label: "Old question" }] } } };
  const bots = new Bots({ db, admin: { directory }, rest: {}, dispatcher: {
    preview: async (request: PreviewRequest): Promise<PreviewResult> => {
      requests.push(request);
      assert.deepEqual(request.manifest, manifest, "execution still gets the unmodified code manifest");
      const forms = (await previews.read(BOT, request.preview!.generation, request.event.guild!)).forms;
      const host = new RecordingDiscordHost(request.event, { manifest: request.manifest, serverModalNames: Object.keys(forms) });
      if (request.event.kind === "command") await host.reply(request.event, { content: "Open a ticket", components: [
        { type: "row", components: [{ type: "button", label: "Open", customId: "open", modal: "custom" }] },
      ] });
      return { outcome: { ok: true, wallMs: 0, logs: [] }, actions: host.actions, costUsd: 0 };
    },
  } } as unknown as BotsDeps);
  t.mock.method(bots, "bundle", async (): ReturnType<Bots["bundle"]> => ({ ok: true, manifest, script: "", handlers: ["command", "interaction"], pages: [], warnings: [] }));
  const { previewGeneration: generation } = await bots.worked(USER.id, BOT);
  const page: PageEvent = { kind: "page", bot: BOT, guild: PREVIEW_GUILD, channel: null, user: USER, at: Date.now(), op: "method", name: "save", args: {},
    call: { id: "preview-call", guild: { id: PREVIEW_GUILD, name: "Preview" }, user: USER, rights: "manager", channel: null, surface: "web", instance: null, preview: true } };
  const host = new RecordingDiscordHost(page, { manifest, commandPrefix: "mochi", serverCommands: previews.writer(BOT, generation, manifest) });
  await host.setServerForms({ ticket: form, custom: form });
  assert.deepEqual(await host.setServerCommands([{ name: "rules", description: "Rules", ephemeral: true }]), ["/mochi rules"]);
  assert.equal(host.actions.length, 2);
  const filled = await bots.previewFill(USER.id, BOT, { kind: "command" });
  assert.equal(filled.input.command, "rules");
  const run = await bots.preview(USER, BOT, { ...filled.input, options: { stale: "ignored" } });
  assert.equal(run.outcome?.ok, true);
  const command = requests.at(-1)!.event;
  assert.ok(command.kind === "command");
  assert.equal(command.name, "rules"); assert.equal(command.group, undefined);
  assert.deepEqual(command.options, {}); assert.equal(command.interaction.ephemeral, true);
  const reply = run.actions?.find(action => action.type === "reply");
  assert.ok(reply?.type === "reply");
  await assert.rejects(bots.preview(USER, BOT, { kind: "interaction", customId: "open", messageId: reply.id }), /open opens form "custom".*Submit the form/);
  await bots.preview(USER, BOT, { kind: "interaction", customId: "open", messageId: reply.id, modal: "custom", fields: { question: "Button answer" } });
  const button = requests.at(-1)!.event;
  assert.ok(button.kind === "interaction");
  assert.deepEqual([button.customId, button.modal, button.fields, button.message?.id], ["open", "custom", { question: "Button answer" }, reply.id]);
  await host.setServerCommands([{ name: "apply", description: "Apply", form: "ticket", ephemeral: true }]);
  const submit = await bots.previewFill(USER.id, BOT, { kind: "interaction", fields: { question: "Command answer" } });
  assert.equal(submit.input.customId, "apply");
  await bots.preview(USER, BOT, submit.input);
  const submitted = requests.at(-1)!.event;
  assert.ok(submitted.kind === "interaction");
  assert.deepEqual([submitted.customId, submitted.modal, submitted.fields, submitted.message, submitted.interaction.ephemeral],
    ["/apply", "ticket", { question: "Command answer" }, undefined, true]);
  await host.setServerForms({ ticket: { ...form, fields: [{ id: "question", label: "Question", required: false }] }, custom: form });
  await bots.preview(USER, BOT, { kind: "interaction", customId: "apply" });
  const empty = requests.at(-1)!.event;
  assert.ok(empty.kind === "interaction");
  assert.deepEqual([empty.customId, empty.modal, empty.fields, empty.message, empty.interaction.ephemeral],
    ["/apply", "ticket", {}, undefined, true]);
  // Manifest forms, including groups, still carry their plain command names in both submit paths.
  manifest.commands = [{ name: "fixed", description: "Manifest form", modal: { ...form, fields: [{ id: "question", label: "Question", required: false }] } },
    { name: "grouped", group: "tools", description: "Grouped form", modal: { ...form, fields: [{ id: "question", label: "Question", required: false }] } }];
  for (const fields of [undefined, {}]) for (const customId of ["fixed", "tools grouped"]) {
    await bots.preview(USER, BOT, { kind: "interaction", customId, ...(fields ? { fields } : {}) });
    const event = requests.at(-1)!.event;
    assert.ok(event.kind === "interaction");
    assert.deepEqual([event.customId, event.group], customId === "fixed" ? ["fixed", undefined] : ["grouped", "tools"]);
  }
  manifest.commands = [];
  await assert.rejects(bots.preview(USER, BOT, { kind: "command", command: "apply" }), /\/apply opens a form: submit it/);
  await assert.rejects(bots.preview(USER, BOT, { kind: "interaction", customId: "missing", fields: {} }), /Commands with a form.*apply.*custom/);
  // Another server's set never enters this server's suggestions or form lookup.
  await previews.writer(BOT, generation, manifest)(OTHER_GUILD, "forms", { elsewhere: form });
  await assert.rejects(bots.preview(USER, BOT, { kind: "interaction", customId: "open", modal: "elsewhere", fields: { question: "Wrong server" } }), /no modal "elsewhere"/);
  await new PreviewServer(db).drop(BOT, generation);
  await db.query("update app_bots set preview_generation = preview_generation + 1 where bot = $1", [BOT]);
  await assert.rejects(bots.previewFill(USER.id, BOT, { kind: "command" }), /manifest has no commands/);
  await assert.rejects(bots.preview(USER, BOT, { kind: "interaction", customId: "open", modal: "custom", fields: { question: "Reset" } }), /no modal "custom"/);
  assert.equal((await db.query("select 1 from bot_server_command_changes where guild_id not like 'preview:%'")).rowCount, 0, "previews never spend the live change budget");
  for (const table of ["bot_server_commands", "server_command_syncs", "bot_changes"]) {
    assert.equal((await db.query(`select 1 from ${table}`)).rowCount, 0, `${table} stays untouched by previews`);
  }
});
