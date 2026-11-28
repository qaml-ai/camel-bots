/**
 * `/camel`: the shared camel app's own command, beside its bots' per-guild commands (commands.ts). One global command
 * whose subcommands are modules (`/camel add`, `/camel remove`, …): each brings its definition, what it does, and its
 * autocomplete. Bot names can't be "camel" (RESERVED_NAMES), and CommandRegistrar only diffs guild commands, so the two
 * never meet.
 *
 * Contexts and permissions are per top-level command, not per subcommand: `/camel` is usable in servers, in the
 * bot's DMs, and in any DM once someone adds camel to their apps (a user install), with no default_member_permissions
 * (that would hide every subcommand from everyone without them), so a subcommand that needs a server or a permission
 * checks for itself (`invocation.permissions`).
 *
 * Every answer is private (ephemeral). A subcommand that answers within the time budget answers directly; a slower one
 * gets a private "thinking…" and its answer edits it.
 */

import type { Snowflake } from "../../types.ts";
import { InteractionType, MessageFlags, OptionType, ResponseType, THREAD_TYPES, type RawApplicationCommand, type RawCommandOption, type RawCommandOptionDef, type RawInteraction } from "../api.ts";
import { canonical } from "../commands.ts";
import type { DiscordRest } from "../rest.ts";

export const CAMEL = "camel";

/** Who ran a subcommand, where, and with what. */
export interface CamelInvocation {
  interaction: RawInteraction;
  /** The Discord user (their camel bots user, when they have one, has the same id). `avatar`: Discord's hash, or null. */
  user: { id: Snowflake; name: string; avatar: string | null };
  /** Null in DMs. */
  guild: Snowflake | null;
  /** The channel it ran in; in a thread, the thread's channel (bots are bound to channels, not threads). */
  channel: Snowflake | null;
  /** The member's permissions in that channel (null in DMs). */
  permissions: bigint | null;
  /** The shared app's own permissions there (null in DMs, or when Discord didn't say). */
  appPermissions: bigint | null;
  options: Record<string, string | number | boolean>;
}

/** A private answer: text, and optionally components (a link button, say). */
export type CamelReply = string | { content: string; components?: unknown[] };

export interface CamelSubcommand {
  /** Its definition, as a SUB_COMMAND option of `/camel`. */
  def: RawCommandOptionDef;
  run(invocation: CamelInvocation): Promise<CamelReply>;
  /** Choices for the option being typed (at most 25 are sent). */
  autocomplete?(invocation: CamelInvocation, focused: { name: string; value: string }): Promise<Array<{ name: string; value: string }>>;
}

export interface CamelCommandDef {
  type: 1;
  name: typeof CAMEL;
  description: string;
  options: RawCommandOptionDef[];
  /** 0: servers, 1: the bot's DMs, 2: other DMs and group DMs (with camel added to the user's apps). */
  contexts: number[];
  /** 0: installed to a server; 1: to a user (their apps), so /camel create and camel-builder's DMs work anywhere. */
  integration_types: number[];
}

export function camelCommand(subcommands: readonly CamelSubcommand[]): CamelCommandDef {
  return {
    type: 1,
    name: CAMEL,
    description: "camel bots: build bots, and add them to channels",
    options: subcommands.map(sub => sub.def),
    contexts: [0, 1, 2],
    integration_types: [0, 1],
  };
}

/**
 * Make the app's global `/camel` match `subcommands`: created when missing, edited when it differs, left alone when it
 * matches (so every node can run this as it starts). The app's other global commands, if any, are not touched.
 */
export async function syncCamelCommand(rest: DiscordRest, applicationId: Snowflake, subcommands: readonly CamelSubcommand[]): Promise<"created" | "updated" | "unchanged"> {
  const desired = camelCommand(subcommands);
  const path = `/applications/${applicationId}/commands`;
  const current = ((await rest.get<Array<RawApplicationCommand & { integration_types?: number[] | null }>>(path)) ?? []).find(command => command.name === CAMEL && (command.type ?? 1) === 1);
  if (!current) {
    await rest.post(path, { body: desired });
    return "created";
  }
  const key = (def: { name: string; description: string; options?: RawCommandOptionDef[]; contexts?: number[] | null; integration_types?: number[] | null; default_member_permissions?: string | null }) =>
    JSON.stringify([canonical(def), [...(def.contexts ?? [])].sort(), [...(def.integration_types ?? [])].sort(), def.default_member_permissions ?? null]);
  if (key(current) === key(desired)) return "unchanged";
  await rest.patch(`${path}/${current.id}`, { body: { ...desired, default_member_permissions: null } });
  return "updated";
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const message = (reply: CamelReply) => {
  const { content, components } = typeof reply === "string" ? { content: reply, components: undefined } : reply;
  return { content, ...(components ? { components } : {}), flags: MessageFlags.EPHEMERAL, allowed_mentions: { parse: [] } };
};

export const CAMEL_FAILED = "Something went wrong. Try again in a moment.";

/** The member's permissions bits, as an interaction carries them. */
function permissionsOf(interaction: RawInteraction): bigint | null {
  const raw = interaction.member?.permissions;
  return interaction.guild_id && raw && /^\d+$/.test(raw) ? BigInt(raw) : null;
}

function invocationOf(interaction: RawInteraction, options: RawCommandOption[]): CamelInvocation | null {
  const raw = interaction.member?.user ?? interaction.user;
  if (!raw) return null;
  const channel = interaction.channel;
  const values: Record<string, string | number | boolean> = {};
  for (const option of options) if (option.value !== undefined) values[option.name] = option.value;
  return {
    interaction,
    user: { id: raw.id, name: interaction.member?.nick || raw.global_name || raw.username, avatar: raw.avatar ?? null },
    guild: interaction.guild_id ?? null,
    channel: channel?.type !== undefined && THREAD_TYPES.has(channel.type) && channel.parent_id ? channel.parent_id : (interaction.channel_id ?? channel?.id ?? null),
    permissions: permissionsOf(interaction),
    appPermissions: interaction.guild_id && interaction.app_permissions && /^\d+$/.test(interaction.app_permissions) ? BigInt(interaction.app_permissions) : null,
    options: values,
  };
}

/**
 * The `/camel` part of the shared app's interactions endpoint: null for anything that isn't `/camel` (or its
 * autocomplete), which the endpoint routes to bots as before. Called after the request's signature is verified.
 */
export function createCamelHandler(options: {
  subcommands: readonly CamelSubcommand[];
  rest: DiscordRest;
  /** How long a subcommand may take before it answers through a deferral instead. */
  budgetMs?: number;
  onError?: (error: unknown) => void;
  /**
   * Work that goes on after the answer (a slow subcommand's late reply, an autocomplete past the budget), for a host
   * whose request closes its database pool once it ends (a Cloudflare Worker) to keep it open until that work is done.
   */
  onBackground?: (promise: Promise<unknown>) => void;
}): (interaction: RawInteraction) => Promise<Response | null> {
  const budget = options.budgetMs ?? 2000;
  const onError = options.onError ?? (error => console.error(JSON.stringify({ type: "camel_command_failed", error: error instanceof Error ? error.message : String(error) })));
  const byName = new Map(options.subcommands.map(sub => [sub.def.name, sub]));

  return async interaction => {
    if (interaction.data?.name !== CAMEL || (interaction.type !== InteractionType.APPLICATION_COMMAND && interaction.type !== InteractionType.AUTOCOMPLETE)) return null;
    const top = interaction.data.options?.[0];
    const sub = top?.type === OptionType.SUB_COMMAND ? byName.get(top.name) : undefined;
    const invocation = sub && invocationOf(interaction, top!.options ?? []);

    if (interaction.type === InteractionType.AUTOCOMPLETE) {
      const focused = top?.options?.find(option => option.focused);
      let choices: Array<{ name: string; value: string }> = [];
      // Within the budget too (Discord waits 3 s for these as well): no choices when the database is slower than that.
      if (sub?.autocomplete && invocation && focused) {
        let timer: NodeJS.Timeout | undefined;
        try {
          const found = sub.autocomplete(invocation, { name: focused.name, value: String(focused.value ?? "") });
          options.onBackground?.(found.catch(() => {}));
          const withinBudget = await Promise.race([found, new Promise<null>(resolve => (timer = setTimeout(resolve, budget, null)))]);
          choices = (withinBudget ?? []).slice(0, 25);
        } catch (error) { onError(error); }
        finally { clearTimeout(timer); }
      }
      return json({ type: ResponseType.AUTOCOMPLETE_RESULT, data: { choices: choices.map(choice => ({ name: choice.name.slice(0, 100), value: choice.value.slice(0, 100) })) } });
    }

    if (!sub || !invocation) return json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: message("That command isn't available any more. Discord may still be catching up; try again in a minute.") });
    const running = sub.run(invocation).catch((error): CamelReply => {
      onError(error);
      return CAMEL_FAILED;
    });
    let timer: NodeJS.Timeout | undefined;
    const reply = await Promise.race([running, new Promise<null>(resolve => (timer = setTimeout(resolve, budget, null)))]);
    clearTimeout(timer);
    if (reply !== null) return json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: message(reply) });
    // Too slow to answer now: a private "thinking…", edited with the answer.
    const edit = running.then(late => {
      const { flags: _flags, ...body } = message(late);
      return options.rest.patch(`/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, { dm: !interaction.guild_id, dmSource: { kind: "notice", notice: `camel_${sub.def.name}`, person: invocation.user.id }, auth: false, body });
    }).catch(onError);
    options.onBackground?.(edit);
    return json({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: MessageFlags.EPHEMERAL } });
  };
}
