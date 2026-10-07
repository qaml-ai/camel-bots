import { configuredChatGptPlugin } from "./chatgpt-config.ts";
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
const chatgptPlugin = await configuredChatGptPlugin(
  process.env.PUBLIC_ORIGIN || "",
);
const { app, service, store } = await createApp({
  discordRemote,
  chatgptPlugin,
});
// Trusted, temporary operator recovery setting; never accepted from HTTP input.
// Existing service credentials are used through their normal startup path.
if (process.env.SOURCE_RECOVERY_PROJECT) {
  const id = process.env.SOURCE_RECOVERY_PROJECT;
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
    !service.source
  )
    throw Error("Invalid targeted source recovery configuration");
  const row = store.db.prepare("SELECT owner FROM bots WHERE id=?").get(id) as
    { owner: string } | undefined;
  if (!row) throw Error("Source recovery project not found");
  try {
    await service.operation(
      row.owner,
      id,
      "operator-source-recovery-v1",
      (bot) =>
        service.source!.reconcileMigration(bot).then(() => ({ ok: true })),
    );
    console.log(
      "Targeted recorded source migration recovered; no model run requested",
    );
  } catch {
    console.error(
      "Targeted source recovery remains fenced; provider diagnostics suppressed",
    );
  }
}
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
