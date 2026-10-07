import { z } from "zod";
import { boundedJson } from "../server/auth-discord.ts";
import { BotIdentitySchema, DiscordSnowflake } from "../server/bot-identity.ts";
import { discordByobProvider } from "../server/byob-provider.ts";
import {
  ByobProfileInput,
  ByobProfileResult,
  type ByobProfileUpdater,
} from "../server/byob-profile.ts";

const User = z.object({
  id: DiscordSnowflake,
  bot: z.literal(true),
  username: z.string().min(1).max(100),
  avatar: z
    .string()
    .regex(/^(?:a_)?[a-f0-9]{32}$/)
    .nullable(),
});
class ProfileRefusal extends Error {
  constructor(readonly result: ByobProfileResult) {
    super("Discord profile operation unavailable");
  }
}
// Trusted runner only. No URL resolver, SDK queue or retry can send a late PATCH.
export function createDiscordProfileUpdater(
  request: typeof fetch = fetch,
  now = Date.now,
): ByobProfileUpdater {
  const active = new Set<string>(),
    cooldowns = new Map<string, number>();
  let globalUntil = 0;
  return async (token, rawIdentity, rawInput, current) => {
    const identity = BotIdentitySchema.parse(rawIdentity),
      input = ByobProfileInput.parse(rawInput);
    if (
      identity.kind !== "byob" ||
      !identity.ownerId ||
      identity.status !== "ready" ||
      identity.credentialGeneration !== input.credentialGeneration ||
      !current()
    )
      return { status: "changed" };
    const key = identity.applicationId;
    for (const [application, until] of cooldowns)
      if (until <= now() && !active.has(application))
        cooldowns.delete(application);
    const remaining = Math.max(globalUntil, cooldowns.get(key) ?? 0) - now();
    if (remaining > 0)
      return { status: "rate-limited", retryAfterSeconds: remaining / 1000 };
    if (active.has(key)) return { status: "busy" };
    if (!cooldowns.has(key) && cooldowns.size >= 160)
      return { status: "unavailable" };
    active.add(key);
    cooldowns.set(key, 0);
    let sent = false;
    const signal = AbortSignal.timeout(5000);
    const transport: typeof fetch = async (url, options) => {
      if (!current()) throw new ProfileRefusal({ status: "changed" });
      if (signal.aborted)
        throw new ProfileRefusal({
          status: sent ? "uncertain" : "unavailable",
        });
      const remaining = Math.max(globalUntil, cooldowns.get(key) ?? 0) - now();
      if (remaining > 0)
        throw new ProfileRefusal({
          status: "rate-limited",
          retryAfterSeconds: remaining / 1000,
        });
      const response = await request(url, {
        ...options,
        signal,
        redirect: "error",
      });
      const reset = Number(response.headers.get("x-ratelimit-reset-after"));
      if (
        response.headers.get("x-ratelimit-remaining") === "0" &&
        Number.isFinite(reset) &&
        reset > 0 &&
        reset <= 31536000
      )
        cooldowns.set(key, now() + Math.ceil(reset * 1000));
      if (response.status === 429) {
        let data: { retry_after?: unknown; global?: unknown } = {};
        try {
          const payload = await boundedJson(
            new Response(response.body, { headers: response.headers }),
            8192,
          );
          if (payload && typeof payload === "object" && !Array.isArray(payload))
            data = payload;
        } catch {}
        const header = Number(response.headers.get("retry-after"));
        const delay = Math.max(
          Number(data.retry_after) || 0,
          header || 0,
          reset || 0,
        );
        // Invalid/unbounded provider delays fail closed for a bounded recovery window.
        const seconds =
          Number.isFinite(delay) && delay > 0 && delay <= 31536000
            ? delay
            : 3600;
        const until = now() + Math.ceil(seconds * 1000);
        cooldowns.set(key, until);
        if (
          data.global === true ||
          response.headers.get("x-ratelimit-global") === "true" ||
          response.headers.get("x-ratelimit-scope") === "global"
        )
          globalUntil = until;
        throw new ProfileRefusal({
          status: "rate-limited",
          retryAfterSeconds: seconds,
        });
      }
      if (!response.ok) void response.body?.cancel().catch(() => {});
      if (response.status === 401)
        throw new ProfileRefusal({ status: "revoked" });
      if (response.status === 400)
        throw new ProfileRefusal({ status: "invalid" });
      if (response.status === 403)
        throw new ProfileRefusal({ status: "unsupported" });
      if (!response.ok)
        throw new ProfileRefusal({
          status: sent ? "uncertain" : "unavailable",
        });
      return response;
    };
    let refusal: ProfileRefusal | undefined;
    const observed: typeof fetch = async (url, options) => {
      try {
        return await transport(url, options);
      } catch (error) {
        if (error instanceof ProfileRefusal) refusal = error;
        throw error;
      }
    };
    try {
      // Reuse the canonical current application + bot + human/team ownership proof.
      let verified;
      try {
        verified = await discordByobProvider(observed).verify(
          token,
          identity.applicationId,
          identity.ownerId,
        );
      } catch (error) {
        if (refusal) throw refusal;
        if ((error as { kind?: string }).kind === "revoked")
          return { status: "revoked" };
        throw error;
      }
      if (verified.botUserId !== identity.botUserId || !current())
        return { status: "changed" };
      if (signal.aborted) return { status: "unavailable" };
      // Verification GETs can share a global/user bucket with the mutation.
      const wait = Math.max(globalUntil, cooldowns.get(key) ?? 0) - now();
      if (wait > 0)
        return { status: "rate-limited", retryAfterSeconds: wait / 1000 };
      const body = {
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
      };
      if (!current()) return { status: "changed" };
      sent = true;
      const response = await observed("https://discord.com/api/v10/users/@me", {
        method: "PATCH",
        headers: {
          Authorization: "Bot " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const user = User.parse(await boundedJson(response, 8192));
      if (!current()) return { status: "changed" };
      if (signal.aborted) return { status: "uncertain" };
      if (user.id !== identity.botUserId || user.username.includes(token))
        return { status: "uncertain" };
      return ByobProfileResult.parse({
        status: "updated",
        brand: {
          displayName: user.username,
          applicationName: verified.brand.applicationName,
          avatarUrl: user.avatar
            ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
            : null,
        },
      });
    } catch (error) {
      if (!current()) return { status: "changed" };
      return error instanceof ProfileRefusal
        ? error.result
        : { status: sent ? "uncertain" : "unavailable" };
    } finally {
      active.delete(key);
    }
  };
}
