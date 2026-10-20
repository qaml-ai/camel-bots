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
 *   every server, so it can't be split: it's outside the test. Own apps keep one About me each, never changed.
 * - On unless BIO_TEST=off (src/app/main.ts). Each node's start queues the servers whose About me ends with another
 *   line than their own (ServerProfiles.backfill), so turning it on sends the test servers the test's line, and off
 *   sends them the usual line back, once, at the backfill's pace.
 * - What's counted: each /camel create (camel_create_runs: the server, and what its About me showed then), the accounts
 *   it makes (signup_ref `camel-create`), and the readout over both arms (the ops `bio_test` tool, src/ops/bio-test.ts).
 */
import { createHash } from "node:crypto";
import type { Db, Sql } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { BIO_TEST_LINE, MADE_WITH_LINE } from "../shared/made-with.ts";

export const BIO_TEST = Object.freeze({
  /** Names this split: a new one is a new test (bio_tests has a row per salt). */
  salt: "bio-camel-create-1",
  /** 1 server in this many is in the test. */
  oneIn: 5,
});

/** A server's side of the split: `camel-create` shows the test's line while the test is on; `control` never does. */
export type BioArm = "camel-create" | "control";
export const BIO_ARMS: readonly BioArm[] = Object.freeze(["camel-create", "control"]);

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
 * The test's state, as a node starts: on, its first start is when it began (kept once; a start after it was turned off
 * clears the stop); off, the first start after it was on is when it stopped.
 */
export async function recordBioTest(db: Db | Sql, on: boolean): Promise<void> {
  if (on) {
    await db.query("insert into bio_tests (salt) values ($1) on conflict (salt) do update set stopped_at = null where bio_tests.stopped_at is not null", [BIO_TEST.salt]);
  } else {
    await db.query("update bio_tests set stopped_at = now() where salt = $1 and stopped_at is null", [BIO_TEST.salt]);
  }
}

/**
 * One /camel create, by `user` in `guild` (null outside a server): kept with what the server's About me ended with as
 * Discord last took it (guild_bot_profiles.applied: camel-create, control, or null without a bot's look there), and
 * whether it made their account.
 */
export async function recordCreateRun(db: Db | Sql, run: { user: Snowflake; guild: Snowflake | null; newAccount: boolean }): Promise<void> {
  await db.query(`
    insert into camel_create_runs (user_id, guild, new_account, shown)
    values ($1, $2, $3, (
      select case when p.applied->>'bio' is null then null when right(p.applied->>'bio', char_length($4::text)) = $4::text then 'camel-create' else 'control' end
      from guild_bot_profiles p where p.guild = $2))`,
    [run.user, run.guild, run.newAccount, BIO_TEST_LINE]);
}
