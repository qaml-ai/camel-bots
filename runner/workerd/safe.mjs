// This dependency MUST precede tenant.mjs in entry.mjs. ES module dependency
// evaluation captures these references before any generated initializer runs.
const endsWith = (value, suffix) => apply(stringEndsWith, value, [suffix]);
const stringEndsWith = String.prototype.endsWith;
const apply = Reflect.apply;
const bind =
  (fn, receiver) =>
  (...args) =>
    apply(fn, receiver, args);
const create = Object.create;
const freeze = Object.freeze;
const define = Object.defineProperty;
const ownKeys = Reflect.ownKeys;
const hasOwn = Object.hasOwn;
const iteratorSymbol = Symbol.iterator;
const descriptor = Object.getOwnPropertyDescriptor;
const keys = Object.keys;
const prototype = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const arrayPrototype = Array.prototype;
const stringify = bind(JSON.stringify, JSON);
const clone = bind(structuredClone, globalThis);
const lower = String.prototype.toLowerCase;
const includes = String.prototype.includes;
const reserved = (value) =>
  apply(includes, apply(lower, value, []), ["__camel_"]);
const credentialPattern =
  /(?:art_[A-Za-z0-9]{15,}|Bearer\s+[A-Za-z0-9._~-]{20,}|mfa\.[A-Za-z0-9_-]{20,}|[A-Za-z\d_-]{24,}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{25,})/;
const regExpExec = RegExp.prototype.exec;
const credentialLike = (value) =>
  apply(regExpExec, credentialPattern, [value]) !== null;
const buttonPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const buttonKey = (value) => apply(regExpExec, buttonPattern, [value]) !== null;
const promiseThen = Promise.prototype.then;
const tick = Promise.resolve();
const Encoder = TextEncoder;
const encoder = new Encoder();
const encode = bind(Encoder.prototype.encode, encoder);
const ResponseClass = Response;
const requestJson = Request.prototype.json;
const ErrorClass = Error;
// Prevent inherited hooks/iterator mutation from reaching trusted native and
// serialization operations. Global names may be reassigned; we never reread them.
for (const item of [
  objectPrototype,
  arrayPrototype,
  Function.prototype,
  Promise.prototype,
])
  freeze(item);
export const safe = freeze({
  endsWith,
  apply,
  bind,
  create,
  freeze,
  descriptor,
  keys,
  prototype,
  objectPrototype,
  arrayPrototype,
  define,
  ownKeys,
  hasOwn,
  iteratorSymbol,
  stringify,
  clone,
  reserved,
  credentialLike,
  buttonKey,
  promiseThen,
  tick,
  encode,
  ErrorClass,
  isArray: Array.isArray,
  json: (request) => apply(requestJson, request, []),
  response: (body, status = 200) =>
    new ResponseClass(body, {
      status,
      headers: { "Content-Type": "application/json" },
    }),
});
