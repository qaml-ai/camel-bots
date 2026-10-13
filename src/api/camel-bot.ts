import type { DiscordRest } from "../discord/index.ts";
import { avatarUrl } from "./apps.ts";

/**
 * camelBot: the shared app's own Discord user, as Discord shows it wherever a Camel bot's look doesn't (DMs, other
 * servers, Discord's add screen), and what a look falls back to for a banner or About me it lacks: its name, its tag
 * (`camelBot#8972`), picture, banner and About me. Read with the shared app's token (GET /users/@me, and the app's
 * description for its About me when the user has none), kept an hour; a failure is tried again after a minute.
 */

export interface CamelBotView {
  name: string;
  tag: string;
  avatarUrl: string | null;
  bannerUrl: string | null;
  bio: string | null;
}

const KEEP_MS = 60 * 60_000;
const RETRY_MS = 60_000;
const cdn = "https://cdn.discordapp.com";

interface RawSelf { id: string; username: string; discriminator?: string; global_name?: string | null; avatar?: string | null; banner?: string | null; bio?: string | null }

export class CamelBot {
  readonly #rest: DiscordRest;
  readonly #now: () => number;
  #kept: { view: CamelBotView; until: number } | null = null;
  #failedUntil = 0;
  #reading: Promise<CamelBotView> | null = null;

  constructor(rest: DiscordRest, now: () => number = Date.now) {
    this.#rest = rest;
    this.#now = now;
  }

  /** camelBot as Discord has it; throws while Discord can't say (the web then shows its own stand-in). */
  async view(): Promise<CamelBotView> {
    if (this.#kept && this.#kept.until > this.#now()) return this.#kept.view;
    if (this.#failedUntil > this.#now()) throw new Error("Discord didn't say who camelBot is; trying again shortly");
    this.#reading ??= this.#read().finally(() => { this.#reading = null; });
    return this.#reading;
  }

  async #read(): Promise<CamelBotView> {
    try {
      const self = await this.#rest.get<RawSelf>("/users/@me", { retries: 0 });
      const bio = self.bio?.trim() || (await this.#rest.get<{ description?: string }>("/applications/@me", { retries: 0 }).catch(() => null))?.description?.trim() || null;
      const view: CamelBotView = {
        name: self.global_name || self.username,
        tag: self.discriminator && self.discriminator !== "0" ? `${self.username}#${self.discriminator}` : self.username,
        avatarUrl: avatarUrl(self.id, self.avatar ?? null),
        bannerUrl: self.banner ? `${cdn}/banners/${self.id}/${self.banner}.png?size=600` : null,
        bio,
      };
      this.#kept = { view, until: this.#now() + KEEP_MS };
      return view;
    } catch (error) {
      this.#failedUntil = this.#now() + RETRY_MS;
      throw error;
    }
  }
}
