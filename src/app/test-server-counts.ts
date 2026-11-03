/**
 * Test channels that copy a real server (docs/test-server-copy.md), counted by UTC day (test_server_counts,
 * migrations/202611032236_test_server_counts.sql): whether people try their bots in a copy of their real server, what
 * camel-builder's "Which server is this bot for?" card and the web picker lead to, and what runs on a copy catch. Each
 * row is a day, kind, actor (who ran the test: the person or camel-builder; '' where that doesn't apply), owner and bot,
 * and how many. Ids only: never a server's, channel's or role's name. The team's are counted too: the ops tools leave
 * them out when they read, as the dashboard does.
 *
 * A kind is a name here, not in the table, so a new one needs no migration. Counting never fails or holds up a preview
 * or a request: each is one upsert, not waited for; one that fails is logged and lost.
 */
import { randomBytes } from "node:crypto";
import type { Db } from "../db.ts";

/** Each kind, and what it counts (scripts/ops.ts test-servers and the ops connector's test_servers say these). */
export const TEST_SERVER_KINDS = {
  run_copy_picked: "a test run on a copy of the server the person picked",
  run_copy_auto: "a test run on a copy of the server worked out for the bot: the one server it is in, or the one the person's other bots on its app are in",
  run_made_up: "a test run on the made-up server with no copy tried: none picked or worked out, or the made-up server picked",
  run_gone: "a test run on the made-up server because the bot's app isn't in the server it would copy anymore",
  run_failed: "a test run on the made-up server because the copy couldn't be read just now (Discord didn't answer)",
  run_not_manager: "a test run on the made-up server because the person doesn't manage the server they picked anymore",
  caught_missing_channel: "in a run on a copy, a message that says #name as plain text where the server has no such channel (a name once a run)",
  caught_plain_channel: "in a run on a copy, a message that says #name as plain text where the server has that channel, so <#id> would link it (a name once a run)",
  caught_role_refused: "in a run on a copy, a role given, taken, edited or deleted that was refused because it is at or above the bot's own role",
  read_test_server: "camel-builder read a test channel's copy (read_test_server)",
  card_shown: "camel-builder's card \"Which server is this bot for?\" shown (pick_test_server)",
  card_server: "the card answered with one of the servers on it: the test channel copies it",
  card_another: "the card answered with Another server: the web picker's link offered",
  card_another_picked: "after Another server, the test channel copies a server it didn't copy before",
  card_many: "the card answered with Lots of servers",
  card_not_now: "the card declined: Not now",
  picker_opened: "the test channel's server picker opened on the web (once each time it opens)",
  picker_server: "a server picked in the web picker: the test channel copies it",
  picker_made_up: "the made-up server picked in the web picker",
  picker_add_clicked: "Add camelBot (or the bot's own app) clicked in the web picker, for a server the app isn't in",
} as const;

export type TestServerKind = keyof typeof TEST_SERVER_KINDS;
/** Who ran a test: the person or camel-builder; '' for kinds where that doesn't apply. */
export type TestServerActor = "person" | "builder" | "";

/**
 * The web picker's events (POST /api/bots/:id/preview/server/events), one person's a minute on a node, as the
 * paywall's (src/ops/events.ts PAYWALL_PER_MINUTE): any owner can send them, so a page sending them in a loop can't
 * fill the table.
 */
export const TEST_SERVER_EVENTS_PER_MINUTE = 10;

/** Where test channels' copies are counted. */
export interface TestServerCounter {
  add(kind: TestServerKind, at: { owner: string; bot: string; actor?: TestServerActor }): void;
}

const UPSERT = `
  insert into test_server_counts (day, kind, actor, owner, bot, n) values ((now() at time zone 'utc')::date, $1, $2, $3, $4, 1)
  on conflict (day, kind, actor, owner, bot) do update set n = test_server_counts.n + 1`;

/**
 * A deleted bot's counts, kept for the dashboard but no longer saying whose (deleting a bot deletes its data, as
 * bot_days has it: src/ops/activity.ts): one random id for the bot (`gone_` and 16 hex, nothing made from the bot's)
 * and no owner, its rows for the same day, kind and actor added together.
 */
export async function forgetTestServerBot(db: Pick<Db, "query">, bot: string): Promise<void> {
  await db.query(`
    with gone as (delete from test_server_counts where bot = $1 returning day, kind, actor, n)
    insert into test_server_counts (day, kind, actor, owner, bot, n)
    select day, kind, actor, '', $2, sum(n) from gone group by day, kind, actor
    on conflict (day, kind, actor, owner, bot) do update set n = test_server_counts.n + excluded.n`, [bot, `gone_${randomBytes(8).toString("hex")}`]);
}

export class TestServerCounts implements TestServerCounter {
  readonly #db: Pick<Db, "query">;
  readonly #pending = new Set<Promise<void>>();

  constructor(db: Pick<Db, "query">) {
    this.#db = db;
  }

  add(kind: TestServerKind, at: { owner: string; bot: string; actor?: TestServerActor }): void {
    const write = Promise.resolve()
      .then(() => this.#db.query(UPSERT, [kind, at.actor ?? "", at.owner, at.bot]))
      .then(() => {}, (error: unknown) => console.error(JSON.stringify({ type: "test_server_count_failed", kind, error: error instanceof Error ? error.message : String(error) })));
    this.#pending.add(write);
    void write.finally(() => this.#pending.delete(write));
  }

  /** Once every count asked for so far is written (or failed): for drain and tests. */
  async settled(): Promise<void> {
    await Promise.all([...this.#pending]);
  }
}
