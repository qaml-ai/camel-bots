import { test } from "node:test";
import { splitNotes } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/templates/lib/helpdesk/importer.ts";
import { parseUsed, cleanAnswer } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/templates/lib/helpdesk/agent.ts";
test("qa", () => {
  console.log(JSON.stringify(splitNotes("Q: How do I join?\nA: Use play.example.net on Java 1.21.\nQ: Is it free?\nA: Yes, always free to play.\nQ: Can I use cracked clients?\nA: No, premium accounts only.").map(p => p.title)));
  console.log(JSON.stringify(parseUsed("You need level 5.\nNote: ask in #help.", [3, 7])));
  console.log(JSON.stringify(parseUsed("I don't know that one.\nNotes: none", [3, 7])));
  console.log(JSON.stringify(cleanAnswer("Join https://discord.gg/abc now", [{ id: 1, title: "Invite", body: "Our server: https://discord.gg/abcdef", also: "" } as any])));
});
