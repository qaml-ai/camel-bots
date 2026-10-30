const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-af4c59f613c60052f";
const { isBusy } = await import(`${W}/templates/lib/core/guard.ts`);
const { aiTrouble } = await import(`${W}/templates/lib/trivia/ai.ts`);
const texts = [
  "The AI request failed; try again",                       // ctx.ai: 429/5xx after the fallback model (src/app/ai.ts:586)
  "The AI didn't answer in time: ctx.ai stops 5 s before",   // AI_TOO_SLOW
  "The AI run failed: model_error",                          // ctx.ai run error
  "The AI service is busy; try again in a moment",           // ctx.decide 429
  "The decision failed; try again",                          // ctx.decide 5xx/network
  "The decision didn't come in time: ctx.decide stops",      // DECIDE_TOO_SLOW
  "ctx.decide is not available right now: try again later, or fall back to ctx.ai", // DECIDE_UNAVAILABLE
  "ctx.decide's request was refused: state too large",       // 400, the bot's bug
  "This bot has used today's AI budget ($5); it resets at midnight UTC",
];
for (const t of texts) console.log(String(isBusy(new Error(t))).padEnd(6), aiTrouble(new Error(t)).padEnd(7), t);
