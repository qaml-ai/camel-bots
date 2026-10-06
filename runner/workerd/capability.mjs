import { safe as s } from "./safe.mjs";
function record() {
  return s.create(null);
}
function frozen(fields) {
  const value = record();
  for (const key of s.keys(fields)) value[key] = fields[key];
  return s.freeze(value);
}
// Only synchronous native SQL and synchronous transactions are exposed. Raw
// native storage, cursor, iterator, or context references never cross the boundary.
export function storageCapability(native) {
  let active = true;
  const fail = () => {
    throw new s.ErrorClass("Storage capability expired");
  };
  const guard = () => {
    if (!active) fail();
  };
  const exec = s.bind(native.sql.exec, native.sql);
  const transaction = s.bind(native.transactionSync, native);
  const capability = frozen({
    sql: frozen({
      exec: (query, ...bindings) => {
        guard();
        if (typeof query !== "string" || s.reserved(query))
          throw new s.ErrorClass("Reserved SQL or invalid query");
        const raw = exec(query, ...bindings);
        // Materialize within the active synchronous call; retain no native cursor.
        const rows = s.clone(raw.toArray());
        const columns = s.clone(raw.columnNames);
        const rowsRead = raw.rowsRead,
          rowsWritten = raw.rowsWritten;
        const read = (value) => {
          guard();
          return s.clone(value);
        };
        const iterator = (arrays = false) => {
          guard();
          let index = 0;
          const result = record();
          result.next = () => {
            guard();
            if (index >= rows.length) return frozen({ done: true });
            const row = rows[index++];
            if (!arrays) return frozen({ done: false, value: s.clone(row) });
            const value = [];
            for (let i = 0; i < columns.length; i++) value[i] = row[columns[i]];
            return frozen({ done: false, value: s.clone(value) });
          };
          result[s.iteratorSymbol] = () => {
            guard();
            return result;
          };
          return s.freeze(result);
        };
        const cursor = record();
        cursor.toArray = () => read(rows);
        cursor.one = () => {
          guard();
          if (rows.length !== 1) throw new s.ErrorClass("Expected one row");
          return s.clone(rows[0]);
        };
        cursor.raw = () => iterator(true);
        cursor[s.iteratorSymbol] = () => iterator();
        // Even metadata access checks revocation; exposing primitive snapshots does
        // not give generated code an alternate native storage object.
        for (const [key, value] of [
          ["columnNames", columns],
          ["rowsRead", rowsRead],
          ["rowsWritten", rowsWritten],
        ]) {
          s.define(cursor, key, { get: () => read(value), enumerable: true });
        }
        return s.freeze(cursor);
      },
    }),
    transactionSync: (callback) => {
      guard();
      if (typeof callback !== "function")
        throw new s.ErrorClass("Synchronous callback required");
      return transaction(() => {
        guard();
        const result = callback();
        guard();
        return result;
      });
    },
  });
  return {
    capability,
    revoke: () => {
      active = false;
    },
  };
}
export function proposalText(value) {
  function field(object, key) {
    const d = s.descriptor(object, key);
    if (!d || !s.hasOwn(d, "value"))
      throw new s.ErrorClass("Plain own data fields required");
    return d.value;
  }
  function shape(object, expected) {
    if (
      !object ||
      typeof object !== "object" ||
      (s.prototype(object) !== s.objectPrototype &&
        s.prototype(object) !== null)
    )
      throw new s.ErrorClass("Plain record required");
    const keys = s.ownKeys(object);
    if (keys.length !== expected.length)
      throw new s.ErrorClass("Invalid proposal shape");
    for (let i = 0; i < expected.length; i++)
      if (!s.hasOwn(object, expected[i]))
        throw new s.ErrorClass("Invalid proposal fields");
  }
  shape(value, ["actions"]);
  const actions = field(value, "actions");
  if (
    !s.isArray(actions) ||
    s.prototype(actions) !== s.arrayPrototype ||
    actions.length > 2
  )
    throw new s.ErrorClass("Invalid actions");
  const clean = [];
  for (let i = 0; i < actions.length; i++) {
    const action = field(actions, `${i}`);
    shape(action, ["type", "text"]);
    const type = field(action, "type"),
      text = field(action, "text");
    if (
      type !== "reply" ||
      typeof text !== "string" ||
      !text.length ||
      text.length > 1900
    )
      throw new s.ErrorClass("Invalid action");
    clean[i] = frozen({ type, text });
  }
  // No tenant getters/toJSON hooks are serialized. Arrays/prototypes are pristine.
  const text = s.stringify(frozen({ actions: clean }));
  if (s.encode(text).length > 12000) throw new s.ErrorClass("Output limit");
  return text;
}
