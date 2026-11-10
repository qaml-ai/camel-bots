// A module's dashboard handlers (`ui` on the module) made into the bot's `ui` export: what its page (page.tsx beside
// the module's index.ts, the bot's ui/<id>.tsx) reads (`data`) and does (`methods`). compose calls uiFor once.
// - Names carry the module's id: moderation's `cases` is the bot's `moderation_cases`.
// - The server and the person come from camel's own record of the call (the handler's `who`), never from what the
//   page sent, and a handler can't declare an argument named like either.
// - Each handler says which Discord permissions it `needs`. That is checked here, before the module's code, against
//   what the person holds in that server as Discord has it at that moment. Owning or editing the bot is not a
//   permission: camel's `rights` are read only in the preview, where there is no Discord to ask.
// - Data starts without touching the database: no migration runs (a data handler may only read), and until the
//   module's tables are there and up to date the page gets the handler's `empty` answer.
// - A method starts as a tool does: every module's tables brought up to date, then the module's code with its core.
import type { CommandPermission, Manifest, PageCall, PageHandler, Ui } from "camel-bots";
import type { AnyModule, ModulePageData, ModulePageMethod, PageCaller } from "./module.ts";
import { newScope, type Scope } from "./scope.ts";
import { applyMigrations } from "./migrations.ts";
import { coreFor } from "./core.ts";
import { member } from "./people.ts";
import { errorText, joinList } from "./text.ts";

const NAME = /^[a-z][a-zA-Z0-9_]*$/;
/** camel-bots' own limit on a data or method name. */
const NAME_LENGTH = 64;
/** Arguments no handler takes: the server, and the person using the page, are `who`'s. */
const TRUSTED = /^(guild|server|user|actor|caller|viewer)(_?id)?$/i;
const SNOWFLAKE = /^\d{15,22}$/;
/** Needing one of these is "the server's managers" to camel, which then lets nobody else as far as the bot. */
const MANAGER: readonly CommandPermission[] = ["manageServer", "administrator"];
const WORDS: Partial<Record<CommandPermission, string>> = {
  administrator: "Administrator", manageServer: "Manage Server", manageRoles: "Manage Roles", manageChannels: "Manage Channels",
  manageMessages: "Manage Messages", manageThreads: "Manage Threads", manageNicknames: "Manage Nicknames", ban: "Ban Members", kick: "Kick Members",
  timeout: "Timeout Members",
};

type Op = "data" | "methods";
type Handler = ModulePageData<any> | ModulePageMethod<any>;

/** A module's handler as the bot has it: `<module id>_<name>`, with the id's - as _ (a name has none). */
const pageName = (id: string, name: string) => `${id.replace(/-/g, "_")}_${name}`;

/** Every module's page handlers as the bot's `ui`. */
export function uiFor(all: readonly AnyModule[]): Required<Ui> {
  const ui: Required<Ui> = { data: {}, methods: {} };
  const owners: Record<Op, Map<string, string>> = { data: new Map(), methods: new Map() };
  for (const module of all) {
    for (const op of ["data", "methods"] as const) {
      for (const [short, handler] of Object.entries<Handler>(module.ui?.[op] ?? {})) {
        const at = `[${module.id}] ui.${op}.${short}`;
        if (!NAME.test(short)) throw new Error(`${at}: a name is letters, digits and _, starting with a lowercase letter`);
        const name = pageName(module.id, short);
        if (name.length > NAME_LENGTH) throw new Error(`${at}: "${name}" is longer than ${NAME_LENGTH} characters: shorten the name`);
        const other = owners[op].get(name);
        if (other !== undefined) throw new Error(`${other} and ${module.id} both have a page ${op === "data" ? "data" : "method"} that comes out as "${name}": rename one`);
        owners[op].set(name, module.id);
        check(at, op, handler, module.manifest ?? {});
        ui[op][name] = { ...described(handler), run: op === "data" ? dataRun(all, module, handler as ModulePageData<any>) : methodRun(all, module, handler) };
      }
    }
  }
  return ui;
}

/**
 * What is wrong with a handler as written, thrown as the bot loads: `check` shows it before anything is published.
 * `manifest` is the module's own: it asks for what it uses, whatever else is in the bot.
 */
function check(at: string, op: Op, handler: Handler, manifest: Partial<Manifest>): void {
  if (typeof handler?.run !== "function") throw new Error(`${at}: needs a run function`);
  if (!Array.isArray(handler.needs) || handler.needs.some(permission => typeof permission !== "string" || !permission)) {
    throw new Error(`${at}: say who may run it. needs: ["manageServer"] (the Discord permissions someone must hold in the server; [] for anyone in it)`);
  }
  if (handler.needs.length && !manifest.roles && !manifest.moderation) {
    throw new Error(`${at}: reading someone's Discord permissions takes roles: true or moderation: true in the module's manifest`);
  }
  if (op === "data" && (handler as ModulePageData<any>).empty === undefined) {
    throw new Error(`${at}: needs \`empty\`, what the page gets before the module's tables are there: { rows: [] }`);
  }
  const taken = trustedName(handler.input);
  if (taken) {
    throw new Error(`${at}: its input takes "${taken}" from the page. The server and the person using the page are \`who\`'s (camel's own record); name someone acted on "member" or "target"`);
  }
}

/** The first argument, at any depth of an input's schema, named like the server or the person using the page. */
function trustedName(schema: unknown): string | null {
  if (typeof schema !== "object" || schema === null) return null;
  const { properties, items } = schema as { properties?: Record<string, unknown>; items?: unknown };
  for (const [name, child] of Object.entries(properties ?? {})) {
    if (TRUSTED.test(name)) return name;
    const inner = trustedName(child);
    if (inner) return inner;
  }
  return trustedName(items);
}

/**
 * What camel-bots is told of a handler. `access` is only its first door (camel's own idea of a manager, which the
 * bot's owner and editors pass in any server): who may really run it is `needs`, checked in `admit`.
 */
function described(handler: Handler): Pick<PageHandler, "access" | "input" | "output"> {
  return {
    access: handler.needs.some(permission => MANAGER.includes(permission)) ? "guildAdmin" : "member",
    ...(handler.input !== undefined ? { input: handler.input } : {}),
    ...(handler.output !== undefined ? { output: handler.output } : {}),
  };
}

function dataRun(all: readonly AnyModule[], module: AnyModule, handler: ModulePageData<any>): PageHandler["run"] {
  return async (args, raw, call) => {
    const scope = newScope(raw, all);
    const who = callerOf(scope, call);
    await admit(handler, who);
    if (!(await tablesReady(scope, all, module))) return JSON.parse(JSON.stringify(handler.empty));
    return handler.run(args, who, scope.ctx, coreFor(scope, module));
  };
}

function methodRun(all: readonly AnyModule[], module: AnyModule, handler: ModulePageMethod<any>): PageHandler["run"] {
  return async (args, raw, call) => {
    const scope = newScope(raw, all);
    const who = callerOf(scope, call);
    await admit(handler, who);
    await applyMigrations(scope);
    if (scope.broken.has(module.id)) throw new Error(`[${module.id}] its tables couldn't be updated (a migration failed: see the logs)`);
    return handler.run(args, who, scope.ctx, coreFor(scope, module));
  };
}

/**
 * The handler's `who`, from camel's call alone. `can` asks Discord for the person's permissions in the server (one
 * ctx.discord.memberPermissions: the member, the server and its roles), once per call however often it is asked, and
 * keeps nothing for the next call; with no permission named it only asks whether they are a member (fetchMember).
 * Someone who isn't in the server (an editor of the bot, say) can do nothing. In the preview there is no Discord to
 * ask (its people are stand-ins, and a copied server answers for the builder's own account), so `can` follows who the
 * builder is viewing as: camel sets `preview` itself, only on a preview run, whose actions are recorded and not sent.
 */
function callerOf(scope: Scope, call: PageCall): PageCaller {
  const guild = call.guild.id, user = call.user.id;
  const real = SNOWFLAKE.test(guild) && SNOWFLAKE.test(user);
  let held: Promise<readonly CommandPermission[] | null> | undefined;
  const permissions = () => {
    if (held) return held;
    const read: Promise<readonly CommandPermission[] | null> = real ? scope.ctx.discord.memberPermissions(guild, user) : Promise.resolve(null);
    held = read;
    // A failed read isn't kept: the next asks Discord again.
    read.catch(() => { if (held === read) held = undefined; });
    return read;
  };
  return Object.freeze({
    guild: Object.freeze({ id: guild, name: call.guild.name }),
    user: Object.freeze({ id: user, name: call.user.name }),
    channel: call.channel,
    preview: call.preview,
    async can(...wanted: CommandPermission[]) {
      if (call.preview) return call.rights !== "member" || wanted.length === 0;
      if (!real) return false;
      if (!wanted.length) return (await member(scope, guild, user)) !== null;
      const list = await permissions();
      return list !== null && wanted.every(permission => list.includes(permission));
    },
  });
}

/** Stop anyone who doesn't hold what the handler needs, before the module's code: a thrown error is the call's answer. */
async function admit(handler: Handler, who: PageCaller): Promise<void> {
  if (await who.can(...handler.needs)) return;
  const words = handler.needs.map(permission => WORDS[permission] ?? permission);
  throw new Error(words.length ? `Only people with ${joinList(words)} in ${who.guild.name} can use this.` : `Only people in ${who.guild.name} can use this.`);
}

/**
 * Whether the tables a module's data reads are there: core's migrations and its own all applied. Read only (one
 * query): a data handler can't run them, so the bot's next event or method does.
 */
async function tablesReady(scope: Scope, all: readonly AnyModule[], module: AnyModule): Promise<boolean> {
  let rows: Array<{ module: string; count: number }>;
  try {
    rows = await scope.ctx.sql.query<{ module: string; count: number }>("select module, count from core_migrations");
  } catch (error) {
    if (/no such table/i.test(errorText(error))) return false;
    throw error;
  }
  const applied = new Map(rows.map(row => [row.module, Number(row.count)]));
  return all.filter(found => found.id === "core" || found === module)
    .every(needed => (applied.get(needed.id) ?? 0) >= (needed.migrations?.length ?? 0));
}
