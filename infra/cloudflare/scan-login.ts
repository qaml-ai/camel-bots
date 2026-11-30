import {
  SCAN_LOGIN_HASH_HEADER, SCAN_LOGIN_HEADERS, SCAN_LOGIN_IP_HEADER, SCAN_LOGIN_PATH, SCAN_LOGIN_PROOF_HEADER,
  SCAN_LOGIN_TOKEN, scanLoginProof, scanLoginTokenHash,
} from "../../src/api/scan-login-shared.ts";

type Env = { SCAN_LOGIN_SECRET?: string };

export async function handleScanLogin(request: Request, env: Env, fetchOrigin: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  const secret = env.SCAN_LOGIN_SECRET;
  if (url.pathname !== SCAN_LOGIN_PATH || !secret?.trim() || request.method !== "GET" || url.protocol !== "https:") {
    return new Response("not found", { status: 404, headers: SCAN_LOGIN_HEADERS });
  }
  // Same-zone Workers can override CF-Connecting-IP via x-real-ip. Cloudflare adds CF-Worker
  // to fetch subrequests and may strip x-real-ip after using it, so refuse either marker.
  if (request.headers.has("cf-worker") || request.headers.has("x-real-ip")) {
    return new Response("forbidden", { status: 403, headers: SCAN_LOGIN_HEADERS });
  }

  const tokens = url.searchParams.getAll("t");
  url.search = "";
  // Send only derived values and the IP Cloudflare set on ingress. Build fresh headers so nothing from the
  // client, including Referer or an asserted proof, can carry the token through to the origin.
  try {
    const ip = request.headers.get("cf-connecting-ip") ?? "";
    const hash = tokens.length === 1 && SCAN_LOGIN_TOKEN.test(tokens[0]) ? await scanLoginTokenHash(secret, tokens[0]) : "";
    const proof = await scanLoginProof(secret, ip, hash);
    return await fetchOrigin(new Request(url, {
      cache: "no-store", redirect: "manual",
      headers: { [SCAN_LOGIN_IP_HEADER]: ip, [SCAN_LOGIN_HASH_HEADER]: hash, [SCAN_LOGIN_PROOF_HEADER]: proof },
    }));
  } catch {
    return new Response("scan login unavailable", { status: 503, headers: SCAN_LOGIN_HEADERS });
  }
}

export default { fetch: (request: Request, env: Env) => handleScanLogin(request, env) };
