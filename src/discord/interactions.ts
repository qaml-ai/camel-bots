/**
 * The HTTP interactions endpoint: verify Discord's Ed25519 signature, answer PING, and turn slash commands, buttons,
 * selects and modal submits into `CommandEvent`s and `InteractionEvent`s for the right bot.
 *
 * Discord wants an answer within 3 s, so the response is an immediate deferral (a "thinking…" for commands, private when
 * the manifest says `ephemeral`; a silent ack for components) and the bot's handler runs after it; `ctx.reply` then
 * edits or follows up through the interaction webhook (see host.ts). A command with a manifest `modal` is answered with
 * the modal instead, without running the bot; its submit is the bot's event. Routing gets a small time budget: when it
 * is done in time, unroutable interactions get a precise ephemeral answer; when it isn't, the ack goes out anyway (a
 * public deferral) and routing finishes behind it.
 *
 * Bring-your-own apps (apps.ts) have an endpoint each, `/interactions/<application id>`, verified with their own public
 * key; their commands are top-level and everything that comes there is their one bot's (`routeApp`).
 */

import type { KeyObject } from "node:crypto";
import { ACTIVITY_BUTTON_PREFIX } from "../shared/activity.ts";
import type { BotManifest, BotModal, CommandEvent, InteractionEvent, ServerCommand, Snowflake } from "../types.ts";
import { InteractionType, MessageFlags, ResponseType, isSnowflake, person, snowflakeTime, type RawInteraction } from "./api.ts";
import { deniedCommand, findCommand, mergeServerCommands, serverCommand, modalCustomId, parseModalCustomId, readResolved, readSubcommand, readTopLevel } from "./commands.ts";
import { commandModal, modalResponse, readModalSubmit } from "./modals.ts";
import { interactionPermissions } from "./manage.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import type { DiscordRest } from "./rest.ts";
import { ValidationError, formChoices, parseCustomId, parseFormCustomId, revisionFormCustomId, withChoices } from "./validate.ts";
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
  /** The app's own `/camel` command (camel/index.ts): its response, or null for an interaction that isn't one. */
  camel?: (interaction: RawInteraction) => Promise<Response | null>;
  maxBodyBytes?: number;
  onError?: (error: unknown) => void;
  /** Track background promises (dispatch / late routing after ack) so per-request scopes keep DB pools alive until done. */
  onBackground?: (promise: Promise<unknown>) => void;
  /** Where a line for the team goes (an interaction that came late, an ack that was slow, or a form sent); default: stdout as JSON. */
  report?: (line: Record<string, unknown>) => void;
}

type Routed =
  | { ok: true; event: CommandEvent | InteractionEvent }
  | { ok: true; modal: ReturnType<typeof modalResponse> }
  | { ok: false; message: string };

export const NOT_AVAILABLE = "This command isn't available here any more.";
export const NOT_OURS = "This button doesn't belong to a camel bot.";
export const TOO_SLOW = "That took too long to open. Try again.";
export const FORM_GONE = "This form isn't available any more.";
export const FORM_CHANGED = "This form changed while it was open. Open it again.";

/**
 * Discord drops an interaction whose first response hasn't reached it within 3 s of its creation ("The application did
 * not respond"), and its webhook never exists (later replies: 404, 10015). One that reaches us this old, or whose ack
 * takes this long, is said, with the times: its id gives when Discord made it.
 */
export const LATE_INTERACTION_MS = 2000;
export const SLOW_ACK_MS = 1000;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ephemeral = (content: string) => json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: MessageFlags.EPHEMERAL } });

/** The ack for an interaction of this type, sent before its bot runs. */
function deferral(interaction: RawInteraction, ephemeral = false): Response {
  // A component (or a modal opened from one) acks without changing its message; replies are follow-ups.
  if (interaction.type === InteractionType.MESSAGE_COMPONENT || (interaction.type === InteractionType.MODAL_SUBMIT && interaction.message)) {
    return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
  }
  return json({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, ...(ephemeral ? { data: { flags: MessageFlags.EPHEMERAL } } : {}) });
}

export function createInteractionHandler(options: InteractionsOptions): (request: Request) => Promise<Response> {
  const key: KeyObject = interactionPublicKey(options.publicKey);
  const respond = responder(options);
  return (request) => respond(request, { key, applicationId: options.applicationId, route: (interaction) => route(options.directory, interaction), ...(options.camel ? { intercept: options.camel } : {}) });
}

export interface AppInteractionsOptions extends Omit<InteractionsOptions, "publicKey" | "applicationId" | "camel"> {
  /** A bring-your-own app's public key, status and bot by its application id (null: none such). */
  app: (applicationId: Snowflake) => Promise<{ publicKey: string; ready: boolean; bot: BotProfile | null } | null>;
  /** Every app's public key, read once at start (best effort): what verifies while `app` is too slow to answer. */
  publicKeys?: () => Promise<Iterable<[Snowflake, string]>>;
  /**
   * Optional plain-data cache of immutable `(applicationId -> publicKey)` shared across Worker isolate requests.
   * When present and warm, Ed25519 signature verification (and PING PONGs) run without blocking on Postgres, while
   * non-PING interactions still fetch `app(applicationId)` fresh before routing so disconnect/reassignment is immediate.
   */
  knownPublicKeys?: Map<Snowflake, string>;
  /** Answer the app's Activity buttons before a press is routed to bot code. */
  activity?: (interaction: RawInteraction, app: { id: Snowflake; bot: BotProfile }) => Promise<Response | null>;
}

export const APP_NOT_READY = "This bot's Discord app needs its owner's attention. Try again later.";

/** A press in the node's Activity namespace, including an id it will refuse as malformed. */
export function activityPressId(interaction: RawInteraction): string | null {
  const id = interaction.data?.custom_id;
  return interaction.type === InteractionType.MESSAGE_COMPONENT && typeof id === "string" && id.startsWith(ACTIVITY_BUTTON_PREFIX) ? id : null;
}

/**
 * The interactions endpoint of bring-your-own apps, `/interactions/<application id>`: each verified with its own app's
 * public key and routed to the one bot it serves. PINGs are answered whatever the app's status (Discord sends one when
 * the endpoint is set).
 *
 * The app is looked up in the database within the route budget. When the database is slower than that (a failover),
 * the request is verified with the app's last known public key (an app's key never changes) and acked, and routing
 * finishes behind the ack once the lookup answers. An app whose key this node has never seen gets a 503 instead.
 */
export function createAppInteractionHandler(options: AppInteractionsOptions): (request: Request, applicationId: string) => Promise<Response> {
  const respond = responder(options);
  const activity = options.activity;
  const budget = options.routeBudgetMs ?? 1500;
  const onError = options.onError ?? ((error) => console.error("discord interaction:", error));
  const known = options.knownPublicKeys ?? new Map<Snowflake, string>();
  const setKnownKey = (id: Snowflake, key: string) => {
    if (known.has(id)) known.delete(id);
    else if (known.size >= 4_096) {
      const oldest = known.keys().next().value;
      if (oldest !== undefined) known.delete(oldest);
    }
    known.set(id, key);
  };
  if (options.publicKeys) {
    void options.publicKeys().then((keys) => { for (const [id, key] of keys) if (!known.has(id)) setKnownKey(id, key); }).catch(onError);
  }
  return async (request, applicationId) => {
    const received = Date.now();
    if (!isSnowflake(applicationId)) return new Response("unknown application", { status: 404 });
    // Only take the fast path when an explicit isolate `knownPublicKeys` cache is provided (Cloudflare Workers);
    // Node's internal `known` fallback map preserves the original `Promise.race([lookup, budget])` stall telemetry.
    const cachedKey = options.knownPublicKeys?.get(applicationId);
    if (cachedKey) {
      let key: KeyObject;
      try {
        key = interactionPublicKey(cachedKey);
      } catch {
        known.delete(applicationId);
        return new Response("unknown application", { status: 404 });
      }
      // Fast path: immutable Ed25519 publicKey is already warm in this isolate, so PINGs answer with 0 DB round-trips
      // and commands/components verify immediately while `app(applicationId)` is fetched fresh before routing.
      let lazyLookup: Promise<{ publicKey: string; ready: boolean; bot: BotProfile | null } | null> | undefined;
      const getApp = () => (lazyLookup ??= options.app(applicationId).then((app) => {
        if (app) setKnownKey(applicationId, app.publicKey);
        else known.delete(applicationId);
        return app;
      }));
      return respond(request, {
        key,
        applicationId,
        received,
        budgetMs: budget,
        intercept: activity && (async interaction => {
          if (!activityPressId(interaction)) return null;
          const app = await getApp();
          return app?.ready && app.bot ? activity(interaction, { id: applicationId, bot: app.bot }) : null;
        }),
        route: async (interaction) => {
          const app = await getApp();
          if (!app) return { ok: false, message: NOT_AVAILABLE };
          if (!app.ready || !app.bot) return { ok: false, message: APP_NOT_READY };
          return routeApp(options.directory, app.bot, interaction);
        },
      });
    }
    const lookup = options.app(applicationId).then((app) => {
      if (app) setKnownKey(applicationId, app.publicKey);
      else known.delete(applicationId);
      return app;
    });
    let timer: NodeJS.Timeout | undefined;
    const found = await Promise.race([lookup.then((app) => ({ app }), () => null), new Promise<null>((resolve) => (timer = setTimeout(resolve, budget, null)))]);
    clearTimeout(timer);
    if (found && !found.app) return new Response("unknown application", { status: 404 });
    const publicKey = found ? found.app!.publicKey : known.get(applicationId);
    if (!publicKey) {
      lookup.catch(onError);
      return new Response("database unavailable", { status: 503, headers: { "retry-after": "1" } });
    }
    let key: KeyObject;
    try {
      key = interactionPublicKey(publicKey);
    } catch {
      return new Response("unknown application", { status: 404 });
    }
    return respond(request, {
      key,
      applicationId,
      received,
      // What the lookup left of the budget (none when it missed it: the ack goes out now).
      budgetMs: Math.max(0, budget - (Date.now() - received)),
      ...(found ? {} : { lookupMs: Date.now() - received }),
      intercept: activity && (async interaction => {
        // Only an Activity press needs the app before its ack. Other interactions keep their route budget.
        if (!activityPressId(interaction)) return null;
        const app = found ? found.app! : await lookup;
        return app?.ready && app.bot ? activity(interaction, { id: applicationId, bot: app.bot }) : null;
      }),
      route: async (interaction) => {
        // In time, the app as it was found; late (or failed), as the lookup answers, behind the ack.
        const app = found ? found.app! : await lookup;
        if (!app) return { ok: false, message: NOT_AVAILABLE };
        if (!app.ready || !app.bot) return { ok: false, message: APP_NOT_READY };
        return routeApp(options.directory, app.bot, interaction);
      },
    });
  };
}

/** Read a request body as UTF-8 without buffering more than `maxBody` bytes (including chunked requests). */
async function readInteractionBody(request: Request, maxBody: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBody) return null;
  }
  if (request.body === undefined && typeof request.text === "function") {
    const body = await request.text();
    return Buffer.byteLength(body) > maxBody ? null : body;
  }
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBody) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Verify, answer PING, route within the time budget, and ack: shared by the shared app's endpoint and the apps'. */
function responder(options: Omit<InteractionsOptions, "publicKey" | "applicationId">) {
  const budget = options.routeBudgetMs ?? 1500;
  const maxBody = options.maxBodyBytes ?? 1 << 20;
  const onError = options.onError ?? ((error) => console.error("discord interaction:", error));
  const report = options.report ?? ((line) => console.log(JSON.stringify(line)));

  const dispatch = (event: CommandEvent | InteractionEvent): Promise<void> => {
    let work: Promise<void>;
    try {
      work = Promise.resolve(options.dispatch(event)).catch(onError);
    } catch (error) {
      onError(error);
      work = Promise.resolve();
    }
    options.onBackground?.(work);
    return work;
  };

  /** When routing finished after the (public) ack: run the bot, or tell the user through the interaction webhook. */
  const late = (applicationId: Snowflake, interaction: RawInteraction, routed: Routed): Promise<void> => {
    if (routed.ok && "event" in routed) {
      routed.event.interaction.ephemeral = false;
      return dispatch(routed.event);
    }
    // A modal can only be the first response, which has gone out.
    const message = routed.ok ? TOO_SLOW : routed.message;
    const hook = `/webhooks/${applicationId}/${interaction.token}`;
    const send =
      interaction.type === InteractionType.MESSAGE_COMPONENT || interaction.message
        ? options.rest.post(hook, { auth: false, body: { content: message, flags: MessageFlags.EPHEMERAL, allowed_mentions: { parse: [] } } })
        : options.rest.patch(`${hook}/messages/@original`, { auth: false, body: { content: message, allowed_mentions: { parse: [] } } });
    return send.then(() => undefined, onError);
  };

  type Target = {
    key: KeyObject;
    applicationId: Snowflake;
    route: (interaction: RawInteraction) => Promise<Routed>;
    /** Interactions answered before routing to bots (`/camel`): a response, or null to route as usual. */
    intercept?: (interaction: RawInteraction) => Promise<Response | null>;
    /** When the request arrived (default: now), and how long routing may take (default: the route budget). */
    received?: number;
    budgetMs?: number;
    /** How long the app's lookup took, when it missed the budget (the ack went out without it). */
    lookupMs?: number;
  };

  return async (request: Request, target: Target): Promise<Response> => {
    const received = target.received ?? Date.now();
    const seen: { interaction?: RawInteraction; form?: string } = {};
    const response = await answer(request, target, seen);
    const interaction = seen.interaction;
    if (interaction && interaction.type !== InteractionType.PING && isSnowflake(interaction.id)) {
      const ageMs = received - snowflakeTime(interaction.id);
      const ackMs = Date.now() - received;
      if (ageMs >= LATE_INTERACTION_MS || ackMs >= SLOW_ACK_MS || target.lookupMs !== undefined) {
        report({ type: "interaction_late", app: target.applicationId, interaction: interaction.id, interactionType: interaction.type, ageMs, ackMs, status: response.status, ...(target.lookupMs !== undefined ? { lookupMs: target.lookupMs } : {}) });
      }
      // A form opens without running the bot, so it leaves no event: this line is the only trace that it was sent.
      if (seen.form) report({ type: "interaction_form", app: target.applicationId, interaction: interaction.id, interactionType: interaction.type, form: seen.form, ageMs, ackMs });
    }
    return response;
  };

  async function answer(request: Request, target: Target, seen: { interaction?: RawInteraction; form?: string }): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    const body = await readInteractionBody(request, maxBody);
    if (body === null) return new Response("too large", { status: 413 });
    if (!verifyInteraction(target.key, request.headers.get("x-signature-ed25519"), request.headers.get("x-signature-timestamp"), body)) {
      return new Response("invalid request signature", { status: 401 });
    }
    let interaction: RawInteraction;
    try {
      interaction = JSON.parse(body) as RawInteraction;
    } catch {
      return new Response("bad json", { status: 400 });
    }
    seen.interaction = interaction;
    if (interaction.type === InteractionType.PING) return json({ type: ResponseType.PONG });
    if (target.intercept) {
      const answered = await target.intercept(interaction).catch((error) => {
        onError(error);
        return ephemeral("Something went wrong. Try again in a moment.");
      });
      if (answered) return answered;
    }
    if (interaction.type === InteractionType.AUTOCOMPLETE) return json({ type: ResponseType.AUTOCOMPLETE_RESULT, data: { choices: [] } });
    if (interaction.type !== InteractionType.APPLICATION_COMMAND && interaction.type !== InteractionType.MESSAGE_COMPONENT && interaction.type !== InteractionType.MODAL_SUBMIT) {
      return new Response("unsupported interaction type", { status: 400 });
    }

    const routing = target.route(interaction).catch((error): Routed => {
      onError(error);
      return { ok: false, message: "Something went wrong. Try again in a moment." };
    });
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([routing, new Promise<null>((resolve) => (timer = setTimeout(resolve, target.budgetMs ?? budget, null)))]);
    clearTimeout(timer);
    if (outcome === null) {
      const lateWork = routing.then((routed) => late(target.applicationId, interaction, routed));
      options.onBackground?.(lateWork);
      return deferral(interaction);
    }
    if (!outcome.ok) return ephemeral(outcome.message);
    if ("modal" in outcome) {
      seen.form = outcome.modal.data.custom_id;
      return json(outcome.modal);
    }
    dispatch(outcome.event);
    return deferral(interaction, outcome.event.interaction.ephemeral);
  }
}

/**
 * Whether an interaction ran through the user's own install of the app, not one where it ran (Discord names only the
 * user's install, "1", among the installs that let it run): a server the app isn't in, another DM or a group DM. Never
 * the DM with the app's own bot (context 1): the app is there whichever installs Discord names (a tap on a button the
 * bot sent there can name only the user's), and its handler may do all it can elsewhere.
 */
export const byUserInstall = (interaction: RawInteraction) => {
  const owners = interaction.authorizing_integration_owners;
  return !!owners && owners["1"] !== undefined && owners["0"] === undefined && interaction.context !== 1;
};

/**
 * What every event of an interaction carries; null when it has no user or channel. `own`: a bring-your-own app's,
 * whose events say when they ran through someone's own install (`context: "user"`); the shared app's bots are never
 * user-installed (camelBot's own user install is /camel's, src/discord/camel).
 */
function eventBase(interaction: RawInteraction, own = false) {
  const rawUser = interaction.member?.user ?? interaction.user;
  const channel = interaction.channel_id ?? interaction.channel?.id;
  if (!rawUser || !channel) return null;
  return {
    guild: interaction.guild_id ?? null,
    channel,
    user: person(rawUser, interaction.member, interaction.guild_id),
    at: snowflakeTime(interaction.id),
    interaction: { id: interaction.id, token: interaction.token },
    ...(own && byUserInstall(interaction) ? { context: "user" as const } : {}),
  };
}

/**
 * Which part of a bring-your-own app's bot an interaction is for. Its commands are top-level (`/roll`), and every
 * component and modal of the app must be its bot's: nothing else can have made them.
 */
export async function routeApp(directory: BotDirectory, bot: BotProfile, interaction: RawInteraction): Promise<Routed> {
  const base = eventBase(interaction, true);
  if (!base) return { ok: false, message: NOT_AVAILABLE };
  if (interaction.type === InteractionType.APPLICATION_COMMAND) {
    const read = readTopLevel(interaction.data?.name, interaction.data?.options, interaction.data?.resolved);
    const manifest = read && (await directory.manifest(bot.id));
    const page = read && manifest && interaction.guild_id && !read.group
      ? (await pageCommands(directory, bot.id, interaction.guild_id, manifest)).find(command => command.name === read.name) : undefined;
    const command = interaction.data?.guild_id
      ? interaction.data.guild_id === interaction.guild_id ? page : undefined
      : read && manifest?.commands?.find((c) => c.name === read.name && c.group === read.group);
    if (!read || !manifest || !command) {
      // Guild commands belong to this bot only when this server's saved page set names them.
      console.log(JSON.stringify({
        type: "app_command_unknown", bot: bot.id, command: interaction.data?.name ?? null, group: read?.group ?? null, released: !!manifest,
        registered: interaction.data?.guild_id ? "guild" : "global",
      }));
      return { ok: false, message: NOT_AVAILABLE };
    }
    // Through someone's own install only a command that says so (`userInstall`), and in a DM only one that says so
    // (`dms`, or `userInstall`, which is in DMs too), whatever Discord still has registered.
    if (base.context === "user" && command.userInstall !== true) return { ok: false, message: NOT_AVAILABLE };
    if (!interaction.guild_id && command.dms !== true && command.userInstall !== true) return { ok: false, message: NOT_AVAILABLE };
    const denied = deniedCommand(command, interaction.member);
    if (denied) return { ok: false, message: denied };
    if (command.modal) return openCommand(directory, bot.id, base.guild, manifest, command, command === page);
    const resolved = readResolved(interaction.data?.resolved, interaction.guild_id);
    return {
      ok: true,
      event: {
        kind: "command", bot: bot.id, ...base, interaction: { ...base.interaction, ephemeral: command.ephemeral === true }, name: read.name, ...(read.group ? { group: read.group } : {}),
        options: command === page ? {} : read.options, ...(command !== page && resolved ? { resolved } : {}),
      },
    };
  }
  const modal = interaction.type === InteractionType.MODAL_SUBMIT ? parseModalCustomId(interaction.data?.custom_id ?? "") : null;
  if (modal) {
    if (modal.bot !== bot.id) return { ok: false, message: NOT_OURS };
    return commandSubmit(directory, bot.id, base, interaction, modal.command, modal.group);
  }
  const customId = interaction.data?.custom_id ?? "";
  const owner = parseFormCustomId(customId)?.bot ?? parseCustomId(customId)?.bot;
  if (owner !== bot.id) return { ok: false, message: NOT_OURS };
  return component(directory, bot.id, base, interaction);
}

/**
 * Which bot of the shared app an interaction is for, as the event its handler gets. Using a bot in a server never
 * changes who the person talks to in their DM with the app (dm-chat.ts). A component's custom id must be a bot's
 * (`b:` or `f:`, validate.ts): anything else, camelBot's own `dm:` and `cb:` buttons among them, is refused here
 * (NOT_OURS), so no bot gets one. A bot's Chat in DMs button (`dm:c:`) reaches it only through dm-chat.ts, which the
 * node asks first (`dmButtonEvent`).
 */
export async function route(directory: BotDirectory, interaction: RawInteraction): Promise<Routed> {
  const base = eventBase(interaction);
  if (!base) return { ok: false, message: NOT_AVAILABLE };
  const { guild, channel } = base;

  if (interaction.type === InteractionType.APPLICATION_COMMAND) {
    // Bot commands are guild commands, so they never come from DMs.
    if (!guild || !interaction.data?.name) return { ok: false, message: NOT_AVAILABLE };
    const bots = await directory.guildBots(guild);
    const bot = bots.find((b) => b.bot.name === interaction.data!.name)?.bot;
    const sub = readSubcommand(interaction.data.options, interaction.data.resolved);
    if (!bot || !sub) return { ok: false, message: NOT_AVAILABLE };
    const manifest = await directory.manifest(bot.id);
    const page = manifest && !sub.group ? (await pageCommands(directory, bot.id, guild, manifest)).find(command => command.name === sub.name) : undefined;
    const command = manifest?.commands?.find((c) => c.name === sub.name && c.group === sub.group) ?? page;
    // A removed page command, or one saved only in another server, must not fall through to the bot's handler.
    if (manifest && !command) return { ok: false, message: NOT_AVAILABLE };
    // A subcommand's `requires` is only ours to check: Discord hides the shared app's commands as a whole.
    const denied = command && deniedCommand(command, interaction.member);
    if (denied) return { ok: false, message: denied };
    if (manifest && command?.modal) return openCommand(directory, bot.id, guild, manifest, command, command === page);
    const resolved = readResolved(interaction.data.resolved, interaction.guild_id);
    const event: CommandEvent = {
      kind: "command", bot: bot.id, ...base, interaction: { ...base.interaction, ephemeral: command?.ephemeral === true }, name: sub.name, ...(sub.group ? { group: sub.group } : {}),
      options: command && command === page ? {} : sub.options, ...(command !== page && resolved ? { resolved } : {}),
    };
    return { ok: true, event };
  }

  const modal = interaction.type === InteractionType.MODAL_SUBMIT ? parseModalCustomId(interaction.data?.custom_id ?? "") : null;
  if (modal) {
    const bot = await directory.bot(modal.bot);
    if (!bot || (guild && !(await directory.guildBots(guild)).some((b) => b.bot.id === bot.id))) return { ok: false, message: NOT_AVAILABLE };
    return commandSubmit(directory, bot.id, base, interaction, modal.command, modal.group);
  }

  const customId = interaction.data?.custom_id ?? "";
  const owner = parseFormCustomId(customId)?.bot ?? parseCustomId(customId)?.bot;
  if (!owner) return { ok: false, message: NOT_OURS };
  const bot = await directory.bot(owner);
  if (!bot) return { ok: false, message: NOT_AVAILABLE };
  if (guild && !(await directory.guildBots(guild)).some((b) => b.bot.id === bot.id)) return { ok: false, message: NOT_AVAILABLE };
  // Defense in depth: if we know which bot sent the message, it must be this one.
  if (interaction.message) {
    const sender = await directory.sentBy(channel, interaction.message.id);
    if (sender && sender !== bot.id) return { ok: false, message: NOT_OURS };
  }
  return component(directory, bot.id, base, interaction);
}

/**
 * A click on a bot's Chat in DMs button (validate.ts `dmButtonCustomId`), as its event once dm-chat.ts has opened the
 * person's DM talking to it: its own id, and `dmOpened`. Null when the interaction has no user or channel.
 */
export function dmButtonEvent(interaction: RawInteraction, bot: string, customId: string): InteractionEvent | null {
  const base = eventBase(interaction);
  if (!base) return null;
  const permissions = base.guild ? interactionPermissions(interaction.member?.permissions) : undefined;
  return { kind: "interaction", bot, ...base, ...(permissions !== undefined ? { permissions } : {}), customId, ...(interaction.message ? { message: { id: interaction.message.id } } : {}), dmOpened: true };
}

type Base = NonNullable<ReturnType<typeof eventBase>>;

async function pageCommands(directory: BotDirectory, bot: string, guild: string, manifest: BotManifest) {
  const row = await directory.serverCommands?.read(bot, guild);
  return mergeServerCommands(manifest, row?.commands ?? []).commands.map(serverCommand);
}

async function openCommand(directory: BotDirectory, bot: string, guild: string | null, manifest: BotManifest,
  command: NonNullable<BotManifest["commands"]>[number], page: boolean): Promise<Routed> {
  const row = page && guild ? await directory.serverCommands?.get(bot, guild)
    : await storedFormRow(directory, bot, guild, command.modal);
  if (page) {
    // The routing cache can predate this row. Bind the command, form and revision to the same fresh read.
    const fresh = mergeServerCommands(manifest, row?.commands ?? []).commands.find(entry => entry.name === command.name);
    if (!fresh?.form || !row) return { ok: false, message: NOT_AVAILABLE };
    command = serverCommand(fresh);
  }
  if (typeof command.modal === "string" && row && (Object.hasOwn(row.forms, command.modal) || page)) {
    const id = command.group ? `${command.group} ${command.name}` : command.name;
    return openStored(bot, command.modal, row.revision, id, commandModal(manifest, command.modal, row.forms));
  }
  return opened(modalCustomId(bot, command.name, command.group), commandModal(manifest, command.modal));
}

/** Cache absent forms too; only a stored name needs a fresh revision when opening. */
async function storedFormRow(directory: BotDirectory, bot: string, guild: string | null, name: unknown) {
  if (!guild || typeof name !== "string") return null;
  const cached = await directory.serverCommands?.read(bot, guild);
  return cached && Object.hasOwn(cached.forms, name) ? directory.serverCommands?.get(bot, guild) : null;
}

function openStored(bot: string, name: string, revision: number, id: string, modal: BotModal | undefined, choices: string[] = []): Routed {
  try {
    const customId = revisionFormCustomId(bot, name, revision, id);
    const withValues = choices.length ? withChoices(customId, choices) : customId;
    if (!withValues) return { ok: false, message: "This form's button id and choices are too long. Shorten the button's customId or its values." };
    return opened(withValues, modal);
  } catch (error) {
    if (error instanceof ValidationError) return { ok: false, message: "This form's command or button id is too long. Shorten its name or customId." };
    throw error;
  }
}

/** Open a form (the interaction's first answer); one its version no longer has is gone. */
function opened(customId: string, modal: BotModal | undefined): Routed {
  if (!modal) return { ok: false, message: FORM_GONE };
  try {
    return { ok: true, modal: modalResponse(customId, modal) };
  } catch (error) {
    // A release's forms were checked; one that isn't fine anyway is never sent to Discord half-made.
    if (error instanceof ValidationError) return { ok: false, message: FORM_GONE };
    throw error;
  }
}

/**
 * A command's form, submitted: private when the command is; refused to whoever may no longer use it. Its event's
 * customId is the command's name (prefixed with / for a page command), and `group` its group's.
 */
async function commandSubmit(directory: BotDirectory, bot: string, base: Base, interaction: RawInteraction, name: string, group?: string, page?: ServerCommand[]): Promise<Routed> {
  // A form opened before its id had the group names the command by name alone.
  const manifest = await directory.manifest(bot);
  const manifestCommand = findCommand(manifest?.commands, name, group, true);
  const command = manifestCommand
    ?? (base.guild && manifest && !group ? (page ? mergeServerCommands(manifest, page).commands.map(serverCommand)
      : await pageCommands(directory, bot, base.guild, manifest)).find(command => command.name === name) : undefined);
  if (page && !command) return { ok: false, message: NOT_AVAILABLE };
  const denied = command && deniedCommand(command, interaction.member);
  if (denied) return { ok: false, message: denied };
  const values = readModalSubmit(bot, interaction.data?.components ?? [], interaction.data?.resolved, interaction.guild_id);
  const permissions = base.guild ? interactionPermissions(interaction.member?.permissions) : undefined;
  return { ok: true, event: { kind: "interaction", bot, ...base, ...(permissions !== undefined ? { permissions } : {}), interaction: { ...base.interaction, ephemeral: command?.ephemeral === true }, customId: command && !manifestCommand ? "/" + name : name, ...(command?.group ? { group: command.group } : {}), ...values } };
}

/**
 * A component of the bot's (already checked as its): a button or select that opens one of the manifest's forms is
 * answered with it (a select's choices carried in the form's custom id); a form's submit carries the button's or
 * select's id, the form's name, its values, and the select's choices as `values`; anything else, its id and a select's
 * values (with who and what a member, role or channel select's ids name).
 */
async function component(directory: BotDirectory, bot: string, base: Base, interaction: RawInteraction): Promise<Routed> {
  const customId = interaction.data?.custom_id ?? "";
  const submit = interaction.type === InteractionType.MODAL_SUBMIT;
  const form = parseFormCustomId(customId, submit);
  if (form && !submit) {
    const chosen = interaction.data?.values?.map(String) ?? [];
    const row = await storedFormRow(directory, bot, base.guild, form.modal);
    if (row && Object.hasOwn(row.forms, form.modal)) return openStored(bot, form.modal, row.revision, form.id, row.forms[form.modal], chosen);
    // Existing customIds may start with digits and a colon. Escape those on manifest forms so they stay plain ids.
    if (/^(0|[1-9][0-9]*):/s.test(form.id)) return openStored(bot, form.modal, 0, form.id, (await directory.manifest(bot))?.modals?.[form.modal], chosen);
    const formId = chosen.length ? withChoices(customId, chosen) : customId;
    if (!formId) return { ok: false, message: FORM_GONE };
    return opened(formId, (await directory.manifest(bot))?.modals?.[form.modal]);
  }
  if (form?.revision !== undefined && submit) {
    const row = base.guild ? await directory.serverCommands?.get(bot, base.guild) : null;
    if (row?.revision !== form.revision) return { ok: false, message: FORM_CHANGED };
    if (!interaction.message) {
      const [first, second] = form.id.split(" ");
      const routed = await commandSubmit(directory, bot, base, interaction, second ?? first!, second ? first : undefined, row.commands);
      if (routed.ok && "event" in routed && routed.event.kind === "interaction") routed.event.modal = form.modal;
      return routed;
    }
  }
  const resolved = !submit ? readResolved(interaction.data?.resolved, interaction.guild_id) : undefined;
  const own = form ? formChoices(form.id) : null;
  const permissions = interaction.guild_id ? interactionPermissions(interaction.member?.permissions) : undefined;
  const event: InteractionEvent = {
    kind: "interaction",
    bot,
    ...base,
    ...(permissions !== undefined ? { permissions } : {}),
    customId: own?.id ?? parseCustomId(customId)!.id,
    ...(form ? { modal: form.modal } : {}),
    ...(interaction.data?.values ? { values: interaction.data.values.map(String) } : own?.values ? { values: own.values } : {}),
    ...(submit ? readModalSubmit(bot, interaction.data?.components ?? [], interaction.data?.resolved, interaction.guild_id) : {}),
    ...(resolved ? { resolved } : {}),
    ...(interaction.message ? { message: { id: interaction.message.id } } : {}),
  };
  return { ok: true, event };
}
