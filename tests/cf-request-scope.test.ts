import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RequestScope } from "../cloudflare-worker/src/request-scope.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("RequestScope database lifetime", () => {
  it("waitUntil and repeated close calls drain nested work before ending the pool", async () => {
    const scope = new RequestScope("request");
    const first = deferred();
    const child = deferred();
    const childStarted = deferred();
    const order: string[] = [];
    let closed = false;
    scope.defer(() => { closed = true; order.push("db.end"); });
    scope.defer(() => { order.push("flush"); });
    scope.fork(async () => {
      await first.promise;
      assert.equal(closed, false);
      order.push("query:first");
      scope.fork(async () => {
        childStarted.resolve();
        await child.promise;
        assert.equal(closed, false);
        order.push("query:child");
      });
    });
    const background: Promise<unknown>[] = [];
    await scope.close({ waitUntil: (work) => { background.push(work); } });
    assert.equal(background.length, 1);
    assert.equal(closed, false);
    let secondCloseDone = false;
    const again = scope.close().then(() => { secondCloseDone = true; });
    first.resolve();
    await childStarted.promise;
    assert.equal(closed, false);
    assert.equal(secondCloseDone, false);
    child.resolve();
    await Promise.all([...background, again]);
    assert.deepEqual(order, ["query:first", "query:child", "flush", "db.end"]);
  });

  it("drains work forked by service finalizers before db.end even when that work fails", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const scope = new RequestScope("request");
    const query = deferred();
    const started = deferred();
    const order: string[] = [];
    let closed = false;
    scope.defer(() => { closed = true; order.push("db.end"); });
    scope.defer(() => {
      scope.fork(async () => {
        started.resolve();
        await query.promise;
        assert.equal(closed, false);
        order.push("query");
        throw new Error("query failed");
      }, "finalizer-query");
    });
    const closing = scope.close();
    await started.promise;
    assert.equal(closed, false);
    query.resolve();
    await closing;
    assert.deepEqual(order, ["query", "db.end"]);
    assert.equal(errors.mock.callCount(), 1);
  });
});
