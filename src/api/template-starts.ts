import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db.ts";
import { startAddOnIds, startScreenSlug } from "../shared/create-flow-steps.ts";
import { TEMPLATE_STARTS, templateStartBlock, type PendingTemplateStart } from "../shared/template-starts.ts";
import { ApiError, notFound } from "./http.ts";

export type TemplateStartsMode = "off" | "team" | "ab" | "on";
export type TemplateStartArm = "template" | "control";
export function templateStartsMode(value = "off"): TemplateStartsMode {
  if (value === "off" || value === "team" || value === "ab" || value === "on") return value;
  throw new Error('TEMPLATE_STARTS must be "off", "team", "ab" or "on"');
}
export const templateStartArm = (user: string): TemplateStartArm =>
  createHash("sha256").update(`template-starts-v1:${user}`).digest()[0] < 128 ? "template" : "control";

export interface Start extends Omit<PendingTemplateStart, "bot"> {
  arm: TemplateStartArm;
  bot: string | null;
  made: boolean;
  templated: boolean;
}

export class TemplateStarts {
  readonly db: Db;
  readonly mode: TemplateStartsMode;
  readonly team: readonly string[];
  constructor(db: Db, mode: TemplateStartsMode = "off", team: readonly string[] = []) {
    this.db = db; this.mode = mode; this.team = team;
  }

  arm(owner: string): TemplateStartArm | null {
    if (this.mode === "off" || (this.mode === "team" && !this.team.includes(owner))) return null;
    return this.mode === "ab" ? templateStartArm(owner) : "template";
  }

  link(params: URLSearchParams): { slug: string; picks: string[] } | null {
    const slug = startScreenSlug(params.getAll("for").at(-1));
    return this.mode !== "off" && !params.has("prompt") && slug && Object.hasOwn(TEMPLATE_STARTS, slug)
      ? { slug, picks: startAddOnIds(params.getAll("add").at(-1)) } : null;
  }

  async add(owner: string, slug: string, picks: string[], arm: TemplateStartArm, landed = false): Promise<string> {
    const id = randomBytes(24).toString("base64url");
    await this.db.query(`insert into template_starts (id, owner, slug, picks, arm, landed_at)
      values ($1, $2, $3, $4, $5, case when $6 then now() end)`, [id, owner, slug, picks, arm, landed]);
    return id;
  }

  async reusable(owner: string, slug: string): Promise<string | null> {
    const { rows: [row] } = await this.db.query(`select s.id from template_starts s join app_bots b on b.bot = s.bot
      where s.owner = $1 and s.slug = $2 and s.arm = 'template' and s.bot is not null and s.made_at is not null
        and s.created_at > now() - interval '24 hours' and not exists (select 1 from bot_versions v where v.bot = s.bot)
      order by s.made_at desc, s.id desc limit 1`, [owner, slug]);
    return row?.id ?? null;
  }

  /** Consume a control redirect, or record the first direct visit to this page in 24 hours. */
  async land(owner: string, slug: string, picks: string[]): Promise<void> {
    const { rowCount } = await this.db.query(`update template_starts set landed_at = now() where id = (
      select id from template_starts where owner = $1 and slug = $2 and arm = 'control'
        and landed_at is null and created_at > now() - interval '24 hours'
      order by (picks = $3) desc, created_at desc limit 1)
      and landed_at is null`, [owner, slug, picks]);
    if (rowCount) return;
    const recent = await this.db.query(`select 1 from template_starts where owner = $1 and slug = $2 and arm = 'control'
      and created_at > now() - interval '24 hours' limit 1`, [owner, slug]);
    if (!recent.rowCount) await this.add(owner, slug, picks, "control", true);
  }

  async get(owner: string, id: string): Promise<Start> {
    const { rows: [row] } = await this.db.query(`select * from template_starts
      where id = $1 and owner = $2 and created_at > now() - interval '24 hours'`, [id, owner]);
    if (!row) throw notFound("This start expired. Open its link again.");
    return { id: row.id, slug: row.slug, picks: row.picks, arm: row.arm, bot: row.bot, made: row.made_at !== null, templated: row.templated };
  }

  /** Claim once, as Ideas.start does. A failed template still has its bot and falls back to a builder kickoff. */
  async start(owner: string, id: string, pickedMessage: string | null, make: (start: Start) => Promise<{ bot: string; templated: boolean }>) {
    const start = await this.get(owner, id);
    if (start.arm !== "template") throw notFound();
    const { rowCount } = await this.db.query(`update template_starts set claimed_at = now()
      where id = $1 and owner = $2 and made_at is null
        and (claimed_at is null or claimed_at < now() - interval '2 minutes')`, [id, owner]);
    if (!rowCount) {
      const again = await this.get(owner, id);
      if (again.bot) return { bot: again.bot, templated: again.templated, created: false };
      if (again.made) throw new ApiError(410, "start_used", "The bot made from this start was deleted. Open its link again to start over.");
      throw new ApiError(409, "start_starting", "This bot is still being made. Try again in a moment.");
    }
    let made: { bot: string; templated: boolean };
    try { made = await make(start); }
    catch (error) {
      await this.db.query("update template_starts set claimed_at = null where id = $1", [id]);
      throw error;
    }
    await this.db.query(`update template_starts set bot = $2, templated = $3, made_at = now(), picked_message = $4 where id = $1`,
      [id, made.bot, made.templated, start.picks.length ? pickedMessage : null]);
    return { ...made, created: true };
  }

  async pending(owner: string): Promise<PendingTemplateStart | null> {
    const { rows: [row] } = await this.db.query(`select id, bot, slug, picks, made_at from template_starts
      where owner = $1 and arm = 'template' and templated and made_at is not null and delivered_at is null and bot is not null
        and made_at > now() - interval '24 hours'
      order by created_at desc, id desc limit 1`, [owner]);
    return row ? { id: row.id, bot: row.bot, slug: row.slug, picks: row.picks, madeAt: new Date(row.made_at).toISOString() } : null;
  }

  /** Explicit @mentions take precedence over the open bot. Only one message can take this card. */
  async lead(owner: string, text: string, viewing?: string): Promise<string | null> {
    const pending = await this.pending(owner);
    if (!pending) return null;
    const { rows: [bot] } = await this.db.query(`select b.name, a.open_bot, coalesce(u.preferred_locale, u.locale) as user_locale from discord_bots b
      left join builder_agents a on a.owner = $2 left join users u on u.id = $2 where b.bot = $1`, [pending.bot, owner]);
    if (!bot) return null;
    const mention = /^@([^\s]+)(?:\s+|$)/.exec(text);
    if (mention ? mention[1].toLowerCase() !== bot.name.toLowerCase() : (viewing ?? bot.open_bot) !== pending.bot) return null;
    const words = (mention ? text.slice(mention[0].length) : text).trim();
    const entry = TEMPLATE_STARTS[pending.slug];
    if (!entry) return null;
    const answer = entry.answers.find(answer => words === answer.message)?.id ?? "typed";
    const { rows: [claimed] } = await this.db.query(`update template_starts
      set delivered_at = now(), answer = case when $4 = 'typed' and picked_message is not null and picked_message = $3 then 'picked' else $4 end
      where id = $1 and owner = $2 and delivered_at is null returning picked_message`, [pending.id, owner, words, answer]);
    return claimed ? templateStartBlock(pending, bot.name, !!claimed.picked_message, { locale: bot.user_locale }) : null;
  }
}
