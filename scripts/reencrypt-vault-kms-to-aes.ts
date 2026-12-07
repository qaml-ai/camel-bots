/**
 * Zero-downtime, idempotent KMS -> AES-256-GCM vault migration script.
 *
 * Re-encrypts every `kms:` ciphertext across all 5 Postgres tables (6 columns) that use TokenVault:
 *   1. discord_apps.token                  (context: application_id)
 *   2. discord_apps.client_secret          (context: `${application_id}:client-secret`)
 *   3. bot_secrets.sealed                  (context: `secret:${bot}:${name}`)
 *   4. bot_authorizations.access_token     (context: `${app}:authorization:${bot}:${user}`)
 *   5. bot_authorizations.refresh_token    (context: `${app}:authorization:${bot}:${user}`)
 *   6. discord_webhooks.token              (context: `webhook:${webhook}`)
 *   7. activity_sessions.discord_token     (context: `activity:${id}`)
 *
 * Every re-encrypted value is verified via LocalTokenVault.open() before updating Postgres.
 * Safe to run multiple times: rows already starting with `aes:` are skipped.
 *
 * Usage (with AWS credentials allowed to decrypt with the legacy KMS key, and TOKEN_ENCRYPTION_KEY):
 *   TOKEN_KMS_KEY_ID=... TOKEN_ENCRYPTION_KEY=... DATABASE_URL=... \
 *   node --experimental-strip-types scripts/reencrypt-vault-kms-to-aes.ts [--dry-run]
 */
import pg from "pg";
import { KmsTokenVault, LocalTokenVault } from "../src/discord/vault.ts";

const dryRun = process.argv.includes("--dry-run");
const kmsKeyId = process.env.TOKEN_KMS_KEY_ID?.trim();
const aesKey = process.env.TOKEN_ENCRYPTION_KEY?.trim();
const dbUrl = process.env.DATABASE_URL?.trim();

if (!kmsKeyId || !aesKey || !dbUrl) {
  throw new Error("TOKEN_KMS_KEY_ID, TOKEN_ENCRYPTION_KEY, and DATABASE_URL are required");
}

const kms = new KmsTokenVault({ keyId: kmsKeyId });
const aes = new LocalTokenVault(aesKey);
const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });

async function reencryptValue(context: string, sealed: string): Promise<string> {
  const plaintext = await kms.open(context, sealed);
  const next = await aes.seal(context, plaintext);
  const check = await aes.open(context, next);
  if (check !== plaintext) {
    throw new Error(`AES round-trip verification failed for context ${context}`);
  }
  return next;
}

async function main() {
  const summary: Record<string, { found: number; migrated: number }> = {};

  const runTable = async <T extends Record<string, unknown>>(
    name: string,
    selectSql: string,
    processRow: (row: T) => Promise<boolean>,
  ) => {
    const { rows } = await pool.query<T>(selectSql);
    let migrated = 0;
    for (const row of rows) {
      if (await processRow(row)) migrated++;
    }
    summary[name] = { found: rows.length, migrated };
    console.log(JSON.stringify({ type: "vault_reencrypt_table", table: name, found: rows.length, migrated, dryRun }));
  };

  try {
    await runTable<{ application_id: string; token: string }>(
      "discord_apps.token",
      "SELECT application_id, token FROM discord_apps WHERE token LIKE 'kms:%'",
      async (row) => {
        const next = await reencryptValue(row.application_id, row.token);
        if (!dryRun) {
          await pool.query(
            "UPDATE discord_apps SET token = $2 WHERE application_id = $1 AND token = $3",
            [row.application_id, next, row.token],
          );
        }
        return true;
      },
    );

    await runTable<{ application_id: string; client_secret: string }>(
      "discord_apps.client_secret",
      "SELECT application_id, client_secret FROM discord_apps WHERE client_secret LIKE 'kms:%'",
      async (row) => {
        const next = await reencryptValue(`${row.application_id}:client-secret`, row.client_secret);
        if (!dryRun) {
          await pool.query(
            "UPDATE discord_apps SET client_secret = $2 WHERE application_id = $1 AND client_secret = $3",
            [row.application_id, next, row.client_secret],
          );
        }
        return true;
      },
    );

    await runTable<{ bot: string; name: string; sealed: string }>(
      "bot_secrets.sealed",
      "SELECT bot, name, sealed FROM bot_secrets WHERE sealed LIKE 'kms:%'",
      async (row) => {
        const next = await reencryptValue(`secret:${row.bot}:${row.name}`, row.sealed);
        if (!dryRun) {
          await pool.query(
            "UPDATE bot_secrets SET sealed = $3 WHERE bot = $1 AND name = $2 AND sealed = $4",
            [row.bot, row.name, next, row.sealed],
          );
        }
        return true;
      },
    );

    await runTable<{ bot: string; user: string; app: string; access_token: string; refresh_token: string | null }>(
      "bot_authorizations",
      `SELECT bot, "user", app, access_token, refresh_token FROM bot_authorizations WHERE access_token LIKE 'kms:%' OR refresh_token LIKE 'kms:%'`,
      async (row) => {
        const ctx = `${row.app}:authorization:${row.bot}:${row.user}`;
        const nextAccess = row.access_token.startsWith("kms:")
          ? await reencryptValue(ctx, row.access_token)
          : row.access_token;
        const nextRefresh = row.refresh_token?.startsWith("kms:")
          ? await reencryptValue(ctx, row.refresh_token)
          : row.refresh_token;
        if (!dryRun) {
          await pool.query(
            `UPDATE bot_authorizations SET access_token = $3, refresh_token = $4 WHERE bot = $1 AND "user" = $2 AND access_token = $5`,
            [row.bot, row.user, nextAccess, nextRefresh, row.access_token],
          );
        }
        return true;
      },
    );

    await runTable<{ channel: string; webhook: string; token: string }>(
      "discord_webhooks.token",
      "SELECT channel, webhook, token FROM discord_webhooks WHERE webhook IS NOT NULL AND token LIKE 'kms:%'",
      async (row) => {
        const next = await reencryptValue(`webhook:${row.webhook}`, row.token);
        if (!dryRun) {
          await pool.query(
            "UPDATE discord_webhooks SET token = $2 WHERE channel = $1 AND token = $3",
            [row.channel, next, row.token],
          );
        }
        return true;
      },
    );

    await runTable<{ id: string; discord_token: string }>(
      "activity_sessions.discord_token",
      "SELECT id, discord_token FROM activity_sessions WHERE discord_token LIKE 'kms:%'",
      async (row) => {
        const next = await reencryptValue(`activity:${row.id}`, row.discord_token);
        if (!dryRun) {
          await pool.query(
            "UPDATE activity_sessions SET discord_token = $2 WHERE id = $1 AND discord_token = $3",
            [row.id, next, row.discord_token],
          );
        }
        return true;
      },
    );

    console.log(JSON.stringify({ type: "vault_reencrypt_done", dryRun, summary }));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
