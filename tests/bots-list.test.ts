import assert from "node:assert/strict";
import { test } from "node:test";
import { Bots } from "../src/api/bots.ts";
import { compilePages } from "../src/api/pages.ts";
import { Bot as BotSchema } from "../src/api/schemas.ts";
import type { BotManifest } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

test("bot details require a directory row and current access", async () => {
  const { pool } = await testDatabase(), db = pool();
  const bots = new Bots({ db } as ConstructorParameters<typeof Bots>[0]);
  const owner = "300000000000000001", collaborator = "300000000000000002", bot = "b000000000000001";
  const missing = { status: 404, code: "not_found", message: "No such bot" };
  await db.query("insert into users (id, name) values ($1, 'Owner'), ($2, 'Collaborator')", [owner, collaborator]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);

  assert.equal((await bots.worked(owner, bot)).bot, bot);
  await assert.rejects(bots.get(owner, bot), missing);

  await db.query("insert into discord_bots (bot, name) values ($1, 'detailbot')", [bot]);
  assert.equal((await bots.get(owner, bot)).id, bot);
  await assert.rejects(bots.get(collaborator, bot), missing);

  await db.query("insert into bot_shares (bot) values ($1)", [bot]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, collaborator]);
  assert.equal((await bots.get(collaborator, bot)).sharing?.role, "collaborator");
  await db.query("delete from bot_shares where bot = $1", [bot]);
  await assert.rejects(bots.get(collaborator, bot), missing);
});

test("strangerPagesHidden follows the released storage and custom pages visible to non-owners", async () => {
  const { pool } = await testDatabase(), db = pool();
  const owner = "300000000000000001";
  await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
  const bots = new Bots({ db } as ConstructorParameters<typeof Bots>[0]);
  const page = (access: "owner" | "guildAdmin" | "member", content = "<Text>Custom page</Text>") => ({
    "ui/index.tsx": `import { Page, Text, Button, bot } from "@camel/ui"; export default <Page title="Custom" access="${access}">${content}</Page>;`,
  });
  const admin = page("guildAdmin");
  const privateData: BotManifest = { ui: { data: { secret: { access: "owner", input: { type: "object" } } }, methods: {} } };
  const privateMethod: BotManifest = { ui: { data: {}, methods: { save: { access: "owner", input: { type: "object" } } } } };
  const cases: Array<{
    name: string; manifest: BotManifest; files: Record<string, string>; expected: boolean;
    camel?: boolean; unreleased?: boolean; noPages?: boolean; draft?: BotManifest; draftFiles?: Record<string, string>;
  }> = [
    { name: "implicit one database, custom admin page", manifest: {}, files: admin, expected: true },
    { name: "explicit one database, custom admin page", manifest: { storage: "bot" }, files: admin, expected: true },
    { name: "custom member page", manifest: {}, files: page("member"), expected: true },
    { name: "per-server storage despite one-database draft", manifest: { storage: "server" }, files: admin, draft: { storage: "bot" }, draftFiles: admin, expected: false },
    { name: "generated settings despite custom draft", manifest: { config: { enabled: { type: "boolean", label: "Enabled", default: true } } }, files: {}, draft: {}, draftFiles: admin, expected: false },
    { name: "Camel's app", manifest: {}, files: admin, camel: true, expected: false },
    { name: "nothing released", manifest: {}, files: admin, unreleased: true, draft: {}, draftFiles: admin, expected: false },
    { name: "no stored pages", manifest: {}, files: {}, noPages: true, expected: false },
    { name: "owner-only page", manifest: {}, files: page("owner"), expected: false },
    { name: "only owner data survives in the release", manifest: privateData, files: page("guildAdmin", '<Text>{bot.data("secret")}</Text>'), expected: false,
      draft: { ui: { data: { secret: { access: "member", input: { type: "object" } } }, methods: {} } }, draftFiles: page("guildAdmin", '<Text>{bot.data("secret")}</Text>') },
    { name: "only an owner method", manifest: privateMethod, files: page("member", '<Button label="Save" action={bot.method("save")} />'), expected: false },
    { name: "released handler is visible despite private draft", manifest: { ui: { data: { secret: { access: "guildAdmin", input: { type: "object" } } }, methods: {} } },
      files: page("guildAdmin", '<Text>{bot.data("secret")}</Text>'), draft: privateData, draftFiles: page("guildAdmin", '<Text>{bot.data("secret")}</Text>'), expected: true },
  ];
  const expected = new Map<string, (typeof cases)[number]>();
  for (const [index, entry] of cases.entries()) {
    const bot = `b${(index + 1).toString(16).padStart(15, "0")}`, app = String(500000000000000001n + BigInt(index));
    expected.set(bot, entry);
    if (!entry.camel) await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Own app', 'test', 'test', 'ready')", [app, owner]);
    // The saved manifest and newer version deliberately disagree with the release.
    const draft: BotManifest = entry.draft ?? { storage: "server" };
    await db.query("insert into discord_bots (bot, name, app, manifest) values ($1, $2, $3, $4)", [bot, `pagebot${index}`, entry.camel ? null : app, JSON.stringify(draft)]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
    for (const [version, manifest, files] of [[1, entry.manifest, entry.files], [2, draft, entry.draftFiles ?? {}]] as const) {
      const compiled = compilePages(files, manifest);
      assert.deepEqual(compiled.problems, [], entry.name);
      await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1, $2, '', $3, $4)",
        [bot, version, JSON.stringify(manifest), version === 1 && entry.noPages ? null : JSON.stringify(compiled.pages)]);
    }
    if (!entry.unreleased) await db.query("insert into bot_releases (bot, version) values ($1, 1)", [bot]);
  }
  const listed = await bots.list(owner);
  assert.equal(listed.length, cases.length);
  for (const raw of listed) {
    const entry = expected.get(raw.id)!;
    const bot = BotSchema.parse(raw);
    assert.equal(bot.strangerPagesHidden === true, entry.expected, entry.name);
    assert.equal(raw.strangerPagesHidden === true, entry.expected, entry.name);
  }
});
