export const SCAN_LOGIN_PATH = "/__scan/login";
export const SCAN_LOGIN_IP_HEADER = "x-camel-scan-ip";
export const SCAN_LOGIN_HASH_HEADER = "x-camel-scan-hash";
export const SCAN_LOGIN_PROOF_HEADER = "x-camel-scan-proof";
export const SCAN_LOGIN_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
export const SCAN_LOGIN_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const SCAN_LOGIN_HASH = /^[0-9a-f]{64}$/;

async function sign(secret: string, message: string): Promise<string> {
  const encode = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encode.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encode.encode(message)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function scanLoginTokenHash(secret: string, token: string): Promise<string> {
  return sign(secret, `scan-login-token\0${token}`);
}

export function scanLoginProof(secret: string, ip: string, hash: string): Promise<string> {
  return sign(secret, `scan-login-edge\0${ip}\0${hash}`);
}
