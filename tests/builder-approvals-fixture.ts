import { randomBytes } from "node:crypto";

/**
 * An approved input as camel-bots records it when it relays a signed-in person's approval to camelRun
 * (src/app/builder-approvals.ts): what a test's camelRun-signed approval needs to count. Returns the input id.
 */
export async function relayedApproval(
  db: { query(sql: string, params?: unknown[]): Promise<unknown> },
  owner: string | undefined,
  input = `in_${randomBytes(4).toString("hex")}`,
): Promise<string> {
  if (owner) {
    await db.query(
      "insert into builder_input_approvals (input, owner, agent) values ($1, $2, 'test') on conflict (input) do update set owner = excluded.owner",
      [input, owner],
    );
  }
  return input;
}
