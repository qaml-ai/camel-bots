import type { ActivityBot, ActivityNoBots, ActivitySessionResponse } from "@shared/activity";
import { configureApi } from "@/api/runtime";
import { activityApi, type ActivityApi, type ActivityPages } from "./api";
import { connectDiscord, type DiscordLink } from "./discord";

/** What the shell shows: nothing yet, a session (its bot, or what stands in for one), or that it couldn't open. */
export type ActivityState =
  | { step: "loading" }
  | { step: "error" }
  | {
    step: "ready";
    user: ActivitySessionResponse["user"];
    guild: ActivitySessionResponse["guild"];
    empty: ActivitySessionResponse["empty"];
    /** With `empty: "no_bots"`: whether they manage the server, and their own bots here with no page. Null from an older node. */
    noBots: ActivityNoBots | null;
    /** Null with no `empty`: the person picks one. */
    bot: ActivityBot | null;
    /** The page to open first: a button's, or the picked bot's own. */
    page: string | null;
  };

/** A session is renewed this long before it ends (D9). */
export const RENEW_BEFORE_MS = 5 * 60_000;
/** A 401 this soon after a new session isn't the old one ending: something is wrong, and the shell says so. */
const LOST_AGAIN_MS = 30_000;

/**
 * The Activity's session, outside React so it starts once (StrictMode draws twice): Discord's handshake, its sign-in
 * (`authorize`, then POST /api/session with the code, then `authenticate`), and the bearer, kept in memory only and
 * renewed 5 minutes before it ends. A 401 renews it too. When a session can't be had or renewed, the shell shows
 * "Couldn't open this", and Try again starts all of it again.
 */
export class ActivitySession {
  private state: ActivityState = { step: "loading" };
  private readonly listeners = new Set<() => void>();
  private discord: Promise<DiscordLink> | null = null;
  private routes: Promise<ActivityApi> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private renewing: Promise<boolean> | null = null;
  private expiresAt = 0;
  private renewedAt = 0;
  /** Each start's number: what an older start finds out later is dropped. */
  private run = 0;

  constructor(private readonly hooks: { onReset: () => void; onRenewed: () => void; onLayout?: (pip: boolean) => void }) {
    if (typeof document !== "undefined") {
      // A timer doesn't run while the computer sleeps: on coming back, a session that is ending is renewed at once.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && this.bearerSet() && Date.now() >= this.expiresAt - RENEW_BEFORE_MS) void this.renew();
      });
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  snapshot = () => this.state;

  /** From the start: the handshake (once per page), a new session and its bot. */
  start = async () => {
    const run = ++this.run;
    clearTimeout(this.timer);
    configureApi({ bearer: null, imageKey: null });
    this.expiresAt = 0;
    this.set({ step: "loading" });
    this.hooks.onReset();
    try {
      const discord = await this.link();
      const answer = await this.newSession(discord, run);
      await discord.authenticate(answer.accessToken);
      if (run !== this.run) return;
      this.set({ step: "ready", user: answer.user, guild: answer.guild, empty: answer.empty, noBots: answer.noBots ?? null, bot: answer.bot, page: answer.page });
    } catch (error) {
      if (run !== this.run) return;
      console.warn("The Activity couldn't start", error);
      this.fail();
    }
  };

  /** A request was refused for its bearer (runtime.ts): renew, unless that just happened. */
  lost = () => {
    if (this.renewing) return;
    if (Date.now() - this.renewedAt < LOST_AGAIN_MS) this.fail();
    else void this.renew();
  };

  /** Show this bot (the picker's choice), and make it the instance's for whoever joins later. */
  choose = async (bot: string) => {
    const answer = await (await this.api()).choose(bot);
    if (this.state.step === "ready") this.set({ ...this.state, bot: answer.bot, page: answer.page });
  };

  /** The session bot's page list, and the key its images load with from now on. */
  pages = async (guild: string, bot: string): Promise<ActivityPages["pages"]> => {
    const answer = await (await this.api()).pages(guild, bot);
    if (answer.imageKey) configureApi({ imageKey: answer.imageKey });
    return answer.pages;
  };

  bots = async () => (await (await this.api()).bots()).bots;

  openLink = (url: string) => {
    void this.discord?.then(discord => discord.openLink(url)).catch(() => {});
  };

  /** A new session in place of the one ending. The bot on screen stays: a new session settles on one by itself (D3). */
  renew = (): Promise<boolean> => {
    if (this.renewing) return this.renewing;
    const run = this.run;
    this.renewing = (async () => {
      try {
        const discord = await this.link();
        const answer = await this.newSession(discord, run);
        if (run !== this.run) return false;
        const shown = this.state.step === "ready" ? this.state.bot : null;
        if (shown && answer.bot?.id !== shown.id) await (await this.api()).choose(shown.id);
        this.renewedAt = Date.now();
        this.hooks.onRenewed();
        return true;
      } catch (error) {
        if (run === this.run) {
          console.warn("The Activity's session couldn't be renewed", error);
          this.fail();
        }
        return false;
      }
    })().finally(() => { this.renewing = null; });
    return this.renewing;
  };

  private async newSession(discord: DiscordLink, run: number): Promise<ActivitySessionResponse> {
    const code = await discord.authorize();
    // Some browsers omit ancestorOrigins. Send only the HTTP(S) origins that fit the session request.
    const ancestors = Array.from(globalThis.location?.ancestorOrigins ?? [])
      .filter(origin => /^https?:\/\//.test(origin) && origin.length <= 200).slice(0, 5);
    const answer = await (await this.api()).session({ app: discord.clientId, code, instance: discord.instanceId, ...(ancestors.length ? { ancestors } : {}) });
    if (run !== this.run) throw new Error("A newer start");
    configureApi({ bearer: answer.session });
    clearTimeout(this.timer);
    // The DM card has no pages to open and needs no renewal.
    if (answer.empty === "dm") {
      this.expiresAt = 0;
      return answer;
    }
    this.expiresAt = Date.parse(answer.expiresAt) || Date.now();
    this.timer = setTimeout(() => void this.renew(), Math.max(0, this.expiresAt - RENEW_BEFORE_MS - Date.now()));
    return answer;
  }

  private fail() {
    clearTimeout(this.timer);
    configureApi({ bearer: null, imageKey: null });
    this.expiresAt = 0;
    this.set({ step: "error" });
  }

  private bearerSet() {
    return this.expiresAt > 0;
  }

  /** Discord's SDK, made once; one that failed (no answer, say) is made again by the next start. */
  private link(): Promise<DiscordLink> {
    this.discord ??= connectDiscord().then((discord) => {
      discord.onLayout(pip => this.hooks.onLayout?.(pip));
      return discord;
    }, (error: unknown) => {
      this.discord = null;
      throw error;
    });
    return this.discord;
  }

  private api(): Promise<ActivityApi> {
    this.routes ??= activityApi();
    return this.routes;
  }

  private set(next: ActivityState) {
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}
