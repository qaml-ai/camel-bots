import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ActivityBot, ActivitySessionResponse } from "@shared/activity";
import { apiAuth, configureApi } from "@/api/runtime";

const MOCHI: ActivityBot = { id: "bot_mochi", name: "mochi", avatarUrl: null, rights: "member" };
const QUIZZY: ActivityBot = { id: "bot_quizzy", name: "quizzy", avatarUrl: null, rights: "manager" };
const HOUR = 60 * 60_000;

/** Discord's SDK and the Activity's routes, answering as the test says. */
const discord = { authorize: vi.fn(async () => "code"), authenticate: vi.fn(async () => {}), openLink: vi.fn(), onLayout: vi.fn((listener: (pip: boolean) => void) => listener(true)) };
const routes = { session: vi.fn<() => Promise<ActivitySessionResponse>>(), bots: vi.fn(), choose: vi.fn(async (bot: string) => ({ bot: bot === MOCHI.id ? MOCHI : QUIZZY, page: null })), pages: vi.fn() };
vi.mock("./discord", () => ({ connectDiscord: async () => ({ clientId: "1300000000000000001", instanceId: "i-1", ...discord }) }));
vi.mock("./api", () => ({ activityApi: async () => routes }));

const { ActivitySession, RENEW_BEFORE_MS } = await import("./session");

let made = 0;
const answer = (bot: ActivityBot | null = MOCHI, lasts = HOUR): ActivitySessionResponse => ({
  session: `bearer-${++made}`, expiresAt: new Date(Date.now() + lasts).toISOString(), accessToken: `access-${made}`,
  user: { id: "1", name: "Rowan", avatarUrl: null, locale: "en-US" }, guild: { id: "900000000000000002", name: "Dice Goblins", iconUrl: null },
  bot, page: null, empty: null,
});
const hooks = { onReset: vi.fn(), onRenewed: vi.fn(), onLayout: vi.fn() };
const bearer = () => apiAuth().headers.Authorization ?? null;

beforeEach(() => {
  vi.useFakeTimers();
  made = 0;
  vi.clearAllMocks();
  routes.session.mockImplementation(async () => answer());
});
afterEach(() => {
  vi.useRealTimers();
  configureApi({ base: "", bearer: null, imageKey: null, onUnauthorized: null });
});

it("starts with Discord's sign-in: a code, a session with it, then authenticate; the bearer is kept in memory", async () => {
  const session = new ActivitySession(hooks);
  expect(session.snapshot()).toEqual({ step: "loading" });
  await session.start();
  expect(routes.session).toHaveBeenCalledWith({ app: "1300000000000000001", code: "code", instance: "i-1" });
  expect(discord.authenticate).toHaveBeenCalledWith("access-1");
  expect(session.snapshot()).toMatchObject({ step: "ready", bot: MOCHI, guild: { id: "900000000000000002" } });
  expect(bearer()).toBe("Bearer bearer-1");
  expect(hooks.onReset).toHaveBeenCalledOnce();
  // Discord's layout mode reaches the shell (picture-in-picture, layout.ts).
  expect(hooks.onLayout).toHaveBeenCalledWith(true);
});

it("renews 5 minutes before the session ends, keeping the bot on screen when the new session settles on another", async () => {
  const session = new ActivitySession(hooks);
  await session.start();
  await session.choose(QUIZZY.id);
  routes.choose.mockClear();
  // The new session's own bot is mochi (the instance's, say): quizzy, on screen, is asked for again.
  await vi.advanceTimersByTimeAsync(HOUR - RENEW_BEFORE_MS - 1000);
  expect(routes.session).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(routes.session).toHaveBeenCalledTimes(2);
  expect(discord.authorize).toHaveBeenCalledTimes(2);
  expect(routes.choose).toHaveBeenCalledWith(QUIZZY.id);
  expect(bearer()).toBe("Bearer bearer-2");
  expect(hooks.onRenewed).toHaveBeenCalledOnce();
  expect(session.snapshot()).toMatchObject({ step: "ready", bot: QUIZZY });
});

it("a session that can't be renewed is gone: the error, and no bearer left", async () => {
  const session = new ActivitySession(hooks);
  await session.start();
  routes.session.mockRejectedValue(new Error("refused"));
  await vi.advanceTimersByTimeAsync(HOUR - RENEW_BEFORE_MS);
  expect(session.snapshot()).toEqual({ step: "error" });
  expect(bearer()).toBe(null);
});

it("a 401 renews the session once; another 401 right after a renewal is a fault, not an ending", async () => {
  const session = new ActivitySession(hooks);
  configureApi({ onUnauthorized: session.lost });
  await session.start();
  session.lost();
  session.lost();
  await vi.advanceTimersByTimeAsync(0);
  expect(routes.session).toHaveBeenCalledTimes(2);
  expect(session.snapshot()).toMatchObject({ step: "ready" });
  session.lost();
  expect(session.snapshot()).toEqual({ step: "error" });
});

it("a refused sign-in is the error; Try again starts from the sign-in again", async () => {
  const session = new ActivitySession(hooks);
  discord.authorize.mockRejectedValueOnce(new Error("closed"));
  await session.start();
  expect(session.snapshot()).toEqual({ step: "error" });
  expect(routes.session).not.toHaveBeenCalled();
  await session.start();
  expect(session.snapshot()).toMatchObject({ step: "ready", bot: MOCHI });
});

it("an older start that answers late changes nothing", async () => {
  let release!: () => void;
  routes.session.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(answer(QUIZZY)); }));
  const session = new ActivitySession(hooks);
  const first = session.start();
  await vi.advanceTimersByTimeAsync(0);
  await session.start();
  release();
  await first;
  expect(session.snapshot()).toMatchObject({ step: "ready", bot: MOCHI });
});
