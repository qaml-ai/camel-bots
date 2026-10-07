import test from "node:test";
import assert from "node:assert/strict";
import { pinnedRunscMetadata, runscPin } from "../runner/gvisor.ts";

test("runsc preflight requires the exact installed pin and a root-owned immutable regular binary", () => {
  const metadata = { mode: 0o100755, uid: 0, gid: 0 };
  assert.equal(pinnedRunscMetadata(metadata, runscPin.sha256), true);
  for (const candidate of [
    { ...metadata, mode: 0o120755 },
    { ...metadata, mode: 0o100775 },
    { ...metadata, mode: 0o100757 },
    { ...metadata, mode: 0o104755 },
    { ...metadata, uid: 995 },
    { ...metadata, gid: 995 },
  ])
    assert.equal(pinnedRunscMetadata(candidate, runscPin.sha256), false);
  assert.equal(pinnedRunscMetadata(metadata, "0".repeat(64)), false);
  assert.equal(pinnedRunscMetadata(metadata, "runsc version"), false);
});
