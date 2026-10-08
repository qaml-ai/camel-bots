import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

test("node:sqlite with sessions is available (bot storage needs changesets)", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("create table t (id integer primary key, v text)");
  const session = db.createSession();
  db.prepare("insert into t (v) values (?)").run("x");
  assert.ok(session.changeset().byteLength > 0);
});
