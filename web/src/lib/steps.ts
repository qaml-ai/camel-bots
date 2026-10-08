import type { ToolPart } from "@camelai/run/chat";

/** A builder tool call in plain words: "Wrote bot.ts", "Ran 3 checks", "Tried /roll". */
export function stepLabel(part: ToolPart): string {
  const done = part.state === "done";
  const args = part.args ?? {};
  const raw = typeof args.path === "string" ? args.path : typeof args.file === "string" ? args.file : null;
  // camelRun's file tools see the draft at /bot.
  const path = raw?.replace(/^\/bot(\/|$)/, "") || null;
  const name = part.name.toLowerCase();
  const data = (part.result?.data ?? safeJson(part.result?.text)) as Record<string, unknown> | undefined;
  // The builder's tools: camelRun's file tools (read, write, edit, ls, glob, grep) on the draft, and save, check,
  // preview and logs; and the ones before them (list_files, read_file, write_file, delete_file).
  if (name === "save") {
    const problems = Array.isArray(data?.problems) ? data.problems.length : 0;
    if (!done) return "Saving";
    return problems ? `Found ${problems} ${problems === 1 ? "problem" : "problems"}` : "Saved";
  }
  if (/delete|remove/.test(name)) return `${done ? "Removed" : "Removing"} ${path ?? "a file"}`;
  if (name === "edit") return `${done ? "Edited" : "Editing"} ${path ?? "your bot"}`;
  if (/write|edit|create|patch/.test(name)) return `${done ? "Wrote" : "Writing"} ${path ?? "your bot"}`;
  if (name === "grep") {
    const pattern = typeof args.pattern === "string" ? `“${args.pattern.slice(0, 24)}”` : "the code";
    return `${done ? "Searched for" : "Searching for"} ${pattern}`;
  }
  if (/(^|_)list(_|$)|^ls$|^glob$/.test(name)) return done ? "Looked through the files" : "Looking through the files";
  if (/(^|_)(read|view|open|cat)(_|$)/.test(name)) return `${done ? "Read" : "Reading"} ${path ?? "your bot"}`;
  if (/check|test|lint|typecheck/.test(name)) {
    const count = typeof data?.checks === "number" ? data.checks : null;
    const problems = Array.isArray(data?.problems) ? data.problems.length : 0;
    if (!done) return "Running checks";
    if (problems) return `Found ${problems} ${problems === 1 ? "problem" : "problems"}`;
    return count ? `Ran ${count} checks` : "Checks passed";
  }
  if (/preview|try|simulate/.test(name)) {
    const what = typeof args.command === "string" ? `/${args.command.replace(/^\//, "")}`
      : typeof args.content === "string" ? `“${args.content.slice(0, 24)}”`
      : typeof args.customId === "string" ? "a button" : "it out";
    return `${done ? "Tried" : "Trying"} ${what}`;
  }
  if (/log/.test(name)) return done ? "Read the live logs" : "Reading the live logs";
  const words = part.name.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function safeJson(text?: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The steps that changed or tried something, in a line: "Wrote bot.ts · Ran 3 checks · Tried /roll". */
export function stepsSummary(parts: ToolPart[]): string {
  const labels = [...new Set(parts.filter((part) => !/(^|_)(read|list|view|open|cat|ls|glob|grep)(_|$)/i.test(part.name)).map(stepLabel))];
  const shown = labels.length ? labels : [...new Set(parts.map(stepLabel))];
  return shown.length > 3 ? `${shown.slice(0, 3).join(" · ")} +${shown.length - 3}` : shown.join(" · ");
}

