/** Credentials for website identity, kept separate from the shared bot's application. */
export type DiscordSigninClient = { clientId: string; clientSecret: string };

export function signinClientFromEnv(env: Record<string, string | undefined>): DiscordSigninClient | undefined {
  const clientId = env.DISCORD_SIGNIN_CLIENT_ID, clientSecret = env.DISCORD_SIGNIN_CLIENT_SECRET;
  if (!clientId && !clientSecret) return undefined;
  if (!clientId || !clientSecret) throw new Error("Set both DISCORD_SIGNIN_CLIENT_ID and DISCORD_SIGNIN_CLIENT_SECRET");
  if (!/^\d+$/.test(clientId)) throw new Error("DISCORD_SIGNIN_CLIENT_ID must be a Discord application id");
  return { clientId, clientSecret };
}

/** Untagged tokens were issued before the sign-in app was separated. Never refresh with the wrong app. */
export function refreshClient(current: DiscordSigninClient, legacy: DiscordSigninClient | undefined, issuedBy?: string): DiscordSigninClient | null {
  if (!issuedBy) return legacy ?? current;
  if (issuedBy === current.clientId) return current;
  if (issuedBy === legacy?.clientId) return legacy;
  return null;
}
