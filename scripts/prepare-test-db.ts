import { ensureTemplateDatabase, isLocalDatabaseUrl } from "../tests/pg-template.ts";

const url = process.env.TEST_DATABASE_URL;
if (url && isLocalDatabaseUrl(url)) {
  const started = Date.now();
  await ensureTemplateDatabase(url);
  console.log(JSON.stringify({ type: "test_db_template_ready", ms: Date.now() - started }));
}
