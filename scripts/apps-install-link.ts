#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// One-off (2026-10-17): make every connected own app's install link add its bot. A new Discord app's guild install has
// only `applications.commands`, so its own link (the portal's "Discord Provided Link", the Add App button on its
// profile) offered "Create commands" and never "Add a bot to a server". Apps get this as they connect, get a new token,
// or their bot is moved or released (DiscordApps.syncInstallLink); this does it for the ones connected before.
//
// For each ready app: its bot's permissions (its released manifest's, botPermissions; the basic ones while it runs
// none), and installLinkUpdate on what Discord says now. A dry run (the default) only reads and counts; --apply sends
// the change (PATCH /applications/@me integration_types_config). Scopes and permissions an owner added stay, a Custom
// URL install link is left alone, and an app already set changes nothing, so it is safe to run twice.
//
// Run in a nodes task with ECS Exec (infra/terraform/README.md, "Maintenance scripts"): it needs DATABASE_URL and the
// token vault's settings (TOKEN_KMS_KEY_ID), which the task has. No token is printed.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/apps-install-link.ts [--apply]
import { createPool } from "../src/db.ts";
import { DiscordApps, installLinkUpdate, vaultFromEnv } from "../src/discord/index.ts";
import { botPermissions } from "../src/discord/install.ts";

const apply = process.argv.includes("--apply");
const fail = (message: string): never => { console.error(message); process.exit(2); };
const db = createPool(process.env.DATABASE_URL ?? fail("Set DATABASE_URL"));
const vault = vaultFromEnv(process.env) ?? fail("Set TOKEN_KMS_KEY_ID (or TOKEN_ENCRYPTION_KEY)");
const apps = new DiscordApps({
  db, vault, publicUrl: process.env.PUBLIC_URL ?? "https://bots.camelai.com", sharedApplicationId: process.env.DISCORD_APPLICATION_ID ?? "0",
  ...(process.env.DISCORD_API_BASE ? { apiBase: process.env.DISCORD_API_BASE } : {}),
});

const counts = { set: 0, current: 0, custom: 0, unavailable: 0, failed: 0 };
try {
  const { rows } = await db.query<{ application_id: string; manifest: Parameters<typeof botPermissions>[0] }>(`
    select a.application_id, b.manifest from discord_apps a left join discord_bots b on b.app = a.application_id
    where a.status = 'ready' order by a.application_id`);
  for (const row of rows) {
    const permissions = botPermissions(row.manifest);
    if (apply) {
      const result = await apps.syncInstallLink(row.application_id, permissions);
      counts[result === "updated" ? "set" : result]++;
      if (result !== "current") console.log(`${row.application_id}\t${result === "updated" ? "set" : result}`);
      continue;
    }
    try {
      const { rest } = await apps.client(row.application_id);
      const change = installLinkUpdate(await rest.get("/applications/@me", { retries: 0 }), permissions);
      const kind = change.kind === "update" ? "set" : change.kind;
      counts[kind]++;
      if (kind !== "current") console.log(`${row.application_id}\t${kind === "set" ? "would set" : kind}`);
    } catch (error) {
      counts.failed++;
      console.log(`${row.application_id}\tfailed: ${(error as Error).message.slice(0, 200)}`);
    }
  }
  console.log(`${rows.length} ready apps: ${apply ? "set" : "to set"} ${counts.set}, already set ${counts.current}, Custom URL (left alone) ${counts.custom}, `
    + `${apply ? `not ready ${counts.unavailable}, ` : ""}failed ${counts.failed}`);
  if (!apply) console.log("dry run: nothing changed. Run again with --apply to set them.");
} finally {
  await db.end();
}
process.exit(counts.failed ? 1 : 0);
