// DATABASE_HOST (a pooler or proxy in front of the database) and what the pool sends at startup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPool, databaseUrl } from "../src/db.ts";

const INSTANCE = "postgres://camel_bots:pa%2Fss@db.example.internal:5432/camel_bots?sslmode=verify-full&sslrootcert=/etc/ssl/db-ca.pem";
const PROXY = "pooler.example.internal";

test("DATABASE_HOST replaces only the host: the login, port, database and TLS settings stay the URL's", () => {
  assert.equal(databaseUrl(INSTANCE), INSTANCE);
  assert.equal(databaseUrl(INSTANCE, ""), INSTANCE);
  const url = new URL(databaseUrl(INSTANCE, PROXY));
  assert.equal(url.hostname, PROXY);
  assert.equal(url.username, "camel_bots");
  assert.equal(decodeURIComponent(url.password), "pa/ss");
  assert.equal(url.port, "5432");
  assert.equal(url.pathname, "/camel_bots");
  assert.equal(url.searchParams.get("sslmode"), "verify-full");
  assert.equal(url.searchParams.get("sslrootcert"), "/etc/ssl/db-ca.pem");
});

test("statement_timeout is a startup parameter, whatever the host", async () => {
  const options = (url: string) => (createPool(url) as unknown as { options: { statement_timeout?: number } }).options;
  assert.equal(options("postgres://u:p@127.0.0.1:1/db").statement_timeout, 30_000);
  assert.equal(options(INSTANCE.replace(/\?.*/, "")).statement_timeout, 30_000);
  assert.equal(options(databaseUrl(INSTANCE.replace(/\?.*/, ""), PROXY)).statement_timeout, 30_000);
});
