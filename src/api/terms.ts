import type pg from "pg";
import type { Db } from "../db.ts";
import { opsEvent } from "../ops/events.ts";
import { TERMS_VERSION } from "../shared/legal.ts";

/**
 * Agreements to the Terms of Service and Privacy Policy as they are now (TERMS_VERSION, src/shared/legal.ts): one
 * terms_agreements row per person and version, the first kept with when and how (migrations/103_terms_agreements.sql).
 * `via`: `signin`, the sign-in page's button (src/api/auth.ts); `dialog`, the web app's one-time dialog (POST
 * /api/me/terms); `mcp`, Allow on the MCP consent page (src/api/oauth.ts); `discord`, I agree on the card in camelBot's
 * DMs (src/app/builder-dm.ts).
 */
export type TermsVia = "signin" | "dialog" | "mcp" | "discord";

/** Whether `user` agreed to the Terms and Privacy Policy as they are now. `db`: the pool, or a transaction's client. */
export async function termsAgreed(db: Pick<pg.ClientBase, "query">, user: string): Promise<boolean> {
  const { rowCount } = await db.query("select 1 from terms_agreements where user_id = $1 and version = $2", [user, TERMS_VERSION]);
  return !!rowCount;
}

/**
 * Whether `user` agreed to an earlier version of the Terms and not to them as they are now: asked again, they're told
 * what changed (TERMS_CHANGES, src/shared/legal.ts). False for someone who never agreed, and for someone who agreed now.
 */
export async function termsChanged(db: Pick<pg.ClientBase, "query">, user: string): Promise<boolean> {
  const { rows } = await db.query("select coalesce(bool_or(version <> $2) and not bool_or(version = $2), false) as changed from terms_agreements where user_id = $1", [user, TERMS_VERSION]);
  return rows[0].changed;
}

/**
 * Record that `user` agreed to the Terms and Privacy Policy as they are now, and where (`via`). Again changes nothing: the
 * first agreement stays. A new one is an ops event (terms_agreed), written after, never waited for. Whether it was new.
 * `within`: a transaction's client to write it in (the event still goes through `db`).
 */
export async function agreeToTerms(db: Db, user: string, via: TermsVia, within: Pick<pg.ClientBase, "query"> = db): Promise<boolean> {
  const { rowCount } = await within.query("insert into terms_agreements (user_id, version, via) values ($1, $2, $3) on conflict do nothing", [user, TERMS_VERSION, via]);
  if (rowCount) void opsEvent(db, "terms_agreed", user, { version: TERMS_VERSION, via });
  return !!rowCount;
}
