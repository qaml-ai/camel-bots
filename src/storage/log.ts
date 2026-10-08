import { createHash } from "node:crypto";
import type pg from "pg";
import { LostClaim } from "./errors.ts";
import type { Claim } from "./ownership.ts";

/**
 * One committed event's writes, in the order they happened: a SQLite session changeset for each run of row changes, the
 * SQL text of each schema change between them (sessions record rows only), and, when AUTOINCREMENT counters moved, the
 * `sqlite_sequence` table as it ended (that table has no primary key, so sessions skip it).
 */
export type Step =
  | { type: "changeset"; bytes: Uint8Array }
  | { type: "schema"; sql: string }
  | { type: "sequence"; rows: Array<{ name: string; seq: number }> };

const TYPE = { changeset: 1, schema: 2, sequence: 3 } as const;
const FORMAT = 1;

/** A record's bytes (`bot_log.changeset`): a format byte, then per step its type byte, a u32 length and its body. */
export function encodeRecord(steps: Step[]): Buffer {
  const parts: Buffer[] = [Buffer.from([FORMAT])];
  for (const step of steps) {
    const body = step.type === "changeset" ? Buffer.from(step.bytes.buffer, step.bytes.byteOffset, step.bytes.byteLength)
      : Buffer.from(step.type === "schema" ? step.sql : JSON.stringify(step.rows), "utf8");
    const head = Buffer.alloc(5);
    head.writeUInt8(TYPE[step.type], 0);
    head.writeUInt32BE(body.byteLength, 1);
    parts.push(head, body);
  }
  return Buffer.concat(parts);
}

export function decodeRecord(bytes: Uint8Array): Step[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer[0] !== FORMAT) throw new Error(`Unknown log record format ${buffer[0]}`);
  const steps: Step[] = [];
  let offset = 1;
  while (offset < buffer.length) {
    if (offset + 5 > buffer.length) throw new Error("Truncated log record");
    const type = buffer.readUInt8(offset), length = buffer.readUInt32BE(offset + 1);
    const body = buffer.subarray(offset + 5, offset + 5 + length);
    if (body.length !== length) throw new Error("Truncated log record");
    if (type === TYPE.changeset) steps.push({ type: "changeset", bytes: new Uint8Array(body) });
    else if (type === TYPE.schema) steps.push({ type: "schema", sql: body.toString("utf8") });
    else if (type === TYPE.sequence) steps.push({ type: "sequence", rows: JSON.parse(body.toString("utf8")) });
    else throw new Error(`Unknown log step type ${type}`);
    offset += 5 + length;
  }
  return steps;
}

/** The hash chain's start, before any record. */
export const GENESIS = Buffer.alloc(32);

/** Record `seq`'s link in its bot's hash chain: sha256(previous link, seq, record). */
export function chain(previous: Uint8Array, seq: number, record: Uint8Array): Buffer {
  const position = Buffer.alloc(8);
  position.writeBigUInt64BE(BigInt(seq));
  return createHash("sha256").update(previous).update(position).update(record).digest();
}

/**
 * Append record `seq` to a bot's log, as one statement that holds the claim's ownership row FOR SHARE: a takeover waits
 * for it to commit, and once the claim is no longer current nothing is written (LostClaim).
 */
export async function appendRecord(db: pg.Pool, claim: Claim, seq: number, record: Uint8Array, hash: Uint8Array) {
  const { rowCount } = await db.query(`
    with owner as (select 1 from bot_owners where bot = $1 and session = $2 and epoch = $3 for share)
    insert into bot_log (bot, seq, epoch, changeset, hash) select $1, $4, $3, $5, $6 from owner`,
    [claim.bot, claim.session, claim.epoch, seq, record, hash]);
  if (!rowCount) throw new LostClaim(claim.bot);
}

export interface Snapshot { seq: number; key: string; sha256: string; hash: Buffer; bytes: number }
export interface LogRow { seq: number; epoch: number; record: Buffer; hash: Buffer }

/** A bot's latest snapshot and every log record after it, read in one snapshot of the database. */
export async function readLog(db: pg.Pool, bot: string): Promise<{ snapshot?: Snapshot; rows: LogRow[] }> {
  const client = await db.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    const { rows: [snapshot] } = await client.query("select seq, key, sha256, hash, bytes from bot_snapshots where bot = $1", [bot]);
    const { rows } = await client.query("select seq, epoch, changeset, hash from bot_log where bot = $1 and seq > $2 order by seq", [bot, snapshot?.seq ?? 0]);
    await client.query("commit");
    return {
      snapshot: snapshot && { seq: Number(snapshot.seq), key: snapshot.key, sha256: snapshot.sha256, hash: snapshot.hash, bytes: Number(snapshot.bytes) },
      rows: rows.map(row => ({ seq: Number(row.seq), epoch: Number(row.epoch), record: row.changeset, hash: row.hash })),
    };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally { client.release(); }
}

/**
 * Delete everything Postgres holds for a bot (its log, its snapshot record, its ownership row), in one transaction
 * that first locks the claim's ownership row (LostClaim once it is not current). Its snapshot objects are the caller's.
 */
export async function destroyLog(db: pg.Pool, claim: Claim) {
  const client = await db.connect();
  try {
    await client.query("begin");
    const { rowCount } = await client.query("select 1 from bot_owners where bot = $1 and session = $2 and epoch = $3 for update", [claim.bot, claim.session, claim.epoch]);
    if (!rowCount) throw new LostClaim(claim.bot);
    await client.query("delete from bot_log where bot = $1", [claim.bot]);
    await client.query("delete from bot_snapshots where bot = $1", [claim.bot]);
    await client.query("delete from bot_owners where bot = $1", [claim.bot]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally { client.release(); }
}

/**
 * Record a snapshot that covers the log through `snapshot.seq` and delete the rows it covers, in one short transaction
 * that holds the claim's ownership row FOR SHARE (LostClaim once it is not current). The snapshot must already be in
 * object storage. Says whether it was recorded (not when one as recent already was).
 */
export async function recordSnapshot(db: pg.Pool, claim: Claim, snapshot: Snapshot): Promise<{ recorded: boolean }> {
  const client = await db.connect();
  try {
    await client.query("begin");
    const { rowCount } = await client.query("select 1 from bot_owners where bot = $1 and session = $2 and epoch = $3 for share", [claim.bot, claim.session, claim.epoch]);
    if (!rowCount) throw new LostClaim(claim.bot);
    const { rows: [previous] } = await client.query("select seq from bot_snapshots where bot = $1 for update", [claim.bot]);
    if (previous && Number(previous.seq) >= snapshot.seq) { await client.query("rollback"); return { recorded: false }; }
    await client.query(`
      insert into bot_snapshots (bot, seq, key, sha256, hash, bytes) values ($1, $2, $3, $4, $5, $6)
      on conflict (bot) do update set seq = excluded.seq, key = excluded.key, sha256 = excluded.sha256, hash = excluded.hash,
        bytes = excluded.bytes, created_at = now()`, [claim.bot, snapshot.seq, snapshot.key, snapshot.sha256, snapshot.hash, snapshot.bytes]);
    await client.query("delete from bot_log where bot = $1 and seq <= $2", [claim.bot, snapshot.seq]);
    await client.query("commit");
    return { recorded: true };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally { client.release(); }
}
