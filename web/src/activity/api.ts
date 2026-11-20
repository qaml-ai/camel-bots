import { z } from "zod";
import type { ActivityBotsResponse, ActivityChooseResponse, ActivitySessionRequest, ActivitySessionResponse } from "@shared/activity";
import { ApiError } from "@/api/types";
import { botPageSummarySchema, PAGE_KIT_QUERY, type BotPageSummary } from "@/api/pages";
import { apiAuth, apiPath, apiUnauthorized } from "@/api/runtime";

/**
 * The Activity's own routes (src/shared/activity.ts): its session, the bots to pick from, the one picked, and the
 * page list with the image key. The pages themselves go through the app's API with `activity` in their scope
 * (real.ts). Mock mode answers in the page (mock-api.ts).
 */
export interface ActivityApi {
  session(body: ActivitySessionRequest): Promise<ActivitySessionResponse>;
  bots(): Promise<ActivityBotsResponse>;
  choose(bot: string): Promise<ActivityChooseResponse>;
  /** The session bot's pages this person may open, and the `k=` their images load with. */
  pages(guild: string, bot: string): Promise<ActivityPages>;
}
export interface ActivityPages { pages: BotPageSummary[]; imageKey: string | null }

const botSchema = z.object({
  id: z.string(), name: z.string(), avatarUrl: z.string().nullable().catch(null), rights: z.enum(["owner", "manager", "member"]),
});
const sessionSchema = z.object({
  session: z.string(),
  expiresAt: z.string(),
  accessToken: z.string(),
  user: z.object({ id: z.string(), name: z.string(), avatarUrl: z.string().nullable().catch(null), locale: z.string().nullable().catch(null) }),
  guild: z.object({ id: z.string(), name: z.string(), iconUrl: z.string().nullable().catch(null) }).nullable(),
  bot: botSchema.nullable(),
  page: z.string().nullable().catch(null),
  empty: z.enum(["dm", "no_bots"]).nullable().catch(null),
});
const chooseSchema = z.object({ bot: botSchema, page: z.string().nullable().catch(null) });
/** The members' list with the key beside it; a plain list (the members' own shape) is read too, with no key. */
const pagesSchema = z.union([
  z.object({ pages: botPageSummarySchema.array(), imageKey: z.string().nullable().optional() }).transform(({ pages, imageKey }) => ({ pages, imageKey: imageKey ?? null })),
  botPageSummarySchema.array().transform(pages => ({ pages, imageKey: null })),
]);

/** One of our routes, as real.ts asks: the bearer once there is one, and the server's error as an ApiError. */
async function ask<T extends z.ZodType>(schema: T, method: string, path: string, body?: unknown): Promise<z.infer<T>> {
  const session = path === "/api/session";
  // The session itself is asked for with Discord's code alone.
  const auth = session ? { headers: {}, credentials: "omit" as const } : apiAuth();
  const headers: Record<string, string> = { ...auth.headers };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(apiPath(path), { method, headers, credentials: auth.credentials, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) {
    if (response.status === 401 && !session) apiUnauthorized();
    const value = (await response.json().catch(() => ({}))) as { error?: string | { code?: string; message?: string; retryAfter?: number } };
    const error = typeof value.error === "object" ? value.error : { message: value.error };
    const retryAfter = typeof error?.retryAfter === "number" ? error.retryAfter : Number(response.headers.get("retry-after")) || undefined;
    throw new ApiError(response.status, error?.code ?? `http_${response.status}`, error?.message ?? "Something went wrong. Try again.", retryAfter);
  }
  return schema.parse(await response.json());
}

const realActivityApi: ActivityApi = {
  session: (body) => ask(sessionSchema, "POST", "/api/session", body),
  bots: () => ask(z.object({ bots: botSchema.array() }), "GET", "/api/bots"),
  choose: (bot) => ask(chooseSchema, "POST", "/api/bot", { bot }),
  pages: (guild) => ask(pagesSchema, "GET", `/api/pages?guild=${encodeURIComponent(guild)}&${PAGE_KIT_QUERY}`),
};

/** The build's own: the real routes, or mock mode's (a real build carries no mock code). */
export async function activityApi(): Promise<ActivityApi> {
  if (import.meta.env.VITE_API === "mock") return (await import("./mock-api")).mockActivityApi;
  return realActivityApi;
}
