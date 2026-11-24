// A test-only module with a dashboard page ("pagedemo": notes staff keep), for the tests of module pages
// (tests/templates-pages.test.ts, tests/templates-pages-copy.test.ts). It is in no catalog and never offered: its
// sources are text here, since nothing under tests/ is JSX. `pagedBot` is a bot that has it; `pagedTemplates` is a
// small templates/ folder (the real lib/core, pagedemo, and a module without a page) for the code that reads one.
// `onRelease19` is a bot made before module pages: release 19's lib/core (tests/fixtures/templates-v19).
// `fitTemplates` is a templates/ folder of test-only modules built to the fit check's limits (src/templates/fit.ts).
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleTemplate, botTs, TEMPLATES, type CatalogEntry } from "../src/templates/assemble.ts";
import { FIT_LIMITS, loadSize } from "../src/templates/fit.ts";

/**
 * templates/lib/pagedemo/index.ts. Three data and five methods, one for each rule a test tries:
 * `notes`, `add`, `remove` need Manage Server; `purge` needs Ban Members too and asks `who.can` three more times;
 * `flag` needs only Ban Members (staff without Manage Server); `jot` is anyone in the server; `seen` answers what the
 * handler was given; `sneak` is a data handler that tries to write.
 */
export const PAGEDEMO = `import { defineModule } from "../core/index.ts";

export default defineModule({
  id: "pagedemo", title: "Page demo", description: "Notes staff keep, on a page.",
  manifest: { roles: true },
  migrations: ["create table if not exists pagedemo_notes (guild_id text not null, id integer primary key, author_id text not null, body text not null)"],
  ui: {
    data: {
      notes: {
        needs: ["manageServer"],
        empty: { rows: [] },
        output: {
          type: "object", required: ["rows"], additionalProperties: false,
          properties: { rows: { type: "array", items: {
            type: "object", required: ["id", "author", "body"], additionalProperties: false,
            properties: { id: { type: "integer" }, author: { type: "string" }, body: { type: "string" } },
          } } },
        },
        async run(_args, who, ctx) {
          return { rows: await ctx.sql.query("select id, author_id as author, body from pagedemo_notes where guild_id = ? order by id", who.guild.id) };
        },
      },
      seen: {
        needs: [],
        empty: { ready: false },
        input: { type: "object", properties: { note: { type: "string", maxLength: 100 } }, additionalProperties: false },
        run(args, who) {
          return { ready: true, guild: who.guild, user: who.user, channel: who.channel, preview: who.preview, keys: Object.keys(who).sort(), args };
        },
      },
      sneak: {
        needs: ["manageServer"],
        empty: { wrote: false },
        async run(_args, who, ctx) {
          await ctx.sql.exec("insert into pagedemo_notes (guild_id, author_id, body) values (?, ?, ?)", who.guild.id, who.user.id, "written by a data handler");
          return { wrote: true };
        },
      },
    },
    methods: {
      add: {
        needs: ["manageServer"],
        input: { type: "object", properties: { body: { type: "string", minLength: 1, maxLength: 200 } }, required: ["body"], additionalProperties: false },
        output: { type: "object", properties: { id: { type: "integer" } }, required: ["id"], additionalProperties: false },
        async run(args, who, ctx) {
          const made = await ctx.sql.exec("insert into pagedemo_notes (guild_id, author_id, body) values (?, ?, ?)", who.guild.id, who.user.id, String(args.body));
          return { id: Number(made.lastInsertRowid) };
        },
      },
      remove: {
        needs: ["manageServer"],
        input: { type: "object", properties: { id: { type: "integer" } }, required: ["id"], additionalProperties: false },
        async run(args, who, ctx) {
          const gone = await ctx.sql.exec("delete from pagedemo_notes where guild_id = ? and id = ?", who.guild.id, Number(args.id));
          return { removed: gone.changes };
        },
      },
      purge: {
        needs: ["manageServer", "ban"],
        async run(_args, who, ctx) {
          const again = [await who.can("ban"), await who.can("manageServer", "ban"), await who.can("kick")];
          const gone = await ctx.sql.exec("delete from pagedemo_notes where guild_id = ?", who.guild.id);
          return { removed: gone.changes, again };
        },
      },
      flag: {
        needs: ["ban"],
        input: { type: "object", properties: { id: { type: "integer" } }, required: ["id"], additionalProperties: false },
        async run(args, who, ctx) {
          const marked = await ctx.sql.exec("update pagedemo_notes set body = body || ' (flagged)' where guild_id = ? and id = ?", who.guild.id, Number(args.id));
          return { flagged: marked.changes };
        },
      },
      jot: {
        needs: [],
        input: { type: "object", properties: { body: { type: "string", minLength: 1, maxLength: 200 } }, required: ["body"], additionalProperties: false },
        async run(args, who, ctx) {
          const made = await ctx.sql.exec("insert into pagedemo_notes (guild_id, author_id, body) values (?, ?, ?)", who.guild.id, who.user.id, String(args.body));
          return { id: Number(made.lastInsertRowid) };
        },
      },
    },
  },
});
`;

/** templates/lib/pagedemo/page.tsx: a bot has it as ui/pagedemo.tsx. */
export const PAGEDEMO_PAGE = `import { Page, Section, Table, Form, Field, Button, bot } from "@camel/ui";

export default (
  <Page title="Page demo" access="guildAdmin">
    <Section title="Notes">
      <Table
        of={bot.data("pagedemo_notes").rows}
        empty="No notes yet"
        columns={[{ key: "id", label: "Note" }, { key: "author", label: "By", format: "user" }, { key: "body", label: "What" }]}
      />
      <Form action={bot.method("pagedemo_add")} submit="Add a note">
        <Field name="body" label="Note" type="text" />
      </Form>
      <Button action={bot.method("pagedemo_purge")} label="Remove every note" tone="danger" confirm="Remove every note in this server?" />
    </Section>
  </Page>
);
`;

/** A module with no page and no handlers, for a bot that gets pagedemo added later. */
export const PLAIN = `import { defineModule } from "../core/index.ts";

export default defineModule({
  id: "plain", title: "Plain", description: "Says hello.",
  manifest: { commands: [{ name: "hello", group: "plain", description: "Say hello" }] },
  async command(event, ctx) {
    if (event.name === "hello") return ctx.reply({ content: "Hello.", ephemeral: true });
  },
});
`;

export const PAGED_CATALOG: CatalogEntry[] = [
  { id: "pagedemo", title: "Page demo", summary: "Notes staff keep, on a page.", needs: [], kind: "module", order: 90, offered: false },
  { id: "plain", title: "Plain", summary: "Says hello.", needs: [], kind: "module", order: 10, offered: false },
];

const RELEASE_19 = new URL("./fixtures/templates-v19/", import.meta.url);

/**
 * lib/core as templates release 19 had it, the last before module pages: every file of it, by a bot's path
 * (tests/templates-pages-copy.test.ts holds them to the hashes templates/released.json records for that release).
 */
export function release19Core(): Record<string, string> {
  return Object.fromEntries(readdirSync(RELEASE_19, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith(".txt")).sort()
    .map(path => [path.slice(0, -4), readFileSync(new URL(path, RELEASE_19), "utf8")]));
}

/** These bot files with release 19's lib/core in place of today's: a bot made before module pages. */
export function onRelease19(files: Readonly<Record<string, string>>): Record<string, string> {
  const old = { ...Object.fromEntries(Object.entries(files).filter(([path]) => !path.startsWith("lib/core/"))), ...release19Core() };
  if (old["NOTES.md"]) old["NOTES.md"] = old["NOTES.md"].replace(/lib\/core is version \d+ /, "lib/core is version 3 ");
  return old;
}

/** The files a module's own tests swap in: `module` for lib/pagedemo/index.ts, `page` for ui/pagedemo.tsx (null: none). */
export interface PagedEdit { module?: string; page?: string | null; probes?: Record<string, string> }

/**
 * A bot of catalog modules plus pagedemo and its page, composed last, with bot.ts exporting `ui` as a bot with a
 * module page has it. `probes` are more test modules (lib/<id>/index.ts each), composed after pagedemo.
 */
export async function pagedBot(ids: string[] = [], edit: PagedEdit = {}): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  const probes = edit.probes ?? {};
  const all: Record<string, string> = { ...files, "bot.ts": botTs([...modules, "pagedemo", ...Object.keys(probes)], true), "lib/pagedemo/index.ts": edit.module ?? PAGEDEMO };
  if (edit.page !== null) all["ui/pagedemo.tsx"] = edit.page ?? PAGEDEMO_PAGE;
  for (const [id, code] of Object.entries(probes)) all[`lib/${id}/index.ts`] = code;
  return all;
}

/**
 * A templates/ folder of its own: the real lib/core, pagedemo (its page, a README, and two .tsx files a bot must not
 * get) and plain. Close it when the test ends.
 */
export function pagedTemplates(): { dir: string; catalog: CatalogEntry[]; close(): void } {
  const dir = mkdtempSync(join(tmpdir(), "camel-paged-templates-"));
  cpSync(join(TEMPLATES, "lib", "core"), join(dir, "lib", "core"), { recursive: true });
  mkdirSync(join(dir, "lib", "pagedemo", "parts"), { recursive: true });
  mkdirSync(join(dir, "lib", "plain"), { recursive: true });
  mkdirSync(join(dir, "catalog"));
  // The folder is outside the repo: this says its modules are ES modules, as the repo's package.json does for templates/.
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  writeFileSync(join(dir, "lib", "pagedemo", "index.ts"), PAGEDEMO);
  writeFileSync(join(dir, "lib", "pagedemo", "page.tsx"), PAGEDEMO_PAGE);
  writeFileSync(join(dir, "lib", "pagedemo", "README.md"), "# Page demo\n\nNotes staff keep, on a page.\n");
  // Only page.tsx at the module's top level is its page: no other .tsx is copied into a bot.
  writeFileSync(join(dir, "lib", "pagedemo", "other.tsx"), PAGEDEMO_PAGE);
  writeFileSync(join(dir, "lib", "pagedemo", "parts", "page.tsx"), PAGEDEMO_PAGE);
  writeFileSync(join(dir, "lib", "plain", "index.ts"), PLAIN);
  for (const entry of PAGED_CATALOG) writeFileSync(join(dir, "catalog", `${entry.id}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  return { dir, catalog: PAGED_CATALOG, close: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---- Test-only modules for the fit check (src/templates/fit.ts), each built to meet one precondition exactly ----

/**
 * A test-only module of real code, for the fit tests' sizes: `parts` files of small functions, about `bytes` each, all
 * reached from its one command, so the bundle keeps every one. By a bot's path under lib/<id>/.
 */
export function bulkModule(id: string, parts: number, bytes: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let part = 0; part < parts; part++) {
    const names: string[] = [];
    let text = "";
    for (let n = 0; text.length < bytes - 200; n++) {
      const name = `${id}_${part}_${n}`;
      names.push(name);
      text += `export function ${name}(value: number, label: string): string {\n  const doubled = value * 2 + ${n};\n  return doubled > ${n % 97} ? label + "-" + doubled : label.slice(0, ${n % 13});\n}\n`;
    }
    files[`part${part}.ts`] = `${text}export const all${part} = [${names.join(", ")}];\n`;
  }
  files["index.ts"] = `import { defineModule } from "../core/index.ts";
${Array.from({ length: parts }, (_, part) => `import { all${part} } from "./part${part}.ts";`).join("\n")}

export default defineModule({
  id: "${id}", title: "Bulk ${id}", description: "Test-only code, for the fit check's sizes.",
  manifest: { commands: [{ name: "count", group: "${id}", description: "Count its functions" }] },
  async command(event, ctx) {
    if (event.name === "count") return ctx.reply({ content: String([${Array.from({ length: parts }, (_, part) => `...all${part}`).join(", ")}].length), ephemeral: true });
  },
});
`;
  return files;
}

/** A test-only module with `count` named modals (forms, to the person), one short field each: lib/<id>/index.ts. */
export function formsModule(id: string, count: number): string {
  const modals = Array.from({ length: count }, (_, n) => `    "${id}-${n}": { title: "Form ${n}", fields: [{ id: "note", label: "Note", style: "short", required: false, max: 100 }] },`);
  return `import { defineModule } from "../core/index.ts";

export default defineModule({
  id: "${id}", title: "Forms ${id}", description: "Test-only forms, for the fit check's count.",
  manifest: {
    modals: {
${modals.join("\n")}
    },
  },
});
`;
}

type FitModules = Readonly<Record<string, Record<string, string>>>;
/** The bulk modules' bytes a part (4 parts each) at a scale of 1, in proportion 143:128:113, so bulka and bulkb are the two largest. */
const BULK_BYTES = { bulka: 143_000, bulkb: 128_000, bulkc: 113_000 } as const;
const BULK = Object.keys(BULK_BYTES);
/** How far past the fit line lib/core with all three bulk modules comes: any two then stay well within it (71% and 63% of the three). */
const BULK_PAST = 1.08;

const fitModulesAt = (scale: number): FitModules => Object.freeze({
  ...Object.fromEntries(Object.entries(BULK_BYTES).map(([id, bytes]) => [id, bulkModule(id, 4, Math.round(bytes * scale))])),
  bignotes: { "index.ts": PLAIN.replaceAll("plain", "bignotes"), ...Object.fromEntries(Array.from({ length: 11 }, (_, n) => [`notes${n}.md`, `# Notes ${n}\n\n${"Some notes. ".repeat(20_000)}\n`])) },
  formsa: { "index.ts": formsModule("formsa", 15) },
  formsb: { "index.ts": formsModule("formsb", 10) },
  formsc: { "index.ts": formsModule("formsc", 1) },
  plain: { "index.ts": PLAIN },
});

/**
 * The fit tests' modules, each meeting its own precondition whatever the catalog's modules weigh:
 * - bulka, bulkb, bulkc: real code, sized as the bundle measures it, so it holds however the bundle strips code. At a
 *   scale of 1 they're measured with the load's own count (fit.ts's loadSize, bundle.ts's loadCharacters), then scaled
 *   so lib/core with all three comes to BULK_PAST of the fit line. With any two it loads within it, and every file
 *   limit holds (templates-draft.test.ts checks each).
 * - bignotes: a little code and 2.64 MB of notes, past the files' total on its own.
 * - formsa, formsb, formsc: 15, 10 and 1 forms. a and b come to 25, the most a bot may have; all three to 26.
 * - plain: no forms and little code (PLAIN).
 * Measured once a process.
 */
let fitModules: Promise<FitModules> | undefined;
export const FIT_MODULES = (): Promise<FitModules> => fitModules ??= (async () => {
  const probe = writeFitTemplates(fitModulesAt(1));
  try {
    const options = { dir: probe.dir, catalog: probe.catalog };
    const core = (await loadSize((await assembleTemplate([], options)).files))!;
    const all = (await loadSize((await assembleTemplate(BULK, options)).files))!;
    return fitModulesAt((FIT_LIMITS.characters * BULK_PAST - core) / (all - core));
  } finally { probe.close(); }
})();

/** A templates/ folder of the real lib/core and FIT_MODULES, every entry in the catalog. Close it when the test ends. */
export async function fitTemplates(): Promise<{ dir: string; catalog: CatalogEntry[]; close(): void }> {
  return writeFitTemplates(await FIT_MODULES());
}

function writeFitTemplates(modules: FitModules): { dir: string; catalog: CatalogEntry[]; close(): void } {
  const dir = mkdtempSync(join(tmpdir(), "camel-fit-templates-"));
  cpSync(join(TEMPLATES, "lib", "core"), join(dir, "lib", "core"), { recursive: true });
  mkdirSync(join(dir, "catalog"));
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  const catalog: CatalogEntry[] = Object.keys(modules).map((id, order) => ({ id, title: id, summary: "Test-only, for the fit check.", needs: [], kind: "module", order: 10 + order }));
  for (const [id, files] of Object.entries(modules)) {
    mkdirSync(join(dir, "lib", id), { recursive: true });
    for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, "lib", id, path), text);
  }
  for (const entry of catalog) writeFileSync(join(dir, "catalog", `${entry.id}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  return { dir, catalog, close: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * What use_template says of the heaviest real set (core, moderation, welcome, tickets, giveaways, character, helpdesk,
 * trivia, voice), whichever limit it's past as its modules grow: the load's plain words or the forms', or, past the
 * files' total, that check's own words.
 */
export const HEAVY_REFUSED = /^(?:These modules are too big for one bot together, so nothing was written\. Drop [a-z-]+(?: or [a-z-]+)?, the largest, or pick fewer\.|These modules have too many forms for one bot together, so nothing was written\. Drop [a-z-]+(?: or [a-z-]+)?, which (?:have|has) the most, or pick fewer\.|(?:\d+ files: a bot has \d+ at most|The bot's files are too big\. They're (?:\d+ KB|\d+\.\d MB) over the 2\.5 MB a bot's files can be\. The biggest are [^;]+\. Drop a module it doesn't use, or make its own code smaller\.)(?:; .+)?)$/;
