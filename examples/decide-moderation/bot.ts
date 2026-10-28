// A moderation bot deciding with ctx.decide (docs/guides.md, "Deciding with ctx.decide"): every message gets one
// decision with four questions; above 0.9 it is deleted, above 0.5 the mod log hears of it. The mod log is one of the
// bot's channels. tests/app-decide.test.ts runs it end to end.
import type { Bot, Manifest, Questions } from "camel-bots";
export const manifest = { messages: true } satisfies Manifest; // to delete anyone's message
const RULES = {
  toxic: { type: "noul", instructions: "Insults, slurs or threats against someone." },
  spam: { type: "noul", instructions: "Spam, a scam, or a phishing or scam link." },
  nsfw: { type: "noul", instructions: "Sexual or graphic content." },
  harassment: { type: "score", instructions: "How much it harasses a member.", criteria: ["none", "teasing", "targeted", "severe"] },
} satisfies Questions;
const MOD_LOG = "<mod-log channel id>";
export default {
  async message(event, ctx) {
    if (!event.guild || !event.message.content.trim()) return;
    const { answers } = await ctx.decide({ state: event.message.content, questions: RULES });
    const scores = { toxic: answers.toxic.noul, spam: answers.spam.noul, nsfw: answers.nsfw.noul, harassment: answers.harassment.score / 3 };
    const [rule, p] = Object.entries(scores).sort((a, b) => b[1] - a[1])[0]!;
    if (p > 0.9) await ctx.discord.deleteMessage(event.message.id, event.channel, { reason: `${rule} ${p.toFixed(2)}` });
    if (p > 0.5) await ctx.discord.send(MOD_LOG, `${p > 0.9 ? "Deleted" : "Flagged"} (${rule} ${p.toFixed(2)}) from <@${event.user.id}>: ${event.message.content.slice(0, 300)}`);
  },
} satisfies Bot;
