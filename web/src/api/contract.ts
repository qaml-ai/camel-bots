import type { ChatSnapshot } from "@camelai/run/chat";
import type {
  Activity, Bot, BotFile, BotPatch, CheckResult, Channel, Guild, LiveMessage, LogLine, Me, Page, PreviewRequest, PreviewResult, Version,
} from "./types";

/** The builder chat: the part of `@camelai/run/chat`'s AgentChat the UI uses, so the mock can stand in for it. */
export interface BuilderChat {
  getSnapshot(): ChatSnapshot;
  subscribe(listener: () => void): () => void;
  send(text: string): Promise<unknown>;
  stop(): Promise<void>;
  destroy(): void;
}

/** Everything the web app asks of the server; `real.ts` calls it, `mock.ts` imitates it. */
export interface Api {
  mode: "mock" | "real";
  /** null when signed out. */
  me(): Promise<Me | null>;
  signIn(): void;
  signOut(): Promise<void>;
  guilds(): Promise<Guild[]>;
  channels(guildId: string): Promise<Channel[]>;

  bots(): Promise<Bot[]>;
  bot(id: string): Promise<Bot>;
  createBot(input: { name: string; description: string }): Promise<Bot>;
  updateBot(id: string, patch: BotPatch): Promise<Bot>;
  deleteBot(id: string): Promise<void>;

  files(id: string): Promise<BotFile[]>;
  file(id: string, path: string): Promise<string>;
  saveFile(id: string, path: string, content: string): Promise<void>;
  check(id: string): Promise<CheckResult>;

  preview(id: string, request: PreviewRequest): Promise<PreviewResult>;
  resetPreview(id: string): Promise<void>;

  versions(id: string): Promise<Version[]>;
  /** Releases a version, or bundles the draft into a new one when none is given. */
  release(id: string, version?: number): Promise<Version>;
  rollback(id: string, version: number): Promise<Version>;

  installUrl(id: string, guildId: string): Promise<string>;
  bind(id: string, guildId: string, channelId: string): Promise<Bot>;
  unbind(id: string, guildId: string, channelId: string): Promise<void>;

  events(id: string, cursor?: string): Promise<Page<Activity>>;
  logs(id: string, cursor?: string): Promise<Page<LogLine>>;
  /** Streams the bot's events and logs; returns the unsubscribe. */
  live(id: string, onMessage: (message: LiveMessage) => void): () => void;
  exportUrl(id: string): string;

  builder(id: string): Promise<BuilderChat>;
}
