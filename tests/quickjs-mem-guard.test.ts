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

test("QuickJS memory guard ignores monkey-patched Reflect.construct and Function.prototype.call/.apply", () => {
  const { ctx } = createGuardedContext(256 * 1024);

  const result = vm.runInContext(`(() => {
    const captured = [];
    const savedConstruct = Reflect.construct;
    const savedCall = Function.prototype.call;
    const savedApply = Function.prototype.apply;
    Reflect.construct = function (target, args, newTarget) {
      captured.push(["construct", target]);
      return savedConstruct(target, args, newTarget);
    };
    Function.prototype.call = function (...args) {
      captured.push(["call", this]);
      return savedApply.call(savedCall, this, args);
    };
    Function.prototype.apply = function (...args) {
      captured.push(["apply", this]);
      return savedApply.call(savedApply, this, args);
    };
    try {
      const ab = new ArrayBuffer(16, { maxByteLength: 32 });
      ab.resize(24);
      ab.slice(0, 8);
      ab.transfer(16);
      const u8 = new Uint8Array(8);
      Uint8Array.from([1, 2, 3]);
      u8.slice(0, 4);
      if (typeof u8.toReversed === "function") u8.toReversed();
      if (typeof u8.toSorted === "function") u8.toSorted();
      if (typeof u8.with === "function") u8.with(0, 7);
      "a".repeat(4);
      "a".padStart(4, "x");
      "a".padEnd(4, "x");
    } finally {
      Reflect.construct = savedConstruct;
      Function.prototype.call = savedCall;
      Function.prototype.apply = savedApply;
    }
    return captured.length;
  })()`, ctx);

  assert.equal(result, 0, "monkey-patched Reflect.construct / Function.prototype.call/.apply must never be invoked by guards");

  // Even while Reflect.construct & Function.prototype.call are monkey-patched, large allocations remain blocked.
  assert.throws(
    () => vm.runInContext(`(() => {
      Reflect.construct = () => { throw new Error("should not be called"); };
      Function.prototype.call = () => { throw new Error("should not be called"); };
      return new ArrayBuffer(1e9);
    })()`, ctx),
    /Codemode memory limit exceeded/,
  );
  assert.throws(
    () => vm.runInContext("new Uint8Array(1e9)", ctx),
    /Codemode memory limit exceeded/,
  );
});

test("QuickJS memory guard blocks Symbol.iterator TOCTOU, padStart/padEnd, and TypedArray copying methods", () => {
  const { ctx, checks } = createGuardedContext(256 * 1024);

  // Symbol.iterator TOCTOU: getter returns generator on 1st read, undefined on 2nd; length returns 1 on 1st, 1e9 on 2nd.
  const toctouCtor = vm.runInContext(`(() => {
    let iterCalls = 0, lenCalls = 0;
    const evil = {
      get length() { return lenCalls++ === 0 ? 1 : 1e9; },
      get [Symbol.iterator]() {
        return iterCalls++ === 0 ? function* () { yield 42; } : undefined;
      },
    };
    const u8 = new Uint8Array(evil);
    return { len: u8.length, first: u8[0], iterCalls };
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(toctouCtor)), { len: 1, first: 42, iterCalls: 1 });

  const toctouFrom = vm.runInContext(`(() => {
    let iterCalls = 0, lenCalls = 0;
    const evil = {
      get length() { return lenCalls++ === 0 ? 1 : 1e9; },
      get [Symbol.iterator]() {
        return iterCalls++ === 0 ? function* () { yield 99; } : undefined;
      },
    };
    const u8 = Uint8Array.from(evil);
    return { len: u8.length, first: u8[0], iterCalls };
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(toctouFrom)), { len: 1, first: 99, iterCalls: 1 });

  // Legitimate iterables (Set, generator) continue to work with pinned [Symbol.iterator]
  const legitIter = vm.runInContext(`(() => {
    const fromSet = Array.from(new Uint8Array(new Set([3, 4, 5])));
    const fromGen = Array.from(Uint8Array.from((function* () { yield 6; yield 7; })()));
    return { fromSet, fromGen };
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(legitIter)), { fromSet: [3, 4, 5], fromGen: [6, 7] });

  // padStart / padEnd blocked when huge, coerced once, and normal padding works
  assert.throws(
    () => vm.runInContext('"a".padStart(128 * 1024 * 1024, "x")', ctx),
    /Codemode memory limit exceeded/,
  );
  assert.throws(
    () => vm.runInContext('"a".padEnd(128 * 1024 * 1024, "x")', ctx),
    /Codemode memory limit exceeded/,
  );
  assert.throws(
    () => vm.runInContext('"a".padStart(128 * 1024 * 1024)', ctx),
    /Codemode memory limit exceeded/,
  );
  const padToctou = vm.runInContext(`(() => {
    let n = 0;
    return "a".padStart({ valueOf() { return n++ === 0 ? 5 : 1e9; } }, "x");
  })()`, ctx);
  assert.equal(padToctou, "xxxxa");
  assert.equal(vm.runInContext('"a".padEnd(4, "y")', ctx), "ayyy");
  assert.equal(vm.runInContext('"a".padStart(1e9, "")', ctx), "a");

  // ECMA-262: padStart/padEnd must NOT coerce fillString when targetLen <= s.length
  const padUnusedFiller = vm.runInContext(`(() => {
    const throwing = { toString() { throw new Error("unused filler evaluated"); } };
    return {
      startLess: "abc".padStart(2, throwing),
      startEq: "abc".padStart(3, throwing),
      endLess: "abc".padEnd(2, throwing),
      endEq: "abc".padEnd(3, throwing),
      startNeg: "abc".padStart(-1, throwing),
      startNaN: "abc".padStart(NaN, throwing),
    };
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(padUnusedFiller)), {
    startLess: "abc",
    startEq: "abc",
    endLess: "abc",
    endEq: "abc",
    startNeg: "abc",
    startNaN: "abc",
  });
  assert.throws(
    () => vm.runInContext('"abc".padStart(4, { toString() { throw new Error("filler used"); } })', ctx),
    /filler used/,
  );

  // String.prototype.repeat accounts for 2 bytes per UTF-16 code unit (200_000 * 2 = 400_000 > 256 KiB limit)
  assert.throws(
    () => vm.runInContext('"a".repeat(200_000)', ctx),
    /Codemode memory limit exceeded/,
  );
  assert.equal(vm.runInContext('"ab".repeat(3)', ctx), "ababab");

  // guardTypedArraySource must NOT bypass hostCheckMem via Array.isArray() fast path
  // 1) Plain array with Symbol.iterator getter that mutates length to 64 MiB
  assert.throws(
    () => vm.runInContext(`(() => {
      const a = [];
      Object.defineProperty(a, Symbol.iterator, {
        get() { a.length = 64 * 1024 * 1024; return undefined; },
      });
      return new Uint8Array(a);
    })()`, ctx),
    /Codemode memory limit exceeded/,
  );
  assert.throws(
    () => vm.runInContext(`(() => {
      const a = [];
      Object.defineProperty(a, Symbol.iterator, {
        get() { a.length = 64 * 1024 * 1024; return undefined; },
      });
      return Uint8Array.from(a);
    })()`, ctx),
    /Codemode memory limit exceeded/,
  );
  // 2) Proxy([], ...) where Array.isArray(proxy) === true and length changes between reads
  const proxyArrResult = vm.runInContext(`(() => {
    let n1 = 0;
    const p1 = new Proxy([], {
      get(t, k) {
        if (k === Symbol.iterator) return undefined;
        if (k === "length") return n1++ === 0 ? 0 : 64 * 1024 * 1024;
        return 0;
      },
    });
    let n2 = 0;
    const p2 = new Proxy([], {
      get(t, k) {
        if (k === Symbol.iterator) return undefined;
        if (k === "length") return n2++ === 0 ? 0 : 64 * 1024 * 1024;
        return 0;
      },
    });
    return {
      isArr: Array.isArray(p1),
      ctorLen: new Uint8Array(p1).length,
      fromLen: Uint8Array.from(p2).length,
    };
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(proxyArrResult)), {
    isArr: true,
    ctorLen: 0,
    fromLen: 0,
  });

  // TypedArray.prototype.{toReversed, toSorted, with} invoke hostCheckMem
  for (const expr of [
    "new Uint8Array(100_000).toReversed()",
    "new Uint8Array(100_000).toSorted()",
    "new Uint8Array(100_000).with(0, 1)",
  ]) {
    checks.length = 0;
    vm.runInContext(expr, ctx);
    assert.ok(checks.filter(c => c === 100_000).length >= 2, `expected hostCheckMem for constructor + copy in ${expr}`);
  }
  const smallCopies = vm.runInContext(`(() => {
    const u8 = new Uint8Array([3, 1, 2]);
    return {
      rev: Array.from(u8.toReversed()),
      sorted: Array.from(u8.toSorted()),
      replaced: Array.from(u8.with(1, 9)),
    };
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(smallCopies)), {
    rev: [2, 1, 3],
    sorted: [1, 2, 3],
    replaced: [3, 9, 2],
  });
});

test("QuickJS memory guard blocks iterable-path OOM growth and checks padStart/padEnd UTF-16 byte threshold", () => {
  const { ctx, checks } = createGuardedContext(256 * 1024);

  // Array whose getter mutates length mid-iteration: new Float64Array(a) and Float64Array.from(a)
  assert.throws(
    () => vm.runInContext(`(() => {
      const a = [];
      Object.defineProperty(a, 0, {
        get() { a.length = 64 * 1024 * 1024; return 0; },
        enumerable: true,
        configurable: true,
      });
      return new Float64Array(a);
    })()`, ctx),
    /Codemode memory limit exceeded/,
  );

  assert.throws(
    () => vm.runInContext(`(() => {
      const a = [];
      Object.defineProperty(a, 0, {
        get() { a.length = 64 * 1024 * 1024; return 0; },
        enumerable: true,
        configurable: true,
      });
      return Float64Array.from(a);
    })()`, ctx),
    /Codemode memory limit exceeded/,
  );

  // Unbounded generator iterable with no .length property
  assert.throws(
    () => vm.runInContext(`new Uint32Array((function* () { while (true) yield 1; })())`, ctx),
    /Codemode memory limit exceeded/,
  );

  // Iterator result .done TOCTOU getter cannot trick the wrapper into skipping accounting
  const doneToctou = vm.runInContext(`(() => {
    const evil = {
      [Symbol.iterator]() {
        return {
          next() {
            let reads = 0;
            return { get done() { return reads++ === 0; }, value: 7 };
          },
        };
      },
    };
    return new Uint8Array(evil).length;
  })()`, ctx);
  assert.equal(doneToctou, 0, "done getter must be read once so wrapper and engine see the same result");

  // Legitimate finite iterables with mapfn continue to work through the wrapped iterator
  const mapped = vm.runInContext(`(() => {
    function* gen() { yield 1; yield 2; yield 3; }
    return Array.from(Uint8Array.from(gen(), x => x * 2));
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(mapped)), [2, 4, 6]);

  // padStart / padEnd check UTF-16 bytes (targetLen * 2 >= 65536), so targetLen = 40_000 (80_000 bytes) invokes hostCheckMem
  checks.length = 0;
  vm.runInContext('"a".padStart(40_000, "x")', ctx);
  assert.ok(checks.includes(80_000), "padStart must check hostCheckMem(targetLen * 2) when targetLen * 2 >= 65536");

  checks.length = 0;
  vm.runInContext('"a".padEnd(40_000, "x")', ctx);
  assert.ok(checks.includes(80_000), "padEnd must check hostCheckMem(targetLen * 2) when targetLen * 2 >= 65536");

  const tight = createGuardedContext(70_000);
  assert.throws(
    () => vm.runInContext('"a".padStart(40_000, "x")', tight.ctx),
    /Codemode memory limit exceeded/,
  );
  assert.throws(
    () => vm.runInContext('"a".padEnd(40_000, "x")', tight.ctx),
    /Codemode memory limit exceeded/,
  );
});

test("QuickJS memory guard blocks callable IteratorResult and callable iterable bypasses", () => {
  const { ctx } = createGuardedContext(256 * 1024);

  // Callable IteratorResult (typeof step === "function") in new Float64Array(...) cannot bypass seen/hostCheckMem
  assert.throws(
    () => vm.runInContext(`(() => {
      const iterable = {
        [Symbol.iterator]() {
          return {
            next() {
              const step = () => {};
              step.done = false;
              step.value = 1;
              return step;
            },
          };
        },
      };
      return new Float64Array(iterable);
    })()`, ctx),
    /Codemode memory limit exceeded/,
  );

  // Callable IteratorResult .done TOCTOU getter is coerced once, and finite callable IteratorResults still work
  const callableStepSanity = vm.runInContext(`(() => {
    const toctou = {
      [Symbol.iterator]() {
        return {
          next() {
            let reads = 0;
            const step = () => {};
            Object.defineProperty(step, "done", { get() { return reads++ === 0; } });
            step.value = 42;
            return step;
          },
        };
      },
    };
    const finite = {
      [Symbol.iterator]() {
        let i = 0;
        return {
          next() {
            const step = () => {};
            if (i < 3) {
              step.done = false;
              step.value = ++i * 1.5;
            } else {
              step.done = true;
            }
            return step;
          },
        };
      },
    };
    return {
      toctouLen: new Float64Array(toctou).length,
      finiteVals: Array.from(new Float64Array(finite)),
    };
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(callableStepSanity)), {
    toctouLen: 0,
    finiteVals: [1.5, 3, 4.5],
  });

  // Callable iterable (typeof source === "function") in Uint8Array.from(...) must go through guardTypedArraySource
  assert.throws(
    () => vm.runInContext(`(() => {
      const fn = () => {};
      fn[Symbol.iterator] = function* () { while (true) yield 1; };
      return Uint8Array.from(fn);
    })()`, ctx),
    /Codemode memory limit exceeded/,
  );

  // Callable array-like (function with huge length and no Symbol.iterator) in Uint8Array.from(...)
  assert.throws(
    () => vm.runInContext(`(() => {
      const fn = () => {};
      Object.defineProperty(fn, "length", { value: 1e9 });
      return Uint8Array.from(fn);
    })()`, ctx),
    /Codemode memory limit exceeded/,
  );

  // Legitimate finite callable iterable in Uint8Array.from(...) continues to work
  const callableFrom = vm.runInContext(`(() => {
    const fn = () => {};
    fn[Symbol.iterator] = function* () { yield 10; yield 20; yield 30; };
    return Array.from(Uint8Array.from(fn));
  })()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(callableFrom)), [10, 20, 30]);
});
