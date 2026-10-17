// DATABASE_HOST (production's RDS Proxy) and what the pool sends at startup through it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPool, databaseUrl } from "../src/db.ts";

const INSTANCE = "postgres://camel_bots:pa%2Fss@camel-bots.c0abc.us-west-2.rds.amazonaws.com:5432/camel_bots?sslmode=verify-full&sslrootcert=/etc/ssl/rds-global-bundle.pem";
const PROXY = "camel-bots.proxy-c0abc.us-west-2.rds.amazonaws.com";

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
  assert.equal(url.searchParams.get("sslrootcert"), "/etc/ssl/rds-global-bundle.pem");
});

test("statement_timeout is a startup parameter on the instance, and left to the proxy's init query through RDS Proxy", async () => {
  const options = (url: string) => (createPool(url) as unknown as { options: { statement_timeout?: number } }).options;
  const direct = "postgres://u:p@127.0.0.1:1/db";
  assert.equal(options(direct).statement_timeout, 30_000);
  assert.equal(options(INSTANCE.replace(/\?.*/, "")).statement_timeout, 30_000);
  assert.equal(options(databaseUrl(INSTANCE.replace(/\?.*/, ""), PROXY)).statement_timeout, undefined);
});
