/**
 * The page handlers template modules have released (templates/released-ui.json), and the rule they keep: add-only.
 *
 * A bot keeps its copy of a module's dashboard page (ui/<id>.tsx) once its owner has changed it, while the module's code
 * under that page goes on moving with template updates (update.ts). So a page from any release must work against every
 * later release of its module. A released data or method keeps its name, still takes every argument it took, and still
 * answers every field it answered. New names, new optional arguments and new answer fields are free.
 *
 * Who may run a handler (its `needs`, the Discord permissions someone must hold) is recorded too, and only grows: a
 * release may ask for one more permission, never for one less. No page depends on it. It is here so that loosening who
 * may ban is never an accident: taking a permission away is refused like a lost name, and takes the release script's
 * --force, by hand.
 * Names here are the module's own (`cases`); a bot has them as `<module id>_<name>` (templates/lib/core/compose.ts).
 * tests/templates-pages-copy.test.ts holds the tree to this; `npm run templates:released -- --current` writes the file.
 */
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readCatalog, TEMPLATES } from "./assemble.ts";

type Schema = Record<string, unknown>;
/** One handler as its module declares it: the permissions it needs (sorted; none recorded is none), and its shapes (a JSON Schema each, or none). */
export interface ReleasedHandler { needs?: string[]; input?: Schema; output?: Schema }
export interface ReleasedModuleUi { data: Record<string, ReleasedHandler>; methods: Record<string, ReleasedHandler> }
/** By module id. A module with no page handlers is not in it. */
export type ReleasedUi = Record<string, ReleasedModuleUi>;

const OPS = ["data", "methods"] as const;
/** A handler that declares no input takes no arguments (camel-bots' DEFAULT_INPUT). */
const NO_INPUT: Schema = { type: "object", properties: {} };

export function readReleasedUi(dir = TEMPLATES): ReleasedUi {
  return JSON.parse(readFileSync(posix.join(dir, "released-ui.json"), "utf8")) as ReleasedUi;
}

/** Every catalog module's page handlers as the tree has them now, in the record's form, names sorted. */
export async function currentUi(dir = TEMPLATES): Promise<ReleasedUi> {
  const ui: ReleasedUi = {};
  for (const entry of readCatalog(dir)) {
    if (entry.kind !== "module") continue;
    // A module that can't be read is an error here, never "no handlers": the guard must not pass by seeing nothing.
    const module = (await import(pathToFileURL(posix.join(dir, "lib", entry.id, "index.ts")).href)).default as
      { ui?: Partial<Record<typeof OPS[number], Record<string, ReleasedHandler>>> } | undefined;
    if (!module) throw new Error(`templates/lib/${entry.id}/index.ts has no default export`);
    const named = (op: typeof OPS[number]) => Object.fromEntries(Object.entries(module.ui?.[op] ?? {}).sort(([a], [b]) => a < b ? -1 : 1)
      .map(([name, handler]): [string, ReleasedHandler] => [name, JSON.parse(JSON.stringify({ needs: [...handler.needs ?? []].sort(), input: handler.input, output: handler.output }))]));
    const data = named("data"), methods = named("methods");
    if (Object.keys(data).length || Object.keys(methods).length) ui[entry.id] = { data, methods };
  }
  return ui;
}

/** What `current` breaks of the handlers `released` has: each a line saying which handler and what. Empty when add-only. */
export function uiProblems(released: ReleasedUi, current: ReleasedUi): string[] {
  const problems: string[] = [];
  for (const [id, module] of Object.entries(released)) {
    for (const op of OPS) {
      for (const [name, was] of Object.entries(module[op] ?? {})) {
        const at = `${id} ui.${op}.${name}`;
        const now = current[id]?.[op]?.[name];
        if (!now) {
          problems.push(`${at}: it was released and is gone. Bots keep pages that call it: keep it, and add a new name beside it`);
          continue;
        }
        const kept = now.needs ?? [];
        const taken = (was.needs ?? []).filter(permission => !kept.includes(permission));
        if (taken.length) problems.push(`${at}: needs: it no longer asks for ${taken.map(permission => `"${permission}"`).join(", ")}. A release may add a permission, never take one away`);
        const takes = accepts(was.input ?? NO_INPUT, now.input ?? NO_INPUT, "input");
        if (takes) problems.push(`${at}: ${takes}`);
        if (was.output === undefined) continue;
        const gives = now.output === undefined ? "output: it was released with a shape and now has none" : provides(was.output, now.output, "output");
        if (gives) problems.push(`${at}: ${gives}`);
      }
    }
  }
  return problems;
}

const properties = (schema: Schema) => (schema.properties ?? {}) as Record<string, Schema>;
const required = (schema: Schema) => (schema.required ?? []) as string[];
const bound = (value: unknown, none: number) => typeof value === "number" ? value : none;

/** Why `now` refuses an argument `was` took, or null: a call an old page makes must still be valid. */
function accepts(was: Schema, now: Schema, path: string): string | null {
  if (was.type !== now.type) return `${path}: it was ${String(was.type)} and is now ${String(now.type)}`;
  if (Array.isArray(now.enum)) {
    if (!Array.isArray(was.enum)) return `${path}: it now takes only listed values, and took any`;
    const allowed = now.enum;
    const gone = was.enum.filter(value => !allowed.some(kept => isDeepStrictEqual(kept, value)));
    if (gone.length) return `${path}: it no longer takes ${JSON.stringify(gone[0])}`;
  }
  for (const [least, most] of [["minLength", "maxLength"], ["minimum", "maximum"], ["minItems", "maxItems"]] as const) {
    if (bound(now[least], -Infinity) > bound(was[least], -Infinity)) return `${path}: ${least} went up`;
    if (bound(now[most], Infinity) < bound(was[most], Infinity)) return `${path}: ${most} went down`;
  }
  if (was.type === "array") return accepts((was.items ?? {}) as Schema, (now.items ?? {}) as Schema, `${path}.items`);
  if (was.type !== "object") return null;
  const after = properties(now);
  for (const key of required(now)) if (!required(was).includes(key)) return `${path}.${key}: it is now required, and an old page may not send it`;
  for (const [key, child] of Object.entries(properties(was))) {
    if (!Object.hasOwn(after, key)) return `${path}.${key}: an argument old pages send is gone`;
    const problem = accepts(child, after[key]!, `${path}.${key}`);
    if (problem) return problem;
  }
  return null;
}

/** Why `now` no longer answers what `was` did, or null: an old page shows those fields. */
function provides(was: Schema, now: Schema, path: string): string | null {
  if (was.type !== now.type) return `${path}: it was ${String(was.type)} and is now ${String(now.type)}`;
  if (was.type === "array") return provides((was.items ?? {}) as Schema, (now.items ?? {}) as Schema, `${path}.items`);
  if (was.type !== "object") return null;
  const after = properties(now);
  for (const key of required(was)) if (!required(now).includes(key)) return `${path}.${key}: it was always there and now may be missing`;
  for (const [key, child] of Object.entries(properties(was))) {
    if (!Object.hasOwn(after, key)) return `${path}.${key}: a field old pages show is gone`;
    const problem = provides(child, after[key]!, `${path}.${key}`);
    if (problem) return problem;
  }
  return null;
}
