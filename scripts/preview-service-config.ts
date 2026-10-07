import {
  type HostApproval,
  allowanceWithinHost,
  allowanceExpired,
} from "./host-config.ts";
import { parseEnv } from "node:util";
import { tenantScope } from "./preview-config.ts";
import { Allowance } from "../runner/broker.ts";
import { z } from "zod";
export function validateServiceConfig(
  a: HostApproval,
  webText: string,
  runnerText: string,
  allowances: unknown,
) {
  const web = parseEnv(webText),
    runner = parseEnv(runnerText);
  const expected = {
    NODE_ENV: "production",
    APP_AUDIENCE: "public",
    AUTH_MODE: a.authProvider,
    COOKIE_SECURE: "true",
    PUBLIC_ORIGIN: a.publicOrigin,
    ...(a.authProvider === "discord"
      ? {
          DISCORD_OAUTH_CLIENT_ID: a.discord!.clientId,
          DISCORD_OAUTH_SYSTEMD_CREDENTIAL: "true",
        }
      : {
          OIDC_ISSUER: a.oidc!.issuer,
          OIDC_CLIENT_ID: a.oidc!.clientId,
          OIDC_SYSTEMD_CREDENTIAL: String(a.oidc!.clientSecretRequired),
        }),
    BUILDER_MODE: "fixture",
    HOSTING_MODE: "gvisor",
    CONTROL_DB_PATH: "/var/lib/camel-bots-web/control.sqlite",
    RUNNER_SOCKET: "/run/camel-bots/runner.sock",
    MAINTENANCE_DIRECTORY: "/var/lib/camel-bots-maintenance",
  };
  for (const [k, v] of Object.entries(expected))
    if (web[k] !== v)
      throw Error("Web configuration differs from approved public pilot");
  if (
    ![
      "127.0.0.1",
      ...(["existing-alb", "dedicated-alb"].includes(a.exposure)
        ? ["0.0.0.0", "::ffff:0.0.0.0"]
        : []),
    ].includes(web.BIND_HOST || "")
  )
    throw Error("Web bind address differs from approved exposure");
  for (const values of [web, runner])
    for (const key of [
      "DISCORD_TOKEN",
      "CAMELAI_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AUTH_PASSWORD",
      "OIDC_CLIENT_SECRET",
      "DISCORD_OAUTH_CLIENT_SECRET",
      "TLS_KEY",
    ])
      if (values[key])
        throw Error("Pilot env files must contain configuration only");
  if (
    a.authProvider === "discord" &&
    (web.OIDC_ISSUER ||
      web.OIDC_CLIENT_ID ||
      web.OIDC_SYSTEMD_CREDENTIAL === "true")
  )
    throw Error("Discord OAuth must not be configured as OIDC");
  if (
    runner.RUNNER_APPROVED !== "true" ||
    runner.GATEWAY_MODE !== "disabled" ||
    runner.RUNNER_DATA !== "/var/lib/camel-bots-runner" ||
    runner.RUNNER_SOCKET !== web.RUNNER_SOCKET ||
    runner.RUNNER_ALLOWANCES !==
      "/run/credentials/camel-bots-runner.service/allowances.json" ||
    runner.GATEWAY_RELAY_CONFIG
  )
    throw Error(
      "Runner configuration differs from approved gateway-disabled pilot",
    );
  if (
    !/^sha256:[a-f0-9]{64}$/.test(runner.SANDBOX_IMAGE || "") ||
    web.SANDBOX_IMAGE !== runner.SANDBOX_IMAGE
  )
    throw Error("Matching immutable tested sandbox image required");
  if (web.ALLOW_LOCAL_RUNNER !== "true")
    throw Error("Explicit scoped control activation required");
  if (
    web.SOURCE_WORKSPACE_MODE !== "disabled" ||
    web.SOURCE_OBJECT_STORE ||
    web.SOURCE_S3_BUCKET
  )
    throw Error("Source publishing remains deferred in this pilot");
  const scopes = new Set(a.tenants.map((t) => tenantScope(t.owner, t.bot))),
    parsed = z.array(Allowance).max(10).parse(allowances);
  if (
    parsed.length !== scopes.size ||
    new Set(parsed.map((t) => tenantScope(t.owner, t.bot))).size !==
      parsed.length ||
    parsed.some(
      (t) =>
        !scopes.has(tenantScope(t.owner, t.bot)) ||
        !allowanceWithinHost(t, a) ||
        allowanceExpired(t),
    )
  )
    throw Error("Allowances differ from approved tenant scopes or expiry");
}
