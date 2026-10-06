// Dependency order is deliberate: no trusted intrinsic is captured after tenant
// initialization. The adapter stores native authority only in private fields.
import { safe as s } from "./safe.mjs";
import { storageCapability, proposalText } from "./capability.mjs";
import { handle } from "./tenant.mjs";
export class BotRuntime {
  #storage;
  constructor(ctx) {
    this.#storage = ctx.storage;
  }
  async fetch(request) {
    let text,
      status = 200;
    try {
      const { event, migrations, operation } = await s.json(request);
      text = this.#storage.transactionSync(() => {
        const sql = this.#storage.sql;
        sql.exec(
          "CREATE TABLE IF NOT EXISTS __camel_migrations(version INTEGER PRIMARY KEY, hash TEXT NOT NULL)",
        );
        for (const migration of migrations) {
          const old = sql
            .exec(
              "SELECT hash FROM __camel_migrations WHERE version=?",
              migration.version,
            )
            .toArray()[0];
          if (old) {
            if (old.hash !== migration.hash)
              throw new s.ErrorClass("Migration conflict");
            continue;
          }
          for (const statement of migration.statements) sql.exec(statement);
          sql.exec(
            "INSERT INTO __camel_migrations VALUES(?,?)",
            migration.version,
            migration.hash,
          );
        }
        if (operation === "migrate") return '{"actions":[]}';
        if (operation !== "event") throw new s.ErrorClass("Invalid operation");
        const access = storageCapability(this.#storage);
        let proposal;
        try {
          proposal = handle(s.freeze(event), access.capability);
        } finally {
          access.revoke();
        }
        // Suppress native Promise rejection noise, without consulting a tenant
        // then getter or trusting thenables. Schema validation still rejects it.
        try {
          s.apply(s.promiseThen, proposal, [() => {}, () => {}]);
        } catch {}
        return proposalText(proposal, event.version);
      });
    } catch {
      text = '"rejected"';
      status = 400;
    }
    // Late continuations run with already-revoked authority, on both paths.
    await s.tick;
    await s.tick;
    return s.response(text, status);
  }
}
export default {
  async fetch(request, env) {
    if (s.endsWith(request.url, "/__ready"))
      return s.response('"native-do-v2"');
    return env.BOT.get(env.BOT.idFromName("primary-v1")).fetch(request);
  },
};
