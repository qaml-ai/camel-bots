import { posix } from "node:path";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { keylessTable } from "../storage/local-db.ts";
import { classify } from "../storage/sql-text.ts";

/**
 * `check`'s warnings about a draft's code (both prompt modes): the rules that kept being broken in real bots and
 * evals, found in the code, each with the paragraph of guide that fixes it, where the full prompt says them in prose.
 * A warning never fails a check or a save: each can be what the bot means (a filter answers every message), and the
 * builder reads tool results more reliably than its prompt.
 */

/** A rule's finding: where (file and line), and its text. */
interface Hit { rule: string; path: string; line: number; text: string }

const MENTIONS = "The `message` handler answers without checking `event.message.mentionsBot`. In a channel the bot is added to " +
  "it gets every message, not just those for it, so as written it answers (and spends AI on) everything said there. Unless " +
  "that is the point (a filter, a counter), set `messageEvents: \"addressed\"` in the manifest (then only messages for it " +
  "come: its mention, name or prefix, a reply to it, a DM), or start it with `if (!event.message.mentionsBot) return;` or " +
  "another explicit condition, and preview a message that isn't for it. A chat bot meant to answer its whole channel skips " +
  "`event.message.forOtherBot` (another camel bot's message) instead.";
const ADDRESSED = "The `message` handler returns at once unless `event.message.mentionsBot`: add `messageEvents: \"addressed\"` " +
  "to the manifest, so the other messages in its channels never run it. In a busy server that is most of them, and each " +
  "takes a turn ahead of the ones for it. The check can stay.";
const KEY_FIX = "Give each table `id INTEGER PRIMARY KEY`, or a key declared NOT NULL (`name TEXT PRIMARY KEY NOT NULL`, " +
  "`PRIMARY KEY (a, b)` with both NOT NULL), or make it WITHOUT ROWID: ctx.sql refuses the table otherwise.";
const SNOWFLAKE = (column: string) => `Column ${column} is an INTEGER but holds Discord ids, which are past 2^53: stored as ` +
  "integers they read back as an error. Declare it TEXT (`user_id TEXT NOT NULL`); ids are strings in events anyway.";
const ONE_STATEMENT = "One `ctx.sql` call runs one statement: make a call per statement (each `create table if not exists` on its " +
  "own; writes that belong together in `ctx.sql.transaction`).";
const REFUSED: Array<[RegExp, string]> = [
  [/^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i, "Transaction statements are refused: an event's writes are one unit already, and `ctx.sql.transaction(async sql => …)` makes a smaller one."],
  [/^(ATTACH|DETACH|VACUUM|ANALYZE)\b/i, "ATTACH, DETACH, VACUUM and ANALYZE are refused: a bot has its one database."],
  [/^CREATE\s+(TEMP|TEMPORARY)\b/i, "TEMP tables, views, triggers and indexes are refused: make ordinary ones."],
  [/^CREATE\s+VIRTUAL\b/i, "Virtual tables (fts5 too) are refused: search with LIKE or instr() over an ordinary table."],
  [/^PRAGMA\s+\w+\s*=/i, "Setting a PRAGMA is refused (read ones like table_info work): keep a schema version in a table of your own."],
  [/\bload_extension\s*\(/i, "load_extension() is refused."],
];
const PARAMETERS = "SQL built from values (`${…}` or +): pass them as `?` parameters, `ctx.sql.query(\"select points from scores " +
  "where user = ?\", event.user.id)`, never in the text (a name in it breaks the query, or rewrites it). A fixed name you chose " +
  "(a table's) is the only exception.";
const MEMORY = (what: string) => `${what} at a module's top level: each event runs in a fresh sandbox, so nothing kept in memory ` +
  "lasts to the next event (a count, a cooldown, a cache all start over). Keep state in ctx.kv or ctx.sql; a constant is fine.";
const SECRET = (kind: string) => `This looks like ${kind} in the bot's code. Its owner reads the code and every version keeps it: ` +
  "never put a token, key or password in a bot. Take it out (don't repeat it), tell the person to revoke it, and ask for a " +
  "new one as a secret (request_bot_secret: the code reads ctx.secrets.NAME); ctx.ai and ctx.images need no key.";
const STORED = (name: string) => `The bot stores ${name}: a bot's data is its owner's to read (and shows in previews), so never collect ` +
  "people's passwords, tokens or keys in a bot. If it truly needs one, ask the person first.";
const FIXED_CHANNEL = "`ctx.discord.send` to a fixed channel id: a bot posts only in channels it is added to, and an id is one " +
  "server's channel. Use the event's channel, or one a command sets and ctx.kv keeps; before it's published, check the bot is " +
  "added there (list_installs).";
const MENTION_CAP = (count: number) => `Mentions capped at ${count} (\`.slice(0, ${count})\`): everyone past ${count} isn't mentioned, ` +
  "so isn't notified (an \"and N more\" names no one). If the person asked for everyone (everyone going, every member of " +
  "a role), mention them all: a message holds 2,000 characters (about 80 mentions), so send the rest in more messages. " +
  "Keep a cap only if they agreed to one, and say it in your summary.";
const ROBLOX_API = /\b(?:users|groups|thumbnails|games|apis|presence|friends|badges)\.(?:roblox|roproxy)\.com\b/i;
const ERLC_API = /\bapi\.(?:policeroleplay\.community|erlc\.gg)\b/i;
const ERLC = "ER:LC's API by hand: use `ctx.roblox.erlc()` (`read_guide` roblox) with the server key in the bot's secret " +
  "ERLC_SERVER_KEY, and an `erlc` handler for new log entries instead of polling them on a schedule. PRC refuses one address " +
  "reading many servers without camel's application key, and every bot shares camel's addresses.";
const ROBLOX = "Roblox's API by hand: use `ctx.roblox` (`read_guide` roblox): `user`, `avatar`, `groups`/`rank`, `group`, `game`, " +
  "`linked(event.user)` for verification and `setRank`. Every bot shares camel's addresses and Roblox limits each one (30 user " +
  "reads a minute): ctx.roblox caches and waits out the limit, ctx.fetch fails when it's spent. Proxies like roproxy.com are " +
  "the same problem and someone else's server.";
/** A list cut this short or shorter is a top-N (a leaderboard), not everyone. */
const MENTION_CAP_MIN = 20;

const UNCHECKED_MODERATION = "The bot bans, kicks, times out, purges or changes roles, and nothing checks who asked: as written " +
  "anyone who can use it can moderate the server. Give each such slash command `requires` (`requires: [\"ban\"]`; Discord " +
  "hides it from the rest); for a prefix command, a button or a select, check the member first (`ctx.discord.fetchMember` " +
  "and `listRoles`: a role with the permission, or one the server named staff). Never open moderation to everyone, not even " +
  "to get round a problem: fix the problem. A filter acting on its own (deleting spam, timing out a raider) needs no check.";

const SECRET_SHAPES: Array<[RegExp, string]> = [
  [/^[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}$/, "a Discord bot token"],
  [/^sk-[A-Za-z0-9_-]{20,}$/, "an API key (sk-…)"],
  [/^gh[pousr]_[A-Za-z0-9]{30,}$/, "a GitHub token"],
  [/^AKIA[0-9A-Z]{16}$/, "an AWS access key"],
  [/^xox[abposr]-[A-Za-z0-9-]{10,}$/, "a Slack token"],
  [/^AIza[0-9A-Za-z_-]{35}$/, "a Google API key"],
  [/^Bearer\s+[A-Za-z0-9._~+/=-]{16,}$/, "a bearer token"],
];
/** A name for a secret: `apiKey`, `BOT_TOKEN`, `password` (not `tokens`, a game's count). */
const SECRET_NAME = /(api_?key|secret|passw(or)?d|access_?token|refresh_?token|bot_?token|auth_?token|^token$)/i;
/** A placeholder, not a secret: `YOUR_API_KEY`, `<token>`, `xxxx`. */
const PLACEHOLDER = /^(your|<|x{4}|\.\.\.|changeme|todo)|^[A-Z_]+$/i;
/** A column or key holding Discord ids: user_id, guildId, channel, author. */
const ID_COLUMN = /^(user|member|author|owner|guild|server|channel|thread|message|msg|role|target|moderator|mod|creator|sender|recipient|reporter|staff|discord)(_?id)?$|^\w*(user|member|guild|channel|message|role|author|discord)_?id$/i;

/** Statements that make a table, and their names. */
const CREATE_TABLE = /^\s*create\s+table\b/i;

/** A string literal's text: a template's with each `${…}` as `?`, and whether it has any. */
function literal(node: ts.Node): { text: string; interpolated: boolean } | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { text: node.text, interpolated: false };
  if (ts.isTemplateExpression(node)) return { text: node.head.text + node.templateSpans.map(span => `?${span.literal.text}`).join(""), interpolated: true };
  return undefined;
}

/**
 * SQL text written whole, though maybe in pieces: a string literal, string literals joined with `+` (a long statement
 * split over lines), or a template whose every `${…}` is one; with the literals it is made of. Anything else (a value,
 * a variable, a call) is not: undefined.
 */
function fixedText(node: ts.Expression): { text: string; parts: ts.Node[] } | undefined {
  node = unwrapped(node);
  const text = literal(node);
  if (text && !text.interpolated) return { text: text.text, parts: [node] };
  if (ts.isTemplateExpression(node)) {
    const spans = node.templateSpans.map(span => fixedText(span.expression));
    if (spans.some(span => !span)) return undefined;
    return { text: node.head.text + node.templateSpans.map((span, i) => spans[i]!.text + span.literal.text).join(""), parts: [node, ...spans.flatMap(span => span!.parts)] };
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = fixedText(node.left), right = fixedText(node.right);
    return left && right ? { text: left.text + right.text, parts: [node, ...left.parts, ...right.parts] } : undefined;
  }
  return undefined;
}

/** The SQL problems of one statement (a literal passed to ctx.sql, or a CREATE TABLE anywhere). */
function sqlHits(sql: string, at: (text: string, rule: string) => void) {
  const statement = sql.trim();
  try {
    classify(statement);
  } catch (error) {
    at((error as Error).message === "Run one statement per call" ? ONE_STATEMENT : `${(error as Error).message}.`, "sql");
    return;
  }
  const refused = REFUSED.find(([pattern]) => pattern.test(statement));
  if (refused) return at(refused[1], "sql");
  if (!CREATE_TABLE.test(statement)) return;
  // The table as SQLite makes it, in a database of its own: what ctx.sql's storage checks (keylessTable).
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(statement.replace(/\?/g, "NULL"));
    const keyless = keylessTable(db);
    if (keyless) at(`${keyless}. ${KEY_FIX}`, "primary-key");
    for (const { name: table } of db.prepare("select name from pragma_table_list where schema = 'main' and type = 'table' and name not like 'sqlite\\_%' escape '\\'").all() as Array<{ name: string }>) {
      for (const column of db.prepare("select name, type from pragma_table_info(?)").all(table) as Array<{ name: string; type: string }>) {
        if (/^(INTEGER|INT|BIGINT)$/i.test(column.type) && ID_COLUMN.test(column.name)) at(SNOWFLAKE(`${table}.${column.name}`), "snowflake");
        if (SECRET_NAME.test(column.name) && !/INT|REAL|NUM/i.test(column.type)) at(STORED(`people's ${column.name} (column ${table}.${column.name})`), "stored-secret");
      }
    }
  } catch {
    // Not SQL SQLite takes (a name made at run time): the check at run time says what's wrong.
  } finally {
    db.close();
  }
}

/** An expression without the parentheses, `as` and `satisfies` around it. */
function unwrapped(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

/** One file's findings. */
function fileHits(path: string, content: string): Hit[] {
  const hits: Hit[] = [];
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.ES2023, true, /\.m?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const hit = (node: ts.Node, text: string, rule: string) => hits.push({ rule, path, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, text });
  const sqlCalls = new Set<ts.Node>();

  // Top-level state: `let`/`var`, or a `const` holding an empty Map, Set, array or object. An exported const is the
  // bot's to declare (`export const manifest = {} satisfies Manifest`), not state.
  for (const statement of source.statements) {
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList : undefined;
    if (!declarations) continue;
    const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && declarations.flags & ts.NodeFlags.Const) continue;
    if (!(declarations.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let | ts.NodeFlags.Using))) hit(statement, MEMORY("`var`"), "memory");
    else if (declarations.flags & ts.NodeFlags.Let) hit(statement, MEMORY("`let`"), "memory");
    else for (const declaration of declarations.declarations) {
      const value = declaration.initializer && unwrapped(declaration.initializer);
      const empty = value && ((ts.isNewExpression(value) && /^(Map|Set)$/.test(value.expression.getText(source))) ||
        (ts.isArrayLiteralExpression(value) && !value.elements.length) || (ts.isObjectLiteralExpression(value) && !value.properties.length));
      if (empty) hit(statement, MEMORY(`\`const ${declaration.name.getText(source)} = ${value.getText(source).replace(/\s+/g, " ")}\``), "memory");
    }
  }

  // A slice's end: a number, or a top-level const holding one (`const MAX_MENTIONS = 50`).
  const cap = (node: ts.Expression): number | undefined => {
    node = unwrapped(node);
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (!ts.isIdentifier(node)) return undefined;
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      const found = statement.declarationList.declarations.find(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === node.getText(source));
      const value = found?.initializer && unwrapped(found.initializer);
      if (value && ts.isNumericLiteral(value)) return Number(value.text);
    }
    return undefined;
  };
  // Whether a slice's items become mentions: in its own statement, or (assigned to a name) in a statement of its block
  // that uses the name.
  const mentionsAfter = (slice: ts.Node): boolean => {
    let statement: ts.Node = slice;
    while (statement.parent && !ts.isBlock(statement.parent) && !ts.isSourceFile(statement.parent)) statement = statement.parent;
    if (statement.getText(source).includes("<@")) return true;
    let declaration: ts.Node = slice.parent;
    while (ts.isParenthesizedExpression(declaration) || ts.isAsExpression(declaration)) declaration = declaration.parent;
    if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return false;
    const name = new RegExp(`\\b${declaration.name.text}\\b`);
    const block = statement.parent as ts.Block | ts.SourceFile;
    return block.statements.some(other => other !== statement && other.getText(source).includes("<@") && name.test(other.getText(source)));
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression.getText(source);
      const [first] = node.arguments;
      // ctx.sql.exec / .query, and a transaction's sql.exec / .query.
      if ((method === "exec" || method === "query") && /\bsql$/i.test(receiver) && first) {
        sqlCalls.add(first);
        // Whole SQL text (literals, joined with + or not) is checked as one statement; built from anything else, it's
        // the parameters warning (2026-10-14 eval: a create table split into "…(" + "id integer …" was flagged).
        const fixed = fixedText(first);
        for (const part of fixed?.parts ?? []) sqlCalls.add(part);
        if (fixed) sqlHits(fixed.text, (message, rule) => hit(first, message, rule));
        else {
          const built = unwrapped(first);
          if (literal(built) || (ts.isBinaryExpression(built) && built.operatorToken.kind === ts.SyntaxKind.PlusToken)) hit(first, PARAMETERS, "parameters");
        }
      }
      if (method === "set" && /\bkv$/.test(receiver) && first) {
        let start: ts.Expression = first;
        while (ts.isBinaryExpression(start) && start.operatorToken.kind === ts.SyntaxKind.PlusToken) start = start.left;
        const key = literal(start)?.text;
        if (key && SECRET_NAME.test(key.split(/[:/]/)[0] ?? "")) hit(first, STORED(`people's ${key.split(/[:/]/)[0]} (kv key "${key}")`), "stored-secret");
      }
      // #240: "mentions everyone Going" built as going.slice(0, 50) and "and N more" left the rest un-notified.
      if (method === "slice" && node.arguments.length === 2) {
        const count = cap(node.arguments[1]!);
        if (count !== undefined && count >= MENTION_CAP_MIN && /^0$/.test(node.arguments[0]!.getText(source)) && mentionsAfter(node)) hit(node, MENTION_CAP(count), "mention-cap");
      }
      if (method === "send" && /\bdiscord$/.test(receiver) && first) {
        const channel = literal(first);
        if (channel && !channel.interpolated && /^\d{17,20}$/.test(channel.text)) hit(first, FIXED_CHANNEL, "fixed-channel");
      }
    }
    const text = literal(node);
    if (text && !sqlCalls.has(node)) {
      if (CREATE_TABLE.test(text.text)) sqlHits(text.text, (message, rule) => hit(node, message, rule));
      if (ROBLOX_API.test(text.text)) hit(node, ROBLOX, "roblox-fetch");
      if (ERLC_API.test(text.text)) hit(node, ERLC, "erlc-fetch");
      const shape = SECRET_SHAPES.find(([pattern]) => pattern.test(text.text.trim()));
      if (shape) hit(node, SECRET(shape[1]), "secret");
      else if (!text.interpolated && /^[A-Za-z0-9._~+/=-]{16,}$/.test(text.text) && !PLACEHOLDER.test(text.text)) {
        const parent = node.parent;
        const name = parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && parent.initializer === node ? parent.name.getText(source) : "";
        if (SECRET_NAME.test(name) && /\d/.test(text.text) && /[a-z]/i.test(text.text)) hit(node, SECRET(`a secret (${name})`), "secret");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

/** A bot's code files, parsed, by path (in the draft's order). */
type Sources = Map<string, ts.SourceFile>;

function parsedSources(code: Record<string, string>): Sources {
  const sources: Sources = new Map();
  for (const [path, content] of Object.entries(code)) {
    if (CODE_FILE.test(path)) sources.set(path, ts.createSourceFile(path, content, ts.ScriptTarget.ES2023, true, /\.m?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS));
  }
  return sources;
}
const CODE_FILE = /\.(ts|mts|js|mjs)$/;

/** A `create table if not exists` in the draft, as SQLite makes it: each column's name, type and what `alter table … add
 *  column` needs to add it as declared (its type, and its default with NOT NULL). */
export interface DeclaredTable { table: string; columns: Array<{ name: string; type: string; definition: string }>; path: string; line: number }
/** What the draft's code says of its tables, for liveSchemaWarnings. */
export interface DraftSchema {
  tables: DeclaredTable[];
  /** Columns an ALTER TABLE adds, by table (lowercase names). */
  added: Map<string, Set<string>>;
  /** Dropped tables or changes with runtime names; "all" when the table itself is unknown. */
  unknown: Set<string> | "all";
}

/** Where a template's `${…}` made at run time stood: no SQL text has it, unlike `?`, a bound parameter. */
const RUNTIME = "\u0001";

/** A name as SQLite compares names: ASCII letters only are folded (SQLite's lower() leaves "É" as it is). */
export const sqlLower = (name: string) => name.replace(/[A-Z]+/g, letters => letters.toLowerCase());

/** A name as SQL text: bare when it can be, else double-quoted. */
const sqlQuoted = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;

/** One SQLite name, unquoted, and the text after it. */
function sqlName(text: string): { name: string; rest: string } | undefined {
  const match = /^\s*(?:"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]|'((?:[^']|'')*)'|([^\s().;"`\[\]']+))/.exec(text);
  if (!match) return undefined;
  const name = match[1]?.replace(/""/g, '"') ?? match[2]?.replace(/``/g, "`") ?? match[3] ?? match[4]?.replace(/''/g, "'") ?? match[5]!;
  return { name, rest: text.slice(match[0].length) };
}

/** Tables declared anywhere in code, including constants and template modules' migrations. */
export function draftSchema(code: Record<string, string>): DraftSchema {
  const schema: DraftSchema = { tables: [], added: new Map(), unknown: new Set() };
  const unknown = (table: string) => { if (schema.unknown !== "all") schema.unknown.add(table); };
  const statement = (text: string, path: string, line: number) => {
    // SQLite skips comments before a statement ("/* migrate */ alter table …"), and so does this.
    const sql = text.replace(/^(?:\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/))*/, "");
    if (/^\s*create\s+table\s+if\s+not\s+exists\b/i.test(sql)) {
      // A name made at run time can't be read: skipped, rather than read as some other name.
      if (sql.includes(RUNTIME)) return;
      const db = new DatabaseSync(":memory:");
      try {
        classify(sql);
        // Bound parameters (a default's `?`) become NULL; a `?` inside a quoted name or string stays.
        db.exec(sql.replace(/("(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\])|\?/g, (match, quoted) => quoted ?? "NULL"));
        for (const { name: table } of db.prepare("select name from pragma_table_list where schema = 'main' and type = 'table' and name not like 'sqlite\\_%' escape '\\'").all() as Array<{ name: string }>) {
          // table_xinfo, not table_info: generated columns too, which table_info leaves out.
          const columns = db.prepare("select name, type, \"notnull\", dflt_value from pragma_table_xinfo(?)").all(table) as Array<{ name: string; type: string; notnull: number; dflt_value: string | null }>;
          schema.tables.push({ table, path, line, columns: columns.map(({ name, type, notnull, dflt_value: dflt }) => ({
            name, type,
            // ALTER TABLE takes NOT NULL only with a default; without one, existing rows would get NULL anyway.
            definition: `${sqlQuoted(name)}${type ? ` ${type}` : ""}${dflt !== null ? `${notnull ? " NOT NULL" : ""} DEFAULT ${dflt}` : ""}`,
          })) });
        }
      } catch {
        // A statement with runtime names may not be SQL SQLite can read yet.
      } finally {
        db.close();
      }
      return;
    }
    const change = /^\s*(alter|drop)\s+table\s+(?:if\s+exists\s+)?/i.exec(sql);
    if (!change) return;
    let table = sqlName(sql.slice(change[0].length));
    // "alter table " + name + …: the literal ends before the name, which is made at run time.
    if (!table || table.name.includes(RUNTIME)) { schema.unknown = "all"; return; }
    // SQLite also accepts a schema before the table name (main.orders).
    if (/^\s*\./.test(table.rest)) table = sqlName(table.rest.replace(/^\s*\./, ""));
    if (!table || table.name.includes(RUNTIME)) { schema.unknown = "all"; return; }
    const name = sqlLower(table.name);
    if (change[1]!.toLowerCase() === "drop") return unknown(name);
    const add = /^\s+add\s+(?:column\s+)?/i.exec(table.rest);
    const column = add && sqlName(table.rest.slice(add[0].length));
    // A column made at run time ("… add column " + name), or another change to the table (a rename): leave it alone.
    if (!column || column.name.includes(RUNTIME)) return unknown(name);
    const columns = schema.added.get(name) ?? new Set<string>();
    columns.add(sqlLower(column.name));
    schema.added.set(name, columns);
  };
  for (const [path, source] of parsedSources(code)) {
    const seen = new Set<ts.Node>();
    const visit = (node: ts.Node) => {
      if (!seen.has(node) && ts.isExpression(node)) {
        const expression = unwrapped(node);
        if (!seen.has(expression)) {
          const fixed = fixedText(expression);
          const text = fixed?.text ?? (ts.isTemplateExpression(expression)
            ? expression.head.text + expression.templateSpans.map(span => `${fixedText(span.expression)?.text ?? RUNTIME}${span.literal.text}`).join("")
            : literal(expression)?.text);
          if (text !== undefined) {
            for (const part of fixed?.parts ?? [expression]) seen.add(part);
            statement(text, path, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return schema;
}

/**
 * The declared columns a live table may lack, as lowercase (table, column) pairs: those nothing in the draft adds, of
 * tables the draft doesn't change at run time. What the live database is asked about (Bots.botWarnings).
 */
export function schemaCandidates(schema: DraftSchema): Array<[string, string]> {
  if (schema.unknown === "all") return [];
  const pairs = new Map<string, [string, string]>();
  for (const { table, columns } of schema.tables) {
    const name = sqlLower(table);
    if (schema.unknown.has(name)) continue;
    for (const column of columns) {
      const lower = sqlLower(column.name);
      if (!schema.added.get(name)?.has(lower)) pairs.set(`${name}\u0000${lower}`, [name, lower]);
    }
  }
  return [...pairs.values()];
}

/**
 * Columns declared in the draft that an existing live table lacks, unless the draft adds them. `missing`: by lowercase
 * table, the candidates (schemaCandidates) the live database says its existing tables don't have.
 */
export function liveSchemaWarnings(schema: DraftSchema, missing: Map<string, Set<string>>): string[] {
  if (schema.unknown === "all") return [];
  const tables = new Map<string, DeclaredTable>();
  for (const declared of schema.tables) {
    const name = sqlLower(declared.table), previous = tables.get(name);
    if (!previous) tables.set(name, { ...declared, columns: [...declared.columns] });
    else for (const column of declared.columns) {
      if (!previous.columns.some(known => sqlLower(known.name) === sqlLower(column.name))) previous.columns.push(column);
    }
  }
  const warnings: string[] = [];
  for (const [name, { table, columns, path, line }] of tables) {
    const lacking = missing.get(name);
    if (!lacking || schema.unknown.has(name)) continue;
    const absent = columns.filter(column => lacking.has(sqlLower(column.name)) && !schema.added.get(name)?.has(sqlLower(column.name)));
    if (!absent.length) continue;
    const names = absent.map(column => `\`${column.name}\``);
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
    const first = absent[0]!, plural = absent.length > 1;
    warnings.push(`${path}:${line}: the live bot's \`${table}\` table has no ${list} ${plural ? "columns" : "column"}. ` +
      "`create table if not exists` leaves a table that already exists as it is, so once released, statements using " +
      `${plural ? "them" : "it"} fail with "no such column". Add ${plural ? "each" : "it"} with ` +
      `\`alter table ${sqlQuoted(table)} add column ${first.definition}\` before ${plural ? "their" : "its"} first use, ` +
      `skipping a column the table already has (\`pragma_table_info('${table.replace(/'/g, "''")}')\`). ` +
      "Previews can't show this: their test data isn't the live database, reset or not.");
  }
  return warnings;
}

/** The bot's file a relative import names ("../core/index.ts" from lib/leveling/index.ts), when the bot has it. */
function importedFile(from: string, specifier: string, sources: Sources): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  return [base, `${base}.ts`, base.replace(/\.js$/, ".ts"), `${base}/index.ts`].find(path => sources.has(path));
}

/** The bot's files a file imports (not type-only), as paths. */
function importsOf(path: string, sources: Sources): string[] {
  return sources.get(path)!.statements.flatMap(statement => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) return [];
    const found = importedFile(path, statement.moduleSpecifier.text, sources);
    return found ? [found] : [];
  });
}

/** A function a file declares at its top level by `name`: a function declaration, or a const holding a function. */
function declaredFunction(source: ts.SourceFile, name: string): ts.Node | undefined {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name && statement.body) return statement;
    if (ts.isExportAssignment(statement) && name === "default") {
      const value = unwrapped(statement.expression);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
      if (ts.isIdentifier(value)) return declaredFunction(source, value.text);
    }
    if (ts.isFunctionDeclaration(statement) && name === "default" && statement.body && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) return statement;
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name || !declaration.initializer) continue;
      const value = unwrapped(declaration.initializer);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
    }
  }
  return undefined;
}

/** The function `name` is in `path`: declared there, or imported by name (or as the default) from another of the bot's files. */
function functionNamed(path: string, name: string, sources: Sources): { path: string; node: ts.Node } | undefined {
  const source = sources.get(path)!;
  const own = declaredFunction(source, name);
  if (own) return { path, node: own };
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause || statement.importClause.isTypeOnly) continue;
    const target = importedFile(path, statement.moduleSpecifier.text, sources);
    if (!target) continue;
    const { name: defaultName, namedBindings } = statement.importClause;
    let exported: string | undefined;
    if (defaultName?.text === name) exported = "default";
    else if (namedBindings && ts.isNamedImports(namedBindings)) {
      const element = namedBindings.elements.find(entry => entry.name.text === name);
      if (element) exported = (element.propertyName ?? element.name).text;
    }
    if (!exported) continue;
    const found = declaredFunction(sources.get(target)!, exported);
    return found ? { path: target, node: found } : undefined;
  }
  return undefined;
}

/** How far, and to how many functions, a handler's calls are followed (reach). */
const REACH = { depth: 2, functions: 20 };

/**
 * A handler's text, and that of the functions it calls by name (in its file, or imported from the bot's), followed
 * REACH.depth calls deep: what it may do, wherever a module put it (leveling's message handler is `earnXp`, in earn.ts).
 */
function reach(path: string, handler: ts.Node, sources: Sources): string {
  const texts: string[] = [];
  const seen = new Set<ts.Node>();
  const add = (at: string, node: ts.Node, depth: number) => {
    if (seen.has(node) || seen.size >= REACH.functions) return;
    seen.add(node);
    texts.push(node.getText(sources.get(at)!));
    if (depth >= REACH.depth) return;
    const walk = (child: ts.Node): void => {
      if (ts.isCallExpression(child) && ts.isIdentifier(child.expression)) {
        const called = functionNamed(at, child.expression.text, sources);
        if (called) add(called.path, called.node, depth + 1);
      }
      ts.forEachChild(child, walk);
    };
    walk(node);
  };
  add(path, handler, 0);
  return texts.join("\n");
}

/**
 * Every `message` handler: each object's `message` method or function property, or the function it names (declared in
 * its file or imported), with where it is. A plain bot has one; a composed bot one per module that reads messages.
 */
function namedHandlers(sources: Sources, wanted: string): Array<{ path: string; node: ts.Node; site: { path: string; at: number } }> {
  const found: Array<{ path: string; node: ts.Node; site: { path: string; at: number } }> = [];
  for (const [path, source] of sources) {
    const visit = (node: ts.Node): void => {
      if (node.parent && ts.isObjectLiteralExpression(node.parent)) {
        const name = (ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isIdentifier(node.name) ? node.name.text : "";
        if (name === wanted) {
          let handler: { path: string; node: ts.Node } | undefined;
          // Where it is named (`message: onMessage`): its module's, wherever its function is written.
          const site = { path, at: node.getStart(source) };
          if (ts.isMethodDeclaration(node) && node.body) handler = { path, node };
          else if (ts.isPropertyAssignment(node)) {
            const value = unwrapped(node.initializer);
            if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) handler = { path, node: value };
            else if (ts.isIdentifier(value)) handler = functionNamed(path, value.text, sources);
          } else if (ts.isShorthandPropertyAssignment(node)) handler = functionNamed(path, wanted, sources);
          if (handler) {
            if (!found.some(entry => entry.node === handler!.node && entry.site.path === site.path && entry.site.at === site.at)) found.push({ ...handler, site });
            return;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

/** A span of a file: what a unit (moduleUnits) is made of. */
interface Span { path: string; start: number; end: number }

/**
 * The code the unchecked-moderation and message rules judge as one, each a unit: a plain bot's every file together; a composed bot's
 * (one that calls defineModule) each module: a folder `lib/<id>/` with a module in it, lib/core, and each
 * defineModule({...}) elsewhere (bot.ts's own) with the rest of its file; each with the loose files it imports (its
 * helpers, in no module's folder). So lib/core's `requires` on /settings, or one module's checks, never cover another's
 * bans.
 */
function moduleUnits(sources: Sources): Span[][] {
  const whole = (path: string): Span => ({ path, start: 0, end: sources.get(path)!.text.length });
  const modules = new Map<string, ts.ObjectLiteralExpression[]>();
  for (const [path, source] of sources) {
    const objects: ts.ObjectLiteralExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.arguments[0]) {
        const callee = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
        const object = unwrapped(node.arguments[0]);
        if (callee === "defineModule" && ts.isObjectLiteralExpression(object)) { objects.push(object); return; }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (objects.length) modules.set(path, objects);
  }
  if (!modules.size) return [[...sources.keys()].map(whole)];
  const folder = (path: string) => /^lib\/([^/]+)\//.exec(path)?.[1];
  const folders = new Set([...modules.keys()].map(folder).filter((id): id is string => !!id));
  const groupOf = (path: string) => { const id = folder(path); return id && (id === "core" || folders.has(id)) ? `lib/${id}/` : undefined; };
  const loose = (path: string) => !groupOf(path) && !modules.has(path);
  const attached = new Set<string>();
  const helpers = (from: readonly string[]) => {
    const found: string[] = [];
    const stack = [...from];
    while (stack.length) for (const next of importsOf(stack.pop()!, sources)) if (loose(next) && !found.includes(next)) { found.push(next); stack.push(next); }
    found.forEach(path => attached.add(path));
    return found.map(whole);
  };
  const units: Span[][] = [];
  for (const group of new Set([...sources.keys()].map(groupOf).filter((id): id is string => !!id))) {
    const own = [...sources.keys()].filter(path => groupOf(path) === group);
    units.push([...own.map(whole), ...helpers(own)]);
  }
  for (const [path, objects] of modules) {
    if (groupOf(path)) continue;
    const source = sources.get(path)!;
    const ordered = [...objects].sort((a, b) => a.getStart(source) - b.getStart(source));
    const rest: Span[] = [];
    let at = 0;
    for (const object of ordered) { rest.push({ path, start: at, end: object.getStart(source) }); at = object.getEnd(); }
    rest.push({ path, start: at, end: source.text.length });
    const shared = [...rest, ...helpers([path])];
    for (const object of ordered) units.push([{ path, start: object.getStart(source), end: object.getEnd() }, ...shared]);
  }
  for (const path of sources.keys()) if (loose(path) && !attached.has(path)) units.push([whole(path)]);
  return units;
}

/**
 * Whether a handler starts by returning unless the message addresses the bot (`if (!event.message.mentionsBot) return;`),
 * perhaps after other such guards (`if (event.message.fromBot) return;`): it does nothing with any other message.
 */
function returnsUnlessAddressed(handler: ts.Node): boolean {
  const body = ts.isFunctionLike(handler) ? (handler as ts.FunctionLikeDeclaration).body : undefined;
  if (!body || !ts.isBlock(body)) return false;
  const bare = (node: ts.Expression): ts.Expression => ts.isParenthesizedExpression(node) ? bare(node.expression) : node;
  for (const statement of body.statements) {
    if (!ts.isIfStatement(statement) || statement.elseStatement) return false;
    const then = statement.thenStatement;
    if (!(ts.isReturnStatement(then) || (ts.isBlock(then) && then.statements.length === 1 && ts.isReturnStatement(then.statements[0]!)))) return false;
    const condition = bare(statement.expression);
    if (ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken && /(^|\.)mentionsBot$/.test(bare(condition.operand).getText())) return true;
  }
  return false;
}

/** Calls that answer or spend: a message handler without a mentionsBot check that makes one answers every message. */
const ANSWERS = /\bctx\.(ai|agent|reply|images\.generate)\s*\(|\.discord\.send\s*\(/;
/**
 * Calls a filter makes (it deletes, warns or punishes): one that must see every message, mentionsBot or not. A module
 * returning STOP (lib/core) deleted the message.
 */
const MODERATES = /\.discord\.(delete|deleteMessage|deleteMessages|timeout|ban|kick|addRole|removeRole|dm)\s*\(|\breturn\s+STOP\b/;

/** Calls that act on members or wipe messages: whoever triggers them must be allowed to (unless the bot acts on its own). */
const PUNISHES = /\.discord\.(ban|kick|timeout|unban|addRole|removeRole|setNickname|deleteMessages)\s*\(/;
/** A check of who asked: a command's `requires`, a look at the member's roles, or a composed bot's staff check (lib/core). */
const CHECKS_WHO = /\brequires\s*:|\.discord\.(fetchMember|listRoles)\s*\(|\b(isStaff|mayActOn)\s*\(/;

/** Warn a shared-app draft at check and save, including a DM in a helper its handler calls. */
export function camelDmWarnings(code: Record<string, string>, handlers: readonly string[] = []): string[] {
  if (!handlers.includes("member") && !handlers.includes("schedule")) return [];
  const sources = parsedSources(code);
  const warnings = new Set<string>();
  for (const kind of ["member", "schedule"].filter(name => handlers.includes(name))) {
    for (const { path, node, site } of namedHandlers(sources, kind)) {
      const body = reach(path, node, sources);
      if (!/\.discord\.dm\s*\(/.test(body)) continue;
      const line = sources.get(site.path)!.getLineAndCharacterOfPosition(site.at).line + 1;
      warnings.add(`${site.path}:${line}: On Camel's app, DMs to people who haven't used the bot are refused (welcome DMs too). Use a channel message, or move the bot to its own app.`);
    }
  }
  return [...warnings];
}

/**
 * The warnings for a draft's code (its files but notes), given the handlers its check found: one per rule and file, its
 * lines listed, then the rule's text. Files that don't parse are the check's problems, not these. The rules about
 * messages and moderation judge each module of a composed bot (templates/) as they judge a plain bot.
 */
export function lintDraft(code: Record<string, string>, handlers: readonly string[] = []): string[] {
  const hits: Hit[] = [];
  for (const [path, content] of Object.entries(code)) {
    if (CODE_FILE.test(path)) hits.push(...fileHits(path, content));
  }
  const sources = parsedSources(code);
  const lineOf = (path: string, at: number) => sources.get(path)!.getLineAndCharacterOfPosition(at).line + 1;
  if (handlers.includes("message")) {
    const all = namedHandlers(sources, "message");
    // Which manifest each handler goes by: a plain bot's, or (composed, lib/core) its own module's, since compose skips a
    // module with messageEvents "addressed" for any other message (and asks camel for only those when all of them do).
    const units = moduleUnits(sources);
    // The unit is where the handler is named (`message:` in its defineModule), not where its function is written: a
    // helper file several modules import belongs to each of them.
    const unitText = (site: { path: string; at: number }) => {
      const unit = units.find(spans => spans.some(span => span.path === site.path && span.start <= site.at && site.at < span.end)) ?? [];
      return unit.map(span => sources.get(span.path)!.text.slice(span.start, span.end)).join("\n");
    };
    // Each message handler, with what it calls: one that answers, doesn't check mentionsBot, and isn't a filter (deleting,
    // warning, punishing). One that only records or counts messages answers nothing; one that skips forOtherBot answers
    // its whole channel on purpose (bot-authoring.md: a chat bot); one whose manifest takes only messages addressed to
    // the bot (messageEvents "addressed") needs no check.
    const unaddressed = all.filter(({ path, node, site }) => {
      if (/\bmessageEvents\s*:\s*["'`]addressed["'`]/.test(unitText(site))) return false;
      const text = reach(path, node, sources);
      return !/\b(mentionsBot|forOtherBot)\b/.test(text) && ANSWERS.test(text) && !MODERATES.test(text);
    });
    hits.unshift(...unaddressed.map(({ path, node }) => ({ rule: "mentions", path, line: lineOf(path, node.getStart(sources.get(path)!)), text: MENTIONS })));
    // Handlers that each do nothing unless addressed, whose manifest doesn't say which messages they take (either way):
    // camel (or compose, for one module of several) can leave the others out with messageEvents "addressed". A module
    // with several handlers gets it only when all of them do.
    const byUnit = new Map<string, typeof all>();
    for (const handler of all) byUnit.set(unitText(handler.site), [...(byUnit.get(unitText(handler.site)) ?? []), handler]);
    for (const [text, own] of byUnit) {
      if (!own.every(({ node }) => returnsUnlessAddressed(node)) || /\bmessageEvents\b/.test(text)) continue;
      hits.unshift(...own.map(({ path, node }) => ({ rule: "addressed", path, line: lineOf(path, node.getStart(sources.get(path)!)), text: ADDRESSED })));
    }
  }
  // Moderation nobody's permission guards (a builder once opened prefix bans to everyone as a workaround), per unit.
  for (const unit of moduleUnits(sources)) {
    const text = unit.map(span => sources.get(span.path)!.text.slice(span.start, span.end)).join("\n");
    if (CHECKS_WHO.test(text)) continue;
    for (const span of unit) {
      const at = sources.get(span.path)!.text.slice(span.start, span.end).search(PUNISHES);
      if (at < 0) continue;
      hits.push({ rule: "unchecked-moderation", path: span.path, line: lineOf(span.path, span.start + at), text: UNCHECKED_MODERATION });
      break;
    }
  }
  const grouped = new Map<string, { where: string[]; text: string }>();
  for (const { rule, path, line, text } of hits) {
    const key = `${rule}\u0000${path}\u0000${text}`;
    const group = grouped.get(key) ?? { where: [], text };
    if (!group.where.includes(`${path}:${line}`)) group.where.push(`${path}:${line}`);
    grouped.set(key, group);
  }
  return [...grouped.values()].map(({ where, text }) => `${where.slice(0, 5).join(", ")}${where.length > 5 ? ` (and ${where.length - 5} more)` : ""}: ${text}`);
}
