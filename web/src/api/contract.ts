import type { ChatSnapshot } from "@camelai/run/chat";
import type {
  Activity, AppCheck, AppGuild, AppPatch, Bot, DiscordApp, BotFile, BotPatch, CheckResult, Channel, Guild, LiveMessage, LogLine, Me, Page, PreviewRequest, PreviewResult, Version,
} from "./types";

/** The chat's snapshot, and whether the conversation so far has been read: until then, no messages means not yet. */
export type BuilderSnapshot = ChatSnapshot & { loaded: boolean };

/** The builder chat: the part of `@camelai/run/chat`'s AgentChat the UI uses, so the mock can stand in for it. */
export interface BuilderChat {
  getSnapshot(): BuilderSnapshot;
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
  /** As `botId`'s own Discord app sees them, when it has one. */
  channels(guildId: string, botId?: string): Promise<Channel[]>;

  bots(): Promise<Bot[]>;
  bot(id: string): Promise<Bot>;
  createBot(input: { name: string; description: string }): Promise<Bot>;
  updateBot(id: string, patch: BotPatch): Promise<Bot>;
  deleteBot(id: string): Promise<void>;

  files(id: string): Promise<BotFile[]>;
  file(id: string, path: string): Promise<string>;
  check(id: string): Promise<CheckResult>;

  preview(id: string, request: PreviewRequest): Promise<PreviewResult>;
  resetPreview(id: string): Promise<void>;

  versions(id: string): Promise<Version[]>;
  /** A version's files, as released (404 source_not_recorded for versions released before code was kept). */
  versionFiles(id: string, version: number): Promise<BotFile[]>;
  versionFile(id: string, version: number, path: string): Promise<string>;
  /** A zip of the version's files. */
  versionDownloadUrl(id: string, version: number): string;
  /** Releases a version, or bundles the draft into a new one when none is given. */
  release(id: string, version?: number): Promise<Version>;
  /** Releases a new version made from `version`'s code, which becomes the builder's code too. */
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

  /** Bring your own Discord app: tokens go in, never come out. */
  apps(): Promise<DiscordApp[]>;
  app(appId: string): Promise<DiscordApp>;
  checkAppToken(token: string): Promise<AppCheck>;
  connectApp(token: string): Promise<DiscordApp>;
  replaceAppToken(appId: string, token: string): Promise<DiscordApp>;
  updateApp(appId: string, patch: AppPatch): Promise<DiscordApp>;
  refreshApp(appId: string): Promise<DiscordApp>;
  enableMessageContent(appId: string): Promise<DiscordApp>;
  /** The servers the app's bot is in now. */
  appGuilds(appId: string): Promise<AppGuild[]>;
  /** The link that adds the app's bot to a server (preselected when given). */
  appInstallUrl(app: DiscordApp, guildId?: string): Promise<string>;
  disconnectApp(appId: string): Promise<void>;
  /** Run the bot under one of the user's apps, or back under camel bots (null). */
  setBotApp(botId: string, appId: string | null): Promise<Bot>;
}
