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

  it("accepts the analytics-only token on POST /v1/analytics/ingest and nowhere else", async () => {
    const env = { WORKERD_AUTH_TOKEN: "shard-token", WORKERD_ANALYTICS_INGEST_TOKEN: "ingest-token" };
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
    assert.equal(await authorizeRequest(
      new Request("https://workerd.internal/v1/analytics/ingest", { method: "POST", headers: bearer("ingest-token") }), env,
    ), null);
    for (const [method, url] of [
      ["GET", "https://workerd.internal/v1/analytics/ingest"],
      ["POST", "https://workerd.internal/v1/shards/bot-1/sql"],
      ["POST", "https://workerd.internal/v1/shards/bot-1/export"],
      ["DELETE", "https://workerd.internal/v1/shards/bot-1"],
      ["GET", "https://workerd.internal/v1/info"],
    ] as const) {
      const res = await authorizeRequest(new Request(url, { method, headers: bearer("ingest-token") }), env);
      assert.equal(res?.status, 401, `${method} ${url}`);
    }
    // The shard token still opens ingest, and an unset analytics token opens nothing.
    assert.equal(await authorizeRequest(
      new Request("https://workerd.internal/v1/analytics/ingest", { method: "POST", headers: bearer("shard-token") }), env,
    ), null);
    assert.equal((await authorizeRequest(
      new Request("https://workerd.internal/v1/analytics/ingest", { method: "POST", headers: bearer("") }),
      { WORKERD_AUTH_TOKEN: "shard-token", WORKERD_ANALYTICS_INGEST_TOKEN: "" },
    ))?.status, 401);
  });

  for (const dir of ["workerd", "voice-worker", "cloudflare-worker"]) {
    it(`disables workers.dev and preview URLs in ${dir}/wrangler.jsonc`, () => {
      const raw = readFileSync(path.join(repoRoot, dir, "wrangler.jsonc"), "utf8");
      const stripped = raw.replace(/^\s*\/\/.*$/gm, "");
      const config = JSON.parse(stripped) as { workers_dev?: unknown; preview_urls?: unknown };
      assert.equal(config.workers_dev, false);
      assert.equal(config.preview_urls, false);
    });
  }

  it("reaches camel-bots-workerd only through the WORKERD service binding hostname", () => {
    const raw = readFileSync(path.join(repoRoot, "cloudflare-worker/wrangler.jsonc"), "utf8");
    assert.doesNotMatch(raw, /workers\.dev/);
  });
});
