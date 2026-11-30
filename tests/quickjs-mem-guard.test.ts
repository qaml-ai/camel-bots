import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

function loadGuestSetup(): string {
  const src = readFileSync(new URL("../workerd/src/quickjs-engine.ts", import.meta.url), "utf8");
  const marker = "const GUEST_SETUP_JS = `";
  const start = src.indexOf(marker);
  assert.notEqual(start, -1, "GUEST_SETUP_JS marker not found");
  // Extract the template literal value by parsing the JS string literal safely via vm.runInNewContext
  // scanning to the matching unescaped backtick at end of statement.
  let i = start + marker.length;
  let escaped = false;
  for (; i < src.length; i++) {
    const ch = src[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === "`") break;
  }
  assert.ok(i < src.length, "unterminated GUEST_SETUP_JS template literal");
  const literal = src.slice(start + marker.length - 1, i + 1);
  return vm.runInNewContext(literal) as string;
}

function createGuardedContext(memoryLimitBytes: number) {
  const checks: number[] = [];
  const noop = () => {};
  const hostCheckMem = (bytes: number) => {
    const extra = Math.max(0, Math.trunc(Number(bytes)));
    checks.push(extra);
    if (extra > memoryLimitBytes) {
      throw new TypeError("Codemode memory limit exceeded");
    }
  };
  const ctx = vm.createContext({});
  const setupFn = vm.runInContext(loadGuestSetup(), ctx);
  setupFn(
    noop, // sendNative
    noop, // emitNative
    () => 1_700_000_000_000, // hostNow
    () => "", // hostIntlDate
    () => "[]", // hostIntlDateParts
    () => "{}", // hostIntlDateResolved
    () => "", // hostIntlNum
    () => "[]", // hostIntlNumParts
    () => "{}", // hostIntlNumResolved
    (n: number) => new Array(n).fill(0), // hostRandomBytes
    () => "00000000-0000-4000-8000-000000000000", // hostRandomUuid
    () => "{}", // hostUrlParse
    () => () => {}, // hostCompileFn
    hostCheckMem, // hostCheckMem
    () => "[]", // hostIntlSupportedValues
    () => false, // hostRgiEmojiTest
  );
  return { ctx, checks };
}

test("QuickJS memory guard blocks ArrayBuffer & TypedArray constructor escapes, resize, transfer, slice, and TypedArray.from", () => {
  const { ctx, checks } = createGuardedContext(256 * 1024);

  const expectBlocked = (label: string, code: string) => {
    assert.throws(
      () => vm.runInContext(code, ctx),
      /Codemode memory limit exceeded/,
      `expected memory limit error for: ${label}`,
    );
  };

  // Constructor prototype escape vectors
  expectBlocked("ArrayBuffer.prototype.constructor escape", "new (new ArrayBuffer(1).constructor)(1e9)");
  expectBlocked("Uint8Array.prototype.constructor escape", "new (new Uint8Array(0).constructor)(1e9)");
  expectBlocked("Float64Array.prototype.constructor escape", "new (new Float64Array(0).constructor)(1e8)");
  expectBlocked("DataView buffer.constructor escape", "new (new DataView(new ArrayBuffer(4)).buffer.constructor)(1e9)");

  // Resizable ArrayBuffer options.maxByteLength & .resize()
  expectBlocked("ArrayBuffer maxByteLength option", "new ArrayBuffer(8, { maxByteLength: 1e9 })");
  expectBlocked("ArrayBuffer.prototype.resize", "(() => { const ab = new ArrayBuffer(8, { maxByteLength: 128 * 1024 }); ab.resize(1e9); })()");

  // ArrayBuffer.prototype.transfer / transferToFixedLength
  expectBlocked("ArrayBuffer.prototype.transfer", "new ArrayBuffer(8).transfer(1e9)");
  expectBlocked("ArrayBuffer.prototype.transferToFixedLength", "new ArrayBuffer(8).transferToFixedLength(1e9)");

  // ArrayBuffer.prototype.slice & TypedArray.prototype.slice check memory
  checks.length = 0;
  vm.runInContext("new ArrayBuffer(100_000).slice(0, 100_000)", ctx);
  assert.ok(checks.includes(100_000), "ArrayBuffer.prototype.slice must invoke hostCheckMem");

  checks.length = 0;
  vm.runInContext("new Uint8Array(100_000).slice(0, 100_000)", ctx);
  assert.ok(checks.includes(100_000), "TypedArray.prototype.slice must invoke hostCheckMem");

  // TypedArray.from & non-number/array-like TypedArray constructor inputs
  expectBlocked("Uint8Array.from array-like", "Uint8Array.from({ length: 1e9 })");
  expectBlocked("Float64Array.from array-like", "Float64Array.from({ length: 1e8 })");
  expectBlocked("Uint8Array numeric string length", 'new Uint8Array("1000000000")');
  expectBlocked("Uint8Array array-like object", "new Uint8Array({ length: 1e9 })");

  // TOCTOU valueOf / getter defenses
  const abLen = vm.runInContext(`(() => {
    let n = 0;
    const ab = new ArrayBuffer({ valueOf() { return n++ === 0 ? 16 : 1e9; } });
    return ab.byteLength;
  })()`, ctx);
  assert.equal(abLen, 16, "byteLength must be coerced once to prevent valueOf TOCTOU");

  const maxLen = vm.runInContext(`(() => {
    let n = 0;
    const ab = new ArrayBuffer(8, { get maxByteLength() { return n++ === 0 ? 32 : 1e9; } });
    return ab.maxByteLength;
  })()`, ctx);
  assert.equal(maxLen, 32, "maxByteLength must be read once to prevent getter TOCTOU");

  const arrLikeLen = vm.runInContext(`(() => {
    let n = 0;
    const u8 = new Uint8Array({ get length() { return n++ === 0 ? 4 : 1e9; }, 0: 1, 1: 2, 2: 3, 3: 4 });
    return u8.length;
  })()`, ctx);
  assert.equal(arrLikeLen, 4, "array-like length must be read once to prevent getter TOCTOU");

  // Prototype constructor bindings are locked and normal operations continue to work
  const sanity = vm.runInContext(`(() => {
    const ab = new ArrayBuffer(16, { maxByteLength: 64 });
    ab.resize(32);
    const sliced = ab.slice(0, 8);
    const transferred = sliced.transfer(12);
    const fixed = transferred.transferToFixedLength(16);
    const u8 = Uint8Array.from([1, 2, 3, 4]);
    const u8Slice = u8.slice(1, 3);
    return {
      abCtor: ab.constructor === ArrayBuffer,
      u8Ctor: u8.constructor === Uint8Array,
      abInstance: ab instanceof ArrayBuffer && fixed instanceof ArrayBuffer,
      u8Instance: u8 instanceof Uint8Array && u8Slice instanceof Uint8Array,
      fixedLen: fixed.byteLength,
      u8Slice: Array.from(u8Slice),
      ctorFrozen: !Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "constructor").writable
        && !Object.getOwnPropertyDescriptor(Uint8Array.prototype, "constructor").writable,
    };
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(sanity)), {
    abCtor: true,
    u8Ctor: true,
    abInstance: true,
    u8Instance: true,
    fixedLen: 16,
    u8Slice: [2, 3],
    ctorFrozen: true,
  });
});
