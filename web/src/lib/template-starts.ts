import { PICKED_ANSWER, TEMPLATE_STARTS, templateStartNeedsBuilder, type StartAnswer, type TemplateStart } from "@shared/template-starts";
import type { Api, Bot, StartTemplate, TemplateStarted } from "@/api";
import type { Locale } from "@/i18n";
import { allAddOns, startScreen } from "./start-screens";
import { ideaBot, STARTING_TRIES, STARTING_WAIT_MS } from "./idea";
import { KICKOFF_KEY, sessionStore } from "./kickoff";
import { shortDescription, uniqueName } from "./naming";
import { RESERVED_NAMES, usedPictures, pictureKey, freeColor, pictureColor } from "./create-flow";

/** The known add-ons, once each, in the link's order. Unknown ids never become words. */
export function pickedMessage(slug: string, picks: readonly string[], translate?: (source: string) => string): string {
  const addOns = allAddOns(startScreen(slug));
  return [...new Set(picks)].flatMap(id => {
    const addOn = addOns.find(addOn => addOn.id === id);
    return addOn ? [translate ? translate(addOn.sentence) : addOn.sentence] : [];
  }).join("\n");
}

export function templateAnswers(slug: string, picks: readonly string[], translate?: (source: string) => string): StartAnswer[] {
  const picked = pickedMessage(slug, picks, translate);
  const tr = (text: string) => (translate ? translate(text) : text);
  return [
    ...(picked ? [{ id: PICKED_ANSWER.id, label: tr(PICKED_ANSWER.label), message: picked }] : []),
    ...(TEMPLATE_STARTS[slug]?.answers ?? []).map(answer => ({
      ...answer,
      label: tr(answer.label),
      message: tr(answer.message),
    })),
  ];
}

export const templateAnswerMessage = (name: string, message: string) => `@${name} ${message}`;

/**
 * The automatic kickoff message sent to camel-builder after deterministic template copy:
 * - Case 1 (blank customization AND (English OR multilingual slug like `voice`)): null — opens directly on the Add to Discord card.
 * - Case 2 (typed customization OR non-English locale on a non-voice slug): returns the user's customization text,
 *   or a natural localized translation request when customization was left blank.
 */
export function templateKickoffMessage(
  slug: string,
  options: {
    customization?: string | null;
    locale: Locale;
    languageName: string;
    t: (source: string, values?: Record<string, string | number>) => string;
  },
): string | null {
  if (!templateStartNeedsBuilder(slug, options)) return null;
  const custom = options.customization?.trim();
  if (custom) return custom;
  return options.t("Translate this bot's Discord commands, messages, and buttons into {language}.", { language: options.languageName });
}

/**
 * The bot a template makes: the page's own name, numbered when taken (as suggestName does), and its own picture when
 * none of their bots shows it, else the seed's (as an idea's); the description from the seed.
 */
export function templateBot(entry: TemplateStart, bots: readonly Bot[]) {
  const idea = ideaBot(entry.seed, bots);
  const used = usedPictures(bots);
  const name = entry.name ? uniqueName(entry.name, [...bots.map((bot) => bot.name), ...RESERVED_NAMES]) : idea.name;
  const own = entry.emoji && !used.includes(pictureKey(entry.emoji)) ? entry.emoji : null;
  return { ...idea, name, ...(own ? { avatarEmoji: own, avatarColor: freeColor(own, used) ?? pictureColor(own) ?? idea.avatarColor } : {}) };
}

export interface StartTemplateOptions {
  /** Preloaded start metadata from Quick-Start (avoids a second GET /api/template-starts/:id). */
  start?: { slug: string; picks: readonly string[] };
  /** Custom bot payload from Quick-Start (name/appId, avatar, look, customization, locale, pickedMessage). */
  input?: StartTemplate;
  /** Case 2 kickoff message to send automatically once the template is copied. */
  kickoff?: string | null;
  /** Localized fallback seed when deterministic template copying fails (`templated === false`). */
  fallbackSeed?: string;
}

/**
 * Start a template bot once: deterministically copies the template at $0 AI cost.
 * Writes a builder kickoff only when Case 2 needs customization/translation (`options.kickoff`) or when copying fell back (`!templated`).
 */
export async function startTemplate(
  api: Pick<Api, "templateStart" | "startTemplate">,
  id: string,
  bots: readonly Bot[],
  storage: Pick<Storage, "setItem"> | null = sessionStore(),
  wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
  options: StartTemplateOptions = {},
): Promise<TemplateStarted> {
  const start = options.start ?? await api.templateStart(id);
  const entry = TEMPLATE_STARTS[start.slug];
  if (!entry) throw new Error("This start expired. Open its link again.");
  const picked = pickedMessage(start.slug, start.picks);
  const payload: StartTemplate = options.input ?? {
    ...templateBot(entry, bots),
    description: shortDescription(entry.seed),
    ...(picked ? { pickedMessage: picked } : {}),
  };
  for (let attempt = 1; ; attempt++) {
    try {
      const made = await api.startTemplate(id, payload);
      if (made.created) {
        const kickoffText = made.templated
          ? options.kickoff?.trim() || null
          : [options.fallbackSeed ?? entry.seed, options.input?.customization?.trim()].filter(Boolean).join("\n");
        if (kickoffText) {
          try { storage?.setItem(KICKOFF_KEY(made.bot.id), kickoffText); }
          catch { /* Without storage camel-builder waits for the first message. */ }
        }
      }
      return made;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "start_starting" || attempt >= STARTING_TRIES) throw error;
      await wait(STARTING_WAIT_MS);
    }
  }
}
