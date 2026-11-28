/**
 * Answers to camel-builder's approval cards that don't come from their buttons.
 *
 * A person typing "yes" while camel-builder's approval card waits (publish, delete, roll back…): that is their answer to
 * that card, not a new message, which would close the card unanswered and leave camel-builder asking again. The web
 * chat and Discord DMs answer the card with it.
 *
 * Only a clear yes counts: short, no question, no "no"/"wait"/"but", and every word either a yes ("yes", "ok", "do
 * it", "confirm"), filler ("please", "now"), the card's own action ("delete", "publish"), or the bot's name. A word
 * naming another action ("publish" while the card deletes) makes it not a yes to this card: it goes to camel-builder
 * as a message. An expired card is never answered (camelRun's own expiry; the caller checks `expiresAt`).
 *
 * No imports: the web app imports this file too, as `@shared/card-answers`.
 */

/**
 * The tools a person approves before each call, in the chat's approval card (camelRun asks them, and calls again with
 * their approval in the identity token): what can't be undone.
 */
export const APPROVED_TOOLS = [
  "publish_bot", "rollback_bot", "update_templates", "undo_template_update", "delete_bot", "uninstall", "add_all_channels",
  "enable_server_members", "set_made_with", "remove_app", "set_bot_profile", "set_app_pictures",
  "invite_editor", "remove_bot_secret", "turn_off_public_link",
] as const;
/** Only module ids can add a dashboard page (templates/assemble.ts, PAGE_PATH). */
export function templatePageList(pages: unknown, locale: string): string {
  if (!Array.isArray(pages)) return "";
  const ids = pages.filter((page): page is string => typeof page === "string" && /^[a-z][a-z0-9-]{0,15}$/.test(page));
  return new Intl.ListFormat(locale).format(new Set(ids));
}

const ownerActions: Record<string, string> = {
  delete_bot: "delete it",
  set_made_with: "change its Made with camelAI line",
  remove_app: "remove its Discord app",
  invite_editor: "invite an editor",
  remove_bot_secret: "remove its secrets",
  turn_off_public_link: "turn off its public link",
};

export const editorApprovalReason = (tool: string) => Object.hasOwn(ownerActions, tool)
  ? `Only the bot's owner can ${ownerActions[tool]}. Ask its owner.`
  : null;

const YES = new Set([
  "y", "yes", "yeah", "yea", "yep", "yup", "ya", "yah", "yess", "yesss", "ok", "okay", "okey", "k", "kk", "sure", "confirm", "confirmed",
  "approve", "approved", "agreed", "absolutely", "definitely", "proceed", "go", "👍", "✅", "si", "sí", "oui", "ja", "tak", "sim", "da", "evet",
  "claro", "confirmo", "confirmar", "beleza", "blz", "fechou", "dale", "bestätigen", "bestaetigen", "confirmer",
]);
const FILLER = new Set([
  "please", "pls", "plz", "now", "it", "that", "this", "the", "just", "then", "and", "do", "for", "ahead", "one", "bot", "lets", "let", "s", "go", "on", "i", "want", "to", "my",
  "por", "favor", "agora", "ahora", "já", "ele", "lo", "la", "el", "o", "a", "es", "bitte", "jetzt", "svp", "maintenant", "pode", "vai",
]);
const NO = new Set([
  "no", "nope", "nah", "not", "dont", "don't", "never", "wait", "stop", "cancel", "keep", "but", "instead", "hold", "later", "first", "before", "after", "nie", "nein", "non",
  "não", "nao", "nicht", "pas", "jamais", "nunca", "espera", "espere", "warte", "attends", "cancelar", "abbrechen", "annuler", "parar", "pare",
]);

/** The words naming each approved tool's action (its card's verb, and how people say it). */
const VERBS: Record<string, readonly string[]> = {
  publish_bot: [
    "publish", "release", "ship", "live", "deploy",
    "publica", "publicar", "publicarlo", "publícalo", "publicalo", "publicá", "lançar", "lancar", "lança", "lanca", "lanzar", "lanza", "lanzalo", "subir", "sube", "sobe",
    "veröffentlichen", "veroeffentlichen", "veröffentliche", "veroeffentliche",
    "publier", "publie", "publiez",
    "pubblica", "pubblicare",
    "opublikuj", "yayınla", "yayinla", "publiceren", "опубликовать", "опубликуй",
  ],
  rollback_bot: ["roll", "back", "rollback", "revert"],
  delete_bot: ["delete", "remove", "destroy"],
  uninstall: ["remove", "uninstall"],
  add_all_channels: ["add", "every", "all", "channels"],
  // set_made_with: its card's direction only (MADE_WITH_VERBS).
  set_made_with: ["take", "off", "remove", "put", "back", "show", "restore"],
  enable_server_members: ["enable", "turn", "server", "members"],
  remove_app: ["remove", "delete", "app"],
  set_bot_profile: ["change", "set", "update", "apply", "look"],
  set_app_pictures: ["change", "set", "update", "apply", "picture", "pictures", "banner"],
  // A bot's hello card (post_hello, a form): its yes is Post it.
  post_hello: ["post", "send"],
};
const ACTIONS = new Set(Object.values(VERBS).flat());
/**
 * set_made_with's card goes one way, so only that way's words are a yes to it: "put it back" on a card that takes the
 * line off is a new request, never a yes to the charge.
 */
const MADE_WITH_VERBS = { off: ["take", "off", "remove"], on: ["put", "back", "show", "restore"] } as const;
/** What people call the line: these fit a yes to set_made_with's card ("take the tag off"), but say no yes alone. */
const MADE_WITH_WORDS = new Set(["made", "with", "camelai", "line", "tag", "watermark"]);

/**
 * Whether `text` is the person's clear yes to an approval card for `tool` (with or without `bot__`) about the bot
 * `names` (its name; any of them may be typed, with or without @).
 */
export function typedApproval(text: string, tool: string, names: readonly string[] = [], args: { shown?: unknown } = {}): boolean {
  const said = text.trim().toLowerCase();
  if (!said || said.length > 80 || said.includes("?")) return false;
  const action = tool.replace(/^bot__/, "");
  const madeWith = action === "set_made_with";
  const verbs: readonly string[] | undefined = madeWith ? (args.shown === true ? MADE_WITH_VERBS.on : args.shown === false ? MADE_WITH_VERBS.off : undefined) : VERBS[action];
  if (!verbs) return false;
  const bots = new Set(names.map(name => name.toLowerCase().replace(/^@/, "")));
  const words = said.replace(/[’']/g, "").replace(/[^\p{L}\p{N}@_\-\s👍✅]/gu, " ").split(/\s+/).filter(Boolean).map(word => word.replace(/^@/, ""));
  if (!words.length || words.some(word => NO.has(word))) return false;
  const versioned = tool.endsWith("publish_bot") || tool.endsWith("rollback_bot");
  const fits = (word: string) => YES.has(word) || FILLER.has(word) || verbs.includes(word) || bots.has(word) || (madeWith && MADE_WITH_WORDS.has(word)) || (versioned && /^(?:v|version)?\d+$/.test(word)) || (versioned && word === "version");
  if (!words.every(fits)) return false;
  // Another action's word ("publish" on a delete card) never gets here: it doesn't fit. Something must say yes.
  return words.some(word => YES.has(word) || ACTIONS.has(word)) || /\b(?:do it|go ahead|go for it)\b/.test(words.join(" "));
}

/**
 * Why an approval about a bot the person doesn't have was declined without asking them (camel-builder named an id it
 * made up, or a bot deleted since): what camel-builder reads in the call's result. `deleted`: who deleted it and when,
 * when the server knows (src/api/builder.ts `deletedNote`).
 */
export const unknownBotReason = (bot: string, deleted?: string) =>
  `${UNKNOWN_BOT} "${bot}", so they weren't asked. ${deleted ?? "Call list_bots, then call again with the right bot's id."}`;
/** How that reason begins: a card whose call was declined with it says so (the chat finds it in the call's result). */
export const UNKNOWN_BOT = "the person has no bot";

/** A builder tool or approval card cannot act in a server added through the bot's public link. */
export const otherServerReason = (uninstall = false) =>
  "That is someone else's server. They added the bot with its public link, so camel-builder can't change anything there. " +
  (uninstall
    ? "You can remove it on the website, on the bot's Share tab under its other servers. That also stops that server adding it again."
    : "You manage those servers on the bot's Share tab on the website.");
