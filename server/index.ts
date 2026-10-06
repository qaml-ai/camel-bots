import { createApp } from "./app.ts";
import {
  readDiscordPlatformApproval,
  RestrictedDiscordPlatformClient,
} from "./discord-platform-rpc.ts";
import { configuredGuildAuthorizationProvider } from "./discord-guild-authorization.ts";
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
const discordApproval = process.env.DISCORD_PLATFORM_CONFIG
  ? readDiscordPlatformApproval(process.env.DISCORD_PLATFORM_CONFIG)
  : undefined;
if (
  discordApproval &&
  (discordApproval.sandboxImage !== process.env.SANDBOX_IMAGE ||
    discordApproval.applicationId !== process.env.DISCORD_OAUTH_CLIENT_ID)
)
  throw Error("Approved Discord image or OAuth application differs");
const discordRemote = discordApproval
  ? {
      approval: {
        managed: discordApproval.managed,
        byob: discordApproval.byob,
        commands: discordApproval.commands,
      },
      endpoint: new RestrictedDiscordPlatformClient(
        discordApproval.runnerSocket,
        { approved: true },
      ),
      guildAuthorizationProvider: configuredGuildAuthorizationProvider(
        process.env.PUBLIC_ORIGIN || "",
      ),
    }
  : undefined;
const { app } = await createApp({ discordRemote });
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
