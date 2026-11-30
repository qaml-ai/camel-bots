import assert from "node:assert/strict";
import { test } from "node:test";
import { EventSecrets } from "../src/runtime/secrets.ts";

test("EventSecrets.hideBytes: redacts raw and URL-encoded UTF-8 secrets while preserving surrounding binary bytes", async () => {
  const secrets = new EventSecrets({
    names: async () => ["API_KEY", "TOKEN", "SHORT"],
    values: async names => Object.fromEntries(names.map(name => [
      name,
      name === "API_KEY" ? "sk_live_p@ss/word" : name === "TOKEN" ? "tok_1234" : "abc",
    ])),
  });
  const standIns = await secrets.load();
  await secrets.fill({
    url: "https://api.example/bin",
    headers: {
      "x-a": standIns.API_KEY!,
      "x-b": standIns.TOKEN!,
      "x-c": standIns.SHORT!,
    },
  });

  // Invalid UTF-8 prefix/suffix bytes (PNG signature + 0xff 0xfe + NUL + 0x80) around raw, URL-encoded, and adjacent secrets.
  const prefix = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00]);
  const suffix = new Uint8Array([0x00, 0x80, 0xc3, 0x28, 0xff]);
  const payload = Buffer.from(
    `raw=sk_live_p@ss/word&enc=${encodeURIComponent("sk_live_p@ss/word")}&adj=tok_1234tok_1234&short=abc`,
    "utf8",
  );
  const input = new Uint8Array(Buffer.concat([prefix, payload, suffix]));

  const hidden = secrets.hideBytes(input);
  assert.ok(hidden instanceof Uint8Array);
  assert.equal(Object.getPrototypeOf(hidden), Uint8Array.prototype);

  const expectedPayload = Buffer.from(
    "raw=[hidden: secret API_KEY]&enc=[hidden: secret API_KEY]&adj=[hidden: secret TOKEN][hidden: secret TOKEN]&short=abc",
    "utf8",
  );
  const expected = new Uint8Array(Buffer.concat([prefix, expectedPayload, suffix]));
  assert.deepEqual(hidden, expected);
});

test("EventSecrets.hideBytes: respects Uint8Array subarray byteOffset/byteLength and leaves unmatched bytes untouched", async () => {
  const secrets = new EventSecrets({
    names: async () => ["SECRET"],
    values: async () => ({ SECRET: "super_secret_val" }),
  });
  const standIns = await secrets.load();
  await secrets.fill({ url: "https://api.example/x", headers: { auth: standIns.SECRET! } });

  // Outer backing buffer contains the secret OUTSIDE the subarray window; view itself does not.
  const backing = Buffer.from("super_secret_val|clean_bytes|super_secret_val", "utf8");
  const cleanView = new Uint8Array(backing.buffer, backing.byteOffset + 17, 11);
  assert.equal(Buffer.from(cleanView).toString("utf8"), "clean_bytes");
  const cleanOut = secrets.hideBytes(cleanView);
  assert.equal(cleanOut, cleanView, "unchanged view should be returned without copying");

  // Subarray view containing the secret only inside the view.
  const matchingView = new Uint8Array(backing.buffer, backing.byteOffset, 16);
  const redacted = secrets.hideBytes(matchingView);
  assert.equal(Buffer.from(redacted).toString("utf8"), "[hidden: secret SECRET]");
});

test("EventSecrets.hideBytes: no-op when no secrets are opened or input is empty", async () => {
  const quiet = new EventSecrets({
    names: async () => ["KEY"],
    values: async () => assert.fail("must not open unopened secret"),
  });
  await quiet.load();
  const raw = new Uint8Array([1, 2, 3, 4]);
  assert.equal(quiet.hideBytes(raw), raw);
  const empty = new Uint8Array(0);
  assert.equal(quiet.hideBytes(empty), empty);
});
