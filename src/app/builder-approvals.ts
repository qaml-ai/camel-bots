import type { Db } from "../db.ts";

/**
 * The approvals camel-bots relayed to camelRun itself, each for the signed-in person who gave it (builder_input_approvals).
 * camelRun signs who approved a tool call into its identity token, but takes that from the tenant's answer. So a builder
 * tool call that needs the person's approval also needs its approved input recorded here, for that person, before the
 * answer went to camelRun (src/app/builder-v2.ts `answer`, checked by `approvedCaller` in src/api/builder.ts). An answer
 * sent to camelRun any other way approves nothing here.
 */
export class BuilderApprovals {
  private readonly db: Pick<Db, "query">;
  constructor(db: Pick<Db, "query">) { this.db = db; }

  /** Records that `owner` approved `input` of their agent `agent`. Rows are per (input, owner): nobody else's counts. */
  async record(owner: string, agent: string, input: string): Promise<void> {
    await this.db.query(
      "insert into builder_input_approvals (input, owner, agent) values ($1, $2, $3) on conflict (input, owner) do nothing",
      [input, owner, agent],
    );
  }

  /** Whether `owner` approved `input` through camel-bots. */
  async approved(owner: string, input: string): Promise<boolean> {
    const { rows } = await this.db.query("select 1 from builder_input_approvals where input = $1 and owner = $2", [input, owner]);
    return rows.length > 0;
  }
}
