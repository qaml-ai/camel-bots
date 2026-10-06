import { DiscordPlatformApproval } from "../server/discord-platform-rpc.ts";
import type { LaunchApproval } from "./launch-config.ts";

export function discordPlatformDropIn(
  service: "web" | "runner",
  raw: DiscordPlatformApproval,
  launch: LaunchApproval,
) {
  const approval = DiscordPlatformApproval.parse(raw);
  if (
    approval.sandboxImage !== launch.sandboxImage ||
    approval.applicationId !== launch.gatewayApplicationId
  )
    throw Error("Discord platform differs from launch approval");
  return (
    `Environment=DISCORD_PLATFORM_CONFIG=/run/credentials/camel-bots-${service}.service/discord-platform.json\n` +
    "LoadCredential=discord-platform.json:/etc/camel-bots/discord-platform-approval.json\n" +
    (service === "runner" && approval.byob
      ? "LoadCredential=discord-vault.key:/etc/camel-bots/discord-vault.key\n"
      : "")
  );
}
