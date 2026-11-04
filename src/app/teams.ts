import { createHash, randomBytes, randomUUID } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { ApiError, badRequest, notFound } from "../api/http.ts";
import { lockBotOwner } from "./bot-owner-lock.ts";

export type TeamRole = "owner" | "admin" | "member";
export type BotAction = "read" | "edit" | "spend" | "deploy" | "settings" | "invite" | "delete" | "move";
export interface BotPrincipal { bot: string; owner: string | null; teamId: string | null; subject: string; isTeam: boolean }
export interface BotAccess extends BotPrincipal { role: TeamRole }
type Queryable = Pick<Db, "query">;

/** This predicate grants no access through created_by: moving a bot ends its former owner's access. */
export function botVisibleSql(alias = "a", user = "$1"): string {
  return `(${alias}.owner = ${user} or exists (select 1 from team_members tm where tm.team_id = ${alias}.team_id and tm.user_id = ${user}
    and (tm.role in ('owner','admin') or ${alias}.team_visibility = 'team' or exists
      (select 1 from team_bot_members tbm where tbm.bot = ${alias}.bot and tbm.user_id = ${user}))))`;
}

export async function botPrincipal(db: Queryable, bot: string): Promise<BotPrincipal> {
  const row = (await db.query<{ bot: string; owner: string | null; team_id: string | null; billing_subject: string | null }>(
    "select a.bot,a.owner,a.team_id,t.billing_subject from app_bots a left join teams t on t.id=a.team_id where a.bot=$1", [bot])).rows[0];
  if (!row) throw notFound("No such bot");
  return { bot, owner: row.owner, teamId: row.team_id, subject: row.billing_subject ?? row.owner!, isTeam: row.team_id !== null };
}

export async function requireBotAccess(db: Queryable, user: string, bot: string, action: BotAction = "read"): Promise<BotAccess> {
  const row = (await db.query<{ owner: string | null; team_id: string | null; billing_subject: string | null; role: TeamRole | null }>(
    `select a.owner,a.team_id,t.billing_subject,tm.role from app_bots a left join teams t on t.id=a.team_id
     left join team_members tm on tm.team_id=a.team_id and tm.user_id=$1 where a.bot=$2 and ${botVisibleSql("a", "$1")}`, [user, bot])).rows[0];
  if (!row) throw notFound("No such bot");
  const role = row.team_id ? row.role! : "owner";
  if ((action === "delete" || action === "move") && role !== "owner") throw forbidden("Only a team owner can do that");
  if (["deploy", "settings", "invite"].includes(action) && role === "member") throw forbidden("A team owner or admin must do that");
  return { bot, owner: row.owner, teamId: row.team_id, subject: row.billing_subject ?? row.owner!, isTeam: row.team_id !== null, role };
}

const forbidden = (message: string) => new ApiError(403, "team_permission", message);
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const date = (value: Date) => value.toISOString();
const validName = (name: string) => {
  const clean = name.trim();
  if (!clean || clean.length > 100) throw badRequest("A team name must have 1 to 100 characters");
  return clean;
};
export interface TeamView { id: string; name: string; billingSubject: string; role: TeamRole; createdAt: string }
type TeamRow = { id: string; name: string; billing_subject: string; role: TeamRole; created_at: Date };
const teamView = (row: TeamRow): TeamView => ({ id: row.id, name: row.name, billingSubject: row.billing_subject, role: row.role, createdAt: date(row.created_at) });
export interface OwnershipTransition { bot: string; actor: string; from: BotPrincipal; to: BotPrincipal }
export interface TeamsOptions {
  /** Drain the current writer and replace its immutable billing identity before publishing the new principal. */
  beforeMove?: (transition: OwnershipTransition) => Promise<void>;
  afterMove?: (transition: OwnershipTransition) => Promise<void>;
  beforePolicyChange?: (change: { team: string; bots: string[] }) => Promise<void>;
}

/** Membership, scope and money authority come from these rows, never from an agent's conversation. */
export class Teams {
  readonly db: Db;
  readonly options: TeamsOptions;
  constructor(db: Db, options: TeamsOptions = {}) { this.db = db; this.options = options; }

  async list(user: string): Promise<TeamView[]> {
    return (await this.db.query<TeamRow>(`select t.*,m.role from teams t join team_members m on m.team_id=t.id
      where m.user_id=$1 order by t.created_at,t.id`, [user])).rows.map(teamView);
  }

  async requireTeam(user: string, id: string, admin = false, db: Queryable = this.db): Promise<TeamView> {
    const row = (await db.query<TeamRow>("select t.*,m.role from teams t join team_members m on m.team_id=t.id where t.id=$1 and m.user_id=$2", [id, user])).rows[0];
    if (!row) throw notFound("No such team");
    if (admin && row.role === "member") throw forbidden("A team owner or admin must do that");
    return teamView(row);
  }

  requireBot(user: string, bot: string, action: BotAction = "read") { return requireBotAccess(this.db, user, bot, action); }
  principal(bot: string) { return botPrincipal(this.db, bot); }

  async create(user: string, name: string): Promise<TeamView> {
    return transaction(this.db, async sql => {
      const id = randomUUID();
      await sql.query("insert into teams(id,name,billing_subject,created_by) values($1,$2,$3,$4)", [id, validName(name), `team:${id}`, user]);
      await sql.query("insert into team_members(team_id,user_id,role) values($1,$2,'owner')", [id, user]);
      await this.record(sql, id, null, user, "team.created", {});
      return this.requireTeam(user, id, false, sql);
    });
  }

  async get(user: string, id: string) {
    const team = await this.requireTeam(user, id);
    const [members, invites, bots] = await Promise.all([
      this.db.query<{ user_id: string; name: string; avatar_url: string | null; role: TeamRole; spend_limit_credits: number | null }>(
        "select m.*,u.name,u.avatar_url from team_members m join users u on u.id=m.user_id where m.team_id=$1 order by m.created_at,m.user_id", [id]),
      team.role === "member" ? Promise.resolve({ rows: [] }) : this.db.query<{ id: string; user_id: string | null; role: TeamRole; expires_at: Date; created_at: Date }>(
        "select id,user_id,role,expires_at,created_at from team_invites where team_id=$1 and accepted_at is null and revoked_at is null and expires_at>now() order by created_at", [id]),
      this.db.query<{ bot: string; name: string; team_visibility: "team" | "restricted"; member_ids: string[] }>(
        `select a.bot,d.name,a.team_visibility,coalesce((select array_agg(user_id order by user_id) from team_bot_members where bot=a.bot),'{}') member_ids
         from app_bots a join discord_bots d using(bot) where a.team_id=$2 and ${botVisibleSql("a", "$1")} order by a.created_at,a.bot`, [user, id]),
    ]);
    return { team, members: members.rows.map(m => ({ userId: m.user_id, name: m.name, avatarUrl: m.avatar_url, role: m.role, spendLimitCredits: m.spend_limit_credits })),
      invites: invites.rows.map(i => ({ id: i.id, userId: i.user_id, role: i.role, expiresAt: date(i.expires_at), createdAt: date(i.created_at) })),
      bots: bots.rows.map(b => ({ id: b.bot, name: b.name, visibility: b.team_visibility, memberIds: b.member_ids })) };
  }

  async update(user: string, id: string, name: string) {
    return transaction(this.db, async sql => {
      await this.lock(sql, id); await this.requireTeam(user, id, true, sql);
      await sql.query("update teams set name=$2,updated_at=now() where id=$1", [id, validName(name)]);
      await this.record(sql, id, null, user, "team.renamed", { name: name.trim() });
      return this.requireTeam(user, id, false, sql);
    });
  }

  async invite(user: string, id: string, input: { userId?: string; role: "admin" | "member"; expiresInDays?: number }) {
    const token = randomBytes(32).toString("base64url"), invitation = randomUUID();
    return transaction(this.db, async sql => {
      await this.lock(sql, id); await this.requireTeam(user, id, true, sql);
      const days = input.expiresInDays ?? 7;
      if (!Number.isInteger(days) || days < 1 || days > 30) throw badRequest("An invitation lasts 1 to 30 days");
      if (input.userId !== undefined && !/^\d{15,21}$/.test(input.userId)) throw badRequest("Use the person's Discord user ID");
      if (input.role !== "admin" && input.role !== "member") throw badRequest("Choose admin or member");
      const row = (await sql.query<{ expires_at: Date }>(`insert into team_invites(id,team_id,token_hash,user_id,role,created_by,expires_at)
        values($1,$2,$3,$4,$5,$6,now()+($7 * interval '1 day')) returning expires_at`, [invitation, id, hash(token), input.userId ?? null, input.role, user, days])).rows[0];
      await this.record(sql, id, null, user, "invite.created", { invite: invitation, userId: input.userId ?? null, role: input.role });
      return { id: invitation, token, userId: input.userId ?? null, role: input.role, expiresAt: date(row.expires_at) };
    });
  }

  async invitation(token: string) {
    const row = (await this.db.query<{ team_id: string; name: string; role: "admin" | "member"; user_id: string | null; expires_at: Date }>(
      `select i.team_id,t.name,i.role,i.user_id,i.expires_at from team_invites i join teams t on t.id=i.team_id
       where i.token_hash=$1 and i.accepted_at is null and i.revoked_at is null and i.expires_at>now()`, [hash(token)])).rows[0];
    if (!row) throw notFound("This invitation expired or was already used");
    return { teamId: row.team_id, teamName: row.name, role: row.role, userId: row.user_id, expiresAt: date(row.expires_at) };
  }

  async accept(user: string, token: string): Promise<TeamView> {
    return transaction(this.db, async sql => {
      const found = (await sql.query<{ team_id: string }>("select team_id from team_invites where token_hash=$1", [hash(token)])).rows[0];
      if (!found) throw notFound("This invitation expired or was already used");
      await this.lock(sql, found.team_id);
      const invite = (await sql.query<{ id: string; user_id: string | null; role: TeamRole; created_by: string }>(`select id,user_id,role,created_by from team_invites where token_hash=$1
        and accepted_at is null and revoked_at is null and expires_at>now() for update`, [hash(token)])).rows[0];
      if (!invite) throw notFound("This invitation expired or was already used");
      const inviter = (await sql.query<{ role: TeamRole }>("select role from team_members where team_id=$1 and user_id=$2", [found.team_id, invite.created_by])).rows[0];
      if (!inviter || inviter.role === "member") throw notFound("This invitation is no longer active");
      if (invite.user_id && invite.user_id !== user) throw forbidden("This invitation is for a different Discord account");
      // Accepting another invitation never downgrades or promotes an existing member.
      await sql.query("insert into team_members(team_id,user_id,role) values($1,$2,$3) on conflict do nothing", [found.team_id, user, invite.role]);
      await sql.query("update team_invites set accepted_at=now(),accepted_by=$2 where id=$1", [invite.id, user]);
      await sql.query("update teams set policy_epoch=policy_epoch+1 where id=$1", [found.team_id]);
      await this.record(sql, found.team_id, null, user, "invite.accepted", { invite: invite.id });
      return this.requireTeam(user, found.team_id, false, sql);
    });
  }

  async revokeInvite(user: string, id: string, invitation: string): Promise<void> {
    await transaction(this.db, async sql => {
      await this.lock(sql, id); await this.requireTeam(user, id, true, sql);
      const result = await sql.query("update team_invites set revoked_at=now() where id=$1 and team_id=$2 and accepted_at is null and revoked_at is null", [invitation, id]);
      if (!result.rowCount) throw notFound("No such invitation");
      await this.record(sql, id, null, user, "invite.revoked", { invite: invitation });
    });
  }

  async setRole(user: string, id: string, member: string, role: TeamRole): Promise<void> {
    if (!["owner", "admin", "member"].includes(role)) throw badRequest("Choose owner, admin or member");
    await this.changeMember(user, id, member, role);
  }
  async removeMember(user: string, id: string, member: string): Promise<void> { await this.changeMember(user, id, member, null); }

  private async changeMember(user: string, id: string, member: string, role: TeamRole | null): Promise<void> {
    await transaction(this.db, async sql => {
      await this.lock(sql, id);
      const actor = await this.requireTeam(user, id, user !== member || role !== null, sql);
      const target = (await sql.query<{ role: TeamRole }>("select role from team_members where team_id=$1 and user_id=$2", [id, member])).rows[0];
      if (!target) throw notFound("No such member");
      if ((target.role === "owner" || role === "owner" || (target.role === "admin" && user !== member)) && actor.role !== "owner") throw forbidden("Only a team owner can change an owner or another admin");
      if (target.role === "owner" && role !== "owner") {
        const owners = await sql.query("select user_id from team_members where team_id=$1 and role='owner'", [id]);
        if (owners.rowCount === 1) throw new ApiError(409, "last_team_owner", "Make another member an owner before leaving or changing your role");
      }
      const affected = (await sql.query<{ bot: string }>("select bot from app_bots where team_id=$1 order by bot", [id])).rows.map(row => row.bot);
      for (const bot of affected) await lockBotOwner(sql, bot);
      await this.options.beforePolicyChange?.({ team: id, bots: affected });
      if (role) await sql.query("update team_members set role=$3 where team_id=$1 and user_id=$2", [id, member, role]);
      else {
        await sql.query("delete from team_bot_members where user_id=$2 and bot in (select bot from app_bots where team_id=$1)", [id, member]);
        await sql.query("delete from team_members where team_id=$1 and user_id=$2", [id, member]);
      }
      if (role === null || role === "member") await sql.query(`update team_invites set revoked_at=now()
        where team_id=$1 and (created_by=$2 or ($3 and user_id=$2)) and accepted_at is null and revoked_at is null`, [id, member, role === null]);
      await sql.query("update teams set policy_epoch=policy_epoch+1,updated_at=now() where id=$1", [id]);
      await this.record(sql, id, null, user, role ? "member.role_changed" : "member.removed", { member, previousRole: target.role, role });
    });
  }

  async moveBot(user: string, bot: string, teamId: string | null): Promise<BotPrincipal> {
    let transition: OwnershipTransition | undefined;
    const moved = await transaction(this.db, async sql => {
      // Team locks precede the bot lock, matching visibility and membership mutations.
      const before = await botPrincipal(sql, bot);
      for (const id of [...new Set([before.teamId, teamId].filter((id): id is string => id !== null))].sort()) await this.lock(sql, id);
      await lockBotOwner(sql, bot);
      const from = await requireBotAccess(sql, user, bot, "move");
      if (from.teamId !== before.teamId) throw new ApiError(409, "ownership_changed", "The bot moved; reload before moving it again");
      if (teamId === from.teamId) return from;
      const team = teamId ? await this.requireTeam(user, teamId, true, sql) : null;
      const to: BotPrincipal = { bot, owner: team ? null : user, teamId, subject: team?.billingSubject ?? user, isTeam: team !== null };
      transition = { bot, actor: user, from, to };
      await this.options.beforeMove?.(transition);
      // Drain before locking the row: an in-flight tool may need this row to finish.
      await sql.query("select bot from app_bots where bot=$1 for update", [bot]);
      await sql.query("update app_bots set owner=$2,team_id=$3,team_visibility='team',updated_at=now() where bot=$1", [bot, to.owner, teamId]);
      await sql.query("delete from team_bot_members where bot=$1", [bot]);
      await this.record(sql, teamId ?? from.teamId, bot, user, "bot.moved", { from: from.subject, to: to.subject });
      return to;
    });
    if (transition) await this.options.afterMove?.(transition);
    return moved;
  }

  async visibility(user: string, bot: string) {
    await this.requireBot(user, bot);
    const row = (await this.db.query<{ team_visibility: "team" | "restricted"; member_ids: string[] }>(`select team_visibility,
      coalesce((select array_agg(user_id order by user_id) from team_bot_members where bot=a.bot),'{}') member_ids from app_bots a where bot=$1`, [bot])).rows[0];
    return { visibility: row.team_visibility, memberIds: row.member_ids };
  }

  async setVisibility(user: string, bot: string, visibility: "team" | "restricted", members: string[]) {
    if (visibility !== "team" && visibility !== "restricted") throw badRequest("Choose team or restricted visibility");
    await transaction(this.db, async sql => {
      const initial = await botPrincipal(sql, bot);
      if (!initial.teamId) throw badRequest("Move the bot into a team before setting member visibility");
      await this.lock(sql, initial.teamId);
      await lockBotOwner(sql, bot);
      const access = await requireBotAccess(sql, user, bot, "settings");
      if (access.teamId !== initial.teamId) throw new ApiError(409, "ownership_changed", "The bot moved; reload first");
      const ids = [...new Set(members)];
      const existing = await sql.query("select user_id from team_members where team_id=$1 and user_id=any($2::text[])", [access.teamId, ids]);
      if (existing.rowCount !== ids.length) throw badRequest("Every selected person must belong to the team");
      await this.options.beforePolicyChange?.({ team: access.teamId!, bots: [bot] });
      await sql.query("select bot from app_bots where bot=$1 for update", [bot]);
      await sql.query("update app_bots set team_visibility=$2 where bot=$1", [bot, visibility]);
      await sql.query("delete from team_bot_members where bot=$1", [bot]);
      await sql.query("insert into team_bot_members(bot,user_id) select $1,unnest($2::text[])", [bot, ids]);
      await sql.query("update teams set policy_epoch=policy_epoch+1 where id=$1", [access.teamId]);
      await this.record(sql, access.teamId, bot, user, "bot.visibility_changed", { visibility, memberIds: ids });
    });
    return this.visibility(user, bot);
  }

  async audit(user: string, bot: string) {
    await this.requireBot(user, bot);
    return (await this.db.query<{ id: string; actor: string; actor_name: string | null; action: string; detail: Record<string, unknown>; created_at: Date }>(
      `select a.*,u.name actor_name from team_audit a left join users u on u.id=a.actor where a.bot=$1 order by a.created_at desc,a.id desc limit 100`, [bot])).rows
      .map(r => ({ id: r.id, actor: r.actor, actorName: r.actor_name, action: r.action, detail: r.detail, createdAt: date(r.created_at) }));
  }

  async record(db: Queryable, team: string | null, bot: string | null, actor: string, action: string, detail: Record<string, unknown>) {
    await db.query("insert into team_audit(id,team_id,bot,actor,action,detail) values($1,$2,$3,$4,$5,$6)", [randomUUID(), team, bot, actor, action, JSON.stringify(detail)]);
  }
  private async lock(sql: Sql, id: string) {
    // Runtime tools may still append audit rows while being drained; their FK's key-share lock must not wait here.
    if (!(await sql.query("select id from teams where id=$1 for no key update", [id])).rowCount) throw notFound("No such team");
  }
}
