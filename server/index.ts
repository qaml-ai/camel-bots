import { createApp } from "./app.ts";
import { serviceCredential } from "./service-credentials.ts";
import { assertNoMaintenance } from "../scripts/maintenance.ts";
assertNoMaintenance(process.env.MAINTENANCE_DIRECTORY);
if (
  process.env.NODE_ENV === "production" &&
  (process.env.DISCORD_TOKEN ||
    process.env.AWS_ACCESS_KEY_ID ||
    process.env.AWS_SECRET_ACCESS_KEY)
)
  throw Error("Web service must not receive Discord or AWS credentials");
if (process.env.OIDC_SYSTEMD_CREDENTIAL === "true")
  process.env.OIDC_CLIENT_SECRET = serviceCredential("oidc.secret");
if (process.env.DISCORD_OAUTH_SYSTEMD_CREDENTIAL === "true")
  process.env.DISCORD_OAUTH_CLIENT_SECRET = serviceCredential(
    "discord-oauth.secret",
  );
if (process.env.CAMELRUN_SYSTEMD_CREDENTIAL === "true")
  process.env.CAMELAI_API_KEY = serviceCredential("camelrun.key");
const { app } = await createApp();
await app.listen({
  port: Number(process.env.PORT || 4310),
  host: process.env.BIND_HOST || "127.0.0.1",
});
console.log(
  "Camel Bots ready at " +
    (process.env.PUBLIC_ORIGIN || "http://127.0.0.1:4310"),
);
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => void app.close().then(() => process.exit(0)));
