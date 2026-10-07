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
export function proposalText(value, version = 1) {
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
  function optionalShape(object, required, optional) {
    if (
      !object ||
      typeof object !== "object" ||
      (s.prototype(object) !== s.objectPrototype &&
        s.prototype(object) !== null)
    )
      throw new s.ErrorClass("Plain record required");
    const keys = s.ownKeys(object);
    for (const key of keys) {
      let allowed = false;
      for (const item of required) if (key === item) allowed = true;
      for (const item of optional) if (key === item) allowed = true;
      if (!allowed) throw new s.ErrorClass("Invalid response field");
      field(object, key);
    }
    for (const key of required) field(object, key);
  }
  function textField(object, key, max) {
    const value = field(object, key);
    if (typeof value !== "string" || !value.length || value.length > max)
      throw new s.ErrorClass("Invalid response text");
    return value;
  }
  function array(value, max) {
    if (
      !s.isArray(value) ||
      s.prototype(value) !== s.arrayPrototype ||
      !value.length ||
      value.length > max ||
      s.credentialLike(value)
    )
      throw new s.ErrorClass("Invalid response array");
    const keys = s.ownKeys(value);
    if (keys.length !== value.length + 1)
      throw new s.ErrorClass("Invalid array fields");
    for (let i = 0; i < value.length; i++) field(value, `${i}`);
  }
  function response(value) {
    optionalShape(value, [], ["text", "embeds", "buttons"]);
    const clean = record();
    if (s.hasOwn(value, "text")) clean.text = textField(value, "text", 1900);
    if (s.hasOwn(value, "embeds")) {
      const embeds = field(value, "embeds");
      array(embeds, 2);
      const output = [];
      for (let i = 0; i < embeds.length; i++) {
        const embed = field(embeds, `${i}`);
        optionalShape(embed, [], ["title", "description", "color", "fields"]);
        const item = record();
        if (s.hasOwn(embed, "title"))
          item.title = textField(embed, "title", 256);
        if (s.hasOwn(embed, "description"))
          item.description = textField(embed, "description", 2000);
        if (s.hasOwn(embed, "color")) {
          const color = field(embed, "color");
          if (
            typeof color !== "number" ||
            color % 1 !== 0 ||
            color < 0 ||
            color > 16777215
          )
            throw new s.ErrorClass("Invalid embed color");
          item.color = color;
        }
        if (s.hasOwn(embed, "fields")) {
          const fields = field(embed, "fields");
          array(fields, 5);
          const list = [];
          for (let j = 0; j < fields.length; j++) {
            const f = field(fields, `${j}`);
            optionalShape(f, ["name", "value"], ["inline"]);
            const o = record();
            o.name = textField(f, "name", 100);
            o.value = textField(f, "value", 500);
            if (s.hasOwn(f, "inline")) {
              const v = field(f, "inline");
              if (typeof v !== "boolean")
                throw new s.ErrorClass("Invalid inline flag");
              o.inline = v;
            }
            list[j] = s.freeze(o);
          }
          item.fields = s.freeze(list);
        }
        if (!item.title && !item.description && !item.fields)
          throw new s.ErrorClass("Empty embed");
        output[i] = s.freeze(item);
      }
      clean.embeds = s.freeze(output);
    }
    if (s.hasOwn(value, "buttons")) {
      const buttons = field(value, "buttons");
      array(buttons, 5);
      const output = [],
        seen = record();
      for (let i = 0; i < buttons.length; i++) {
        const button = field(buttons, `${i}`);
        shape(button, ["key", "label"]);
        const key = textField(button, "key", 32),
          label = textField(button, "label", 80);
        if (!s.buttonKey(key) || s.hasOwn(seen, key))
          throw new s.ErrorClass("Invalid button key");
        seen[key] = true;
        output[i] = frozen({ key, label });
      }
      clean.buttons = s.freeze(output);
    }
    if (!clean.text && !clean.embeds) throw new s.ErrorClass("Empty response");
    if (s.encode(s.stringify(clean)).length > 6000)
      throw new s.ErrorClass("Response limit");
    return s.freeze(clean);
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
    if (version === 2) {
      shape(action, ["type", "response"]);
      const type = field(action, "type");
      if (type !== "reply" && type !== "followup")
        throw new s.ErrorClass("Invalid action");
      clean[i] = frozen({
        type,
        response: response(field(action, "response")),
      });
      continue;
    }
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
