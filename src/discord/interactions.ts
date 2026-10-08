/**
 * The HTTP interactions endpoint: verify Discord's Ed25519 signature, answer PING, and turn slash commands, buttons,
 * selects and modal submits into `CommandEvent`s and `InteractionEvent`s for the right bot.
 *
 * Discord wants an answer within 3 s, so the response is always an immediate deferral (a "thinking…" for commands, a
 * silent ack for components) and the bot's handler runs after it; `ctx.reply` then edits or follows up through the
 * interaction webhook (see host.ts). Routing gets a small time budget: when it is done in time, unroutable interactions
 * get a precise ephemeral answer; when it isn't, the ack goes out anyway and routing finishes behind it.
 */

import type { KeyObject } from "node:crypto";
import type { CommandEvent, InteractionEvent, Snowflake } from "../types.ts";
import { InteractionType, MessageFlags, ResponseType, displayName, snowflakeTime, type RawComponent, type RawInteraction } from "./api.ts";
import { readSubcommand } from "./commands.ts";
import type { BotDirectory } from "./directory.ts";
import type { DiscordRest } from "./rest.ts";
import { parseCustomId } from "./validate.ts";
import { interactionPublicKey, verifyInteraction } from "./verify.ts";

export interface InteractionsOptions {
  /** The application's public key (hex), from the developer portal. */
  publicKey: string;
  applicationId: Snowflake;
  directory: BotDirectory;
  rest: DiscordRest;
  /** Hand the event to the bot's owner node. Runs after the ack; its promise is never awaited by the response. */
  dispatch: (event: CommandEvent | InteractionEvent) => void | Promise<void>;
  /** How long routing may take before the ack goes out without it. */
  routeBudgetMs?: number;
  maxBodyBytes?: number;
  onError?: (error: unknown) => void;
}

type Routed =
  | { ok: true; event: CommandEvent | InteractionEvent }
  | { ok: false; message: string };

export const NOT_AVAILABLE = "This command isn't available here any more.";
export const NOT_OURS = "This button doesn't belong to a camel bot.";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ephemeral = (content: string) => json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: MessageFlags.EPHEMERAL } });

/** The ack for an interaction of this type, sent before its bot runs. */
function deferral(interaction: RawInteraction): Response {
  if (interaction.type === InteractionType.APPLICATION_COMMAND) return json({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
  // A component (or a modal opened from one) acks without changing its message; replies are follow-ups.
  if (interaction.type === InteractionType.MESSAGE_COMPONENT || interaction.message) return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
  return json({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
}

export function createInteractionHandler(options: InteractionsOptions): (request: Request) => Promise<Response> {
  const key: KeyObject = interactionPublicKey(options.publicKey);
  const budget = options.routeBudgetMs ?? 1500;
  const maxBody = options.maxBodyBytes ?? 1 << 20;
  const onError = options.onError ?? ((error) => console.error("discord interaction:", error));

  const dispatch = (event: CommandEvent | InteractionEvent) => {
    Promise.resolve()
      .then(() => options.dispatch(event))
      .catch(onError);
  };

  /** When routing finished after the ack: run the bot, or tell the user through the interaction webhook. */
  const late = (interaction: RawInteraction, routed: Routed) => {
    if (routed.ok) return dispatch(routed.event);
    const hook = `/webhooks/${options.applicationId}/${interaction.token}`;
    const send =
      interaction.type === InteractionType.APPLICATION_COMMAND
        ? options.rest.patch(`${hook}/messages/@original`, { auth: false, body: { content: routed.message, allowed_mentions: { parse: [] } } })
        : options.rest.post(hook, { auth: false, body: { content: routed.message, flags: MessageFlags.EPHEMERAL, allowed_mentions: { parse: [] } } });
    send.catch(onError);
  };

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > maxBody) return new Response("too large", { status: 413 });
    const body = await request.text();
    if (Buffer.byteLength(body) > maxBody) return new Response("too large", { status: 413 });
    if (!verifyInteraction(key, request.headers.get("x-signature-ed25519"), request.headers.get("x-signature-timestamp"), body)) {
      return new Response("invalid request signature", { status: 401 });
    }
    let interaction: RawInteraction;
    try {
      interaction = JSON.parse(body) as RawInteraction;
    } catch {
      return new Response("bad json", { status: 400 });
    }
    if (interaction.type === InteractionType.PING) return json({ type: ResponseType.PONG });
    if (interaction.type === InteractionType.AUTOCOMPLETE) return json({ type: 8, data: { choices: [] } });
    if (interaction.type !== InteractionType.APPLICATION_COMMAND && interaction.type !== InteractionType.MESSAGE_COMPONENT && interaction.type !== InteractionType.MODAL_SUBMIT) {
      return new Response("unsupported interaction type", { status: 400 });
    }

    const routing = route(options.directory, interaction).catch((error): Routed => {
      onError(error);
      return { ok: false, message: "Something went wrong. Try again in a moment." };
    });
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([routing, new Promise<null>((resolve) => (timer = setTimeout(resolve, budget, null)))]);
    clearTimeout(timer);
    if (outcome === null) {
      void routing.then((routed) => late(interaction, routed));
      return deferral(interaction);
    }
    if (!outcome.ok) return ephemeral(outcome.message);
    dispatch(outcome.event);
    return deferral(interaction);
  };
}

/** Which bot an interaction is for, as the event its handler gets. */
export async function route(directory: BotDirectory, interaction: RawInteraction): Promise<Routed> {
  const rawUser = interaction.member?.user ?? interaction.user;
  const channel = interaction.channel_id ?? interaction.channel?.id;
  if (!rawUser || !channel) return { ok: false, message: NOT_AVAILABLE };
  const guild = interaction.guild_id ?? null;
  const base = {
    guild,
    channel,
    user: { id: rawUser.id, name: displayName(rawUser, interaction.member) },
    at: snowflakeTime(interaction.id),
    interaction: { id: interaction.id, token: interaction.token },
  };

  if (interaction.type === InteractionType.APPLICATION_COMMAND) {
    // Bot commands are guild commands, so they never come from DMs.
    if (!guild || !interaction.data?.name) return { ok: false, message: NOT_AVAILABLE };
    const bots = await directory.guildBots(guild);
    const bot = bots.find((b) => b.bot.name === interaction.data!.name)?.bot;
    const sub = readSubcommand(interaction.data.options);
    if (!bot || !sub) return { ok: false, message: NOT_AVAILABLE };
    await directory.setDmBot(rawUser.id, bot.id);
    const event: CommandEvent = { kind: "command", bot: bot.id, ...base, name: sub.name, options: sub.options };
    return { ok: true, event };
  }

  const parsed = parseCustomId(interaction.data?.custom_id ?? "");
  if (!parsed) return { ok: false, message: NOT_OURS };
  const bot = await directory.bot(parsed.bot);
  if (!bot) return { ok: false, message: NOT_AVAILABLE };
  if (guild && !(await directory.guildBots(guild)).some((b) => b.bot.id === bot.id)) return { ok: false, message: NOT_AVAILABLE };
  // Defense in depth: if we know which bot sent the message, it must be this one.
  if (interaction.message) {
    const sender = await directory.sentBy(channel, interaction.message.id);
    if (sender && sender !== bot.id) return { ok: false, message: NOT_OURS };
  }
  await directory.setDmBot(rawUser.id, bot.id);
  const event: InteractionEvent = {
    kind: "interaction",
    bot: bot.id,
    ...base,
    customId: parsed.id,
    ...(interaction.data?.values ? { values: interaction.data.values.map(String) } : {}),
    ...(interaction.type === InteractionType.MODAL_SUBMIT ? { fields: modalFields(bot.id, interaction.data?.components ?? []) } : {}),
    ...(interaction.message ? { message: { id: interaction.message.id } } : {}),
  };
  return { ok: true, event };
}

/** A modal's text inputs by their (un-namespaced) ids; inputs sit in action rows, or in labels in newer modals. */
function modalFields(bot: string, components: RawComponent[]): Record<string, string> {
  const fields: Record<string, string> = {};
  const visit = (c: RawComponent) => {
    if (c.custom_id && typeof c.value === "string") {
      const parsed = parseCustomId(c.custom_id);
      fields[parsed?.bot === bot ? parsed.id : c.custom_id] = c.value;
    }
    for (const child of c.components ?? []) visit(child);
    if (c.component) visit(c.component);
  };
  for (const c of components) visit(c);
  return fields;
}
