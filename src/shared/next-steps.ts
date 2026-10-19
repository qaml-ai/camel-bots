/**
 * What to do once a bot is in a server, as the install's success screens say it (the web app's Add to Discord, the
 * install callback's own page): for a voice bot, how to get it into a call and talk to it, read from its released
 * manifest and code rather than assumed.
 *
 * A voice bot (`listen: true`) whose code reads no channel's messages (no `message`, `reaction`, `messageEdited` or
 * `messageDeleted` handler) needs no text channel: its commands work in every channel of a server it is in, so the
 * install adds it to all channels at once (`needsChannel` false) instead of asking for one.
 *
 * No imports: the web app imports this file too, as `@shared/next-steps` (web/vite.config.ts).
 */

/** The parts of a manifest read here (src/types.ts BotManifest). */
export interface StepsManifest {
  listen?: boolean;
  speak?: boolean;
  wakeWords?: string[];
  autoJoin?: boolean | string[];
  commands?: Array<{ name: string; description?: string; group?: string; options?: Array<{ type?: string; channelTypes?: string[] }> }>;
}

/** How people use a voice bot in a call. */
export interface VoiceUse {
  /** The command that brings it into a call, as typed (`/mochi join`), or null when its code joins by itself or none was found. */
  joinCommand: string | null;
  /** It joins by itself when someone joins a voice channel: its manifest's `autoJoin` (by default with `speak`), or a `voice` handler and no join command. */
  joinsByItself: boolean;
  /** What addresses it: its name, a longer name's first word, its wake words, as written. */
  names: string[];
  /** In a group it answers only what is addressed to it (says its name first): its manifest has `wakeWords`. */
  addressedOnly: boolean;
  /** It talks back aloud (`speak`: its realtime voice model); without, it only listens. */
  speaks: boolean;
}

/** Handlers that read what is said in a bot's channels: a bot with any of them needs channels picked. */
export const CHANNEL_HANDLERS = ["message", "reaction", "messageEdited", "messageDeleted"];

/** Whether code with these handlers reads channels (CHANNEL_HANDLERS): unknown (null) doesn't say it does. */
export const readsChannels = (handlers: readonly string[] | null | undefined) => !!handlers?.some(handler => CHANNEL_HANDLERS.includes(handler));

/**
 * Whether adding the bot asks for a text channel. Only a voice bot whose code is known (`handlers`) to read no
 * channel's messages skips it; unknown handlers (an old version) ask, as before.
 */
export function needsChannel(manifest: StepsManifest | null | undefined, handlers: readonly string[] | null | undefined): boolean {
  if (!manifest?.listen || !handlers) return true;
  return readsChannels(handlers);
}

/** A command as typed: under the bot's name on the shared app (`/mochi join`), top-level on its own app (`/join`). */
export function typedCommand(bot: { name: string; sharedApp: boolean }, command: { name: string; group?: string }): string {
  const parts = [...(bot.sharedApp ? [bot.name.trim().toLowerCase().replace(/\s+/g, "-")] : []), ...(command.group ? [command.group] : []), command.name];
  return `/${parts.join(" ").toLowerCase()}`;
}

const JOIN_NAME = /^(join|call|summon|come|vc|voice|connect|hop-?in|start)\b/;
const JOIN_TEXT = /\bjoin(s|ing)?\b|\bvoice (channel|call|chat)\b|\bcall\b/i;

/**
 * How people use the bot in a call, from its manifest and its bundled code (bot_versions.script); null when it doesn't
 * listen (`listen`). The join command: one with a voice channel option, else one named like it (join, call, summon…),
 * else one that says so ("Join your voice channel"), never a leave.
 */
export function voiceUse(bot: { name: string; sharedApp: boolean }, manifest: StepsManifest | null | undefined, script: string, handlers: readonly string[] | null | undefined): VoiceUse | null {
  if (!manifest?.listen) return null;
  const commands = (manifest.commands ?? []).filter(command => !/^(leave|stop|quit|exit|bye|disconnect)/.test(command.name));
  // Bundled code keeps the property names: `ctx.voice.join(` reads as `voice.join`. No code at hand: the manifest alone.
  const join = !script || script.includes("voice.join") ? (
    commands.find(command => command.options?.some(option => option.type === "channel" && option.channelTypes?.some(kind => kind === "voice" || kind === "stage")))
    ?? commands.find(command => JOIN_NAME.test(command.name))
    ?? commands.find(command => JOIN_TEXT.test(command.description ?? ""))
  ) : undefined;
  const name = bot.name.trim();
  const first = name.split(/\s+/)[0] ?? "";
  const names = [...new Set([name, ...(first !== name && first.length >= 3 ? [first] : []), ...(manifest.wakeWords ?? []).map(word => word.trim()).filter(Boolean)])];
  return {
    joinCommand: join ? typedCommand(bot, join) : null,
    joinsByItself: (manifest.autoJoin ?? manifest.speak === true) !== false || (!join && !!handlers?.includes("voice") && script.includes("voice.join")),
    names,
    addressedOnly: !!manifest.wakeWords?.length,
    speaks: manifest.speak === true,
  };
}

/** A name as said at the start of a sentence: "Mochi". */
const spoken = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** The checklist, in order: what someone does to get the bot into a call and talking with them. */
export function voiceChecklist(use: VoiceUse): string[] {
  const [name, ...others] = use.names;
  const called = spoken(name ?? "it");
  return [
    "Join a voice channel in that server.",
    "Check your mic isn't muted (the microphone under your name in Discord, bottom left) and you aren't deafened.",
    use.joinsByItself ? `It joins your voice channel by itself once you're in one${use.joinCommand ? ` (or type ${use.joinCommand})` : ""}.`
      : use.joinCommand
      ? `Type ${use.joinCommand} (in any channel, or the voice channel's chat): it joins the voice channel you're in. Nothing joins until you do.`
      : "Use its commands (type / in Discord) to bring it into the call.",
    use.addressedOnly
      ? `Start with its name: "${called}, …"${others.length ? ` (or ${others.map(other => `"${spoken(other)}"`).join(", ")})` : ""}. ${use.speaks ? "With others in the call it answers what's said to it, aloud." : "It hears what's said to it."}`
      : use.speaks ? `Just talk: it answers aloud when you talk to it, and stays quiet while people talk to each other.` : "Just talk: it hears everything said in the call.",
  ];
}
