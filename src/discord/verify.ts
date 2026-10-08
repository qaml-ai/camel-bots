/**
 * Ed25519 verification of Discord's interaction requests (X-Signature-Ed25519 over X-Signature-Timestamp + body), with
 * node:crypto. Discord also probes the endpoint with bad signatures and expects a 401.
 */

import { createPublicKey, verify, type KeyObject } from "node:crypto";

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows it. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** How far a request's timestamp may be from now before it is refused as a replay. */
export const MAX_SKEW_SECONDS = 5 * 60;

export function interactionPublicKey(hex: string): KeyObject {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("the application's public key must be 64 hex characters");
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}

export function verifyInteraction(
  key: KeyObject,
  signatureHex: string | null,
  timestamp: string | null,
  body: string,
  nowMs = Date.now(),
): boolean {
  if (!signatureHex || !timestamp) return false;
  if (!/^[0-9a-fA-F]{128}$/.test(signatureHex) || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  try {
    return verify(null, Buffer.from(timestamp + body, "utf8"), key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}
