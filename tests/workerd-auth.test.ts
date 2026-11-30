import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { authorizeRequest } from "../workerd/src/auth.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

describe("workerd auth & wrangler hardening", () => {
  it("fails closed with 503 when WORKERD_AUTH_TOKEN is unset or blank", async () => {
    for (const env of [{}, { WORKERD_AUTH_TOKEN: "" }, { WORKERD_AUTH_TOKEN: "   " }]) {
      const res = await authorizeRequest(new Request("https://workerd.internal/v1/info"), env);
      assert.ok(res, "expected 503 response when token is unset");
      assert.equal(res.status, 503);
    }
  });

  it("allows unauthenticated requests only when WORKERD_ALLOW_UNAUTHENTICATED_DEV === '1'", async () => {
    const allowed = await authorizeRequest(new Request("https://workerd.internal/v1/info"), {
      WORKERD_ALLOW_UNAUTHENTICATED_DEV: "1",
    });
    assert.equal(allowed, null);

    const denied = await authorizeRequest(new Request("https://workerd.internal/v1/info"), {
      WORKERD_ALLOW_UNAUTHENTICATED_DEV: "true",
    });
    assert.equal(denied?.status, 503);
  });

  it("enforces Bearer token equality when WORKERD_AUTH_TOKEN is configured", async () => {
    const env = { WORKERD_AUTH_TOKEN: "prod-secret-token" };
    assert.equal(
      (await authorizeRequest(new Request("https://workerd.internal/v1/info"), env))?.status,
      401,
    );
    assert.equal(
      (await authorizeRequest(
        new Request("https://workerd.internal/v1/info", { headers: { authorization: "Bearer wrong" } }),
        env,
      ))?.status,
      401,
    );
    assert.equal(
      (await authorizeRequest(
        new Request("https://workerd.internal/v1/info", { headers: { authorization: "Basic prod-secret-token" } }),
        env,
      ))?.status,
      401,
    );
    assert.equal(
      await authorizeRequest(
        new Request("https://workerd.internal/v1/info", { headers: { authorization: "Bearer prod-secret-token" } }),
        env,
      ),
      null,
    );
  });

  it("disables public workers.dev exposure in workerd/wrangler.jsonc (Service Binding only)", () => {
    const raw = readFileSync(path.join(repoRoot, "workerd/wrangler.jsonc"), "utf8");
    const stripped = raw.replace(/^\s*\/\/.*$/gm, "");
    const config = JSON.parse(stripped) as { workers_dev?: unknown };
    assert.equal(config.workers_dev, false);
  });
});
