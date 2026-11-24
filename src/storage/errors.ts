import type { StorageErrorCode } from "../types.ts";

/** A storage failure the runtime can tell apart (`code`, see StorageErrorCode); its message is for the bot's author. */
export class StorageError extends Error {
  readonly code: StorageErrorCode;
  constructor(code: StorageErrorCode, message: string) { super(message); this.code = code; this.name = new.target.name; }
}

/** A size or count limit: the database's size, a query's rows or bytes, an event's changes. */
export class QuotaExceeded extends StorageError {
  constructor(message: string) { super("quota", message); }
}

/** A statement ran past its deadline and SQLite interrupted it. */
export class StatementTimeout extends StorageError {
  constructor(message: string) { super("timeout", message); }
}

/** SQL a bot may not run. */
export class SqlRefused extends StorageError {
  constructor(message: string) { super("refused", message); }
}

/** A write under a claim that is no longer current: another node may own the actor now. */
export class LostClaim extends StorageError {
  constructor(bot: string) { super("lost_claim", `This node lost ownership of bot ${bot}`); }
}

/** A page call's deadline passed before its turn came (`beginEvent`'s `deadline`): it never began. */
export class TurnExpired extends Error {
  constructor() { super("The page call expired while waiting for the bot's turn: nothing of it ran"); }
}
