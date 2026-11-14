import { z } from "zod";
import { transaction, type Db } from "../db.ts";
import { ApiError } from "../api/http.ts";
import { creatorCodeTaken, lockCreditCodes } from "../app/creators.ts";
import { REWARDS } from "../shared/rewards.ts";
import { maskSecrets } from "../shared/secrets.ts";
import { redactSecrets } from "./events.ts";

const positiveInteger = () => z.number().int().min(1).max(2147483647);
/** MCP has no implicit financial defaults: the caller must specify the entire grant. */
export const rewardCodeInput = z.object({
  code: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/).describe("The exact redemption code (letters, digits, underscores or hyphens); normalized to uppercase"),
  credits: positiveInteger().describe("Credits each redemption grants"),
  uses: positiveInteger().describe("Maximum total redemptions; each account can redeem once"),
  days: positiveInteger().describe("Days from creation until expiry"),
  note: z.string().max(1000).optional().describe("Optional internal campaign note; do not include secrets"),
  reason: z.string().trim().min(1).max(200).describe("Why this grant is authorized; audited with your signed-in identity"),
}).strict();
const clean = (text: string) => redactSecrets(maskSecrets(text).text);

/** Shared by POST /ops/reward/code/new and the MCP. Code and audit commit together or neither does. */
export async function createRewardCode(db: Db, body: { code?: unknown; credits?: unknown; uses?: unknown; days?: unknown; note?: unknown }, actor: { by: string; via: "operator" | "mcp"; reason?: string; node?: string }) {
  if (typeof body.code !== "string" || !body.code.trim()) throw new ApiError(400, "bad_request", "code required");
  const code = body.code.trim().toUpperCase();
  const credits = body.credits ?? REWARDS.code.credits, uses = body.uses ?? REWARDS.code.uses, days = body.days ?? REWARDS.code.days;
  if (![credits, uses, days].every(n => typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= 2147483647)
    || !Number.isFinite(new Date(Date.now() + Number(days) * 86_400_000).getTime())
    || (body.note !== undefined && typeof body.note !== "string")) throw new ApiError(400, "bad_request", "positive integer credits, uses and days, and optional note required");
  const note = typeof body.note === "string" ? clean(body.note) : null;
  return transaction(db, async sql => {
    await lockCreditCodes(sql);
    if (await creatorCodeTaken(sql, code)) throw new ApiError(409, "code_taken", "code already exists");
    const result = await sql.query(`insert into reward_codes(code,credits,max_uses,expires_at,note) values($1,$2,$3,$4,$5)
      on conflict do nothing returning *`, [code, credits, uses, new Date(Date.now() + Number(days) * 86_400_000), note]);
    if (!result.rowCount) throw new ApiError(409, "code_taken", "code already exists");
    await sql.query("insert into ops_events(kind,subject,detail,node) values('reward_code_created',$1,$2,$3)", [code,
      { credits, uses, days, note, by: actor.by, via: actor.via, ...(actor.reason ? { reason: clean(actor.reason) } : {}) }, actor.node ?? null]);
    return result.rows[0];
  });
}
