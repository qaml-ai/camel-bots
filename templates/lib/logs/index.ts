// Logs: a server log in a channel staff pick. Deleted messages (with what they said), bulk deletes as one entry with a
// .txt, edits (before and after), joins and leaves, role changes, staff's bans, kicks and timeouts in Discord, and
// server changes. With moderation in the bot, deleted and edited messages come from its message cache (its
// `moderation:deleted` and `moderation:edited`), so nothing is kept twice; alone, this module keeps its own, and only
// while a log channel is set. README.md says what to change where.
import type { Manifest } from "camel-bots";
import { defineModule } from "../core/index.ts";
import { SETTINGS } from "./settings.ts";
import { flush, logAudit, logDeleted, logEdited, logMember, logged } from "./entries.ts";
import { dashboardUi } from "./dashboard.ts";

const MIGRATIONS = [
  // Its own message cache, used only without moderation: what deleted and edited messages said.
  "create table if not exists logs_messages (guild_id text not null, message_id text not null, channel_id text not null, user_id text not null, user_name text not null, at integer not null, until integer not null, text text not null, primary key (guild_id, message_id))",
  "create index if not exists logs_messages_until on logs_messages (until)",
  "create table if not exists logs_buffer (guild_id text not null, id integer not null, data text not null, at integer not null, primary key (guild_id, id))",
];

// `edits`: edited and deleted messages; `members`: joins and leaves (where Discord allows it); `audit`: role, staff and
// server changes; `history` and `channels` are moderation's, not needed here.
// TEMPORARY (drop at the merge of thread A's core PR, template version 23): compose still asks a module with page
// handlers for `roles`. The core PR lets a page read its caller's permissions without it, and logs takes no new flag.
const MANIFEST: Manifest = { edits: true, members: true, audit: true, roles: true };

type Kept = { message_id: string; user_id: string; user_name: string; text: string; at: number };

export default defineModule({
  id: "logs",
  title: "Logs",
  description: "A server log: deleted and edited messages, joins, role changes and server changes.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  manifest: MANIFEST,

  // A log reads every person's message on purpose (those for other camel bots too), only to keep its text for a day:
  // it answers none. With moderation in the bot, moderation keeps them.
  async message(event, ctx, core) {
    if (!event.guild || event.message.fromBot || core.module("moderation")) return;
    const settings = await core.settings(event.guild);
    if (!settings.logDeletes && !settings.logEdits || !logged(settings, event.channel) || !event.message.content) return;
    await ctx.sql.exec(
      "insert into logs_messages (guild_id, message_id, channel_id, user_id, user_name, at, until, text) values (?, ?, ?, ?, ?, ?, ?, ?) on conflict (guild_id, message_id) do nothing",
      event.guild, event.message.id, event.channel, event.user.id, event.user.name, event.at, event.at + settings.keepText, event.message.content);
  },

  async messageDeleted(event, ctx, core) {
    if (core.module("moderation")) return;
    const rows = await ctx.sql.query<Kept>("select message_id, user_id, user_name, text, at from logs_messages where guild_id = ? and message_id in (select value from json_each(?)) order by at", event.guild, JSON.stringify(event.messages));
    await ctx.sql.exec("delete from logs_messages where guild_id = ? and message_id in (select value from json_each(?))", event.guild, JSON.stringify(event.messages));
    await logDeleted(ctx, core, event.guild, event.channel, rows.map(row => ({ id: row.message_id, user: row.user_id, name: row.user_name, text: row.text, at: row.at })), event.messages.length);
  },

  async messageEdited(event, ctx, core) {
    if (!event.guild || core.module("moderation")) return;
    const [row] = await ctx.sql.query<Kept>("select message_id, user_id, user_name, text, at from logs_messages where guild_id = ? and message_id = ?", event.guild, event.message.id);
    if (!row || row.text === event.message.content) return;
    await ctx.sql.exec("update logs_messages set text = ? where guild_id = ? and message_id = ?", event.message.content, event.guild, event.message.id);
    await logEdited(ctx, core, event.guild, event.channel, event.message.id, { user: row.user_id, name: row.user_name }, row.text, event.message.content);
  },

  member: (event, ctx, core) => logMember(event, ctx, core),
  audit: (event, ctx, core) => logAudit(event, ctx, core),

  async timer(timer, ctx, core) {
    if (timer.kind === "flush") await flush(ctx, core, timer.guild);
  },

  // The dashboard (page.tsx, dashboard.ts): what's logged and where, entries waiting to post, a test entry.
  ui: dashboardUi,

  async sweep(run, ctx) {
    await ctx.sql.exec("delete from logs_messages where rowid in (select rowid from logs_messages where until < ? limit 5000)", run.at);
    await ctx.sql.exec("delete from logs_buffer where at < ?", run.at - 3_600_000);
  },

  on: {
    "moderation:deleted": (data, ctx, core) => logDeleted(ctx, core, data.guild, data.channel, data.messages, data.messages.length),
    "moderation:edited": (data, ctx, core) => logEdited(ctx, core, data.guild, data.channel, data.message, data, data.before, data.after),
    // Moderation's /mod setup made #server-log: it is the log now.
    async "logs:use-channel"(data, ctx, core) {
      await core.setSetting(data.guild, "logChannel", data.channel);
      return true;
    },
  },

  // What welcome reads (whether to leave out its own join lines), and moderation's setup (the log channel now).
  api: (ctx, core) => ({
    joinLog: async guild => {
      const settings = await core.settings(guild);
      return settings.logChannel ? settings.logJoins : "off";
    },
    channel: async guild => (await core.settings(guild)).logChannel,
  }),
});
