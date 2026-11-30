const TEXT_ENCODER = new TextEncoder();

export interface WorkerdAuthEnv {
  WORKERD_AUTH_TOKEN?: string;
  /** Explicit local-only opt-in ("1") to allow unauthenticated /v1/* requests when WORKERD_AUTH_TOKEN is unset. */
  WORKERD_ALLOW_UNAUTHENTICATED_DEV?: string;
}

/**
 * Constant-time token comparison using SHA-256 digests so neither token length nor prefix leaks via timing.
 */
export async function timingSafeTokenEqual(provided: string, expected: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(provided)),
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(expected)),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0 && provided.length === expected.length;
}

/**
 * Enforce Bearer auth on all `/v1/*` routes.
 * Fails closed with HTTP 503 when `WORKERD_AUTH_TOKEN` is unset/blank unless
 * `WORKERD_ALLOW_UNAUTHENTICATED_DEV === "1"` is explicitly set for local dev.
 */
export async function authorizeRequest(request: Request, env: WorkerdAuthEnv): Promise<Response | null> {
  const expected = env.WORKERD_AUTH_TOKEN?.trim();
  if (!expected) {
    if (env.WORKERD_ALLOW_UNAUTHENTICATED_DEV === "1") return null;
    return Response.json({ ok: false, error: "Workerd auth token not configured" }, { status: 503 });
  }

  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const provided = header.slice("Bearer ".length);
  const valid = await timingSafeTokenEqual(provided, expected);
  if (!valid) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  return null;
}
