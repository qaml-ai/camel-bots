import { translate as translateText } from "@/i18n";
import type { ChatInput, ToolPart } from "@camelai/run/chat";
import { editorApprovalReason, typedApproval } from "@shared/card-answers";
import type { Bot } from "@/api/types";
import { approvalWords } from "./approval";
import { activitySetupBot, cardKind } from "./chat-rows";
import { toolName } from "./steps";

/** A bot an approval names: by its id alone, as the approved tools take it (a name could move to another bot). */
export const botById = <B extends { id: string }>(bots: readonly B[], ref: unknown): B | null => (typeof ref === "string" ? (bots.find((bot) => bot.id === ref) ?? null) : null);
/** The bot an app runs (remove_app's card names the app by its id), if any. */
export const appBot = <B extends { app: { id: string } | null }>(bots: readonly B[], app: unknown): B | null => (typeof app === "string" ? (bots.find((bot) => bot.app?.id === app) ?? null) : null);
/** A bot a question or a token request names: by its id or its name. */
export const findBot = <B extends { id: string; name: string }>(bots: readonly B[], ref: unknown): B | null =>
  typeof ref === "string" ? (bots.find((bot) => bot.id === ref || bot.name.toLowerCase() === ref.replace(/^@/, "").toLowerCase()) ?? null) : null;

/** What a card waiting for an answer asks, in a sentence for screen readers ("camel-builder is asking: …"). */
export function cardPrompt(part: ToolPart, bots: readonly Bot[]): string | null {
  const kind = cardKind(part);
  const input = part.input;
  const asking = (words: string) => translateText("camel-builder is asking: {value1}", { value1: String(words) });
  if (kind === "question") {
    const question = input?.detail.questions?.[0]?.question;
    return question ? asking(question) : null;
  }
  if (kind === "approval") {
    const args = (input?.detail.arguments ?? part.args ?? {}) as Record<string, unknown>;
    const bot = botById(bots, args.bot) ?? appBot(bots, args.app);
    // Never words about a bot the card can't name: it offers nothing to approve.
    if (typeof args.bot === "string" && !bot) return translateText("camel-builder is asking about a bot that isn't in your list.");
    const tool = input?.detail.tool ?? part.name;
    if (bot?.sharing?.role === "collaborator" && editorApprovalReason(toolName(tool))) return null;
    return asking(approvalWords(tool, args, bot).title);
  }
  if (kind === "token") {
    const bot = findBot(bots, part.args?.bot);
    return asking(bot ? translateText("Connect {value1}'s Discord app", { value1: String(bot.name) }) : "Connect your Discord app");
  }
  if (kind === "activity") {
    const bot = botById(bots, activitySetupBot(input?.detail.url)) ?? findBot(bots, part.args?.bot);
    return bot ? asking(translateText("Put {bot}'s dashboard inside Discord", { bot: bot.name })) : null;
  }
  if (kind === "hello" && input) return asking(helloParts(input.message).intro);
  if (kind === "pickServer" && input) return asking(pickServerText(input.kind === "form" ? helloParts(input.message).intro : input.message));
  return null;
}

/**
 * The words pick_test_server's card comes with from the server, in English (src/api/builder.ts: PICK_SERVER_TITLE,
 * PICK_SERVER_BODY, and the link's message): translated when a text is exactly one of them, else as it came.
 */
export function pickServerText(text: string): string {
  switch (text) {
    case "Which server is this bot for?":
      return translateText("Which server is this bot for?");
    case "Your test channel will copy its channels and roles, so you can try the bot the way your members will see it.":
      return translateText("Your test channel will copy its channels and roles, so you can try the bot the way your members will see it.");
    case "Pick the server your test channel should copy":
      return translateText("Pick the server your test channel should copy");
    default:
      return text;
  }
}

/** One of the card's buttons: the last two choices are ours (Another server, Lots of servers); a server shows by its name. */
export function pickServerChoice(option: { value: string; title: string }): string {
  if (option.value === "another" && option.title === "Another server") return translateText("Another server");
  if (option.value === "many" && option.title === "Lots of servers") return translateText("Lots of servers");
  return option.title;
}

/** A form's titled choices, as src/api/builder.ts choiceForm reads them. */
export function choiceOptions(input: Pick<ChatInput, "kind" | "detail">): { field: string; options: Array<{ value: string; title: string }> } | null {
  if (input.kind !== "form") return null;
  const properties = (input.detail.requestedSchema as { properties?: Record<string, { oneOf?: unknown }> } | undefined)?.properties;
  const fields = Object.entries(properties ?? {});
  if (fields.length !== 1) return null;
  const [field, spec] = fields[0]!;
  if (!Array.isArray(spec?.oneOf) || !spec.oneOf.length) return null;
  const options: Array<{ value: string; title: string }> = [];
  for (const option of spec.oneOf as Array<{ const?: unknown; title?: unknown }>) {
    if (typeof option?.const !== "string" || typeof option.title !== "string") return null;
    options.push({ value: option.const, title: option.title });
  }
  return { field, options };
}

/**
 * A bot's hello card's words (post_hello: src/api/builder.ts HELLO_FORM): the offer, a blank line, then the hello it
 * would post.
 */
export function helloParts(message: string): { intro: string; text: string } {
  const [intro = "", ...words] = message.split("\n\n");
  return { intro, text: words.join("\n\n") };
}

/**
 * The approval a message answers instead of going to camel-builder: the waiting card's, when the message is a clear yes
 * to it (`@shared/card-answers`: "yes", "do it", "delete it"; never words for another action) and it hasn't expired.
 * Never for a bot the card can't name: that card offers nothing to approve.
 */
export function typedApprovalOf(text: string, part: ToolPart | null, bots: readonly Bot[], now = Date.now()): ChatInput | null {
  const input = part?.state === "input_required" ? part.input : undefined;
  if (!part || !input || input.answering || input.expiresAt <= now) return null;
  // A bot's hello card: a clear yes is Post it.
  if (cardKind(part) === "hello" && input.kind === "form") return typedApproval(text, "post_hello") ? input : null;
  if (cardKind(part) !== "approval" || input.kind !== "approval") return null;
  const args = (input.detail.arguments ?? {}) as Record<string, unknown>;
  const bot = botById(bots, args.bot) ?? appBot(bots, args.app);
  if (typeof args.bot === "string" && !bot) return null;
  return typedApproval(text, String(input.detail.tool ?? part.name), bot ? [bot.name] : [], args) ? input : null;
}
