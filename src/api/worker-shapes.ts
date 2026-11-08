/**
 * What camel-builder's workers (src/api/bot-workers.ts) and shared bots' manager agents (src/api/bot-managers.ts) have
 * alike: their sections of camel-builder's guide and the shape of their answer. No imports, so either module can load
 * first (they import each other through src/api/builder.ts).
 */

/** camel-builder's guide's sections a worker needs too: how a draft is worked on, and what a bot is. */
export const WORKER_SECTIONS = ["How you work", "Tokens and other people's text", "The bot module", "ctx", "Agents: conversations with tools"];

/** `names`' sections of a markdown guide (`## name` to the next `## `), in its order; a missing one is an error. */
export function guideSections(markdown: string, names: readonly string[]): string {
  const sections = markdown.split(/^(?=## )/m).filter(section => section.startsWith("## "));
  const kept = sections.filter(section => names.includes(section.slice(3, section.indexOf("\n")).trim()));
  if (kept.length !== names.length) throw new Error(`The guide lacks a section of ${names.join(", ")}`);
  return kept.join("").trimEnd();
}

/** What a worker answers with (its notification's output), as docs/bot-worker.md asks it. */
export const WORKER_OUTPUT = {
  type: "object",
  properties: {
    summary: { type: "string", description: "What you did, for the person, in a sentence or two" },
    checks: { type: "string", enum: ["passed", "failed", "not_run"], description: "The last check (or save) of the draft as you leave it" },
    saved: { type: "boolean", description: "Whether this task saved the bot's code" },
    questions: { type: "array", items: { type: "string" }, description: "Questions for the person; empty when none" },
  },
  required: ["summary", "checks", "saved", "questions"],
  additionalProperties: false,
};
