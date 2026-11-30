/**
 * The three founders' camelBots accounts (Discord user ids, as every camelBots user id is) have no plan limits and no
 * AI limit: the founder's decision on 2026-11-30. Plan limits and the bots' database caps never cover them
 * (tierCovered, src/app/tier-gates.ts), their AI allowance is FOUNDERS_AI_USD (src/app/local-end-user-credits.ts), and
 * their bots never show the made-with line (LINE_OFF_SQL, src/discord/made-with-off.ts).
 *
 * The ids are written here and nowhere else. No environment variable, NodeConfig option, setting or database row adds
 * anyone. OPS_MCP_USERS (who may use the ops dashboard) is a separate list: adding someone there doesn't make them
 * unlimited. tests/founders.test.ts pins this one.
 */
const founders = new Set(["770463394590490624", "358061924421861378", "1040097008746238112"]);

/** The ids, frozen, for SQL parameters. */
export const FOUNDER_IDS: readonly string[] = Object.freeze([...founders]);

export function isFounder(user: string | null | undefined): boolean {
  return typeof user === "string" && founders.has(user);
}

// Digits only, so nothing else can ever reach the SQL below.
if (FOUNDER_IDS.some(id => !/^\d+$/.test(id))) throw new Error("Founder ids must contain only digits");
/** The ids as a SQL text[], for SQL fragments that can't take a parameter. */
export const FOUNDERS_SQL = `array[${FOUNDER_IDS.map(id => `'${id}'`).join(",")}]::text[]`;
