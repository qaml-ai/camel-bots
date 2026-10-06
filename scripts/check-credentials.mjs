// Read only local readiness; never print or transmit credential values.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

function envFile(path) {
  try {
    return parseEnv(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

const server = envFile(".env.local");
const discord = envFile(".data/discord-secrets.env");
const filled = (value) => typeof value === "string" && value.trim().length > 0;
console.log(
  JSON.stringify(
    {
      discordTokenEntered: filled(discord.DISCORD_TOKEN),
      authorizedTestGuild: discord.DISCORD_GUILD_ID === "1556799757756661770",
      camelRunKeyEntered: filled(server.CAMELAI_API_KEY),
      flyTokenEntered: filled(server.FLY_API_TOKEN),
      liveFlyEnabled: server.ALLOW_LIVE_FLY === "true",
      note: "Presence only. Does not authenticate, transmit secrets, deploy, or enable a provider.",
    },
    null,
    2,
  ),
);
