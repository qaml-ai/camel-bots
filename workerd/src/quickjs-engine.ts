// Production Hardened QuickJS-NG WASM Engine for camel-bots on workerd.
// 100% wire-compatible with sandbox/v8-exec/src/{main.rs,bootstrap.js,glue.js} and src/runtime/{codemode.ts,prelude.js}.
//
// Key properties:
// - Static .wasm import (zero runtime WebAssembly.compile)
// - Spectre hardening: frozen/coarsened clock (only refreshes when returning from async host calls),
//   ambient/dangerous globals removed (SharedArrayBuffer, Atomics, WebAssembly, fetch, WebSocket, timers)
// - Resource limits: 32 MiB default memory cap (configurable up to 64 MiB), 512 KiB stack cap,
//   calibrated deterministic op-tick + wall-time interrupt handler, immediate AbortSignal cancellation
// - Exact v8-exec semantics: prepareCode() implicit return, SANDBOX_LIMITS, emit() flags 1/2/4,
//   outbox flushed only AFTER microtask drain so unawaited tool calls fail cleanly
// - Web/V8 shims for real camel-bots scripts: Uint8Array.prototype.toBase64 / Uint8Array.fromBase64,
//   host-bridged Intl.DateTimeFormat & Intl.NumberFormat (default en-US / UTC), TextEncoder/TextDecoder,
//   atob/btoa, host-bridged URL/URLSearchParams, structuredClone, host-bridged crypto.randomUUID /
//   crypto.getRandomValues, and sourceURL-preserving Function compilation so Error.stack emits bot.js:LINE:COL

import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  Scope,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import baseVariant from "@jitl/quickjs-ng-wasmfile-release-sync";
import quickjsWasm from "../node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm";

/** SANDBOX_LIMITS matching sandbox/v8-exec/src/main.rs & src/runtime/codemode.ts. */
export const SANDBOX_LIMITS = Object.freeze({
  TOOL_CALLS: 1000,
  CONCURRENT_TOOLS: 32,
  ARGUMENT_BYTES: 128 * 1024,
  RESULT_BYTES: 1024 * 1024,
  EMIT_CHARS: 128_000,
  OUTPUT_EVENTS: 1024,
  DEFAULT_OUTPUT_CHARS: 32_000,
  MAX_OUTPUT_CHARS: 128_000,
  DEFAULT_CPU_MS: 2_000,
  MAX_CPU_MS: 30_000,
  DEFAULT_TIMEOUT_MS: 30_000,
  DEFAULT_MEMORY_BYTES: 32 * 1024 * 1024,
  MAX_MEMORY_BYTES: 64 * 1024 * 1024,
  // Must stay well below V8's native/WASM call stack limit so QuickJS's own js_check_stack_overflow()
  // catches deep recursion (including tight C recursions like JSON.parse) cleanly rather than letting
  // V8 throw across WASM and skip C-frame JS_FreeValue unwinding (which would leave objects on
  // rt->gc_obj_list and abort JS_FreeRuntime).
  // 64 KiB permits ~400 JS call frames while staying safely within x86_64 and ARM64 workerd stacks.
  MAX_STACK_BYTES: 64 * 1024,
});

// Calibrated QuickJS interrupt handler tick rate (~0.5ms per tick in QuickJS-NG WASM inside workerd).
// Because workerd freezes Date.now() during synchronous JS execution, op-ticks guarantee deterministic
// interruption of `while (true) {}` loops.
const TICKS_PER_CPU_MS = 2;
const MIN_INTERRUPT_TICKS = 120;
const HOST_BYTES_PER_TICK = 128 * 1024;

let sharedWasmModulePromise: Promise<QuickJSWASMModule> | null = null;

export async function getQuickJSModule(): Promise<QuickJSWASMModule> {
  if (!sharedWasmModulePromise) {
    const variant = newVariant(baseVariant, { wasmModule: quickjsWasm });
    sharedWasmModulePromise = newQuickJSWASMModuleFromVariant(variant);
  }
  return sharedWasmModulePromise;
}

export interface ExecuteParams {
  code: string;
  tools: string[];
  maxOutputCharacters?: number;
  timeoutMs?: number;
  cpuMs?: number;
  memoryLimitBytes?: number;
  /** When true, emit `{ type: "event", event: { type: "queued" | "started" } }` around lock acquisition. */
  notifyStarted?: boolean;
}

export interface ReturnedMeta {
  index?: number;
  json: boolean;
  truncated: boolean;
}

export interface SqlExecStats {
  /** Number of handler SQL statements executed (excluding readOnlyNoop). */
  stmts: number;
  /** Total SQLite rowsRead metered across all statements in this execution (handler + dry-runs + commit + delivery). */
  rowsRead: number;
  /** SQLite rowsWritten by committed handler statements (1x execution, excluding dry-runs and _camel_deliveries). */
  rowsWritten: number;
  /** SQLite rowsWritten inside rolled-back dry-run/replay transactions (NativeSqlSession.runDry overhead). */
  dryRowsWritten: number;
  /** SQLite rowsWritten by _camel_deliveries dedup (CREATE/INSERT/DELETE). */
  deliveryRowsWritten: number;
}

export interface ExecuteResult {
  output: string[];
  truncated: boolean;
  returned?: ReturnedMeta;
  cpuMs: number;
  /** True when native SQL (`?nativeSql=1`) committed at least one row/schema write for this execution. */
  sqlWrote?: boolean;
  /** True when native SQL atomically recorded the event's `delivery` key inside `_camel_deliveries` on commit. */
  deliveryRecorded?: boolean;
  /** True when `BotShardDO` found `delivery` already recorded inside its write turn lock and skipped execution. */
  alreadyDelivered?: boolean;
  /** Post-event SQLite database size in bytes reported by `BotShardDO` when native SQL ran. */
  databaseSizeBytes?: number;
  /** Per-execution DO SQLite row metering reported by `BotShardDO` when native SQL ran. */
  sqlStats?: SqlExecStats;
  /** First crossings per cap and UTC day for the host to record. */
  capsObserved?: Array<{ cap: string; limit: number; value: number; day: string; enforced?: boolean }>;
  warningObserved?: Array<{ cap: string; limit: number; value: number; day: string }>;
}

type CapacityObservations = Pick<ExecuteResult, "capsObserved" | "warningObserved">;

export type WireMessage =
  | { type: "request"; id: string; method: string; params: Record<string, unknown> }
  | ({ type: "response"; id: string; result?: unknown; error?: string } & CapacityObservations)
  | { type: "event"; event: { type: "output"; text: string } | { type: "queued" } | { type: "started" } };

/**
 * Dispatches one tool call from guest -> host (or local DO native handler).
 * Must resolve to a JSON string (matching codemode.ts:187 and bootstrap.js:75 `parse(await call(...))`)
 * or throw an Error whose message is delivered back to the guest.
 */
export type ToolDispatcher = (
  id: string,
  name: string,
  args: unknown,
  signal: AbortSignal,
) => Promise<string>;

export interface RunOptions {
  params: ExecuteParams;
  dispatchTool: ToolDispatcher;
  onOutputEvent?: (text: string) => void;
  signal?: AbortSignal;
}

// ============================================================================
// prepareCode — exact port of sandbox/v8-exec/src/main.rs:291-318
// ============================================================================
const PREPARE_KEYWORDS = [
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "do",
  "else",
  "export",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "let",
  "return",
  "switch",
  "throw",
  "try",
  "var",
  "while",
  "with",
] as const;

function isWordChar(c: string): boolean {
  const code = c.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function hasWord(text: string, word: string): boolean {
  let at = 0;
  while ((at = text.indexOf(word, at)) !== -1) {
    const before = at === 0 || !isWordChar(text[at - 1]!);
    const after = at + word.length >= text.length || !isWordChar(text[at + word.length]!);
    if (before && after) return true;
    at += word.length;
  }
  return false;
}

/** Code without a `return` returns its last expression (matches v8-exec main.rs:303-318). */
export function prepareCode(code: string): string {
  if (!code.trim() || hasWord(code, "return")) return code;
  const body = code.trimEnd();
  const trailing = code.slice(body.length);
  const lines = body.split("\n");
  let index = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (t && !t.startsWith("//")) {
      index = i;
      break;
    }
  }
  if (index === -1) return code;
  const last = lines[index]!;
  const trimmed = last.trim();
  const expression = (trimmed.endsWith(";") ? trimmed.slice(0, -1) : trimmed).trim();
  if (!expression || expression.endsWith("}")) return code;
  for (const kw of PREPARE_KEYWORDS) {
    if (
      expression.startsWith(kw) &&
      (expression.length === kw.length || !isWordChar(expression[kw.length]!))
    ) {
      return code;
    }
  }
  let indentEnd = 0;
  while (indentEnd < last.length && /\s/.test(last[indentEnd]!)) indentEnd++;
  const indent = last.slice(0, indentEnd);
  lines[index] = `${indent}return ${expression};`;
  return lines.join("\n") + trailing;
}

// ============================================================================
// Guest Trusted Bootstrap (Shims + Spectre Hardening + v8-exec bootstrap & glue)
// ============================================================================
const GUEST_SETUP_JS = `(function __setup__(
  sendNative,
  emitNative,
  hostNow,
  hostIntlDate,
  hostIntlDateParts,
  hostIntlDateResolved,
  hostIntlNum,
  hostIntlNumParts,
  hostIntlNumResolved,
  hostRandomBytes,
  hostRandomUuid,
  hostUrlParse,
  hostCompileFn,
  hostCheckMem,
  hostIntlSupportedValues,
  hostRgiEmojiTest,
  hostBase64Encode,
  hostBase64Decode,
  hostBtoa,
  hostAtob,
  hostUtf8Encode,
  hostUtf8Decode
) {
  "use strict";

  // Guard large buffer/string allocations before Emscripten WASM grows past memoryLimitBytes
  // (QuickJS-NG WASM's js_def_malloc_usable_size == 0 misses ArrayBuffer/repeat accounting).
  // Capture all trusted intrinsics up front so guest code cannot monkey-patch Reflect.construct,
  // Function.prototype.call/.apply, Number, Math, Object, or Symbol to capture native constructors
  // or bypass hostCheckMem.
  const MEM_CHECK_THRESHOLD = 65536;
  const origReflectConstruct = Reflect.construct;
  const fnCall = Function.prototype.call.bind(Function.prototype.call);
  const fnApply = Function.prototype.call.bind(Function.prototype.apply);
  const objectDefineProperty = Object.defineProperty;
  const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const objectGetPrototypeOf = Object.getPrototypeOf;
  const objectCreate = Object.create;
  const origNumber = Number;
  const origString = String;
  const origTypeError = TypeError;
  const origSyntaxError = SyntaxError;
  const origRangeError = RangeError;
  const mathTrunc = Math.trunc;
  const mathMax = Math.max;
  const mathMin = Math.min;
  const symIterator = Symbol.iterator;
  const symSpecies = Symbol.species;

  const OrigUint8Array = globalThis.Uint8Array;
  const OrigArrayBuffer = globalThis.ArrayBuffer;
  const origArrayBufferIsView = OrigArrayBuffer.isView;
  const origDvBuffer = objectGetOwnPropertyDescriptor(DataView.prototype, "buffer").get;
  const origDvByteOffset = objectGetOwnPropertyDescriptor(DataView.prototype, "byteOffset").get;
  const origDvByteLength = objectGetOwnPropertyDescriptor(DataView.prototype, "byteLength").get;
  const origAbByteLength = objectGetOwnPropertyDescriptor(OrigArrayBuffer.prototype, "byteLength")?.get;
  const isNativeArrayBuffer = (value) => {
    if (value == null || typeof value !== "object") return false;
    if (!origAbByteLength) return value instanceof OrigArrayBuffer;
    try { fnCall(origAbByteLength, value); return true; } catch { return false; }
  };
  function GuardedArrayBuffer(byteLength, options) {
    if (!new.target) throw new origTypeError("Constructor ArrayBuffer requires 'new'");
    const len = origNumber(byteLength);
    if (len >= MEM_CHECK_THRESHOLD) hostCheckMem(len);
    const hasOptions = options !== undefined && options !== null && (typeof options === "object" || typeof options === "function");
    const rawMax = hasOptions ? options.maxByteLength : undefined;
    const target = new.target === GuardedArrayBuffer ? OrigArrayBuffer : new.target;
    if (rawMax !== undefined) {
      const maxLen = origNumber(rawMax);
      if (maxLen >= MEM_CHECK_THRESHOLD) hostCheckMem(maxLen);
      return origReflectConstruct(OrigArrayBuffer, [len, { __proto__: null, maxByteLength: maxLen }], target);
    }
    return origReflectConstruct(OrigArrayBuffer, [len], target);
  }
  GuardedArrayBuffer.prototype = OrigArrayBuffer.prototype;
  objectDefineProperty(OrigArrayBuffer.prototype, "constructor", {
    value: GuardedArrayBuffer,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  objectDefineProperty(GuardedArrayBuffer, "name", { value: "ArrayBuffer", configurable: true });
  objectDefineProperty(GuardedArrayBuffer, "length", { value: 1, configurable: true });
  objectDefineProperty(GuardedArrayBuffer, symSpecies, { get() { return this; }, configurable: true });
  GuardedArrayBuffer.isView = OrigArrayBuffer.isView.bind(OrigArrayBuffer);
  objectDefineProperty(globalThis, "ArrayBuffer", { value: GuardedArrayBuffer, writable: true, configurable: true });

  const origAbResize = OrigArrayBuffer.prototype.resize;
  if (typeof origAbResize === "function") {
    objectDefineProperty(OrigArrayBuffer.prototype, "resize", {
      value: function resize(newLength) {
        const len = origNumber(newLength);
        if (len >= MEM_CHECK_THRESHOLD) hostCheckMem(len);
        return fnCall(origAbResize, this, len);
      },
      writable: true,
      configurable: true,
    });
  }

  const origAbSlice = OrigArrayBuffer.prototype.slice;
  if (typeof origAbSlice === "function") {
    objectDefineProperty(OrigArrayBuffer.prototype, "slice", {
      value: function slice(begin, end) {
        const byteLen = origAbByteLength ? fnCall(origAbByteLength, this) : 0;
        const relStart = begin === undefined ? 0 : (mathTrunc(origNumber(begin)) || 0);
        const relEnd = end === undefined ? byteLen : (mathTrunc(origNumber(end)) || 0);
        const first = relStart < 0 ? mathMax(byteLen + relStart, 0) : mathMin(relStart, byteLen);
        const final = relEnd < 0 ? mathMax(byteLen + relEnd, 0) : mathMin(relEnd, byteLen);
        const newLen = mathMax(final - first, 0);
        if (newLen >= MEM_CHECK_THRESHOLD) hostCheckMem(newLen);
        return fnCall(origAbSlice, this, first, final);
      },
      writable: true,
      configurable: true,
    });
  }

  for (const transferMethod of ["transfer", "transferToFixedLength"]) {
    const origTransfer = OrigArrayBuffer.prototype[transferMethod];
    if (typeof origTransfer !== "function") continue;
    objectDefineProperty(OrigArrayBuffer.prototype, transferMethod, {
      value: function (newLength) {
        if (newLength === undefined) {
          const byteLen = origAbByteLength ? fnCall(origAbByteLength, this) : 0;
          if (byteLen >= MEM_CHECK_THRESHOLD) hostCheckMem(byteLen);
          return fnCall(origTransfer, this);
        }
        const len = origNumber(newLength);
        if (len >= MEM_CHECK_THRESHOLD) hostCheckMem(len);
        return fnCall(origTransfer, this, len);
      },
      writable: true,
      configurable: true,
    });
    objectDefineProperty(OrigArrayBuffer.prototype[transferMethod], "name", { value: transferMethod, configurable: true });
  }

  const TypedArrayProto = typeof globalThis.Uint8Array === "function" ? objectGetPrototypeOf(globalThis.Uint8Array.prototype) : null;
  const TypedArrayCtor = TypedArrayProto?.constructor;
  const origTaLength = TypedArrayProto ? objectGetOwnPropertyDescriptor(TypedArrayProto, "length")?.get : undefined;
  const origTaByteLength = TypedArrayProto ? objectGetOwnPropertyDescriptor(TypedArrayProto, "byteLength")?.get : undefined;
  const origTaBuffer = objectGetOwnPropertyDescriptor(TypedArrayProto, "buffer").get;
  const origTaByteOffset = objectGetOwnPropertyDescriptor(TypedArrayProto, "byteOffset").get;
  const origTaToStringTag = objectGetOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag).get;
  const origTaSet = TypedArrayProto.set;
  const isNativeUint8Array = value => fnCall(origTaToStringTag, value) === "Uint8Array";
  const isNativeTypedArray = (value) => {
    if (value == null || typeof value !== "object" || !origTaLength) return false;
    try { fnCall(origTaLength, value); return true; } catch { return false; }
  };
  const guardTypedArraySource = (source, bpe) => {
    if (isNativeTypedArray(source)) {
      const len = fnCall(origTaLength, source);
      if (len * bpe >= MEM_CHECK_THRESHOLD) hostCheckMem(len * bpe);
      return source;
    }
    const iter = source[symIterator];
    if (iter == null) {
      const len = origNumber(source.length);
      if (len * bpe >= MEM_CHECK_THRESHOLD) hostCheckMem(len * bpe);
      return objectCreate(source, {
        __proto__: null,
        length: { __proto__: null, value: len, enumerable: false },
        [symIterator]: { __proto__: null, value: undefined, enumerable: false },
      });
    }
    const len = origNumber(source.length);
    if (len * bpe >= MEM_CHECK_THRESHOLD) hostCheckMem(len * bpe);
    const pinnedIter = typeof iter === "function" ? function () {
      const inner = fnCall(iter, source);
      if (inner == null || (typeof inner !== "object" && typeof inner !== "function")) return inner;
      const innerNext = inner.next;
      if (typeof innerNext !== "function") return inner;
      const innerReturn = inner.return;
      const innerThrow = inner.throw;
      let seen = 0;
      let nextCheck = mathMax(1, mathTrunc((MEM_CHECK_THRESHOLD + bpe - 1) / bpe));
      const wrapped = {
        __proto__: null,
        next() {
          const step = fnCall(innerNext, inner);
          if (step == null || (typeof step !== "object" && typeof step !== "function")) return step;
          const done = !!step.done;
          if (done) return { __proto__: null, done: true, value: undefined };
          seen++;
          if (seen >= nextCheck) {
            hostCheckMem(seen * bpe);
            nextCheck = seen + 4096;
          }
          return { __proto__: null, done: false, value: step.value };
        },
      };
      if (typeof innerReturn === "function") {
        wrapped.return = function () { return fnApply(innerReturn, inner, arguments); };
      }
      if (typeof innerThrow === "function") {
        wrapped.throw = function () { return fnApply(innerThrow, inner, arguments); };
      }
      return wrapped;
    } : iter;
    return objectCreate(source, {
      __proto__: null,
      [symIterator]: { __proto__: null, value: pinnedIter, enumerable: false },
    });
  };

  for (const taName of [
    "Uint8Array", "Int8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
    "Int32Array", "Uint32Array", "Float16Array", "Float32Array", "Float64Array",
    "BigInt64Array", "BigUint64Array"
  ]) {
    const OrigTA = globalThis[taName];
    if (typeof OrigTA !== "function") continue;
    const bpe = OrigTA.BYTES_PER_ELEMENT || 1;
    const GuardedTA = new Proxy(OrigTA, {
      construct(target, args, newTarget) {
        let constructArgs = args;
        if (args.length > 0) {
          const first = args[0];
          if (first == null || typeof first !== "object") {
            const len = origNumber(first);
            if (len * bpe >= MEM_CHECK_THRESHOLD) hostCheckMem(len * bpe);
            constructArgs = [len];
          } else if (!isNativeArrayBuffer(first)) {
            constructArgs = [guardTypedArraySource(first, bpe)];
          }
        }
        return origReflectConstruct(target, constructArgs, newTarget === GuardedTA ? target : newTarget);
      }
    });
    objectDefineProperty(OrigTA.prototype, "constructor", {
      value: GuardedTA,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    objectDefineProperty(globalThis, taName, { value: GuardedTA, writable: true, configurable: true });
  }

  const origTaFrom = TypedArrayCtor?.from;
  if (typeof origTaFrom === "function") {
    objectDefineProperty(TypedArrayCtor, "from", {
      value: function from(source, mapfn, thisArg) {
        const bpe = origNumber(this?.BYTES_PER_ELEMENT) || 1;
        let guardedSource = source;
        if (typeof source === "string") {
          if (source.length * bpe >= MEM_CHECK_THRESHOLD) hostCheckMem(source.length * bpe);
        } else if (source != null && (typeof source === "object" || typeof source === "function")) {
          guardedSource = guardTypedArraySource(source, bpe);
        }
        return arguments.length > 2 ? fnCall(origTaFrom, this, guardedSource, mapfn, thisArg)
          : arguments.length > 1 ? fnCall(origTaFrom, this, guardedSource, mapfn)
          : fnCall(origTaFrom, this, guardedSource);
      },
      writable: true,
      configurable: true,
    });
  }

  const origTaSlice = TypedArrayProto?.slice;
  if (typeof origTaSlice === "function") {
    objectDefineProperty(TypedArrayProto, "slice", {
      value: function slice(start, end) {
        const len = origTaLength ? fnCall(origTaLength, this) : (origNumber(this?.length) || 0);
        const byteLen = origTaByteLength ? fnCall(origTaByteLength, this) : 0;
        const bpe = len > 0 ? (byteLen / len) : (origNumber(this?.BYTES_PER_ELEMENT) || 1);
        const relStart = start === undefined ? 0 : (mathTrunc(origNumber(start)) || 0);
        const relEnd = end === undefined ? len : (mathTrunc(origNumber(end)) || 0);
        const k = relStart < 0 ? mathMax(len + relStart, 0) : mathMin(relStart, len);
        const final = relEnd < 0 ? mathMax(len + relEnd, 0) : mathMin(relEnd, len);
        const count = mathMax(final - k, 0);
        if (count * bpe >= MEM_CHECK_THRESHOLD) hostCheckMem(count * bpe);
        return fnCall(origTaSlice, this, k, final);
      },
      writable: true,
      configurable: true,
    });
  }

  for (const taCopyMethod of ["toReversed", "toSorted", "with"]) {
    const origTaCopy = TypedArrayProto?.[taCopyMethod];
    if (typeof origTaCopy !== "function") continue;
    objectDefineProperty(TypedArrayProto, taCopyMethod, {
      value: function () {
        const byteLen = origTaByteLength ? fnCall(origTaByteLength, this) : 0;
        if (byteLen >= MEM_CHECK_THRESHOLD) hostCheckMem(byteLen);
        return fnApply(origTaCopy, this, arguments);
      },
      writable: true,
      configurable: true,
    });
    objectDefineProperty(TypedArrayProto[taCopyMethod], "name", { value: taCopyMethod, configurable: true });
    objectDefineProperty(TypedArrayProto[taCopyMethod], "length", { value: origTaCopy.length, configurable: true });
  }

  const origRepeat = String.prototype.repeat;
  objectDefineProperty(String.prototype, "repeat", {
    value: function repeat(count) {
      if (this == null) throw new origTypeError("Cannot convert undefined or null to object");
      const s = origString(this);
      const n = origNumber(count);
      const bytes = s.length * n * 2;
      if (bytes >= MEM_CHECK_THRESHOLD) hostCheckMem(bytes);
      return fnCall(origRepeat, s, n);
    },
    writable: true,
    configurable: true,
  });

  for (const padMethod of ["padStart", "padEnd"]) {
    const origPad = String.prototype[padMethod];
    if (typeof origPad !== "function") continue;
    objectDefineProperty(String.prototype, padMethod, {
      value: function (maxLength, fillString = undefined) {
        if (this == null) throw new origTypeError("Cannot convert undefined or null to object");
        const s = origString(this);
        const rawLen = origNumber(maxLength);
        const targetLen = rawLen > 0 ? (rawLen >= 0x1fffffffffffff ? 0x1fffffffffffff : mathTrunc(rawLen)) : 0;
        if (targetLen <= s.length) return s;
        const pad = fillString === undefined ? " " : origString(fillString);
        if (pad.length === 0) return s;
        const bytes = targetLen * 2;
        if (bytes >= MEM_CHECK_THRESHOLD) {
          hostCheckMem(bytes);
        }
        return fnCall(origPad, s, targetLen, pad);
      },
      writable: true,
      configurable: true,
    });
    objectDefineProperty(String.prototype[padMethod], "name", { value: padMethod, configurable: true });
  }

  // --------------------------------------------------------------------------
  // 1. Remove ambient / dangerous / timing-oracle globals
  // --------------------------------------------------------------------------
  const FORBIDDEN_GLOBALS = [
    "SharedArrayBuffer",
    "Atomics",
    "WebAssembly",
    "fetch",
    "WebSocket",
    "XMLHttpRequest",
    "importScripts",
    "setTimeout",
    "setInterval",
    "clearTimeout",
    "clearInterval"
  ];
  const lockdown = () => {
    for (const name of FORBIDDEN_GLOBALS) {
      try { delete globalThis[name]; } catch {}
      if (name in globalThis) {
        try {
          Object.defineProperty(globalThis, name, {
            value: undefined,
            writable: false,
            configurable: false
          });
        } catch {}
      }
    }
  };
  lockdown();

  // --------------------------------------------------------------------------
  // 2. Frozen / coarsened clock (Spectre mitigation)
  // --------------------------------------------------------------------------
  const OrigDate = globalThis.Date;
  const bootNow = hostNow();

  function FrozenDate(...args) {
    if (!new.target) {
      return new OrigDate(hostNow()).toString();
    }
    if (args.length === 0) {
      return new OrigDate(hostNow());
    }
    return new OrigDate(...args);
  }
  FrozenDate.prototype = OrigDate.prototype;
  try { OrigDate.prototype.constructor = FrozenDate; } catch {}
  FrozenDate.now = () => hostNow();
  FrozenDate.parse = OrigDate.parse.bind(OrigDate);
  FrozenDate.UTC = OrigDate.UTC.bind(OrigDate);
  Object.defineProperty(FrozenDate, "length", { value: 7, configurable: true });
  globalThis.Date = FrozenDate;

  globalThis.performance = Object.freeze({
    now: () => hostNow() - bootNow,
    timeOrigin: bootNow,
  });

  // --------------------------------------------------------------------------
  // 3–5. Host-bridged Base64, Latin-1 and UTF-8 codecs
  // --------------------------------------------------------------------------
  function encodeView(ab, offset, len, codec, option1, option2) {
    if (len === 0) {
      // Constructing a view distinguishes a detached buffer from an empty one.
      new OrigUint8Array(ab, offset, 0);
      return "";
    }
    // getArrayBuffer copies the entire backing store into WASM scratch space.
    // Compact disproportionately small views so that copy is bounded by the work charged.
    const backingLength = fnCall(origAbByteLength, ab);
    if (len < backingLength / 2) {
      if (len >= MEM_CHECK_THRESHOLD) hostCheckMem(len);
      const copy = new OrigUint8Array(len);
      fnCall(origTaSet, copy, new OrigUint8Array(ab, offset, len));
      ab = fnCall(origTaBuffer, copy);
      offset = 0;
    } else if (backingLength !== len && backingLength >= MEM_CHECK_THRESHOLD) {
      hostCheckMem(backingLength);
    }
    return codec(ab, offset, len, option1, option2);
  }

  function bytesToBase64(bytes, urlSafe = false, omitPadding = false) {
    return encodeView(fnCall(origTaBuffer, bytes), fnCall(origTaByteOffset, bytes),
      fnCall(origTaByteLength, bytes), hostBase64Encode, +urlSafe, +omitPadding);
  }

  function base64Input(str) {
    if (typeof str !== "string") throw new origTypeError("Base64 input must be a string");
    // A leading BOM is invalid and may be stripped by the string FFI.
    if (str.length && str[0] === "\ufeff") throw new origSyntaxError("Invalid base64 character");
    return str;
  }

  function base64ToBytes(str, urlSafe = false) {
    base64Input(str);
    if (str.length === 0) return new OrigUint8Array(0);
    return new OrigUint8Array(hostBase64Decode(str, +urlSafe));
  }

  objectDefineProperty(OrigUint8Array.prototype, "toBase64", {
    configurable: true,
    writable: true,
    value: function toBase64(options) {
      if (!isNativeUint8Array(this)) throw new origTypeError("toBase64 requires a Uint8Array");
      return bytesToBase64(this, options?.alphabet === "base64url", !!options?.omitPadding);
    },
  });
  objectDefineProperty(OrigUint8Array, "fromBase64", {
    configurable: true,
    writable: true,
    value: function fromBase64(str, options) {
      return base64ToBytes(str, options?.alphabet === "base64url");
    },
  });

  // QuickJS's string FFI is NUL-terminated. Quoted chunks preserve NULs, BOMs
  // and lone surrogates, with bounded temporary allocations in both heaps.
  const quoteTextChunk = (s, start, end) => stringify(slice(s, start, end));
  const join = Function.prototype.call.bind(Array.prototype.join);
  const joinTextChunks = parts => join(parts, "");
  globalThis.btoa = function btoa(str) { return hostBtoa(origString(str)); };
  globalThis.atob = function atob(str) { return hostAtob(base64Input(origString(str))); };

  globalThis.TextEncoder = class TextEncoder {
    get encoding() { return "utf-8"; }
    encode(input = "") {
      const str = origString(input);
      return str.length ? new OrigUint8Array(hostUtf8Encode(str)) : new OrigUint8Array(0);
    }
    encodeInto(source, destination) {
      const bytes = this.encode(source);
      const written = mathMin(bytes.length, destination.length);
      destination.set(bytes.subarray(0, written));
      return { read: source.length, written };
    }
  };

  globalThis.TextDecoder = class TextDecoder {
    constructor(label = "utf-8", options = {}) {
      const norm = origString(label).trim().toLowerCase();
      if (norm !== "utf-8" && norm !== "utf8" && norm !== "unicode-1-1-utf-8") {
        throw new origRangeError("Unsupported encoding: " + label);
      }
      this._fatal = !!options?.fatal;
      this._ignoreBOM = !!options?.ignoreBOM;
    }
    get encoding() { return "utf-8"; }
    get fatal() { return this._fatal; }
    get ignoreBOM() { return this._ignoreBOM; }
    decode(input) {
      if (input == null) return "";
      const fatal = +!!this._fatal;
      const ignoreBOM = +!!this._ignoreBOM;
      let ab, offset, len;
      if (origArrayBufferIsView(input)) {
        const ta = fnCall(origTaToStringTag, input) !== undefined;
        ab = fnCall(ta ? origTaBuffer : origDvBuffer, input);
        offset = fnCall(ta ? origTaByteOffset : origDvByteOffset, input);
        len = fnCall(ta ? origTaByteLength : origDvByteLength, input);
      } else if (isNativeArrayBuffer(input)) {
        ab = input;
        offset = 0;
        len = fnCall(origAbByteLength, ab);
      } else {
        throw new origTypeError("TextDecoder.decode expects an ArrayBuffer or view");
      }
      return encodeView(ab, offset, len, hostUtf8Decode, fatal, ignoreBOM);
    }
  };

  // --------------------------------------------------------------------------
  // 6. Host-bridged Intl (default locale "en-US", default timeZone "UTC")
  //    + toLocale* shims + RGI_Emoji v-flag workaround
  // --------------------------------------------------------------------------
  const IntlDateTimeFormat = class DateTimeFormat {
    constructor(locales, options) {
      this._locales = JSON.stringify(locales === undefined ? "en-US" : locales);
      this._options = JSON.stringify(options === undefined ? {} : options);
    }
    format(date) {
      const ms = date instanceof OrigDate ? date.getTime() : (date === undefined ? hostNow() : Number(date));
      return hostIntlDate(this._locales, this._options, ms);
    }
    formatToParts(date) {
      const ms = date instanceof OrigDate ? date.getTime() : (date === undefined ? hostNow() : Number(date));
      return JSON.parse(hostIntlDateParts(this._locales, this._options, ms));
    }
    resolvedOptions() {
      return JSON.parse(hostIntlDateResolved(this._locales, this._options));
    }
  };
  const IntlNumberFormat = class NumberFormat {
    constructor(locales, options) {
      this._locales = JSON.stringify(locales === undefined ? "en-US" : locales);
      this._options = JSON.stringify(options === undefined ? {} : options);
    }
    format(num) {
      return hostIntlNum(this._locales, this._options, typeof num === "bigint" ? num.toString() : Number(num));
    }
    formatToParts(num) {
      return JSON.parse(hostIntlNumParts(this._locales, this._options, Number(num)));
    }
    resolvedOptions() {
      return JSON.parse(hostIntlNumResolved(this._locales, this._options));
    }
  };
  globalThis.Intl = Object.freeze({
    DateTimeFormat: IntlDateTimeFormat,
    NumberFormat: IntlNumberFormat,
    supportedValuesOf(key) {
      return JSON.parse(hostIntlSupportedValues(String(key)));
    },
  });

  const dateLocaleOpts = (options, defaults) => {
    if (options === undefined) return defaults;
    const o = Object.assign({}, options);
    if (
      o.dateStyle === undefined && o.timeStyle === undefined &&
      o.weekday === undefined && o.year === undefined && o.month === undefined &&
      o.day === undefined && o.hour === undefined && o.minute === undefined && o.second === undefined
    ) {
      Object.assign(o, defaults);
    }
    return o;
  };
  OrigDate.prototype.toLocaleString = function toLocaleString(locales, options) {
    const ms = this.getTime();
    if (Number.isNaN(ms)) return "Invalid Date";
    return new IntlDateTimeFormat(locales, dateLocaleOpts(options, {
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
    })).format(this);
  };
  OrigDate.prototype.toLocaleDateString = function toLocaleDateString(locales, options) {
    const ms = this.getTime();
    if (Number.isNaN(ms)) return "Invalid Date";
    return new IntlDateTimeFormat(locales, dateLocaleOpts(options, {
      year: "numeric", month: "numeric", day: "numeric",
    })).format(this);
  };
  OrigDate.prototype.toLocaleTimeString = function toLocaleTimeString(locales, options) {
    const ms = this.getTime();
    if (Number.isNaN(ms)) return "Invalid Date";
    return new IntlDateTimeFormat(locales, dateLocaleOpts(options, {
      hour: "numeric", minute: "2-digit", second: "2-digit",
    })).format(this);
  };
  Number.prototype.toLocaleString = function toLocaleString(locales, options) {
    return new IntlNumberFormat(locales, options).format(Number(this));
  };
  if (typeof BigInt === "function" && BigInt.prototype) {
    BigInt.prototype.toLocaleString = function toLocaleString(locales, options) {
      return new IntlNumberFormat(locales, options).format(this.valueOf());
    };
  }

  // QuickJS-NG 0.32 compiles /\\p{RGI_Emoji}/v but fails to match standard emojis; bridge exact RGI_Emoji check to host V8.
  const OrigRegExp = globalThis.RegExp;
  function PatchedRegExp(pattern, flags) {
    const src = pattern instanceof OrigRegExp ? pattern.source : String(pattern === undefined ? "" : pattern);
    const flg = flags === undefined ? (pattern instanceof OrigRegExp ? pattern.flags : "") : String(flags);
    if (flg.includes("v") && src === "^\\\\p{RGI_Emoji}$") {
      const re = new OrigRegExp(src, flg);
      re.test = s => hostRgiEmojiTest(String(s)) === 1;
      re.exec = s => {
        const str = String(s);
        if (hostRgiEmojiTest(str) !== 1) return null;
        const m = [str];
        m.index = 0;
        m.input = str;
        m.groups = undefined;
        return m;
      };
      return re;
    }
    return new OrigRegExp(pattern, flags);
  }
  PatchedRegExp.prototype = OrigRegExp.prototype;
  Object.setPrototypeOf(PatchedRegExp, OrigRegExp);
  globalThis.RegExp = PatchedRegExp;

  // --------------------------------------------------------------------------
  // 7. URL & URLSearchParams (URL parsing host-bridged to V8 WHATWG URL)
  // --------------------------------------------------------------------------
  class URLSearchParams {
    constructor(init) {
      this._entries = [];
      this._onChange = null;
      if (init === undefined || init === null) return;
      if (typeof init === "string") {
        const q = init.startsWith("?") ? init.slice(1) : init;
        if (q) {
          for (const part of q.split("&")) {
            if (part === "") continue;
            const eq = part.indexOf("=");
            const rawK = eq >= 0 ? part.slice(0, eq) : part;
            const rawV = eq >= 0 ? part.slice(eq + 1) : "";
            const dec = s => { try { return decodeURIComponent(s.replace(/\\+/g, " ")); } catch { return s; } };
            this._entries.push([dec(rawK), dec(rawV)]);
          }
        }
      } else if (init instanceof URLSearchParams) {
        for (const [k, v] of init._entries) this._entries.push([k, v]);
      } else if (typeof init[Symbol.iterator] === "function") {
        for (const pair of init) {
          const arr = Array.from(pair);
          if (arr.length !== 2) throw new TypeError("URLSearchParams pair must have length 2");
          this._entries.push([String(arr[0]), String(arr[1])]);
        }
      } else if (typeof init === "object") {
        for (const [k, v] of Object.entries(init)) {
          this._entries.push([String(k), String(v)]);
        }
      }
    }
    _notify() { if (this._onChange) this._onChange(); }
    get size() { return this._entries.length; }
    append(name, value) { this._entries.push([String(name), String(value)]); this._notify(); }
    delete(name, value) {
      const k = String(name);
      const hasVal = value !== undefined;
      const v = hasVal ? String(value) : "";
      this._entries = this._entries.filter(([ek, ev]) => ek !== k || (hasVal && ev !== v));
      this._notify();
    }
    get(name) {
      const k = String(name);
      for (const [ek, ev] of this._entries) if (ek === k) return ev;
      return null;
    }
    getAll(name) {
      const k = String(name);
      return this._entries.filter(([ek]) => ek === k).map(([, ev]) => ev);
    }
    has(name, value) {
      const k = String(name);
      const hasVal = value !== undefined;
      const v = hasVal ? String(value) : "";
      return this._entries.some(([ek, ev]) => ek === k && (!hasVal || ev === v));
    }
    set(name, value) {
      const k = String(name), v = String(value);
      let replaced = false;
      const next = [];
      for (const entry of this._entries) {
        if (entry[0] === k) {
          if (!replaced) { next.push([k, v]); replaced = true; }
        } else {
          next.push(entry);
        }
      }
      if (!replaced) next.push([k, v]);
      this._entries = next;
      this._notify();
    }
    sort() {
      this._entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      this._notify();
    }
    entries() { return this._entries[Symbol.iterator](); }
    keys() { return this._entries.map(([k]) => k)[Symbol.iterator](); }
    values() { return this._entries.map(([, v]) => v)[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
    forEach(cb, thisArg) {
      for (const [k, v] of this._entries) cb.call(thisArg, v, k, this);
    }
    toString() {
      const enc = s => encodeURIComponent(s).replace(/%20/g, "+").replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
      return this._entries.map(([k, v]) => enc(k) + "=" + enc(v)).join("&");
    }
  }

  class URL {
    constructor(input, base) {
      const parsed = JSON.parse(hostUrlParse(String(input), base === undefined ? "" : String(base)));
      this._protocol = parsed.protocol;
      this._username = parsed.username;
      this._password = parsed.password;
      this._hostname = parsed.hostname;
      this._port = parsed.port;
      this._pathname = parsed.pathname;
      this._search = parsed.search;
      this._hash = parsed.hash;
      this._origin = parsed.origin;
      this._searchParams = new URLSearchParams(this._search);
      this._searchParams._onChange = () => {
        const s = this._searchParams.toString();
        this._search = s ? "?" + s : "";
      };
    }
    get protocol() { return this._protocol; }
    set protocol(v) { this._reparse(Object.assign(this._parts(), { protocol: String(v) })); }
    get username() { return this._username; }
    set username(v) { this._username = String(v); }
    get password() { return this._password; }
    set password(v) { this._password = String(v); }
    get hostname() { return this._hostname; }
    set hostname(v) { this._hostname = String(v); }
    get port() { return this._port; }
    set port(v) { this._port = String(v); }
    get host() { return this._port ? this._hostname + ":" + this._port : this._hostname; }
    set host(v) {
      const s = String(v);
      const idx = s.lastIndexOf(":");
      if (idx >= 0 && !s.endsWith("]")) { this._hostname = s.slice(0, idx); this._port = s.slice(idx + 1); }
      else { this._hostname = s; this._port = ""; }
    }
    get origin() { return this._origin; }
    get pathname() { return this._pathname; }
    set pathname(v) { this._pathname = String(v); }
    get search() { return this._search; }
    set search(v) {
      const s = String(v);
      this._search = s ? (s.startsWith("?") ? s : "?" + s) : "";
      const next = new URLSearchParams(this._search);
      this._searchParams._entries = next._entries;
    }
    get searchParams() { return this._searchParams; }
    get hash() { return this._hash; }
    set hash(v) {
      const s = String(v);
      this._hash = s ? (s.startsWith("#") ? s : "#" + s) : "";
    }
    _parts() {
      return {
        protocol: this._protocol,
        username: this._username,
        password: this._password,
        hostname: this._hostname,
        port: this._port,
        pathname: this._pathname,
        search: this._search,
        hash: this._hash,
      };
    }
    _reparse(p) {
      const auth = p.username ? (p.password ? p.username + ":" + p.password + "@" : p.username + "@") : "";
      const host = p.port ? p.hostname + ":" + p.port : p.hostname;
      const raw = p.protocol + "//" + auth + host + p.pathname + p.search + p.hash;
      const parsed = JSON.parse(hostUrlParse(raw, ""));
      this._protocol = parsed.protocol;
      this._username = parsed.username;
      this._password = parsed.password;
      this._hostname = parsed.hostname;
      this._port = parsed.port;
      this._pathname = parsed.pathname;
      this._search = parsed.search;
      this._hash = parsed.hash;
      this._origin = parsed.origin;
    }
    get href() {
      const auth = this._username
        ? (this._password ? this._username + ":" + this._password + "@" : this._username + "@")
        : "";
      const host = this.host;
      const slashes = host || this._protocol === "http:" || this._protocol === "https:" || this._protocol === "ws:" || this._protocol === "wss:" || this._protocol === "file:" ? "//" : "";
      return this._protocol + slashes + auth + host + this._pathname + this._search + this._hash;
    }
    set href(v) {
      const parsed = JSON.parse(hostUrlParse(String(v), ""));
      this._protocol = parsed.protocol;
      this._username = parsed.username;
      this._password = parsed.password;
      this._hostname = parsed.hostname;
      this._port = parsed.port;
      this._pathname = parsed.pathname;
      this._search = parsed.search;
      this._hash = parsed.hash;
      this._origin = parsed.origin;
      const next = new URLSearchParams(this._search);
      this._searchParams._entries = next._entries;
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
    static canParse(input, base) {
      try { new URL(input, base); return true; } catch { return false; }
    }
  }
  globalThis.URL = URL;
  globalThis.URLSearchParams = URLSearchParams;

  // --------------------------------------------------------------------------
  // 8. structuredClone
  // --------------------------------------------------------------------------
  if (typeof globalThis.structuredClone !== "function") {
    globalThis.structuredClone = function structuredClone(value) {
      const seen = new Map();
      function clone(val) {
        if (val === null || typeof val !== "object") {
          if (typeof val === "function" || typeof val === "symbol") {
            throw new TypeError("DataCloneError: value could not be cloned");
          }
          return val;
        }
        if (seen.has(val)) return seen.get(val);
        if (val instanceof OrigDate) return new OrigDate(val.getTime());
        if (val instanceof RegExp) return new RegExp(val.source, val.flags);
        if (val instanceof ArrayBuffer) return val.slice(0);
        if (ArrayBuffer.isView(val)) {
          const bufCopy = val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength);
          if (val instanceof DataView) return new DataView(bufCopy);
          return new val.constructor(bufCopy);
        }
        if (val instanceof Map) {
          const m = new Map();
          seen.set(val, m);
          for (const [k, v] of val.entries()) m.set(clone(k), clone(v));
          return m;
        }
        if (val instanceof Set) {
          const s = new Set();
          seen.set(val, s);
          for (const v of val.values()) s.add(clone(v));
          return s;
        }
        if (Array.isArray(val)) {
          const arr = new Array(val.length);
          seen.set(val, arr);
          for (let i = 0; i < val.length; i++) {
            if (i in val) arr[i] = clone(val[i]);
          }
          return arr;
        }
        if (val instanceof Error) {
          const err = new val.constructor(val.message);
          err.name = val.name;
          err.stack = val.stack;
          return err;
        }
        const obj = {};
        seen.set(val, obj);
        for (const key of Object.keys(val)) {
          obj[key] = clone(val[key]);
        }
        return obj;
      }
      return clone(value);
    };
  }

  // --------------------------------------------------------------------------
  // 9. Host-bridged crypto (randomUUID + getRandomValues)
  // --------------------------------------------------------------------------
  globalThis.crypto = Object.freeze({
    randomUUID: () => hostRandomUuid(),
    getRandomValues: typedArray => {
      if (!ArrayBuffer.isView(typedArray) || typedArray instanceof Float32Array || typedArray instanceof Float64Array || typedArray instanceof DataView) {
        throw new TypeError("getRandomValues requires an integer TypedArray");
      }
      if (typedArray.byteLength > 65536) {
        throw new RangeError("QuotaExceededError: getRandomValues byteLength cannot exceed 65536");
      }
      if (typedArray.byteLength === 0) return typedArray;
      const ab = hostRandomBytes(typedArray.byteLength);
      const src = new Uint8Array(ab);
      const dst = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
      dst.set(src);
      return typedArray;
    },
  });

  // --------------------------------------------------------------------------
  // 10. sourceURL-preserving Function wrapper (so prelude.js new Function(..., "//# sourceURL=bot.js")
  //     produces stack traces with "(bot.js:LINE:COL)" for source-map.ts!)
  // --------------------------------------------------------------------------
  const OrigFunction = globalThis.Function;
  function PatchedFunction(...args) {
    if (args.length > 0) {
      const body = String(args[args.length - 1]);
      const match = body.match(/(?:^|\\n)\\/\\/[#@]\\s*sourceURL=([^\\s\\r\\n]+)\\s*$/);
      if (match) {
        const sourceUrl = match[1];
        const params = args.slice(0, -1).map(String).join(",");
        return hostCompileFn(params, body, sourceUrl);
      }
    }
    return OrigFunction(...args);
  }
  PatchedFunction.prototype = OrigFunction.prototype;
  Object.defineProperty(PatchedFunction, "length", { value: 1, configurable: true });
  globalThis.Function = PatchedFunction;

  // --------------------------------------------------------------------------
  // 11. Exact v8-exec glue.js + bootstrap.js (tools, text, console, fs, finish, formatError)
  // --------------------------------------------------------------------------
  const PromiseCtor = Promise;
  const ErrorCtor = Error;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const StringCtor = String;
  const slice = Function.prototype.call.bind(String.prototype.slice);

  const pending = Object.create(null);
  let next = 0;
  const call = (name, json) => new PromiseCtor((resolve, reject) => {
    const id = ++next;
    // Throws (the tool call quota, concurrency, sizes) as a rejection of this call.
    sendNative(id, name, json);
    pending[id] = [resolve, reject];
  });
  const deliver = (id, ok, textVal) => {
    const entry = pending[id];
    if (!entry) return;
    delete pending[id];
    if (ok) entry[0](textVal);
    else entry[1](new ErrorCtor(textVal));
  };

  // emit's flags: 1, cut at 128,000 characters; 2, the value code returned; 4, rendered as JSON.
  const emitSend = (rendered, flags) => emitNative(slice(rendered, 0, 128000), flags | (rendered.length > 128000 ? 1 : 0));
  const text = value => emitSend(typeof value === "string" ? value : (stringify(value) ?? StringCtor(value)), 0);
  const consoleObj = Object.freeze(Object.fromEntries(
    ["log", "info", "warn", "error", "debug"].map(name => [name, (...values) => { for (const value of values) text(value); }])
  ));

  const fsCall = async (name, args) => parse(await call("fs." + name, stringify(args)));
  const fsObj = Object.freeze({
    readFile: async (path, options) => {
      const encoding = typeof options === "string" ? options : options && options.encoding;
      const read = await fsCall("readFile", encoding ? { path, encoding } : { path });
      return typeof read.text === "string" ? read.text : base64ToBytes(read.data);
    },
    writeFile: async (path, data, options) => {
      const contentType = options && options.contentType;
      const bytes = isNativeUint8Array(data) ? data : isNativeArrayBuffer(data) ? new OrigUint8Array(data) : undefined;
      if (typeof data !== "string" && !bytes) throw new origTypeError("fs.writeFile takes a string or a Uint8Array");
      const body = typeof data === "string" ? { text: data } : { data: bytesToBase64(bytes) };
      return fsCall("writeFile", contentType ? { path, ...body, contentType } : { path, ...body });
    },
    stat: path => fsCall("stat", { path }),
    list: path => fsCall("list", { path }),
    remove: path => fsCall("remove", { path }),
  });

  Object.defineProperties(globalThis, {
    text: { value: text },
    console: { value: consoleObj },
    fs: { value: fsObj },
  });

  const install = namesJSON => {
    const tools = Object.create(null);
    for (const name of parse(namesJSON)) {
      tools[name] = async (args = {}) => parse(await call(name, stringify(args)));
    }
    tools.search = async (query = "", options) =>
      parse(await call("tools.search", stringify(options === undefined ? query : { ...(typeof options === "string" ? { namespace: options } : options), query })));
    tools.describe = async name => parse(await call("tools.describe", stringify(StringCtor(name))));
    tools.namespaces = async () => parse(await call("tools.namespaces", "null"));

    const names = Object.keys(tools);
    const LOOKUPS = ["then", "toJSON", "constructor", "valueOf", "toString", "inspect", "prototype", "__proto__"];
    const notATool = key => {
      const prefix = key.lastIndexOf("__");
      const bare = (prefix < 0 ? key : key.slice(prefix + 2)).toLowerCase();
      const meant = names.filter(name => name.toLowerCase() === key.toLowerCase() || name.toLowerCase().endsWith("__" + bare));
      return new TypeError(
        "tools." + key + " is not a tool." +
        (meant.length ? " Did you mean " + meant.slice(0, 3).map(name => "tools." + name).join(" or ") + "?" : "") +
        ' tools.search("what it does") finds tools; tools.describe(name) shows one\\'s arguments.'
      );
    };
    const frozen = Object.freeze(tools);
    const guarded = new Proxy(frozen, {
      get: (target, key) => {
        if (typeof key !== "string" || key in target || LOOKUPS.includes(key)) return target[key];
        throw notATool(key);
      },
    });
    Object.defineProperty(globalThis, "tools", { value: guarded });
  };

  const formatError = error => {
    try { return slice(StringCtor(error && error.message || error), 0, 2048); }
    catch { return "Sandbox execution failed"; }
  };

  const finish = promise => promise.then(value => {
    if (value === undefined) return;
    const json = typeof value === "string" ? undefined : stringify(value);
    emitSend(json ?? StringCtor(value), json === undefined ? 2 : 6);
  });

  return [deliver, install, formatError, finish, lockdown, quoteTextChunk, parse, joinTextChunks];
})`;

interface OutboxEntry {
  id: number;
  name: string;
  args: unknown;
}

interface InboxEntry {
  id: number;
  ok: boolean;
  text: string;
}

type StopReason = null | "cpu" | "memory" | "timeout" | "aborted";

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(val)));
}

function isOomText(text: string): boolean {
  return /out of memory/i.test(text);
}

function safeDispose(handle: QuickJSHandle | null | undefined): void {
  if (handle && handle.alive) {
    try {
      handle.dispose();
    } catch {
      // ignore during cleanup
    }
  }
}

type Base64Alphabet = "base64" | "base64url";
type Base64Options = { alphabet: Base64Alphabet; omitPadding?: boolean };

function encodeBase64(bytes: Uint8Array, urlSafe: boolean, omitPadding: boolean): string {
  const native = bytes as Uint8Array & { toBase64?(options: Base64Options): string };
  if (typeof native.toBase64 === "function") {
    return native.toBase64({ alphabet: urlSafe ? "base64url" : "base64", omitPadding });
  }
  // Full chunks end on a Base64 quantum and fit in a single fromCharCode call.
  const chunkSize = 3 * 4096;
  let encoded = "";
  for (let at = 0; at < bytes.length; at += chunkSize) {
    encoded += btoa(String.fromCharCode(...bytes.subarray(at, at + chunkSize)));
  }
  if (urlSafe) encoded = encoded.replace(/\+/g, "-").replace(/\//g, "_");
  return omitPadding ? encoded.replace(/=+$/, "") : encoded;
}

function cleanBase64(str: string, urlSafe: boolean): { clean: string; byteLength: number } {
  const clean = /[\t\n\f\r ]/.test(str) ? str.replace(/[\t\n\f\r ]+/g, "") : str;
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const bodyLength = clean.length - pad;
  if (bodyLength % 4 === 1 || (pad > 0 && clean.length % 4 !== 0)) {
    throw new SyntaxError("Invalid base64 string length");
  }
  const valid = urlSafe ? /^[A-Za-z0-9_-]*={0,2}$/ : /^[A-Za-z0-9+/]*={0,2}$/;
  if (!valid.test(clean)) throw new SyntaxError("Invalid base64 character");
  return { clean, byteLength: Math.floor(bodyLength * 3 / 4) };
}

function decodeBase64(clean: string, urlSafe: boolean): Uint8Array {
  const native = Uint8Array as typeof Uint8Array & { fromBase64?(s: string, options: Base64Options): Uint8Array };
  if (typeof native.fromBase64 === "function") {
    return native.fromBase64(clean, { alphabet: urlSafe ? "base64url" : "base64" });
  }
  const binary = atob(urlSafe ? clean.replace(/-/g, "+").replace(/_/g, "/") : clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function makeJsError(
  vm: QuickJSContext,
  message: string,
  useConstructor: boolean,
  errorCtor?: QuickJSHandle,
): QuickJSHandle {
  if (useConstructor && errorCtor?.alive) {
    let msgH: QuickJSHandle | undefined;
    try {
      msgH = vm.newString(message);
      const res = vm.callFunction(errorCtor, vm.undefined, msgH);
      if (!res.error) return res.value;
      safeDispose(res.error);
    } catch {
      // fall through to vm.newError
    } finally {
      safeDispose(msgH);
    }
  }
  return vm.newError(message);
}

function parseDumpMemoryUsedBytes(dump: string): number {
  const match = dump.match(/^memory used\s+\d+\s+(\d+)/m);
  return match ? Number(match[1]) : Number.NaN;
}

/**
 * Execute one `codemode` script in a fresh, isolated, hardened QuickJS-NG WASM runtime.
 * 100% compatible with `v8-exec` (`sandbox/v8-exec/src/main.rs`) wire & execution semantics.
 */
export async function executeInQuickJS(options: RunOptions): Promise<ExecuteResult> {
  const { params, dispatchTool, onOutputEvent, signal } = options;
  const code = typeof params.code === "string" ? params.code : "";
  const toolNames = Array.isArray(params.tools)
    ? params.tools.filter((t): t is string => typeof t === "string")
    : [];
  const maxOutputCharacters = clampInt(
    params.maxOutputCharacters,
    SANDBOX_LIMITS.DEFAULT_OUTPUT_CHARS,
    1,
    SANDBOX_LIMITS.MAX_OUTPUT_CHARS,
  );
  const cpuMs = clampInt(params.cpuMs, SANDBOX_LIMITS.DEFAULT_CPU_MS, 1, SANDBOX_LIMITS.MAX_CPU_MS);
  const timeoutMs = clampInt(
    params.timeoutMs,
    SANDBOX_LIMITS.DEFAULT_TIMEOUT_MS,
    1,
    120_000,
  );
  const memoryLimitBytes = clampInt(
    params.memoryLimitBytes,
    SANDBOX_LIMITS.DEFAULT_MEMORY_BYTES,
    1024 * 1024,
    SANDBOX_LIMITS.MAX_MEMORY_BYTES,
  );

  if (signal?.aborted) {
    throw new Error("Codemode aborted");
  }

  const mod = await getQuickJSModule();

  // Execution state
  let remaining = maxOutputCharacters;
  let events = 0;
  const output: string[] = [];
  let truncated = false;
  let returned: ReturnedMeta | undefined;
  let totalCalls = 0;
  const inflight = new Set<number>();
  const outbox: OutboxEntry[] = [];
  const inbox: InboxEntry[] = [];

  // Frozen clock & deterministic CPU / wall-time budgets
  let frozenNowMs = Date.now();
  const wallDeadlineMs = frozenNowMs + timeoutMs;
  const maxTicks = Math.max(MIN_INTERRUPT_TICKS, Math.ceil(cpuMs * TICKS_PER_CPU_MS));
  let ticks = 0;
  let hostBytesAcc = 0;
  let cpuElapsedMs = 0;
  let turnStartMs = Date.now();
  let stopReason: StopReason = null;

  const execController = new AbortController();
  // Wake mechanism for async tool responses & timeout/abort
  let waiter: (() => void) | null = null;
  const wake = () => {
    if (waiter) {
      const fn = waiter;
      waiter = null;
      fn();
    }
  };
  const onOuterAbort = () => {
    stopReason = "aborted";
    execController.abort(new Error("Codemode aborted"));
    wake();
  };

  const cpuExceededMsg = () =>
    `Codemode CPU limit exceeded: the execution kept its thread busy for over ${cpuMs} ms`;

  const chargeHostBytes = (byteCount: number): boolean => {
    hostBytesAcc += byteCount;
    ticks += Math.floor(hostBytesAcc / HOST_BYTES_PER_TICK);
    hostBytesAcc %= HOST_BYTES_PER_TICK;
    if (ticks > maxTicks) {
      stopReason = "cpu";
      return true;
    }
    return false;
  };

  const limitMessage = (): string => {
    if (stopReason === "memory") return "Codemode memory limit exceeded";
    if (stopReason === "timeout") return `Codemode timed out after ${timeoutMs}ms`;
    if (stopReason === "aborted") return "Codemode aborted";
    return cpuExceededMsg();
  };

  // Helper handles to dispose in finally
  const handlesToDispose: QuickJSHandle[] = [];
  const track = <T extends QuickJSHandle>(h: T): T => {
    handlesToDispose.push(h);
    return h;
  };

  let runtime: QuickJSRuntime | undefined;
  let context: QuickJSContext | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let abortListenerAttached = false;
  let compileDepth = 0;

  try {
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    abortListenerAttached = Boolean(signal);
    if (signal?.aborted) {
      stopReason = "aborted";
      throw new Error("Codemode aborted");
    }

    // Wall-clock deadline timer for deadlocked promises or slow tool calls
    timeoutTimer = setTimeout(() => {
      if (stopReason === null) {
        stopReason = "timeout";
        execController.abort(new Error(`Codemode timed out after ${timeoutMs}ms`));
        wake();
      }
    }, timeoutMs);

    const rt: QuickJSRuntime = (runtime = mod.newRuntime());
    rt.setMemoryLimit(memoryLimitBytes);
    rt.setMaxStackSize(SANDBOX_LIMITS.MAX_STACK_BYTES);
    rt.setModuleLoader(() => ({ error: new Error("Module imports are disabled in codemode") }));

    const vm: QuickJSContext = (context = rt.newContext());

    // Capture guest error constructors before user code can replace them.
    const typeErrorCtor = track(vm.getProp(vm.global, "TypeError"));
    const syntaxErrorCtor = track(vm.getProp(vm.global, "SyntaxError"));

    // Interrupt handler runs periodically inside QuickJS bytecode loop.
    // Note: @jitl/quickjs-ng-wasmfile-release-sync@0.32.0 does not reject allocations on
    // js_def_malloc_usable_size == 0 even when rt.setMemoryLimit() is set, while
    // dumpMemoryUsage() reads QuickJS's C JSMemoryUsage struct directly without creating a
    // second QuickJSContext or allocating JS/GC objects inside the bytecode interrupt hook.
    let checkingMemory = false;
    const checkMemoryExceeded = (extraBytes = 0): boolean => {
      if (checkingMemory) return false;
      checkingMemory = true;
      try {
        const usedBytes = parseDumpMemoryUsedBytes(rt.dumpMemoryUsage());
        if (Number.isFinite(usedBytes) && usedBytes + extraBytes > memoryLimitBytes) {
          stopReason = "memory";
          return true;
        }
        return false;
      } catch {
        stopReason = "memory";
        return true;
      } finally {
        checkingMemory = false;
      }
    };

    rt.setInterruptHandler(() => {
      if (checkingMemory) return false;
      if (stopReason !== null) return true;
      if (signal?.aborted || execController.signal.aborted) {
        if (stopReason === null) stopReason = "aborted";
        return true;
      }
      ticks++;
      if (ticks > maxTicks) {
        stopReason = "cpu";
        return true;
      }
      if (checkMemoryExceeded(0)) {
        return true;
      }
      const now = Date.now();
      if (now > wallDeadlineMs) {
        stopReason = "timeout";
        return true;
      }
      if (cpuElapsedMs + Math.max(0, now - turnStartMs) > cpuMs) {
        stopReason = "cpu";
        return true;
      }
      return false;
    });
    // 1. Build native host callbacks (passed as arguments to __setup__, NEVER placed on globalThis!)
    const sendFn = track(
      vm.newFunction("send", (idH, nameH, jsonH) => {
        const id = Math.trunc(vm.getNumber(idH));
        if (vm.typeof(nameH) !== "string" || vm.typeof(jsonH) !== "string") {
          return { error: makeJsError(vm, "Sandbox bridge expects a string", true, typeErrorCtor) };
        }
        const name = vm.getString(nameH);
        const json = vm.getString(jsonH);
        if (name.length > 80) {
          return { error: makeJsError(vm, "Sandbox bridge string exceeds size limit", false, typeErrorCtor) };
        }
        const limit = name === "fs.writeFile" ? SANDBOX_LIMITS.RESULT_BYTES : SANDBOX_LIMITS.ARGUMENT_BYTES;
        if (json.length > limit) {
          return { error: makeJsError(vm, "Sandbox bridge string exceeds size limit", false, typeErrorCtor) };
        }
        totalCalls++;
        if (totalCalls > SANDBOX_LIMITS.TOOL_CALLS) {
          return { error: makeJsError(vm, "Codemode tool call limit exceeded", false, typeErrorCtor) };
        }
        if (inflight.size >= SANDBOX_LIMITS.CONCURRENT_TOOLS) {
          return { error: makeJsError(vm, "Too many concurrent tool calls", false, typeErrorCtor) };
        }
        let parsedArgs: unknown;
        try {
          parsedArgs = JSON.parse(json);
        } catch {
          return { error: makeJsError(vm, "Sandbox bridge expects valid JSON", true, typeErrorCtor) };
        }
        inflight.add(id);
        outbox.push({ id, name, args: parsedArgs });
        return vm.undefined;
      }),
    );

    const emitFn = track(
      vm.newFunction("emit", (textH, flagsH) => {
        if (vm.typeof(textH) !== "string") {
          return { error: makeJsError(vm, "Sandbox bridge expects a string", true, typeErrorCtor) };
        }
        const rawText = vm.getString(textH);
        if (rawText.length > SANDBOX_LIMITS.EMIT_CHARS) {
          return { error: makeJsError(vm, "Sandbox bridge string exceeds size limit", false, typeErrorCtor) };
        }
        const flags = Math.trunc(vm.getNumber(flagsH) || 0);
        const take =
          events < SANDBOX_LIMITS.OUTPUT_EVENTS ? Math.min(remaining, rawText.length) : 0;
        const part = take > 0 ? rawText.slice(0, take) : "";
        const cut = rawText.length > take || (flags & 1) === 1;
        truncated = truncated || cut;
        if ((flags & 2) !== 0) {
          const meta: ReturnedMeta = { json: (flags & 4) === 4, truncated: cut };
          if (take > 0) meta.index = output.length;
          returned = meta;
        }
        if (take > 0) {
          events++;
          remaining -= take;
          output.push(part);
          onOutputEvent?.(part);
        }
        return vm.undefined;
      }),
    );

    const nowFn = track(vm.newFunction("hostNow", () => vm.newNumber(frozenNowMs)));

    // The WASM allocator's memory report omits live string and ArrayBuffer payloads.
    // Include the codec input while reserving space for its result.
    const guardCodecMemory = (expectedBytes: number): void => {
      if (expectedBytes > memoryLimitBytes || checkMemoryExceeded(expectedBytes)) {
        stopReason = "memory";
        throw new Error("Codemode memory limit exceeded");
      }
    };

    const runCodec = (inputBytes: number, convert: () => QuickJSHandle) => {
      if (stopReason !== null) return { error: makeJsError(vm, limitMessage(), false) };
      if (!Number.isSafeInteger(inputBytes) || inputBytes < 0) {
        return { error: makeJsError(vm, "Invalid codec input length", true, typeErrorCtor) };
      }
      if (chargeHostBytes(inputBytes)) return { error: makeJsError(vm, cpuExceededMsg(), false) };
      try {
        return convert();
      } catch (err) {
        const ctor = err instanceof SyntaxError ? syntaxErrorCtor : err instanceof TypeError ? typeErrorCtor : undefined;
        return { error: makeJsError(vm, err instanceof Error ? err.message : String(err), !!ctor, ctor) };
      }
    };

    const stringLength = (strH: QuickJSHandle) => Scope.withScope(scope =>
      vm.getNumber(scope.manage(vm.getProp(strH, "length"))));
    const textChunkSize = 16 * 1024;
    const readCodecText = (strH: QuickJSHandle, length: number): string => {
      // The FFI can truncate at NUL, drop a leading BOM or replace unpaired surrogates.
      if (length <= textChunkSize) {
        const direct = vm.getString(strH);
        if (direct.length === length && !direct.includes("\ufffd")) return direct;
      }

      let text = "";
      for (let at = 0; at < length; at += textChunkSize) {
        text += Scope.withScope(scope => {
          const start = scope.manage(vm.newNumber(at));
          const end = scope.manage(vm.newNumber(at + textChunkSize));
          const result = vm.callFunction(quoteTextChunkFn, vm.undefined, strH, start, end);
          const quoted = scope.manage(vm.unwrapResult(result));
          return JSON.parse(vm.getString(quoted)) as string;
        });
      }
      return text;
    };
    const codecText = (str: string, baseBytes = 0): QuickJSHandle => {
      const bytesPerChar = /[^\x00-\xff]/.test(str) ? 2 : 1;
      const expectedBytes = str.length * bytesPerChar;
      guardCodecMemory(baseBytes + expectedBytes);
      if (!str.includes("\0")) return vm.newString(str);

      // Parse each quoted chunk immediately so escape sequences don't accumulate
      // on the guest heap. A null prototype keeps indexed writes free of guest setters.
      return Scope.withScope(scope => {
        const parts = scope.manage(vm.newObject(vm.null));
        for (let at = 0; at < str.length; at += textChunkSize) {
          const part = str.slice(at, at + textChunkSize);
          const quoted = JSON.stringify(part);
          guardCodecMemory(baseBytes + (quoted.length + part.length) * bytesPerChar);
          Scope.withScope(chunkScope => {
            const json = chunkScope.manage(vm.newString(quoted));
            const value = chunkScope.manage(vm.unwrapResult(vm.callFunction(parseTextFn, vm.undefined, json)));
            vm.setProp(parts, at / textChunkSize, value);
          });
        }
        const count = scope.manage(vm.newNumber(Math.ceil(str.length / textChunkSize)));
        vm.setProp(parts, "length", count);
        guardCodecMemory(baseBytes + expectedBytes);
        return vm.unwrapResult(vm.callFunction(joinTextChunksFn, vm.undefined, parts));
      });
    };
    const newExactBuffer = (bytes: Uint8Array) => {
      const exact = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer : bytes.slice().buffer;
      return vm.newArrayBuffer(exact);
    };
    // No VM calls while using the borrowed WASM heap view: growing WASM memory
    // invalidates it. Release the scratch copy before allocating the guest result.
    const readView = (abH: QuickJSHandle, offset: number, len: number, convert: (bytes: Uint8Array) => string) => {
      const abLife = vm.getArrayBuffer(abH);
      try {
        const bytes = abLife.value;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(len) || len < 0 ||
            offset > bytes.length - len) throw new TypeError("Invalid ArrayBuffer view");
        return convert(bytes.subarray(offset, offset + len));
      } finally {
        abLife.dispose();
      }
    };

    const hostBase64Encode = track(vm.newFunction("hostBase64Encode", (abH, offsetH, lenH, urlSafeH, omitPadH) => {
      const len = vm.getNumber(lenH);
      return runCodec(len, () => {
        const offset = vm.getNumber(offsetH);
        const urlSafe = !!vm.getNumber(urlSafeH);
        const omitPad = !!vm.getNumber(omitPadH);
        guardCodecMemory(len + (omitPad ? Math.ceil(len * 4 / 3) : 4 * Math.ceil(len / 3)));
        const encoded = readView(abH, offset, len, bytes => encodeBase64(bytes, urlSafe, omitPad));
        return vm.newString(encoded);
      });
    }));
    const readBase64 = (strH: QuickJSHandle, length: number, urlSafe: boolean) => {
      guardCodecMemory(length);
      const str = vm.getString(strH);
      // The C-string bridge may truncate at NUL or strip a leading BOM. Both are invalid.
      if (str.length !== length) throw new SyntaxError("Invalid base64 character");
      const { clean, byteLength } = cleanBase64(str, urlSafe);
      guardCodecMemory(length + byteLength);
      return clean;
    };
    const hostBase64Decode = track(vm.newFunction("hostBase64Decode", (strH, urlSafeH) => {
      const length = stringLength(strH);
      // Charge the binary size before scanning, including any whitespace or invalid input.
      return runCodec(Math.ceil(length * 3 / 4), () => {
        const urlSafe = !!vm.getNumber(urlSafeH);
        const clean = readBase64(strH, length, urlSafe);
        return newExactBuffer(decodeBase64(clean, urlSafe));
      });
    }));
    const hostBtoa = track(vm.newFunction("hostBtoa", strH => {
      const length = stringLength(strH);
      return runCodec(length, () => {
        guardCodecMemory(length + 4 * Math.ceil(length / 3));
        const str = readCodecText(strH, length);
        if (/[^\x00-\xff]/.test(str)) throw new Error("InvalidCharacterError: string contains characters outside Latin1");
        return vm.newString(btoa(str));
      });
    }));
    const hostAtob = track(vm.newFunction("hostAtob", strH => {
      const length = stringLength(strH);
      return runCodec(Math.ceil(length * 3 / 4), () => {
        const decoded = atob(readBase64(strH, length, false));
        return codecText(decoded, length);
      });
    }));
    const encoder = new TextEncoder();
    const hostUtf8Encode = track(vm.newFunction("hostUtf8Encode", strH => {
      const length = stringLength(strH);
      return runCodec(length * 2, () => {
        guardCodecMemory(length);
        const bytes = encoder.encode(readCodecText(strH, length));
        guardCodecMemory(length + bytes.byteLength);
        return newExactBuffer(bytes);
      });
    }));
    const hostUtf8Decode = track(vm.newFunction("hostUtf8Decode", (abH, offsetH, lenH, fatalH, ignoreBomH) => {
      const len = vm.getNumber(lenH);
      return runCodec(len, () => {
        guardCodecMemory(len);
        const decoder = new TextDecoder("utf-8", {
          fatal: !!vm.getNumber(fatalH), ignoreBOM: !!vm.getNumber(ignoreBomH),
        });
        const decoded = readView(abH, vm.getNumber(offsetH), len, bytes => {
          try {
            return decoder.decode(bytes);
          } catch (err) {
            if (decoder.fatal) throw new TypeError("Invalid UTF-8 byte sequence");
            throw err;
          }
        });
        return codecText(decoded, len);
      });
    }));

    const makeDateFmt = (locJson: string, optJson: string) => {
      const locales = JSON.parse(locJson) as string | string[];
      const opts = JSON.parse(optJson) as Intl.DateTimeFormatOptions;
      const effectiveOpts: Intl.DateTimeFormatOptions =
        opts && opts.timeZone !== undefined ? opts : { ...opts, timeZone: "UTC" };
      return new Intl.DateTimeFormat(locales, effectiveOpts);
    };

    const intlDateFn = track(
      vm.newFunction("hostIntlDate", (locH, optH, msH) => {
        try {
          const fmt = makeDateFmt(vm.getString(locH), vm.getString(optH));
          return vm.newString(fmt.format(new Date(vm.getNumber(msH))));
        } catch (err) {
          return { error: makeJsError(vm, err instanceof Error ? err.message : String(err), false) };
        }
      }),
    );

    const intlDatePartsFn = track(
      vm.newFunction("hostIntlDateParts", (locH, optH, msH) => {
        try {
          const fmt = makeDateFmt(vm.getString(locH), vm.getString(optH));
          return vm.newString(JSON.stringify(fmt.formatToParts(new Date(vm.getNumber(msH)))));
        } catch (err) {
          return { error: makeJsError(vm, err instanceof Error ? err.message : String(err), false) };
        }
      }),
    );

    const intlDateResolvedFn = track(
      vm.newFunction("hostIntlDateResolved", (locH, optH) => {
        try {
          const fmt = makeDateFmt(vm.getString(locH), vm.getString(optH));
          return vm.newString(JSON.stringify(fmt.resolvedOptions()));
        } catch (err) {
          return { error: makeJsError(vm, err instanceof Error ? err.message : String(err), false) };
        }
      }),
    );

    const intlNumFn = track(
      vm.newFunction("hostIntlNum", (locH, optH, numH) => {
        try {
          const locales = JSON.parse(vm.getString(locH)) as string | string[];
          const opts = JSON.parse(vm.getString(optH)) as Intl.NumberFormatOptions;
          const val = vm.typeof(numH) === "string" ? BigInt(vm.getString(numH)) : vm.getNumber(numH);
          return vm.newString(new Intl.NumberFormat(locales, opts).format(val));
        } catch (err) {
          return { error: makeJsError(vm, err instanceof Error ? err.message : String(err), false) };
        }
      }),
    );

    const intlSupportedValuesFn = track(
      vm.newFunction("hostIntlSupportedValues", (keyH) => {
        try {
          const key = vm.getString(keyH);
          const supported = (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf(key);
          return vm.newString(JSON.stringify(supported));
        } catch (err) {
          return { error: makeJsError(vm, err instanceof Error ? err.message : String(err), false) };
        }
      }),
    );

    const HOST_RGI_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");
    const rgiEmojiTestFn = track(
      vm.newFunction("hostRgiEmojiTest", (strH) => {
        return vm.newNumber(HOST_RGI_EMOJI.test(vm.getString(strH)) ? 1 : 0);
      }),
    );

    const intlNumPartsFn = track(
      vm.newFunction("hostIntlNumParts", (locH, optH, numH) => {
        try {
          const locales = JSON.parse(vm.getString(locH)) as string | string[];
          const opts = JSON.parse(vm.getString(optH)) as Intl.NumberFormatOptions;
          return vm.newString(
            JSON.stringify(new Intl.NumberFormat(locales, opts).formatToParts(vm.getNumber(numH))),
          );
        } catch (err) {
          return { error: makeJsError(vm, err instanceof Error ? err.message : String(err), false) };
        }
      }),
    );

    const intlNumResolvedFn = track(
      vm.newFunction("hostIntlNumResolved", (locH, optH) => {
        try {
          const locales = JSON.parse(vm.getString(locH)) as string | string[];
          const opts = JSON.parse(vm.getString(optH)) as Intl.NumberFormatOptions;
          return vm.newString(JSON.stringify(new Intl.NumberFormat(locales, opts).resolvedOptions()));
        } catch (err) {
          return { error: makeJsError(vm, err instanceof Error ? err.message : String(err), false) };
        }
      }),
    );

    const randomBytesFn = track(
      vm.newFunction("hostRandomBytes", (lenH) => {
        const len = Math.trunc(vm.getNumber(lenH));
        if (!Number.isInteger(len) || len < 0 || len > 65536) {
          return { error: makeJsError(vm, "Invalid random byte length", false) };
        }
        const bytes = new Uint8Array(len);
        crypto.getRandomValues(bytes);
        return vm.newArrayBuffer(bytes.buffer);
      }),
    );

    const randomUuidFn = track(
      vm.newFunction("hostRandomUuid", () => vm.newString(crypto.randomUUID())),
    );

    const urlParseFn = track(
      vm.newFunction("hostUrlParse", (inputH, baseH) => {
        try {
          const input = vm.getString(inputH);
          const base = vm.getString(baseH);
          const u = base ? new URL(input, base) : new URL(input);
          return vm.newString(
            JSON.stringify({
              protocol: u.protocol,
              username: u.username,
              password: u.password,
              hostname: u.hostname,
              port: u.port,
              pathname: u.pathname,
              search: u.search,
              hash: u.hash,
              origin: u.origin,
            }),
          );
        } catch (err) {
          return {
            error: makeJsError(vm, err instanceof Error ? err.message : "Invalid URL", true, typeErrorCtor),
          };
        }
      }),
    );

    // Compiles `new Function(params, body)` with explicit filename so QuickJS emits `(bot.js:LINE:COL)`
    // matching V8's SCRIPT_FIRST_LINE = 3 (`function anonymous(console\n) {\n...`).
    const compileFn = track(
      vm.newFunction("hostCompileFn", (paramsH, bodyH, sourceUrlH) => {
        if (compileDepth >= 32) {
          return { error: makeJsError(vm, "Maximum call stack size exceeded", false, typeErrorCtor) };
        }
        compileDepth++;
        try {
          const paramsStr = vm.getString(paramsH);
          const bodyStr = vm.getString(bodyH);
          const sourceUrl = vm.getString(sourceUrlH);
          const fnSrc = `(function anonymous(${paramsStr}\n) {\n${bodyStr}\n})`;
          const evalRes = vm.evalCode(fnSrc, sourceUrl, { type: "global" });
          if (evalRes.error) {
            return { error: evalRes.error };
          }
          return evalRes.value;
        } finally {
          compileDepth--;
        }
      }),
    );

    const checkMemFn = track(
      vm.newFunction("hostCheckMem", (bytesH) => {
        const extra = Math.max(0, Math.trunc(vm.getNumber(bytesH)));
        if (extra > memoryLimitBytes || checkMemoryExceeded(extra)) {
          stopReason = "memory";
          return { error: makeJsError(vm, "Codemode memory limit exceeded", false, typeErrorCtor) };
        }
        return vm.undefined;
      }),
    );

    // 2. Evaluate the trusted setup closure and retain its private helpers.
    const safeDumpErrorHandle = (errHandle: QuickJSHandle): string => {
      if (!errHandle.alive) return "";
      const promiseState = vm.getPromiseState(errHandle);
      if (promiseState.type === "pending") {
        return "[Promise pending]";
      }
      if (promiseState.type === "fulfilled" && !promiseState.notAPromise) {
        try {
          const inner = safeDumpErrorHandle(promiseState.value);
          return inner ? `Promise fulfilled: ${inner}` : "[Promise fulfilled]";
        } finally {
          safeDispose(promiseState.value);
        }
      }
      if (promiseState.type === "rejected") {
        try {
          const inner = safeDumpErrorHandle(promiseState.error);
          return inner ? `Promise rejected: ${inner}` : "[Promise rejected]";
        } finally {
          safeDispose(promiseState.error);
        }
      }
      let dumpDup: QuickJSHandle | undefined;
      try {
        dumpDup = errHandle.dup();
        const dumped = vm.dump(dumpDup) as { name?: string; message?: string } | string;
        if (typeof dumped === "string") return dumped;
        if (dumped && typeof dumped === "object") {
          return dumped.message ? String(dumped.message) : JSON.stringify(dumped);
        }
        return dumped === undefined ? "" : String(dumped);
      } catch {
        return "";
      } finally {
        safeDispose(dumpDup);
      }
    };

    const setupEval = vm.evalCode(GUEST_SETUP_JS, "sandbox-bootstrap.js", { type: "global" });
    if (setupEval.error) {
      let dumped = "";
      try {
        if (stopReason !== null) throw new Error(limitMessage());
        dumped = safeDumpErrorHandle(setupEval.error);
      } finally {
        safeDispose(setupEval.error);
      }
      if (stopReason !== null) throw new Error(limitMessage());
      throw new Error(`Sandbox bootstrap failed: ${dumped || "unknown error"}`);
    }
    const setupFn = track(setupEval.value);
    const helpersRes = vm.callFunction(
      setupFn,
      vm.undefined,
      sendFn,
      emitFn,
      nowFn,
      intlDateFn,
      intlDatePartsFn,
      intlDateResolvedFn,
      intlNumFn,
      intlNumPartsFn,
      intlNumResolvedFn,
      randomBytesFn,
      randomUuidFn,
      urlParseFn,
      compileFn,
      checkMemFn,
      intlSupportedValuesFn,
      rgiEmojiTestFn,
      hostBase64Encode,
      hostBase64Decode,
      hostBtoa,
      hostAtob,
      hostUtf8Encode,
      hostUtf8Decode,
    );
    if (helpersRes.error) {
      let dumped = "";
      try {
        if (stopReason !== null) throw new Error(limitMessage());
        dumped = safeDumpErrorHandle(helpersRes.error);
      } finally {
        safeDispose(helpersRes.error);
      }
      if (stopReason !== null) throw new Error(limitMessage());
      throw new Error(`Sandbox glue init failed: ${dumped || "unknown error"}`);
    }
    const helpersArr = track(helpersRes.value);
    const deliverFn = track(vm.getProp(helpersArr, 0));
    const installFn = track(vm.getProp(helpersArr, 1));
    const formatErrorFn = track(vm.getProp(helpersArr, 2));
    const finishFn = track(vm.getProp(helpersArr, 3));
    const lockdownFn = track(vm.getProp(helpersArr, 4));
    const quoteTextChunkFn = track(vm.getProp(helpersArr, 5));
    const parseTextFn = track(vm.getProp(helpersArr, 6));
    const joinTextChunksFn = track(vm.getProp(helpersArr, 7));

    const formatGuestError = (errHandle: QuickJSHandle | null): string => {
      if (stopReason !== null) return limitMessage();
      if (!errHandle || !errHandle.alive) return "Sandbox execution failed (memory or execution limit)";
      // Inspect raw dump first to reliably detect QuickJS OOM even when heap is exhausted.
      const rawText = safeDumpErrorHandle(errHandle);
      if (isOomText(rawText)) {
        stopReason = "memory";
        return "Codemode memory limit exceeded";
      }
      try {
        const fmtRes = vm.callFunction(formatErrorFn, vm.undefined, errHandle);
        if (fmtRes.error) {
          let fmtErrStr = "";
          try {
            fmtErrStr = safeDumpErrorHandle(fmtRes.error);
          } finally {
            safeDispose(fmtRes.error);
          }
          if (stopReason !== null) return limitMessage();
          if (isOomText(fmtErrStr)) {
            stopReason = "memory";
            return "Codemode memory limit exceeded";
          }
          return rawText ? rawText.slice(0, 2048) : "Sandbox execution failed (memory or execution limit)";
        }
        try {
          const formatted = vm.typeof(fmtRes.value) === "string" ? vm.getString(fmtRes.value) : rawText;
          if (isOomText(formatted)) {
            stopReason = "memory";
            return "Codemode memory limit exceeded";
          }
          return formatted.slice(0, 2048);
        } finally {
          safeDispose(fmtRes.value);
        }
      } catch {
        if (stopReason !== null) return limitMessage();
        return rawText ? rawText.slice(0, 2048) : "Sandbox execution failed (memory or execution limit)";
      }
    };

    // 3. Install tools proxy for this execution
    let toolsJsonH: QuickJSHandle | undefined;
    let installRes: ReturnType<typeof vm.callFunction>;
    try {
      toolsJsonH = vm.newString(JSON.stringify(toolNames));
      installRes = vm.callFunction(installFn, vm.undefined, toolsJsonH);
    } finally {
      safeDispose(toolsJsonH);
    }
    if (installRes.error) {
      let msg: string;
      try {
        msg = formatGuestError(installRes.error);
      } finally {
        safeDispose(installRes.error);
      }
      throw new Error(msg);
    }
    safeDispose(installRes.value);

    // 4. Final lockdown right before guest code runs
    const lockRes = vm.callFunction(lockdownFn, vm.undefined);
    if (lockRes.error) {
      safeDispose(lockRes.error);
    } else {
      safeDispose(lockRes.value);
    }

    // 5. Compile and start guest script wrapped in async IIFE (matching v8-exec main.rs:539)
    const wrapped = `(async function() { "use strict";\n${prepareCode(code)}\n})()`;
    turnStartMs = Date.now();
    const evalRes = vm.evalCode(wrapped, "codemode.js", { type: "global" });
    cpuElapsedMs += Math.max(0, Date.now() - turnStartMs);
    if (evalRes.error) {
      let msg: string;
      try {
        msg = formatGuestError(evalRes.error);
      } finally {
        safeDispose(evalRes.error);
      }
      throw new Error(msg);
    }
    const guestPromise = track(evalRes.value);

    const finishRes = vm.callFunction(finishFn, vm.undefined, guestPromise);
    if (finishRes.error) {
      let msg: string;
      try {
        msg = formatGuestError(finishRes.error);
      } finally {
        safeDispose(finishRes.error);
      }
      throw new Error(msg);
    }
    const resultPromise = track(finishRes.value);

    const drainMicrotasks = () => {
      turnStartMs = Date.now();
      try {
        while (rt.hasPendingJob()) {
          const jobRes = rt.executePendingJobs(64);
          if (jobRes.error) {
            let msg: string;
            try {
              msg = formatGuestError(jobRes.error);
            } finally {
              safeDispose(jobRes.error);
            }
            throw new Error(msg);
          }
          if (stopReason !== null) {
            throw new Error(limitMessage());
          }
        }
      } finally {
        cpuElapsedMs += Math.max(0, Date.now() - turnStartMs);
      }
    };

    drainMicrotasks();

    // 6. Main event pump: mirrors sandbox/v8-exec/src/main.rs:464-498
    while (true) {
      if (stopReason !== null) {
        throw new Error(limitMessage());
      }

      const state = vm.getPromiseState(resultPromise);
      if (state.type === "fulfilled") {
        if (!state.notAPromise) {
          safeDispose(state.value);
        }
        if (inflight.size > 0) {
          throw new Error("Unawaited tool calls: await all tool promises before returning");
        }
        break;
      }
      if (state.type === "rejected") {
        let msg: string;
        try {
          msg = formatGuestError(state.error);
        } finally {
          safeDispose(state.error);
        }
        throw new Error(msg);
      }

      // Flush outbox AFTER microtasks drained and we confirmed the script is still pending.
      if (outbox.length > 0) {
        const batch = outbox.splice(0, outbox.length);
        for (const entry of batch) {
          dispatchTool(String(entry.id), entry.name, entry.args, execController.signal).then(
            (jsonResult) => {
              inbox.push({ id: entry.id, ok: true, text: jsonResult });
              wake();
            },
            (err) => {
              const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 2048);
              inbox.push({ id: entry.id, ok: false, text: errMsg });
              wake();
            },
          );
        }
      }

      if (stopReason !== null) {
        throw new Error(limitMessage());
      }

      // Wait for at least one tool response, timeout, or external abort.
      if (inbox.length === 0) {
        await new Promise<void>((resolve) => {
          waiter = resolve;
        });
      }

      if (stopReason !== null) {
        throw new Error(limitMessage());
      }

      // Deliver all ready responses, refreshing the frozen clock at this async boundary.
      if (inbox.length > 0) {
        frozenNowMs = Date.now();
        const ready = inbox.splice(0, inbox.length);
        for (const item of ready) {
          if (!inflight.delete(item.id)) continue;
          let idH: QuickJSHandle | undefined;
          let textH: QuickJSHandle | undefined;
          let delRes: ReturnType<typeof vm.callFunction>;
          try {
            idH = vm.newNumber(item.id);
            const okH = item.ok ? vm.true : vm.false;
            textH = vm.newString(item.text);
            delRes = vm.callFunction(deliverFn, vm.undefined, idH, okH, textH);
          } finally {
            safeDispose(textH);
            safeDispose(idH);
          }
          if (delRes.error) {
            let msg: string;
            try {
              msg = formatGuestError(delRes.error);
            } finally {
              safeDispose(delRes.error);
            }
            throw new Error(msg);
          }
          safeDispose(delRes.value);
        }
        drainMicrotasks();
      }
    }

    // Approximate CPU ms: combine measured wall CPU and calibrated tick estimate (since workerd freezes Date.now during sync JS).
    const estimatedTickMs = Math.round(ticks / TICKS_PER_CPU_MS);
    const reportedCpuMs = Math.max(0, Math.round(Math.max(cpuElapsedMs, estimatedTickMs)));

    return {
      output,
      truncated,
      ...(returned ? { returned } : {}),
      cpuMs: reportedCpuMs,
    };
  } finally {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
    }
    if (abortListenerAttached) {
      signal?.removeEventListener("abort", onOuterAbort);
    }
    execController.abort(new Error("Codemode completed"));
    if (runtime) {
      try {
        runtime.removeInterruptHandler();
      } catch {
        // ignore during teardown
      }
      try {
        runtime.removeModuleLoader();
      } catch {
        // ignore during teardown
      }
      try {
        runtime.setMemoryLimit(-1);
      } catch {
        // ignore during teardown
      }
    }
    for (let i = handlesToDispose.length - 1; i >= 0; i--) {
      safeDispose(handlesToDispose[i]);
    }
    if (context) {
      try {
        context.dispose();
      } catch {
        // ignore during teardown
      }
    }
    if (runtime) {
      try {
        runtime.dispose();
      } catch (err) {
        // If QuickJS-NG WASM ever aborted during teardown, drop the cached WASM module so the
        // next execution starts cleanly instead of reusing a poisoned Emscripten instance.
        if (err instanceof WebAssembly.RuntimeError || /Aborted\(/i.test(String(err))) {
          sharedWasmModulePromise = null;
        }
      }
    }
  }
}

/**
 * Serves one `v8-exec`-compatible execution over a WebSocket (used in both stateless Worker mode
 * and `BotShardDO` mode, with an optional local tool interceptor for native SQLite / images).
 */
export function attachExecWebSocket(
  ws: WebSocket,
  options: {
    interceptTool?: (
      name: string,
      args: unknown,
      signal: AbortSignal,
    ) => Promise<unknown> | undefined;
    onBeforeExecute?: (
      signal: AbortSignal,
      notifyQueued: () => void,
    ) => Promise<ExecuteResult | void> | ExecuteResult | void;
    onAfterExecute?: (
      outcome: { ok: true; result: ExecuteResult } | { ok: false; error: unknown; extras: CapacityObservations },
    ) => Promise<void> | void;
    onCleanup?: () => Promise<void> | void;
    memoryLimitBytes?: number;
  } = {},
): void {
  ws.accept();

  const controller = new AbortController();
  const pendingHostCalls = new Map<
    string,
    { resolve: (jsonStr: string) => void; reject: (err: Error) => void }
  >();
  let started = false;
  let closed = false;
  let cleanedUp = false;

  const runCleanupOnce = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    await options.onCleanup?.();
  };

  const sendJson = (msg: WireMessage) => {
    if (closed) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // socket already closed
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    controller.abort(new Error("WebSocket closed"));
    for (const entry of pendingHostCalls.values()) {
      entry.reject(new Error("WebSocket closed"));
    }
    pendingHostCalls.clear();
    if (!started) {
      void runCleanupOnce();
    }
  };

  ws.addEventListener("close", cleanup);
  ws.addEventListener("error", cleanup);

  ws.addEventListener("message", (evt) => {
    let msg: WireMessage;
    try {
      msg = JSON.parse(typeof evt.data === "string" ? evt.data : new TextDecoder().decode(evt.data as ArrayBuffer)) as WireMessage;
    } catch {
      return;
    }

    if (msg.type === "response" && typeof msg.id === "string") {
      const entry = pendingHostCalls.get(msg.id);
      if (!entry) return;
      pendingHostCalls.delete(msg.id);
      if (msg.error !== undefined) {
        entry.reject(new Error(typeof msg.error === "string" ? msg.error : "Tool call failed"));
      } else {
        const resultStr =
          typeof msg.result === "string" ? msg.result : JSON.stringify(msg.result ?? null);
        entry.resolve(resultStr);
      }
      return;
    }

    if (msg.type === "request" && msg.method === "execute" && typeof msg.id === "string") {
      if (started) {
        sendJson({ type: "response", id: msg.id, error: "workerd-exec takes one execute request" });
        return;
      }
      started = true;
      const execId = msg.id;
      const reqParams = (msg.params ?? {}) as Partial<ExecuteParams>;

      const dispatchTool: ToolDispatcher = async (id, name, args, sig) => {
        if (options.interceptTool) {
          const localPromise = options.interceptTool(name, args, sig);
          if (localPromise !== undefined) {
            const val = await localPromise;
            const json = JSON.stringify(val ?? null);
            if (json === undefined || json.length > SANDBOX_LIMITS.RESULT_BYTES) {
              throw new Error("Tool result exceeds JSON size limit");
            }
            return json;
          }
        }
        return await new Promise<string>((resolve, reject) => {
          if (closed || sig.aborted) {
            reject(new Error("Execution aborted"));
            return;
          }
          const onAbort = () => {
            pendingHostCalls.delete(id);
            reject(new Error("Execution aborted"));
          };
          sig.addEventListener("abort", onAbort, { once: true });
          pendingHostCalls.set(id, {
            resolve: (val) => {
              sig.removeEventListener("abort", onAbort);
              resolve(val);
            },
            reject: (err) => {
              sig.removeEventListener("abort", onAbort);
              reject(err);
            },
          });
          sendJson({
            type: "request",
            id,
            method: "tool",
            params: { name, args },
          });
        });
      };

      let shortCircuited = false;
      const notifyStarted = reqParams.notifyStarted === true;
      const sendControl = (type: "queued" | "started") => {
        if (notifyStarted) sendJson({ type: "event", event: { type } });
      };
      void (async () => {
        const shortCircuit = await options.onBeforeExecute?.(controller.signal, () => sendControl("queued"));
        if (closed || controller.signal.aborted) {
          throw new Error("WebSocket closed");
        }
        if (shortCircuit) {
          shortCircuited = true;
          return shortCircuit;
        }
        sendControl("started");
        return await executeInQuickJS({
          params: {
            code: String(reqParams.code ?? ""),
            tools: Array.isArray(reqParams.tools) ? reqParams.tools : [],
            maxOutputCharacters: reqParams.maxOutputCharacters,
            timeoutMs: reqParams.timeoutMs,
            cpuMs: reqParams.cpuMs,
            memoryLimitBytes: reqParams.memoryLimitBytes ?? options.memoryLimitBytes,
          },
          dispatchTool,
          onOutputEvent: (text) => {
            sendJson({ type: "event", event: { type: "output", text } });
          },
          signal: controller.signal,
        });
      })()
        .then(
          async (result) => {
            if (closed) {
              if (!shortCircuited) {
                await options.onAfterExecute?.({ ok: false, error: new Error("WebSocket closed"), extras: {} });
              }
              return;
            }
            try {
              if (!shortCircuited) {
                await options.onAfterExecute?.({ ok: true, result });
              }
              sendJson({ type: "response", id: execId, result });
            } catch (postErr) {
              const message = postErr instanceof Error ? postErr.message : String(postErr);
              sendJson({ type: "response", id: execId, error: message.slice(0, 4096), capsObserved: result.capsObserved, warningObserved: result.warningObserved });
            }
          },
          async (error) => {
            const extras: CapacityObservations = {};
            try {
              if (!shortCircuited) {
                await options.onAfterExecute?.({ ok: false, error, extras });
              }
            } catch {
              // ignore cleanup errors on failure path
            }
            const message = error instanceof Error ? error.message : String(error);
            sendJson({ type: "response", id: execId, error: message.slice(0, 4096), ...extras });
          },
        )
        .finally(async () => {
          try {
            await runCleanupOnce();
          } catch {
            // ignore
          }
          if (!closed) {
            closed = true;
            try {
              ws.close(1000, "done");
            } catch {
              // ignore
            }
          }
        });
    }
  });
}
