import { test } from "node:test";
import assert from "node:assert/strict";
import { interactionPublicKey, verifyInteraction } from "../src/discord/verify.ts";
import { ed25519, signRequest } from "./discord/fakes.ts";

const pair = ed25519();
const key = interactionPublicKey(pair.publicKeyHex);
const body = JSON.stringify({ type: 1 });

test("a correctly signed request verifies", () => {
  const h = signRequest(pair.privateKey, body);
  assert.equal(verifyInteraction(key, h["x-signature-ed25519"], h["x-signature-timestamp"], body), true);
});

test("rejects a tampered body, timestamp or signature", () => {
  const h = signRequest(pair.privateKey, body);
  assert.equal(verifyInteraction(key, h["x-signature-ed25519"], h["x-signature-timestamp"], body + " "), false);
  assert.equal(verifyInteraction(key, h["x-signature-ed25519"], String(Number(h["x-signature-timestamp"]) + 1), body), false);
  const flipped = (h["x-signature-ed25519"][0] === "a" ? "b" : "a") + h["x-signature-ed25519"].slice(1);
  assert.equal(verifyInteraction(key, flipped, h["x-signature-timestamp"], body), false);
});

test("rejects a signature by another key", () => {
  const other = ed25519();
  const h = signRequest(other.privateKey, body);
  assert.equal(verifyInteraction(key, h["x-signature-ed25519"], h["x-signature-timestamp"], body), false);
});

test("rejects missing or malformed headers", () => {
  const h = signRequest(pair.privateKey, body);
  assert.equal(verifyInteraction(key, null, h["x-signature-timestamp"], body), false);
  assert.equal(verifyInteraction(key, h["x-signature-ed25519"], null, body), false);
  assert.equal(verifyInteraction(key, "zz", h["x-signature-timestamp"], body), false);
  assert.equal(verifyInteraction(key, h["x-signature-ed25519"], "not-a-time", body), false);
});

test("rejects a replay with an old timestamp, even with a valid signature", () => {
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  const h = signRequest(pair.privateKey, body, old);
  assert.equal(verifyInteraction(key, h["x-signature-ed25519"], old, body), false);
  assert.equal(verifyInteraction(key, h["x-signature-ed25519"], old, body, Number(old) * 1000), true);
});

test("the public key must be 32 bytes of hex", () => {
  assert.throws(() => interactionPublicKey("abcd"));
});
