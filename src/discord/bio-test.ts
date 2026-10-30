/**
 * The About me line test (approved by the founder 2026-10-20; docs/operations/README.md, "The About me line test"):
 * does a line people in a server can act on at once, "Made with camelAI. Try /camel create", bring more new builders
 * than the address alone? `/camel create` needs no permission and no website: anyone in the server can run it, its
 * answer is private, and camel-builder opens in their DMs.
 *
 * - The split: a server is in the test (`camel-create`) when the first 4 bytes of the sha256 of the salt and its id, as
 *   a number, are 0 modulo 5: 1 in 5 of Camel's app's servers, the same on every node and every start, and unrelated to
 *   anything else about the server. The rest are `control`. A new salt is a new split, so a new test.
 * - What changes: with the test on, every camel bot's look in a test server ends with BIO_TEST_LINE instead of
 *   MADE_WITH_LINE (ServerProfiles.desired). A server where no bot has a look shows camelBot's own About me, one for
 *   every server, so it can't be split: it's outside the test. Own apps keep one About me each, never changed. A server
 *   whose look is a bot that goes without any line (paid credits: src/discord/made-with-off.ts) is out of it too: its
 *   runs are `none`, and the readout leaves it out of both arms.
 * - On unless BIO_TEST=off (bioTestFromEnv, src/app/main.ts). Each node's start queues the servers whose About me ends
 *   with another line than their own (ServerProfiles.backfill), so turning it on sends the test servers the test's
 *   line, and off sends them the usual line back, once, at the backfill's pace.
 * - A stop is for good (recordBioTest): once a node has started with it off, a node with it on (an old task restarting
 *   in the rollout that turns it off) goes by the stop and shows the usual line. Turning the test back on takes a new
 *   salt, so a new split and a new test, with weeks of its own.
 * - What's counted: each /camel create (camel_create_runs: the server, whether Camel's app was in it, and what its About
 *   me showed then), the accounts it makes (signup_ref `camel-create`), and the readout over both arms (the ops
 *   `bio_test` tool, src/ops/bio-test.ts). A run keeps its server 90 days (forgetCreateRunServers), longer than the
 *   readout's 12 weeks.
 */
import { createHash } from "node:crypto";
import type { Db, Sql } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { BIO_TEST_LINE, LEGACY_MADE_WITH_LINES, MADE_WITH_LINE } from "../shared/made-with.ts";

export const BIO_TEST = Object.freeze({
  /** Names this split: a new one is a new test (bio_tests has a row per salt). */
  salt: "bio-camel-create-1",
  /** 1 server in this many is in the test. */
  oneIn: 5,
});

/** A server's side of the split: `camel-create` shows the test's line while the test is on; `control` never does. */
export type BioArm = "camel-create" | "control";
export const BIO_ARMS: readonly BioArm[] = Object.freeze(["camel-create", "control"]);

/**
 * BIO_TEST as set: trimmed and in any case, off, false or 0 turn the test off; on, true, 1, empty or unset leave it on.
 * Anything else stops the node starting (a typo is never taken as either).
 */
export function bioTestFromEnv(value: string | undefined): boolean {
  const given = (value ?? "").trim().toLowerCase();
  if (["off", "false", "0"].includes(given)) return false;
  if (["on", "true", "1", ""].includes(given)) return true;
  throw new Error(`BIO_TEST is on or off (or true, false, 1, 0; unset is on), not ${JSON.stringify(value)}`);
}

/** The server's side of the split, by the salted hash of its id (never changes for a salt). */
export function bioArm(guild: Snowflake): BioArm {
  const digest = createHash("sha256").update(`${BIO_TEST.salt}:${guild}`).digest();
  return digest.readUInt32BE(0) % BIO_TEST.oneIn === 0 ? "camel-create" : "control";
}

/** The line a server's looks end with: the test's in a test server while the test is on, else the usual one. */
export function madeWithLineFor(guild: Snowflake, on: boolean): string {
  return on && bioArm(guild) === "camel-create" ? BIO_TEST_LINE : MADE_WITH_LINE;
}

/**
 * The test's state as a node starts, and whether it is on here. On: its first start is when it began (kept once), and
 * it is on unless it was stopped. Off: the first start after it began is when it stopped. A stop is for good: a node
 * with it on that starts after (an old task restarting in the rollout that turned it off) finds it and goes by it, so
 * the test stays off and its weeks end there. To test again, take a new salt.
 */
export async function recordBioTest(db: Db | Sql, on: boolean): Promise<boolean> {
  if (!on) {
    await db.query("update bio_tests set stopped_at = now() where salt = $1 and stopped_at is null", [BIO_TEST.salt]);
    return false;
  }
  await db.query("insert into bio_tests (salt) values ($1) on conflict (salt) do nothing", [BIO_TEST.salt]);
  const { rows: [row] } = await db.query<{ stopped_at: Date | null }>("select stopped_at from bio_tests where salt = $1", [BIO_TEST.salt]);
  return !row?.stopped_at;
}

/** The lines a control server's About me ends with: the usual one, or one from before it (LEGACY_MADE_WITH_LINES). */
export const CONTROL_LINES: readonly string[] = Object.freeze([MADE_WITH_LINE, ...LEGACY_MADE_WITH_LINES]);

/**
 * One /camel create, by `user` in `guild` (null outside a server): kept with whether Camel's app was in that server
 * (discord_guilds.installed; not when it ran from the person's own apps, a user install), what the server's About me
 * ended with as Discord last took it (guild_bot_profiles.applied: camel-create, the test's line; control, the usual
 * one; none, no line, its look's bot going without one; or null without a bot's look there), and whether it made their
 * account.
 */
export async function recordCreateRun(db: Db | Sql, run: { user: Snowflake; guild: Snowflake | null; newAccount: boolean }): Promise<void> {
  await db.query(`
    insert into camel_create_runs (user_id, guild, new_account, app_installed, shown)
    values ($1, $2::text, $3,
      case when $2::text is null then null else coalesce((select g.installed from discord_guilds g where g.guild = $2::text), false) end, (
      select case when p.applied->>'bio' is null then null when right(p.applied->>'bio', char_length($4::text)) = $4::text then 'camel-create'
        when exists (select 1 from unnest($5::text[]) as l (line) where right(p.applied->>'bio', char_length(l.line)) = l.line) then 'control' else 'none' end
      from guild_bot_profiles p where p.guild = $2::text))`,
    [run.user, run.guild, run.newAccount, BIO_TEST_LINE, CONTROL_LINES]);
}

/** How long a /camel create run keeps its server (a server id, no member's data). */
export const CREATE_RUN_SERVER_DAYS = 90;

/** Runs older than CREATE_RUN_SERVER_DAYS lose their server (the watcher's daily job). How many did. */
export async function forgetCreateRunServers(db: Db | Sql): Promise<number> {
  const { rowCount } = await db.query(`update camel_create_runs set guild = null where guild is not null and at < now() - interval '${CREATE_RUN_SERVER_DAYS} days'`);
  return rowCount ?? 0;
}
