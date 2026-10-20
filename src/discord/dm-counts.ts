/**
 * What happens in people's DMs with the shared app, counted by UTC day (dm_counts, migrations/107_dm_counts.sql): where
 * their messages went, what became of those that went to bots, their switches (dm-chat.ts), camelBot's questions about
 * who a DM is for (dm-asks.ts), and what bots sent there.
 * Before these, a DM that went nowhere (to a bot with no message handler, say) left no trace. Counts by day and kind
 * only: never who, which bot or what was said. Own apps' DMs aren't counted: they are their own app's, not the shared
 * one's.
 *
 * A kind is a name here, not in the table, so a new one needs no migration. Counting never fails or holds up a message:
 * each is one upsert, not waited for; one that fails is logged and lost.
 */
import type { Db } from "../db.ts";

/** Each kind, and what it counts (scripts/ops.ts dms and the ops connector's dms tool say these). */
export const DM_KINDS = {
  to_builder: "a person's DM that went to camel-builder: a reply to its message, or they're talking to it",
  to_bot_reply: "a person's DM that went to a bot as a reply to its message, just that once",
  to_bot_target: "a person's DM that went to the bot they're talking to",
  reply_refused: "a reply to a bot that doesn't chat in DMs: not sent, and camelBot said so",
  fallback: "a DM to a bot they were talking to that no longer chats in DMs: it went to camel-builder, and they're talking to it now",
  held: "a typed DM camelBot held to ask \"Who's this for?\" (one typed while it asks joins the question, and counts too); once picked, it counts again where it went",
  asked_bot: "a question asked because another bot that chats in DMs messaged them in the last hour, since they last wrote",
  asked_away: "a question asked because they talk to a bot and last wrote 3 days ago or more (with asked_bot, both count)",
  picked_once: "a question answered with the bot that just messaged them: what was held went to it just that once",
  picked_switch: "a question answered with a bot they talk to from now on: the same one as at the question before, or after 3 days away",
  picked_same: "a question answered with the bot they talk to: nothing changed",
  picked_builder: "a question answered with camel-builder (after 3 days away, they talk to it from now on)",
  to_bot_held: "a held DM that went to the bot they picked",
  ask_expired: "a held row 23 hours old, its question unanswered or its pick never delivered: it says \"Not sent.\", and what it held was dropped",
  cant_read: "camelBot's note that a bot can't read messages: someone talking to camel-builder typed after it messaged them in the last hour, and it went to camel-builder (once per such message)",
  switch_button: "a switch by a button on a bot's DM message (Talk to, Back to camel-builder)",
  chat_button: "a click on a bot's Chat in DMs button that left them talking to it in their DM (in a server: the DM opened there; on its DM message: switched); a double click isn't counted again",
  dms_closed: "a Chat in DMs click in a server whose DM Discord refused (50007: their DMs closed): told how to open them, and the bot got nothing",
  try_here: "a switch by Try it here, camel-builder's card after it publishes a bot that chats in DMs",
  no_room: "a bot's DM message with no room for its button, which stayed on its older message",
  button_failed: "a failed fetch or edit of a bot's DM message for its button (moving, keeping, flipping or relabelling it)",
  skipped: "of those to bots, one to a bot with no message handler: it never ran, and nothing answered",
  not_run: "of those to bots, one to a bot that didn't run it: paused, or with no published version",
  heard: "of those to bots, one a bot ran on and posted nothing for (no message, reaction or agent turn)",
  failed: "of those to bots, one whose bot's handler failed",
  bot_reply: "a bot's message in a DM conversation: ctx.reply or ctx.discord.send there, or its agent's answer",
  bot_dm: "a DM a bot started (ctx.discord.dm)",
  bot_ephemeral: "a bot's ephemeral reply in a server, sent to the person as a DM instead",
} as const;

export type DmKind = keyof typeof DM_KINDS;

/** Where DMs are counted. */
export interface DmCounter {
  add(kind: DmKind): void;
}

const UPSERT = `
  insert into dm_counts (day, kind, count) values ((now() at time zone 'utc')::date, $1, 1)
  on conflict (day, kind) do update set count = dm_counts.count + 1`;

export class DmCounts implements DmCounter {
  readonly #db: Pick<Db, "query">;
  readonly #pending = new Set<Promise<void>>();

  constructor(db: Pick<Db, "query">) {
    this.#db = db;
  }

  add(kind: DmKind): void {
    const write = Promise.resolve()
      .then(() => this.#db.query(UPSERT, [kind]))
      .then(() => {}, (error: unknown) => console.error(JSON.stringify({ type: "dm_count_failed", kind, error: (error as Error).message })));
    this.#pending.add(write);
    void write.finally(() => this.#pending.delete(write));
  }

  /** Once every count asked for so far is written (or failed): for drain and tests. */
  async settled(): Promise<void> {
    await Promise.all([...this.#pending]);
  }
}
