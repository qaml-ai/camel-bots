/** A scratch schema in TEST_DATABASE_URL's database, migrated, for one test file (null when there is no database). */

import { randomBytes } from "node:crypto";
import { createPool, migrate, type Db } from "../../src/db.ts";

export async function testDatabase(): Promise<{ db: Db; schema: string; close(): Promise<void> } | null> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return null;
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = createPool(url, { max: 1 });
  await admin.query(`create schema ${schema}`);
  await admin.end();
  const db = createPool(url, { max: 8, options: `-c search_path=${schema}` });
  await migrate(db);
  return {
    db,
    schema,
    async close() {
      await db.query(`drop schema ${schema} cascade`);
      await db.end();
    },
  };
}
