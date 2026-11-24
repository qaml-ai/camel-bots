// Wording checks with the real node's builder inputs and a scripted conversation.
//   PROFILE=recorded TASKS=smoke,owhat ROUNDS=1 OUT=/tmp/wording.json \
//     node --experimental-strip-types scripts/builder-eval.ts --offline
// PROFILE defaults to live. The node needs TEST_DATABASE_URL and no tenant credentials.
// MODEL / EVAL_ENV select a variant. OFFLINE_INSTRUCTIONS can name an edited instructions.md.
// TASKS may repeat names. OFFLINE_PARALLEL defaults to two independent Codex conversations.
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { promisify } from "node:util";
import { testRuntime } from "@camelai/run/testing";
import { CAMEL_BOT_SKILLS, CAMEL_BOTS_SKILL_PREFIX, skillContentHash, type SkillPackage } from "../src/api/skills.ts";
import { BUILDER_V2_RUNTIME, BUILDER_V2_TOOLS_PATH, type V2Run } from "../src/app/builder-v2.ts";
import { managerAnswerBlock } from "../src/shared/manager-answer.ts";
import { signIn } from "../tests/signin.ts";
import { applyEvalProcessEnv, evalProductOptions, productionProfile, variantOverrides } from "./builder-eval-profile.ts";
import type { Answer, Args, Brief, OfflineTask } from "./builder-eval-offline-tasks.ts";

const PUBLIC = "https://bots.camelai.com";
const OWNER = "300000000000000001";
const TENANT = { tenantId: "offline", apiKey: "offline" };
type Tool = { name: string; description: string; inputSchema: unknown; _meta?: Record<string, unknown> };
type Definition = { instructions: string; builtins: string[]; skills?: string[]; model: string; mcpServers: { name: string; url: string; audience: string }[] };
type Skill = Omit<SkillPackage, "topics">;
const skillFiles = (skill: Skill) => Object.keys(skill.files ?? {}).sort();
const matchesSelector = (slug: string, selector: string) =>
  selector.endsWith("*") ? slug.startsWith(selector.slice(0, -1)) : slug === selector;

export async function offlineRuntime() {
  const runtime = await testRuntime({ url: BUILDER_V2_RUNTIME });
  const agents = new Map<string, Map<string, V2Run & { prompt: string }>>();
  const skills = new Map<string, Skill>();
  const selectors = new Map<string, string[]>();
  const summary = (skill: Skill) => ({ slug: skill.slug, name: skill.name, description: skill.description,
    tags: skill.tags, files: skillFiles(skill), contentHash: skillContentHash(skill) });
  let definition: Definition | undefined;
  let managerDefinition: Definition | undefined;
  const fetchRuntime: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (req.method === "GET" && req.url === BUILDER_V2_RUNTIME + "/.well-known/jwks.json") {
      // Only this exact URL is local to testRuntime. Its fallback is the real network.
      return runtime.fetch(req);
    }
    const skillUrl = BUILDER_V2_RUNTIME + "/skills";
    if (req.method === "GET" && url.origin + url.pathname === skillUrl && !url.hash &&
        url.searchParams.size === 1 && url.searchParams.get("prefix") === CAMEL_BOTS_SKILL_PREFIX) {
      return Response.json({ skills: [...skills.values()].map(summary) });
    }
    if (req.url.startsWith(skillUrl + "/")) {
      const slug = req.url.slice(skillUrl.length + 1);
      if (slug.startsWith(CAMEL_BOTS_SKILL_PREFIX) && /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)+$/.test(slug)) {
        if (req.method === "PUT") {
          const skill: Skill = { ...await req.json(), slug };
          const result = summary(skill);
          skills.set(slug, skill);
          return Response.json(result);
        }
        if (req.method === "DELETE") return Response.json({ ok: true, deleted: skills.delete(slug) });
      }
    }
    if (req.method === "PUT" && req.url === BUILDER_V2_RUNTIME + "/definitions/camel-builder") {
      // Session provisioning first upserts the production definition.
      definition = await req.json();
      return Response.json({ slug: "camel-builder" });
    }
    if (req.method === "PUT" && req.url === BUILDER_V2_RUNTIME + "/definitions/camel-bot-manager") {
      managerDefinition = await req.json();
      return Response.json({ slug: "camel-bot-manager" });
    }
    const agentPath = req.url.startsWith(BUILDER_V2_RUNTIME + "/agents/") ? req.url.slice((BUILDER_V2_RUNTIME + "/agents/").length) : "";
    const owner = /^camel-builder-(\d{18})$/.exec(agentPath)?.[1];
    if (req.method === "PUT" && owner) {
      const id = "agt_offline_" + owner;
      // prepareNewV2 sends the skill selectors on the agent, separately from the definition PUT.
      const body = await req.json();
      selectors.set(id, body.skills ?? definition?.skills ?? []);
      if (!agents.has(id)) agents.set(id, new Map());
      return Response.json({ id, agentToken: "offline", repoId: null });
    }
    const [id] = agentPath.split("/");
    const runs = agents.get(id);
    if (runs) {
      if (req.method === "PUT" && agentPath === id + "/repo") return Response.json({ repoId: "repo_" + id });
      if (req.method === "POST" && agentPath === id + "/runs") {
        const { prompt, idempotencyKey } = await req.json();
        if (typeof prompt !== "string" || typeof idempotencyKey !== "string") throw new Error("Missing offline prompt or idempotency key");
        if (!runs.has(idempotencyKey)) runs.set(idempotencyKey, { id: "run_" + idempotencyKey, agentId: id, idempotencyKey, prompt, status: "queued",
          startedAt: Date.now(), text: "", inputs: [], usage: { costUsd: 0 }, error: null, output: null, batchedInto: null });
        return Response.json(runs.get(idempotencyKey));
      }
      if (req.method === "GET") {
        for (const run of runs.values()) {
          if (agentPath === `${id}/runs/${run.id}` || agentPath === `${id}/runs/${run.idempotencyKey}?by=idempotency-key`) return Response.json(run);
        }
      }
    }
    throw new Error(`Unscripted offline runtime request: ${req.method} ${url.pathname}`);
  };
  return { fetch: fetchRuntime, request: runtime.request, promptFor: (id: string, key: string) => agents.get(id)?.get(key)?.prompt,
    catalogFor(id: string, mcpTools: Tool[]) {
      const selected = selectors.get(id);
      if (!selected || !definition) throw new Error(`Missing offline builder configuration for ${id}`);
      const catalog = [...skills.keys()].sort().map(slug => ({
        ...skills.get(slug)!, attached: selected.some(selector => matchesSelector(slug, selector.trim())),
      }));
      const tools = [...mcpTools];
      if (selected.length || definition.builtins.includes("skills")) tools.push(...skillTools);
      if (definition.builtins.includes("human")) tools.push(askHuman);
      return { skills: catalog, tools };
    },
    get definition() { return definition; }, get managerDefinition() { return managerDefinition; } };
}

export async function extractInputs(env: NodeJS.ProcessEnv = process.env, runtime?: Awaited<ReturnType<typeof offlineRuntime>>, taskNames: readonly string[] = []) {
  const profile = await productionProfile({ mode: env.PROFILE === "recorded" ? "recorded" : "live", allowDrift: env.ALLOW_DRIFT === "1" });
  process.env.PREVIEW_EVAL_ROLES = "1";
  applyEvalProcessEnv(profile);
  const product = evalProductOptions(profile, variantOverrides(env));
  const { startEvalNode } = await import("./builder-eval-node.ts");
  const fake = runtime ?? await offlineRuntime();
  // Twitch's background subscription audit can start even with no bots. Keep Twitch in the
  // builder's instructions when enabled, but refuse its HTTP calls with the same offline transport.
  if (product.options.twitch) Object.assign(product.options.twitch, { fetch: fake.fetch });
  const node = await startEvalNode({ publicUrl: PUBLIC, tenant: TENANT, product, fetch: fake.fetch, testDatabaseUrl: env.TEST_DATABASE_URL });
  try {
    async function openSession(owner: string) {
      const cookie = await signIn(node.base, owner);
      const headers = { cookie, origin: PUBLIC, "x-requested-with": "fetch" };
      const session = await fetch(node.base + "/api/builder/session", { method: "POST", headers, redirect: "error" });
      if (!session.ok) throw new Error(`Offline builder session: HTTP ${session.status} ${await session.text()}`);
      const { agentId } = await session.json();
      return { headers, agentId };
    }
    const first = await openSession(OWNER);
    const { agentId } = first;
    const definition = fake.definition;
    if (!definition?.instructions || !Array.isArray(definition.builtins)) throw new Error("The session did not provision a v2 builder definition.");
    const model = product.env.BUILDER_V2_MODEL;
    if (!model || definition.model !== model) throw new Error("The builder definition model does not match BUILDER_V2_MODEL.");
    const signed = await fake.request(PUBLIC + BUILDER_V2_TOOLS_PATH, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      subject: OWNER, agent: agentId, tenant: TENANT.tenantId, context: { builder: "user" },
    });
    const response = await fetch(node.base + BUILDER_V2_TOOLS_PATH, {
      method: signed.method, headers: signed.headers, body: await signed.text(), redirect: "error",
    });
    const body = await response.json();
    if (!response.ok || !Array.isArray(body.result?.tools) || !body.result.tools.length) {
      throw new Error(`Offline tools/list: HTTP ${response.status} ${JSON.stringify(body.error)}`);
    }
    const { skills, tools } = fake.catalogFor(agentId, body.result.tools);
    if (product.options.camelRun.skills !== false) {
      const missing = CAMEL_BOT_SKILLS.filter(expected => !skills.some(skill => skill.slug === expected.slug));
      if (missing.length) throw new Error(`Offline skill sync missed: ${missing.map(skill => skill.slug).join(", ")}`);
    }
    const managerDefinition = fake.managerDefinition;
    if (!managerDefinition) throw new Error("The session did not provision a v2 manager definition.");
    const { tasks } = await import("./builder-eval-offline-tasks.ts");
    const personPrompts: string[] = [];
    for (const [i, name] of taskNames.entries()) {
      if (!Object.hasOwn(tasks, name)) throw new Error(`Unknown offline task "${name}" (choose ${Object.keys(tasks).join(", ")})`);
      // Each job starts a new conversation. The node claims some lead blocks only once per person.
      const session = i === 0 ? first : await openSession(String(BigInt(OWNER) + BigInt(i)));
      const clientId = "eval-" + randomUUID();
      const sent = await fetch(node.base + "/api/builder/chat", {
        method: "POST", headers: { ...session.headers, "content-type": "application/json" }, redirect: "error",
        body: JSON.stringify({ action: "send", text: tasks[name].prompt, clientId }),
      });
      if (!sent.ok) throw new Error(`Offline chat send: HTTP ${sent.status} ${await sent.text()}`);
      const { requestId } = await sent.json();
      const prompt = requestId === clientId && fake.promptFor(session.agentId, clientId);
      if (!prompt) throw new Error(`The node did not send the offline run for ${clientId}`);
      personPrompts.push(prompt);
    }
    return { definition, managerDefinition, instructions: definition.instructions, tools, skills, model, personPrompts,
      profile: { source: profile.source, taskDefinition: profile.taskDefinition, drift: profile.drift }, overrides: product.overrides };
  } finally {
    await node.close({ keep: false });
  }
}

type Inputs = Pick<Awaited<ReturnType<typeof extractInputs>>, "definition" | "instructions" | "tools" | "skills">;
export async function saveInputs(out: string, inputs: Inputs & { managerDefinition: Definition }, overrideFile?: string) {
  const dir = join(dirname(resolve(out)), parse(out).name + "-inputs");
  const paths = { instructions: join(dir, "instructions.md"), tools: join(dir, "tools.json"), skills: join(dir, "skills.json"), definition: join(dir, "definition.json"),
    managerDefinition: join(dir, "manager-definition.json"), instructionsOverride: overrideFile ? resolve(overrideFile) : null };
  const instructions = overrideFile ? await readFile(overrideFile, "utf8") : inputs.instructions;
  await mkdir(dir, { recursive: true });
  await Promise.all([
    writeFile(paths.instructions, instructions), writeFile(paths.tools, JSON.stringify(inputs.tools, null, 2)),
    writeFile(paths.skills, JSON.stringify(inputs.skills, null, 2)),
    writeFile(paths.definition, JSON.stringify(inputs.definition, null, 2)),
    writeFile(paths.managerDefinition, JSON.stringify(inputs.managerDefinition, null, 2)),
  ]);
  return { paths, instructions };
}

// Builtin tool descriptions and schemas from camelai-run v2/worker/src/tools.ts at 78ddfc08499f.
const skillTools: Tool[] = [
  {
    name: "read_skill",
    description:
      "Read an attached skill's SKILL.md instructions or one of its reference files with optional 1-indexed start_line/end_line slicing.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Skill slug (e.g. 'camel-bots/sql-storage') or unique short name",
        },
        file: {
          type: "string",
          description: "Optional reference file path (e.g. 'references/sdk.d.ts'). Defaults to SKILL.md.",
        },
        start_line: {
          type: "number",
          description: "Optional 1-indexed starting line number.",
        },
        end_line: {
          type: "number",
          description: "Optional 1-indexed ending line number (inclusive).",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "search_skills",
    description:
      "Search across attached skills' SKILL.md and reference files for APIs, types, symbols, or rules without loading entire files.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keyword, symbol name, or phrase to search for.",
        },
        skill: {
          type: "string",
          description: "Optional skill slug, short name, or glob selector to narrow the search.",
        },
        max_results: {
          type: "number",
          description: "Maximum number of ranked snippets to return (default 12, max 30).",
        },
      },
      required: ["query"],
    },
  },
];
const askHuman: Tool = {
  name: "ask_human",
  description: "Pause the run and request clarification, input, or confirmation from a human.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string" },
      options: { type: "array", items: { type: "string" } },
    },
    required: ["question"],
  },
};

// camelai-run v2/worker/src/skills.ts and turn-loop.ts at 78ddfc08499f. The node supplies
// the skill content. Only the index format, tool protocol and output limits live here.
function skillsBlock(skills: readonly Skill[]) {
  if (!skills.length) return "";
  const lines = ["<skills>",
    "You have domain skills loaded on demand. Use `read_skill` to read a skill's instructions or reference files, and `search_skills` to find specific APIs/types/rules across skills without loading everything."];
  for (const skill of skills) {
    const files = skillFiles(skill);
    const refs = files.length ? ` (refs: ${files.join(", ")})` : "";
    lines.push(`- ${skill.slug}: ${skill.description.replace(/\s+/g, " ").trim()}${refs}`);
  }
  return [...lines, "</skills>"].join("\n");
}

function findSkill(skills: readonly Skill[], name: string) {
  if (!name) throw new Error("`name` is required for read_skill");
  if (!skills.length) throw new Error("No skills are attached to this agent");
  const lower = name.toLowerCase();
  const exact = skills.find(skill => skill.slug === name);
  if (exact) return exact;
  for (const [label, matches] of [
    ["Skill name", skills.filter(skill => skill.name === name)],
    ["Skill", skills.filter(skill => skill.slug.endsWith("/" + name))],
    ["Skill", skills.filter(skill => skill.slug.toLowerCase() === lower)],
    ["Skill", skills.filter(skill => skill.name.toLowerCase() === lower || skill.slug.toLowerCase().endsWith("/" + lower))],
  ] as const) {
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new Error(`${label} '${name}' is ambiguous; specify one of: ${matches.map(s => s.slug).join(", ")}`);
  }
  throw new Error(`Skill '${name}' not found. Available skills: ${skills.map(s => s.slug).join(", ")}`);
}

const integer = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;

function readSkill(skills: readonly Skill[], args: Args) {
  const skill = findSkill(skills, String(args.name ?? "").trim());
  const availableFiles = ["SKILL.md", ...skillFiles(skill)];
  const path = typeof args.file === "string" ? args.file.trim().replace(/^\.\//, "") : "";
  const file = !path || path.toLowerCase() === "skill.md" ? "SKILL.md" : path;
  if (!availableFiles.includes(file)) throw new Error(`File '${file}' not found in skill '${skill.slug}'. Available files: ${availableFiles.join(", ")}`);
  const lines = (file === "SKILL.md" ? skill.markdown : skill.files![file]).split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = Math.min(totalLines, Math.max(1, integer(args.start_line, 1)));
  const requestedEnd = Math.min(totalLines, Math.max(startLine, integer(args.end_line, totalLines)));
  const content: string[] = [];
  const maxBytes = 24 * 1024;
  let bytes = 0, truncated = false;
  for (let n = startLine; n <= requestedEnd && content.length < 400; n++) {
    let line = `${n}: ${lines[n - 1]}`;
    const separator = content.length ? 1 : 0;
    if (bytes + Buffer.byteLength(line) + separator > maxBytes) {
      truncated = true;
      if (content.length) break;
      line = line.slice(0, maxBytes - 32) + "...[line truncated]";
    }
    content.push(line);
    bytes += Buffer.byteLength(line) + separator;
  }
  const endLine = startLine + content.length - 1;
  truncated ||= endLine < requestedEnd;
  return { skill: skill.slug, name: skill.name, file, startLine, endLine, totalLines, truncated,
    ...(truncated && endLine < totalLines ? { nextStartLine: endLine + 1,
      hint: `Output truncated at line ${endLine} of ${totalLines}. Call read_skill with name="${skill.slug}", file="${file}", start_line=${endLine + 1} to continue.` } : {}),
    availableFiles, content: content.join("\n") };
}

// Literal, case-insensitive matches in catalog order, with camelRun's numbered context lines.
function searchSkills(skills: readonly Skill[], args: Args) {
  const query = String(args.query ?? "").trim();
  if (!query) throw new Error("`query` must be a non-empty string");
  const needle = query.toLowerCase();
  const filter = typeof args.skill === "string" ? args.skill.trim() : "";
  let candidates = skills;
  if (filter) candidates = filter.includes("*") ? skills.filter(s => matchesSelector(s.slug, filter)) : [findSkill(skills, filter)];
  const maxResults = Math.min(30, Math.max(1, integer(args.max_results, 12)));
  const results: { skill: string; file: string; line: number; snippet: string }[] = [];
  let totalMatches = 0, bytes = 128;
  for (const skill of candidates) {
    for (const file of ["SKILL.md", ...skillFiles(skill)]) {
      const lines = (file === "SKILL.md" ? skill.markdown : skill.files![file]).split(/\r?\n/);
      for (const [i, line] of lines.entries()) {
        if (!line.toLowerCase().includes(needle)) continue;
        totalMatches++;
        if (results.length >= maxResults || bytes > 12 * 1024) continue;
        const from = Math.max(i - 1, 0);
        const snippet = lines.slice(from, i + 2).map((s, j) => `${from + j + 1}: ${s.length > 220 ? s.slice(0, 217) + "..." : s}`).join("\n");
        const hit = { skill: skill.slug, file, line: i + 1, snippet };
        bytes += Buffer.byteLength(JSON.stringify(hit)) + 2;
        if (bytes <= 12 * 1024) results.push(hit);
      }
    }
  }
  return { query, totalMatches, truncated: results.length < totalMatches, results };
}

function skillAnswer(skills: readonly Skill[], tool: string, args: Args): Answer | undefined {
  try {
    if (tool === "read_skill") return { result: readSkill(skills, args) };
    if (tool === "search_skills") return { result: searchSkills(skills, args) };
  } catch (error) {
    return { isError: true, result: { error: (error as Error).message } };
  }
}

// camelRun's builtins are not on the node's MCP server. Describe only the names enabled in the definition.
const builtins: Record<string, string> = {
  files: "Read and edit workspace files.", human: "Ask the person for input.",
  web_search: "Search the web.", web_fetch: "Fetch a web page.",
};
export function systemPrompt({ instructions, tools, definition, skills }: Inputs) {
  const block = skillsBlock(skills.filter(skill => skill.attached));
  const catalog = tools.map(tool => `### ${tool.name}\n${tool.description}\nInput: ${JSON.stringify(tool.inputSchema)}`).join("\n\n");
  return `${[instructions, block].filter(Boolean).join("\n\n")}

## How this conversation reaches you

You are camel-builder in the camelBots web chat. This harness has no function-call tools by design.
The camel-builder tools listed below are available. The only way to call them is a JSON step.
Answer each step with exactly one JSON object. The harness retries any other response.
- To call one tool, or several that can run at once: {"say":"optional words the person sees before the calls","calls":[{"tool":"name","args":{}}]}.
- To answer the person and end your turn: {"reply":"what you say to the person, in Markdown"}.
Tool results arrive in <tool-result>, the person's words in <person>, and a manager's answer in <bot-manager>.
When a tool shows the person an input or approval card, its result reflects their answer.

## Your tools

${catalog}

## camelRun builtins

${definition.builtins.map(name => `${name}: ${builtins[name] ?? "A camelRun builtin."}`).join("\n")}
`;
}

export function codexModel(model: string) {
  const match = /^(azure|openai)\/([\w.-]+)$/.exec(model);
  if (!match) throw new Error("offline runs only OpenAI GPT models, through the Codex CLI");
  return { slug: match[2], effort: match[1] === "azure" ? "low" as const : "default" as const };
}

type Model = (system: string, transcript: string) => Promise<string>;
const exec = promisify(execFile);
async function codexDriver({ slug, effort }: ReturnType<typeof codexModel>): Promise<Model> {
  const { stdout } = await exec("codex", ["debug", "models"], { maxBuffer: 32 * 1024 * 1024, timeout: 240_000 });
  const catalog: { models: { slug: string; visibility: string }[] } = JSON.parse(stdout);
  if (!catalog.models.some(model => model.slug === slug && model.visibility === "list")) throw new Error(`${slug} is not listed in codex debug models`);
  // Use the installed CLI's feature list, including new optional tools it may have gained since the last eval.
  const features = await exec("codex", ["features", "list"], { timeout: 240_000 });
  const flags = features.stdout.trim().split("\n").filter(line => !/\sremoved\s/.test(line))
    .flatMap(line => {
      const name = line.trim().split(/\s+/)[0];
      // These two switches remove local skills and their instructions from the model's context.
      return [name === "skip_host_skill_discovery" || name === "omit_skill_descriptions" ? "--enable" : "--disable", name];
    });
  return async (system, transcript) => {
    const dir = await mkdtemp(join(tmpdir(), "builder-offline-"));
    try {
      const cwd = join(dir, "empty"), prompt = join(dir, "system.md"), answer = join(dir, "answer");
      await mkdir(cwd);
      await writeFile(prompt, system);
      const args = ["exec", "-m", slug, ...(effort === "low" ? ["-c", "model_reasoning_effort=low"] : []),
        "-s", "read-only", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "-C", cwd,
        "-c", `model_instructions_file=${JSON.stringify(prompt)}`, "-c", "include_permissions_instructions=false",
        "-c", "include_apps_instructions=false", "-c", "include_collaboration_mode_instructions=false", "-c", "include_environment_context=false",
        "-c", "include_environment_context_time=false", "-c", "project_doc_max_bytes=0", "-c", "mcp_servers={}",
        "-c", 'web_search="disabled"', ...flags, "-o", answer, transcript];
      await new Promise<void>((done, fail) => {
        const child = spawn("codex", args, { cwd, stdio: ["ignore", "ignore", "pipe"], timeout: 240_000, killSignal: "SIGKILL" });
        let diagnostic = "";
        child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-600); });
        child.on("error", fail);
        child.on("close", (code, signal) => code === 0 ? done() : fail(new Error(`codex exec exited ${signal ?? code}: ${diagnostic}`)));
      });
      return await readFile(answer, "utf8");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

type ToolCall = { tool: string; args: Args };
type Step = { calls: ToolCall[]; say?: string } | { reply: string };
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The proxy also accepted a single call, bare lists of calls, tool prefixes, and Markdown fences. */
export function parseStep(raw: string): Step | null {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const first = text.search(/[\[{]/);
  if (first < 0) return null;
  let value: unknown;
  try { value = JSON.parse(text.slice(first, text.lastIndexOf(text[first] === "[" ? "]" : "}") + 1)); } catch { return null; }
  if (object(value) && typeof value.reply === "string" && !value.calls && !value.tool) return { reply: value.reply };
  const list = Array.isArray(value) ? value : object(value) ? (value.calls ?? [value]) : null;
  if (!Array.isArray(list) || !list.length) return null;
  const calls: ToolCall[] = [];
  for (const item of list) {
    if (!object(item)) return null;
    const name = item.tool ?? item.name, args = item.args ?? item.arguments ?? {};
    if (typeof name !== "string" || !name.trim() || !object(args)) return null;
    calls.push({ tool: name.replace(/^.*__/, "").replace(/^functions\./, ""), args });
  }
  return { calls, ...(object(value) && typeof value.say === "string" ? { say: value.say } : {}) };
}

export interface Call extends ToolCall { step: number; result: unknown; isError: boolean }
type Turn = {
  trigger: "person" | "bot-manager"; input: string; steps: number; calls: Call[]; says: string[]; reply?: string;
  badSteps: { step: number; text: string }[];
};
export interface Transcript { turns: Turn[]; toolNames: string[] }
const MAX_STEPS = 8;
const BAD_STEP = "That wasn't one JSON object as asked. Answer again with JSON only.";

function toolsUnavailable(reply: string) {
  const words = reply.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ");
  return /\btools? (?:are|is|seem) (?:currently |actually )?(?:unavailable|missing|disabled|not (?:available|accessible|enabled))\b/.test(words)
    || /\btools? (?:aren't|isn't) (?:currently )?(?:available|accessible|enabled)\b/.test(words)
    || /\bi (?:don't have access to|do not have access to|can't access|cannot access|don't have|do not have) (?:the |my |any )?(?:bot[- ]manager |builder |required )?tools?\b/.test(words)
    || /\b(?:couldn't|could not|can't|cannot|unable to) (?:start|reach|use|access|run) (?:the |my |its )?(?:code |bot[- ])?(?:manager|tools?)\b/.test(words);
}

export async function runTask(task: OfflineTask, inputs: Inputs, model: Model, personPrompt: string) {
  const { defaultAnswer, emptyWorld } = await import("./builder-eval-offline-tasks.ts");
  const world = task.world?.() ?? emptyWorld();
  const system = systemPrompt(inputs);
  const attachedSkills = inputs.skills.filter(skill => skill.attached);
  const approvalTools = new Set(inputs.tools.filter(tool => tool._meta?.["agent-runtime/needsApproval"] === true).map(tool => tool.name));
  const run: Transcript = { turns: [], toolNames: [...inputs.tools.map(tool => tool.name), ...inputs.definition.builtins] };
  const transcript: string[] = [];
  const unscripted = new Set<string>();
  let codexCalls = 0, protocolNudges = 0;
  function answerCall({ tool, args }: ToolCall): Answer {
    if (run.toolNames.includes(tool)) {
      const scripted = task.answer?.(world, tool, args);
      if (scripted) return scripted;
      if (approvalTools.has(tool)) {
        // turn-loop.ts uses the model's qualified MCP tool name in the denial.
        const qualified = `${inputs.definition.mcpServers[0].name}__${tool}`;
        return { isError: true, result: { error: `The user declined tool '${qualified}'`, reason: null } };
      }
      const answer = skillAnswer(attachedSkills, tool, args) ?? defaultAnswer(world, tool, args);
      if (answer) return answer;
    }
    unscripted.add(tool);
    return { isError: true, result: { error: `${tool} isn't scripted offline for these arguments.` } };
  }
  async function turn(trigger: Turn["trigger"], input: string) {
    const record: Turn = { trigger, input, steps: 0, calls: [], says: [], badSteps: [] };
    run.turns.push(record);
    transcript.push(trigger === "person" ? `<person>${input}</person>` : input);
    let nudged = false;
    while (record.steps < MAX_STEPS + Number(nudged)) {
      record.steps++;
      const prompt = transcript.join("\n\n") + "\n\nYour next step, as one JSON object.";
      let text: string;
      try { codexCalls++; text = await model(system, prompt); }
      catch { codexCalls++; text = await model(system, prompt); }
      const step = parseStep(text);
      if (!step) {
        record.badSteps.push({ step: record.steps, text });
        transcript.push(`<you>${text}</you>`, `<harness>${BAD_STEP}</harness>`);
        continue;
      }
      transcript.push(`<you>${JSON.stringify(step)}</you>`);
      if ("reply" in step) {
        // Every listed tool is always there in this harness, so a reply saying one isn't is the harness's artifact
        // (the model expected function calls), whether or not the turn called a tool first.
        if (!nudged && toolsUnavailable(step.reply)) {
          transcript.push("<harness>The eval harness provides the listed tools through the JSON step. Use a calls array to call them. This note comes from the harness, not the person.</harness>");
          nudged = true;
          protocolNudges++;
          continue;
        }
        record.reply = step.reply;
        return;
      }
      if (step.say) record.says.push(step.say);
      for (const call of step.calls) {
        const answer = answerCall(call);
        record.calls.push({ step: record.steps, ...call, result: answer.result, isError: !!answer.isError });
        const result = typeof answer.result === "string" ? answer.result : JSON.stringify(answer.result);
        transcript.push(`<tool-result tool="${call.tool}">${result}</tool-result>`);
      }
    }
    throw new Error(`No reply in ${record.steps} steps`);
  }

  let error: string | undefined;
  const started = Date.now();
  try {
    await turn("person", personPrompt);
    // The manager's message starts a new turn only after the builder has finished the current one.
    // Tasks decide which briefs get a scripted answer. Keep their order if one step sent several.
    for (const previous of run.turns) {
      for (const call of previous.calls) {
        if (call.tool !== "work_on_bot" || call.isError || !task.managerAnswer) continue;
        const brief = call.result as Brief;
        const answer = task.managerAnswer(world, brief);
        if (answer) await turn("bot-manager", managerAnswerBlock(brief.bot.name, brief.agentId, answer, brief.brief));
      }
    }
  } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
  const checks = task.checks(run);
  return { ...run, checks, pass: !error && !unscripted.size && checks.every(check => check.pass), error,
    protocolNudges, steps: run.turns.reduce((sum, turn) => sum + turn.steps, 0), codexCalls, seconds: (Date.now() - started) / 1000, unscripted: [...unscripted] };
}

const positive = (name: string, fallback: number) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
};
export async function main() {
  console.log("Offline wording check with the node's builder instructions, attached skills and tool catalog. Bot work and card answers are simulated.");
  const rounds = positive("ROUNDS", 1), parallel = positive("OFFLINE_PARALLEL", 2);
  const out = resolve(process.env.OUT ?? "builder-eval-offline.json");
  const names = (process.env.TASKS ?? "smoke,owhat").split(",").map(name => name.trim());
  const jobs = Array.from({ length: rounds }, (_, i) => names.map(task => ({ task, round: i + 1 }))).flat();
  const inputs = await extractInputs(process.env, undefined, jobs.map(job => job.task));
  const { tasks } = await import("./builder-eval-offline-tasks.ts");
  const mapped = codexModel(inputs.model);
  const model = await codexDriver(mapped);
  const { paths, instructions } = await saveInputs(out, inputs, process.env.OFFLINE_INSTRUCTIONS);
  const queue = jobs.map((job, i) => ({ ...job, prompt: inputs.personPrompts[i] }));
  const results: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const run = await runTask(tasks[job.task], { ...inputs, instructions }, model, job.prompt);
      const info = { task: job.task, round: job.round, mode: "offline", model: inputs.model, effort: mapped.effort };
      results.push({ ...info, codexModel: mapped.slug, ...run, inputs: paths, profile: inputs.profile, overrides: inputs.overrides,
        costUsd: null, cost: "Codex CLI (no camelRun spend)" });
      // Save each finished run. A reader sees only complete JSON even with parallel jobs.
      const next = out + `.${process.pid}.tmp`;
      writeFileSync(next, JSON.stringify(results, null, 2));
      renameSync(next, out);
      console.log(JSON.stringify({ ...info, pass: run.pass, checks: run.checks.map(c => `${c.pass ? "PASS" : "FAIL"} ${c.name}`),
        steps: run.steps, protocolNudges: run.protocolNudges, codexCalls: run.codexCalls, seconds: run.seconds, unscripted: run.unscripted, error: run.error }));
    }
  }));
}
