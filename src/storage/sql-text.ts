/**
 * A light look at a bot's SQL before it runs: enough to refuse more than one statement per call,
 * to tell schema changes from everything else, and to refuse `CREATE TABLE ... AS SELECT`.
 */

import type { DatabaseSync } from "node:sqlite";

export type StatementKind = "schema" | "other";

import { SqlRefused } from "./errors.ts";

/** The statement's words outside strings, quoted names and comments, upper-cased, with `(`, `)` and `;` as words. */
function words(sql: string): string[] {
  const out: string[] = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (/\s/.test(char)) { index++; continue; }
    if (char === "-" && sql[index + 1] === "-") { const end = sql.indexOf("\n", index); index = end < 0 ? sql.length : end + 1; continue; }
    if (char === "/" && sql[index + 1] === "*") { const end = sql.indexOf("*/", index + 2); index = end < 0 ? sql.length : end + 2; continue; }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const close = char === "[" ? "]" : char;
      let end = index + 1;
      for (;;) {
        end = sql.indexOf(close, end);
        if (end < 0) { end = sql.length; break; }
        // A doubled quote is an escaped one ([names] have no escape).
        if (close !== "]" && sql[end + 1] === close) { end += 2; continue; }
        end++;
        break;
      }
      out.push(char === "'" ? "'" : "\"");
      index = end;
      continue;
    }
    if (char === "(" || char === ")" || char === ";" || char === ",") { out.push(char); index++; continue; }
    let end = index + 1;
    while (end < sql.length && /[A-Za-z0-9_$]/.test(char) && /[A-Za-z0-9_$]/.test(sql[end])) end++;
    out.push(sql.slice(index, end).toUpperCase());
    index = end;
  }
  return out;
}

/** What kind of statement `sql` is; refuses none, several, and `CREATE TABLE ... AS`. */
export function classify(sql: string): StatementKind {
  const all = words(sql);
  while (all.at(-1) === ";") all.pop();
  if (!all.length) throw new SqlRefused("Empty SQL");
  // A trigger's body (BEGIN ... END) holds statements of its own, and CASE ... END may sit inside it.
  let depth = 0;
  for (const word of all) {
    if (word === "BEGIN" || word === "CASE") depth++;
    else if (word === "END") depth = Math.max(0, depth - 1);
    else if (word === ";" && depth === 0) throw new SqlRefused("Run one statement per call");
  }
  const first = all[0];
  if (first !== "CREATE" && first !== "DROP" && first !== "ALTER") return "other";
  if (first === "CREATE" && (all[1] === "TABLE" || all[2] === "TABLE")) {
    let depth = 0;
    for (const word of all) {
      if (word === "(") depth++;
      else if (word === ")") depth--;
      else if (word === "AS" && depth === 0) throw new SqlRefused("CREATE TABLE ... AS SELECT is not supported: create the table, then INSERT ... SELECT into it");
    }
  }
  return "schema";
}

/** Whether a script remainder has any SQL rather than only whitespace, comments and semicolons. */
export function hasSql(sql: string): boolean { return words(sql).some(word => word !== ";"); }

/**
 * Check whether every table in `db` has a non-null primary key (a best-practice check for bot schemas).
 */
export function keylessTable(db: DatabaseSync): string | undefined {
  const tables = db.prepare("select name, wr from pragma_table_list where schema = 'main' and type = 'table' and name not like 'sqlite\\_%' escape '\\'").all() as Array<{ name: string; wr: number }>;
  const keys = db.prepare("select name, type, \"notnull\" from pragma_table_info(?) where pk > 0");
  for (const table of tables) {
    const columns = keys.all(table.name) as Array<{ name: string; type: string; notnull: number }>;
    if (!columns.length) return `Table ${table.name} needs a PRIMARY KEY (for example id INTEGER PRIMARY KEY): changes to tables without one cannot be saved`;
    if (table.wr || (columns.length === 1 && columns[0].type.toUpperCase() === "INTEGER")) continue;
    const nullable = columns.find(column => !column.notnull);
    if (nullable) return `Column ${table.name}.${nullable.name} is part of the PRIMARY KEY, so declare it NOT NULL`;
  }
  return undefined;
}
