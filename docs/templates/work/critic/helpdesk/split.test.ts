import { test } from "node:test";
import { splitNotes } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/templates/lib/helpdesk/importer.ts";
test("rules", () => {
  console.log(JSON.stringify(splitNotes("**Server rules**\n1. No NSFW.\n2. No spam.\n3. No doxxing.\n4. Be respectful.\n5. English only."), null, 1));
  console.log(JSON.stringify(splitNotes("1. No NSFW.\n2. No spam.\n3. No doxxing.\n4. Be respectful.\n5. English only."), null, 1));
  console.log(JSON.stringify(splitNotes("Rule 1 - No NSFW\nRule 2 - No spam or self-promo\nRule 3 - Listen to staff"), null, 1));
});
