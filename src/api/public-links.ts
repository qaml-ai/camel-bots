import { createHmac, randomInt } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import type { BotManifest } from "../types.ts";
import { ApiError, badRequest, notFound } from "./http.ts";
import type { VoiceCalls } from "../app/voice.ts";
import type { Bots } from "./bots.ts";
import { recordChange } from "./bot-changes.ts";
import { nameKey } from "../shared/known-names.ts";
import { ownAboutMe } from "../shared/made-with.ts";
import { needsChannel } from "../shared/next-steps.ts";
import { USAGE_SQL } from "../ops/queries.ts";
import { opsEvent } from "../ops/events.ts";
import { bindChannels } from "../discord/pg-directory.ts";
import { ALL_CHANNELS } from "../discord/directory.ts";
import { queueGuilds } from "../discord/server-profiles.ts";
import { declaredCapabilities, invalidatePublicServers, lockPublicBot } from "../discord/public-consent.ts";

export const PUBLIC_RESERVED_NAMES = new Set("discord support admin mod moderator staff system official nitro wumpus clyde automod mee6 dyno carl carlbot carl-bot probot wick arcane tickettool ticket-tool dank-memer dankmemer pokecord mudae rythm groovy".split(" "));
/** Display names are free text: normalize words as bot names, without matching substrings. */
export function reservedDisplayName(name: string | null): boolean {
  if (!name) return false;
  const normalized = name.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "");
  const words = [...normalized.split(/[^\p{L}\p{N}]+/gu), ...normalized.split(/[^\p{L}\p{N}-]+/gu)];
  return PUBLIC_RESERVED_NAMES.has(nameKey(name)) || words.some(word => PUBLIC_RESERVED_NAMES.has(nameKey(word)));
}
export const PUBLIC_NAME_RESERVED = "Pick a name that isn't another bot's or Discord's first.";
export const LINK_OFF = "This link doesn't work anymore.";
export type PublicLinkWhy = "not_live" | "own_app" | "needs_server_storage" | "name_reserved" | "team_blocked";
export type PublicLink = ({ on: boolean; url: string | null; canTurnOn: true } | { on: false; url: null; canTurnOn: false; why: PublicLinkWhy }) & { servers: number; available: boolean };
type LinkBot = {
  bot: string; owner: string; name: string; app: string | null; version: number | null;
  manifest: BotManifest | null; handlers: string[] | null; code: string | null; on: boolean | null; blocked_at: Date | null;
  avatar_emoji: string | null; avatar_color: string | null; picture_hash: string | null; display_name: string | null; bio: string | null;
};
const SELECT = `select b.bot, b.owner, d.name, d.app, r.version, v.manifest, v.handlers, l.code, l."on", l.blocked_at,
  b.avatar_emoji, b.avatar_color, b.picture_hash, p.display_name, p.bio from app_bots b join discord_bots d using (bot)
  left join bot_releases r using (bot) left join bot_versions v on v.bot = r.bot and v.version = r.version
  left join bot_public_links l on l.bot = b.bot left join bot_profiles p on p.bot = b.bot`;
const whyNot = (row: LinkBot): PublicLinkWhy | null => !row.version ? "not_live" : row.app ? "own_app"
  : row.manifest?.storage !== "server" ? "needs_server_storage" : (PUBLIC_RESERVED_NAMES.has(row.name.toLowerCase()) || reservedDisplayName(row.display_name)) ? "name_reserved" : null;
const refusal = (why: PublicLinkWhy, name: string) => new ApiError(409, why, {
  not_live: `Publish ${name} first. People add the version that's live.`,
  own_app: `${name} has its own app, so use that app's link.`,
  team_blocked: `The camelBots team turned off ${name}'s link. Ask in the camelAI server if you think that's wrong.`,
  needs_server_storage: `Each server needs its own data first. Ask camel-builder to give ${name} per-server storage.`,
  name_reserved: PUBLIC_NAME_RESERVED,
}[why]);
const newCode = () => Array.from({ length: 10 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[randomInt(36)]).join("");

export class PublicLinks {
  readonly options: { db: Db; bots: Bots; publicUrl: string; mode?: "on" | "off"; reportSecret?: string; voice?: Pick<VoiceCalls, "leave"> };
  constructor(options: PublicLinks["options"]) { this.options = options; }
  get db() { return this.options.db; }
  check() {
    if (this.options.mode === "off") throw new ApiError(404, "public_links_off", "Public links are off.");
  }
  url(code: string) { return new URL(`/b/${code}`, this.options.publicUrl).toString(); }
  private async bot(bot: string, sql: Pick<Sql, "query"> = this.db): Promise<LinkBot> {
    const { rows: [row] } = await sql.query<LinkBot>(`${SELECT} where b.bot = $1`, [bot]);
    if (!row) throw notFound();
    return row;
  }
  async live(code: string, sql: Pick<Sql, "query"> = this.db): Promise<LinkBot> {
    this.check();
    const { rows: [row] } = await sql.query<LinkBot>(`${SELECT} where l.code = $1 and l."on" and l.blocked_at is null`, [code]);
    if (!row || whyNot(row)) throw new ApiError(404, "link_off", LINK_OFF);
    return row;
  }
  async view(bot: string): Promise<PublicLink> {
    // The team's block first: the owner sees it in Settings, not as an error after flipping the switch.
    const row = await this.bot(bot), why = row.blocked_at ? "team_blocked" : whyNot(row);
    const { rows: [count] } = await this.db.query("select count(*)::int as n from bot_public_servers where bot = $1", [bot]);
    return why ? { on: false, url: null, canTurnOn: false, why, servers: count.n, available: this.options.mode !== "off" }
      : { on: row.on === true, url: row.on && row.code ? this.url(row.code) : null, canTurnOn: true, servers: count.n, available: this.options.mode !== "off" };
  }
  /** Serialize code changes, removals and public binds, including the callback's second page. */
  private async locked<T>(bot: string, run: (sql: Sql) => Promise<T>): Promise<T> {
    return transaction(this.db, async sql => {
      await lockPublicBot(sql, bot);
      return run(sql);
    });
  }
  async turnOn(bot: string, user: string, reset = false): Promise<PublicLink> {
    if (!reset) this.check();
    await this.locked(bot, async sql => {
      const row = await this.bot(bot, sql), why = whyNot(row);
      if (row.blocked_at) throw new ApiError(403, "public_link_blocked", `The camelBots team turned off ${row.name}'s link. Ask in the camelAI server if you think that's wrong.`);
      if (why && !reset) throw refusal(why, row.name);
      for (;;) {
        await sql.query("savepoint public_code");
        try {
          await sql.query(`insert into bot_public_links (bot, code, made_by, "on") values ($1, $2, $3, not $4)
            on conflict (bot) do update set "on" = case when $4 then bot_public_links."on" else true end,
              code = case when $4 then excluded.code else bot_public_links.code end, changed_at = now()`, [bot, newCode(), user, reset]);
          await sql.query("release savepoint public_code");
          break;
        } catch (error) {
          // A collision must not leave the transaction aborted before the next code is tried.
          await sql.query("rollback to savepoint public_code");
          if ((error as { code?: string; constraint?: string }).code !== "23505" || (error as { constraint?: string }).constraint !== "bot_public_links_code_key") throw error;
        }
      }
    });
    invalidatePublicServers(this.db, bot);
    await recordChange(this.db, bot, user, reset ? "public_link_code" : "public_link_on");
    return this.view(bot);
  }
  async turnOff(bot: string, user: string, remove: boolean, block = false, reason?: string): Promise<PublicLink> {
    const guilds = await this.locked(bot, async sql => {
      await this.bot(bot, sql);
      if (block) await sql.query(`insert into bot_public_links (bot, code, made_by, "on", blocked_at, blocked_by) values ($1, $2, $3, false, now(), $3)
        on conflict (bot) do nothing`, [bot, newCode(), user]);
      await sql.query(`update bot_public_links set "on" = false, changed_at = now(),
        blocked_at = case when $2 then now() else blocked_at end, blocked_by = case when $2 then $3 else blocked_by end where bot = $1`, [bot, block, user]);
      await sql.query("delete from bot_public_adds where code in (select code from bot_public_links where bot = $1)", [bot]);
      if (!remove && !block) return [] as string[];
      const guilds = (await sql.query("select guild from bot_public_servers where bot = $1", [bot])).rows.map(r => r.guild as string);
      if (!remove) return guilds;
      if (block) await sql.query(`insert into bot_public_blocks (bot, guild, blocked_by) select bot, guild, $2 from bot_public_servers where bot = $1
        on conflict (bot, guild) do update set blocked_by = excluded.blocked_by, blocked_at = now()`, [bot, user]);
      await sql.query("delete from discord_bindings where bot = $1 and guild = any($2::text[])", [bot, guilds]);
      await sql.query("delete from bot_public_servers where bot = $1", [bot]);
      await queueGuilds(sql, guilds);
      return guilds;
    });
    // Start every leave even if one server's gateway is unavailable.
    await this.leaveVoice(bot, guilds);
    for (const guild of guilds) this.syncLater(bot, guild);
    invalidatePublicServers(this.db, bot);
    await recordChange(this.db, bot, user, "public_link_off", { remove, ...(reason ? { reason } : {}) });
    return this.view(bot);
  }
  private async leaveVoice(bot: string, guilds: string[]) {
    const results = await Promise.allSettled(guilds.map(guild => this.options.voice?.leave(bot, guild)));
    results.forEach((result, i) => {
      if (result.status === "rejected") console.error(JSON.stringify({ type: "public_voice_leave_failed", bot, guild: guilds[i], error: String(result.reason) }));
    });
  }
  private syncLater(bot: string, guild: string) {
    void this.options.bots.syncServer(bot, guild).catch(error => console.error(JSON.stringify({ type: "public_command_sync_failed", bot, guild, error: (error as Error).message })));
  }
  async unblock(bot: string, user = "team") {
    const guilds = await this.locked(bot, async sql => {
      await this.bot(bot, sql);
      await sql.query("update bot_public_links set blocked_at = null, blocked_by = null where bot = $1", [bot]);
      await sql.query("delete from bot_public_blocks where bot = $1 and blocked_by = 'team'", [bot]);
      return (await sql.query("select guild from bot_public_servers where bot = $1", [bot])).rows.map(r => r.guild as string);
    });
    for (const guild of guilds) this.syncLater(bot, guild);
    await recordChange(this.db, bot, user, "public_link_off", { unblocked: true });
    return this.view(bot);
  }
  async remove(bot: string, guild: string, user: string): Promise<void> {
    await this.removeHere(bot, guild, user, true, true);
  }
  private async removeHere(bot: string, guild: string, user: string, block: boolean, required = false) {
    const removed = await this.locked(bot, async sql => {
      const { rows: [row] } = await sql.query(`select g.name from bot_public_servers p left join discord_guilds g using (guild)
        where p.bot = $1 and p.guild = $2`, [bot, guild]);
      if (!row) { if (required) throw notFound(); return null; }
      if (block) await sql.query(`insert into bot_public_blocks (bot, guild, blocked_by) values ($1, $2, $3)
        on conflict (bot, guild) do update set blocked_by = excluded.blocked_by, blocked_at = now()`, [bot, guild, user]);
      await sql.query("delete from bot_public_adds where guild = $2 and code in (select code from bot_public_links where bot = $1)", [bot, guild]);
      await sql.query("delete from discord_bindings where bot = $1 and guild = $2", [bot, guild]);
      await sql.query("delete from bot_public_servers where bot = $1 and guild = $2", [bot, guild]);
      await queueGuilds(sql, [guild]);
      return row;
    });
    if (!removed) return;
    await this.leaveVoice(bot, [guild]);
    invalidatePublicServers(this.db, bot);
    await recordChange(this.db, bot, user, "public_server_removed", { guild, ...(removed.name ? { server: removed.name } : {}), blocked: block });
    this.syncLater(bot, guild);
  }
  async publicBot(code: string, live?: LinkBot) {
    const row = live ?? await this.live(code);
    return { code, bot: { name: row.name, avatarEmoji: row.avatar_emoji, avatarColor: row.avatar_color,
      picture: row.picture_hash ? `/b/${code}/picture` : null, about: row.bio ? ownAboutMe(row.bio) || null : null,
      commands: (row.manifest?.commands ?? []).map(c => ({ name: `/${row.name} ${c.group ? `${c.group} ` : ""}${c.name}`, description: c.description })),
      // Names, not words: the page says them in the reader's language.
      asks: declaredCapabilities(row.manifest),
    } };
  }
  async allowed(code: string, guild: string, sql: Pick<Sql, "query"> = this.db) {
    const row = await this.live(code, sql);
    if ((await sql.query("select 1 from bot_public_blocks where bot = $1 and guild = $2", [row.bot, guild])).rowCount) {
      throw new ApiError(403, "public_server_blocked", `${row.name}'s maker removed it from this server, so it can't be added here again.`);
    }
    return row;
  }
  /** The callback authorizes a pick; only binding makes an other server. */
  async installed(code: string, guild: string, installer: { id: string; name: string } | null, expires: number, grant: { permissions: bigint; capabilities: string[]; confirmed?: boolean } = { permissions: 0n, capabilities: [] }) {
    const row = await this.live(code);
    return this.locked(row.bot, async sql => {
      const current = await this.allowed(code, guild, sql);
      const agreed = (await sql.query("select capabilities from bot_public_servers where bot = $1 and guild = $2", [row.bot, guild])).rows[0];
      if (agreed && !grant.confirmed && grant.capabilities.some(name => !agreed.capabilities.includes(name))) {
        return { ...current, confirm: true, updated: false, capabilities: agreed.capabilities as string[], needsChannel: false };
      }
      const updated = await sql.query(`update bot_public_servers p set permissions = p.permissions | $3::bigint,
        capabilities = array(select distinct unnest(p.capabilities || $4::text[]))
        where p.bot = $1 and p.guild = $2 and exists (select 1 from discord_bindings b where b.bot = p.bot and b.guild = p.guild)
        returning capabilities`, [row.bot, guild, String(grant.permissions), grant.capabilities]);
      if (updated.rowCount) return { ...current, updated: true, capabilities: updated.rows[0].capabilities as string[], needsChannel: false };
      await sql.query("delete from bot_public_adds where expires <= $1", [Date.now()]);
      await sql.query(`insert into bot_public_adds (code, guild, expires, added_by, added_by_name, permissions, capabilities) values ($1, $2, $3, $4, $5, $6, $7)
        on conflict do nothing`, [code, guild, expires, installer?.id ?? null, installer?.name ?? null, String(grant.permissions), grant.capabilities]);
      return { ...current, updated: false, capabilities: grant.capabilities, needsChannel: needsChannel(current.manifest, current.handlers) };
    });
  }
  async bind(code: string, guild: string, channel: string, auto = false, grant?: { expires: number; permissions: bigint }) {
    const row = await this.live(code);
    const added = await this.options.bots.bind(row.bot, guild, channel, { auto, public: true, save: () => this.locked(row.bot, async sql => {
      await this.allowed(code, guild, sql);
      const { rows: [pending] } = await sql.query(`delete from bot_public_adds where code = $1 and guild = $2 and expires = $3
        and expires > $4 returning added_by, added_by_name, permissions, capabilities`, [code, guild, grant?.expires ?? 0, Date.now()]);
      const { rows: [bound] } = await sql.query(`select p.bot from discord_bindings b left join bot_public_servers p using (bot, guild)
        where b.bot = $1 and b.guild = $2`, [row.bot, guild]);
      if (!pending && !bound?.bot) throw new ApiError(409, "public_add_expired", "This add already finished. Start again from the bot's link.");
      if (!bound || bound.bot) await bindChannels(sql, row.bot, guild, channel === ALL_CHANNELS ? ALL_CHANNELS : [channel], { auto }, true);
      // An owner binding stays theirs. Only a fresh callback can grant more permissions.
      if (!bound || bound.bot) await sql.query(`insert into bot_public_servers (bot, guild, added_by, added_by_name, permissions, capabilities)
        values ($1, $2, $3, $4, $5, $6) on conflict (bot, guild) do update set permissions = bot_public_servers.permissions | excluded.permissions,
          capabilities = array(select distinct unnest(bot_public_servers.capabilities || excluded.capabilities))`,
        [row.bot, guild, pending?.added_by ?? null, pending?.added_by_name ?? null, String(pending?.permissions ?? 0), pending?.capabilities ?? []]);
      await sql.query(`insert into permission_notices (bot, user_id, channels, permission, via, result, kind, incident)
        select $1, $2, '{}', null, 'dm', 'pending', 'public_add_queue', $3
        where exists (select 1 from bot_public_servers where bot = $1 and guild = $3)
          and (select count(*) from permission_notices where bot = $1 and kind = 'public_add_queue') < 5
        on conflict do nothing`, [row.bot, row.owner, guild]);
    }) });
    invalidatePublicServers(this.db, row.bot);
    console.log(JSON.stringify({ type: "public_link", stage: "done", bot: row.bot, guild }));
    await opsEvent(this.db, "public_add", row.bot, { owner: row.owner, guild });
    return added;
  }
  async servers(bot: string, q = "", cursor?: string | null) {
    let before: { at: string; guild: string } | null = null;
    if (cursor) {
      try { before = JSON.parse(Buffer.from(cursor, "base64url").toString()); } catch { throw badRequest("Invalid cursor"); }
      if (!before || typeof before.at !== "string" || !Number.isFinite(Date.parse(before.at)) || typeof before.guild !== "string") throw badRequest("Invalid cursor");
    }
    const { rows } = await this.db.query(`select s.*, s.added_at::text as cursor_at, g.name, g.member_count,
      (select count(distinct e.user_id)::int from bot_events e join app_bots b on b.bot = e.bot
       where e.bot = s.bot and e.guild = s.guild and e.at > now() - interval '7 days' and e.user_id <> b.owner and ${USAGE_SQL("e")} = 'used') as people
      from bot_public_servers s left join discord_guilds g on g.guild = s.guild
      where s.bot = $1 and ($2 = '' or position(lower($2) in lower(g.name)) > 0)
        and ($3::timestamptz is null or (s.added_at, s.guild) < ($3::timestamptz, $4::text))
      order by s.added_at desc, s.guild desc limit 51`, [bot, q, before?.at ?? null, before?.guild ?? null]);
    const page = rows.slice(0, 50), last = page.at(-1);
    // Guild icons are not persisted yet; do not fetch Discord once per row.
    return { servers: page.map(r => ({ guildId: r.guild, name: r.name ?? null, iconUrl: null, members: r.member_count ?? null,
      addedBy: r.added_by ? { name: r.added_by_name ?? "Someone" } : null, addedAt: r.added_at.toISOString(), people7d: r.people })),
      next: rows.length > 50 && last ? Buffer.from(JSON.stringify({ at: last.cursor_at, guild: last.guild })).toString("base64url") : null };
  }
  async report(code: string, reason: string, detail: string | undefined, address: string) {
    const row = await this.live(code);
    if (!this.options.reportSecret) throw new Error("Public reports need the session signing secret");
    const key = createHmac("sha256", this.options.reportSecret).update("camel-bots:public-report:v1").digest();
    const reporter = createHmac("sha256", key).update(`${new Date().toISOString().slice(0, 10)}\0${address}`).digest("hex");
    await this.db.query("insert into bot_public_reports (bot, reason, detail, reporter) values ($1, $2, $3, $4)", [row.bot, reason, detail ?? null, reporter]);
  }
  async bindHere(bot: string, guild: string, channel: string, user: string) {
    this.check();
    await this.options.bots.bind(bot, guild, channel, { public: true, by: user, save: () => this.locked(bot, async sql => {
      this.check();
      const row = await this.bot(bot, sql), why = whyNot(row);
      if (why) throw refusal(why, row.name);
      if (row.blocked_at) throw new ApiError(403, "public_link_blocked", `The camelBots team turned off ${row.name}'s link. Ask in the camelAI server if you think that's wrong.`);
      if (!(await sql.query("select 1 from bot_public_servers p join discord_bindings b using (bot, guild) where p.bot = $1 and p.guild = $2", [bot, guild])).rowCount) throw notFound();
      await bindChannels(sql, bot, guild, channel === ALL_CHANNELS ? ALL_CHANNELS : [channel], {}, true);
    }) });
  }
  async alreadyHere(guild: string, user: string) {
    if (this.options.mode === "off") return [];
    const { rows } = await this.db.query(`select b.bot as id, d.name, l.code, s.permissions from bot_public_servers s
      join app_bots b using (bot) join discord_bots d using (bot) left join bot_public_links l using (bot)
      where s.guild = $1 and d.app is null`, [guild]);
    return rows.map(r => ({ id: r.id as string, name: r.name as string, app: null, public: true as const,
      grant: r.code ? `${this.url(r.code)}/add?guild=${guild}` : null, permissions: BigInt(r.permissions) }));
  }
}

/** Team-only rows. A bot filter also includes a bot whose link is off. */
export async function publicLinksReport(db: Db, bot?: string | null) {
  const { rows: links } = await db.query(`select b.bot, d.name, l.code, coalesce(l."on", false) as "on",
    (select count(*)::int from bot_public_servers s where s.bot = b.bot) as servers,
    (select count(*)::int from bot_public_reports r where r.bot = b.bot) as reports
    from app_bots b join discord_bots d using (bot) left join bot_public_links l using (bot)
    where ($1::text is null and l."on") or b.bot = $1 order by d.name`, [bot ?? null]);
  const { rows: servers } = await db.query("select * from bot_public_servers where $1::text is null or bot = $1 order by added_at desc", [bot ?? null]);
  const { rows: reports } = await db.query("select id, bot, reason, detail, at from bot_public_reports where $1::text is null or bot = $1 order by at desc", [bot ?? null]);
  return { links, servers, reports };
}
