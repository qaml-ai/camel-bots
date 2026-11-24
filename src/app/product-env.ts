// main.ts and the builder eval build the node's product settings here so an eval runs what production runs.
import { builderTemplates, builderThinking as thinkingLevel, builderWeb } from "../api/builder.ts";
import { promptMode } from "../api/guides.ts";
import { camelRunSkillsEnabled } from "../api/skills.ts";
import { templateStartsMode } from "../api/template-starts.ts";
import { bioTestFromEnv } from "../discord/bio-test.ts";
import { breakerLimits } from "../discord/breaker.ts";
import { healMode } from "../ops/heal-verdict.ts";
import { DEFAULT_REFERRALS } from "../ops/referrals-report.ts";
import { DEFAULT_CREATORS_MODE } from "../shared/creators.ts";
import { FREE_TIER } from "../shared/free-tier.ts";
import { DEFAULT_REWARDS } from "../shared/rewards.ts";
import { parseCreditSkus } from "./credit-skus.ts";
import { DEFAULT_GPT_COST_MULTIPLIER, parseGptCostMultiplier } from "./credits.ts";
import { twitchFromEnv } from "./twitch.ts";

export type ProductOptions = ReturnType<typeof productOptionsFromEnv>;

export function productOptionsFromEnv(env: Record<string, string | undefined>) {
  const builderV2New = env.BUILDER_V2_NEW === "on";
  const nativeBotAiText = env.BOT_AI_V2_TEXT === "on";
  const nativeBotAgents = env.BOT_AGENTS_V2 === "on";
  const localCredits = env.LOCAL_END_USER_CREDITS !== "0";
  const gptCostMultiplier = parseGptCostMultiplier(env.GPT_CREDIT_MULTIPLIER, DEFAULT_GPT_COST_MULTIPLIER);
  const builderThinking = thinkingLevel(env.BUILDER_THINKING);
  const builderPrompt = promptMode(env.BUILDER_PROMPT);
  // camelRun's end-user credits keep camel-builder's and the bots' daily budgets, always (src/app/credits.ts). The old
  // END_USER_CREDITS switch is gone: "on" (what production had) is ignored, and anything else stops the node, since it no
  // longer turns anything off. The rollback is camelRun's (docs/operations/staged-rollouts.md).
  if (env.END_USER_CREDITS && env.END_USER_CREDITS !== "on") throw new Error(`END_USER_CREDITS=${JSON.stringify(env.END_USER_CREDITS)} does nothing now: end-user credits are always on. To turn camelRun's metering off, see docs/operations/staged-rollouts.md ("Rolling back credits"); else unset it`);
  if (env.END_USER_CREDITS_OWNERS) throw new Error("END_USER_CREDITS_OWNERS does nothing now: end-user credits are on for everyone. Unset it");
  // VOICE: `on`, bots with `listen` join voice channels and hear speech (src/app/voice.ts), with camelRun's voice.* webhooks
  // signed with CAMELRUN_WEBHOOK_SECRET (required then). Off unless `on`.
  if (env.VOICE && env.VOICE !== "on" && env.VOICE !== "off") throw new Error(`VOICE is "on", "off" or unset, not ${JSON.stringify(env.VOICE)}`);
  const webhookSecret = env.CAMELRUN_WEBHOOK_SECRET;
  if (env.VOICE === "on" && !webhookSecret) throw new Error(`Set CAMELRUN_WEBHOOK_SECRET (see the README's "Run locally")`);
  // SHARED_PRESENCE: `on` once Discord granted the camel app its Presence intent (docs/operations/data-handling.md):
  // shared-app bots with `presence` read and hear members' presences. Off unless `on`: asking for an intent Discord
  // hasn't granted closes the gateway (4014), so it stays off until then.
  if (env.SHARED_PRESENCE && env.SHARED_PRESENCE !== "on" && env.SHARED_PRESENCE !== "off") throw new Error(`SHARED_PRESENCE is "on", "off" or unset, not ${JSON.stringify(env.SHARED_PRESENCE)}`);
  // Earned credits launch on by default; all numbers live in the shared module.
  const creatorsMode = env.CREATORS ?? DEFAULT_CREATORS_MODE;
  if (creatorsMode !== "off" && creatorsMode !== "team" && creatorsMode !== "on") throw new Error('CREATORS must be "off", "team" or "on"');
  const rewardsMode = env.CREDIT_REWARDS ?? DEFAULT_REWARDS.mode;
  if (rewardsMode !== "off" && rewardsMode !== "team" && rewardsMode !== "on") throw new Error('CREDIT_REWARDS must be "off", "team" or "on"');
  const rewardsMonthlyCredits = Number(env.REWARDS_MONTHLY_CREDITS ?? DEFAULT_REWARDS.monthlyCredits);
  if (!Number.isSafeInteger(rewardsMonthlyCredits) || rewardsMonthlyCredits <= 0) throw new Error("REWARDS_MONTHLY_CREDITS must be a positive integer");
  const publicLinks = env.PUBLIC_LINKS ?? "on";
  if (publicLinks !== "on" && publicLinks !== "off") throw new Error('PUBLIC_LINKS must be "on" or "off"');
  const startsMode = templateStartsMode(env.TEMPLATE_STARTS);
  // Referrals stay attributed while off; grants are covered by the referrer's rollout group.
  const referralsMode = env.REFERRALS ?? "off";
  if (referralsMode !== "off" && referralsMode !== "team" && referralsMode !== "on") throw new Error('REFERRALS must be "off", "team" or "on"');
  const referralsMonthlyUsd = Number(env.REFERRALS_MONTHLY_USD ?? DEFAULT_REFERRALS.monthlyUsd);
  if (!Number.isFinite(referralsMonthlyUsd) || referralsMonthlyUsd <= 0) throw new Error("REFERRALS_MONTHLY_USD must be positive");
  // Twitch for bots (src/app/twitch.ts): on with TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET and TWITCH_EVENTSUB_SECRET
  // (and PUBLIC_URL, where Twitch posts). The node logs why it is off while any is missing.
  const twitch = twitchFromEnv(env);
  // BIO_TEST: the About me line test (src/discord/bio-test.ts), on unless `off` (or false, 0; any case, spaces trimmed;
  // another value stops the node). Off, each node's start sends the test's servers the usual line back, for good
  // (docs/operations/README.md, "The About me line test").
  const bioTest = bioTestFromEnv(env.BIO_TEST);
  // HEAL_MODE: self-healing (docs/operations/self-heal.md). `off` (the default) attempts nothing; `shadow` attempts and
  // verifies fixes of live bots' failures on the watcher's rounds and records them (scripts/ops.ts heal --attempts),
  // never releasing one. `on` prompts the owner's normal builder in their chat, on their builder budget.
  // Anything else stops the node. The bots' heal workers use camel-builder's model (BUILDER_MODEL).
  const heal = { mode: healMode(env.HEAL_MODE) };
  // CREDIT_SKUS: paid credits (docs/paid-credits.md), `pack500:<sku id>,pack1000:<sku id>,pack2500:<sku id>,plan:<sku id>`.
  // Unset or empty, they are off and nothing changes; a malformed value stops the node.
  const creditSkus = parseCreditSkus(env.CREDIT_SKUS);

  return {
    ...(builderV2New ? { builderV2New } : {}),
    ...(nativeBotAiText ? { nativeBotAiText } : {}),
    ...(nativeBotAgents ? { nativeBotAgents } : {}),
    ...(localCredits ? { localCredits, gptCostMultiplier } : {}),
    camelRun: {
      dailyUsd: FREE_TIER.botDailyUsd,
      decideDailyUsd: Number(env.DECIDE_DAILY_USD ?? 0.25),
      ...(env.BOT_MODEL ? { botModel: env.BOT_MODEL } : {}),
      ...(env.BOT_MODEL_FALLBACK ? { botModelFallback: env.BOT_MODEL_FALLBACK } : {}),
      ...(env.BUILDER_MODEL ? { builderModel: env.BUILDER_MODEL } : {}),
      ...(env.BUILDER_V2_MODEL ? { builderV2Model: env.BUILDER_V2_MODEL } : {}),
      ...(env.MANAGER_V2_MODEL ? { managerV2Model: env.MANAGER_V2_MODEL } : {}),
      ...(env.BUILDER_VISION_MODEL ? { builderVisionModel: env.BUILDER_VISION_MODEL } : {}),
      ...(builderThinking ? { builderThinking } : {}),
      builderPrompt,
      builderWeb: builderWeb(env.BUILDER_WEB),
      builderTemplates: builderTemplates(env.BUILDER_TEMPLATES),
      skills: camelRunSkillsEnabled(env.CAMELRUN_SKILLS),
      builderLimits: { dailyUsd: FREE_TIER.builderDailyUsd },
    },
    bioTest,
    // The hard stop on a bot's destructive actions (src/discord/breaker.ts): MODERATION_BREAKER_MEMBERS, _CHANNELS,
    // _ROLES, _MESSAGES, _JOINS, _VOICE, _EVENTS, _EXPRESSIONS, _ERLC and _RANKS override the most in 10 minutes.
    // _COOLOFF_MIN sets how long the stop lasts.
    moderationBreaker: breakerLimits(env),
    // camel's PRC application key (ER:LC): ctx.roblox.erlc sends it, and the ER:LC log feed runs only with it.
    ...(env.ERLC_API_KEY ? { erlc: { apiKey: env.ERLC_API_KEY } } : {}),
    // camel's Roblox OAuth app for the link page (src/api/roblox-link.ts): both or neither. Without it the page links by
    // a code in the person's Roblox profile only (docs/operations/roblox.md).
    ...(env.ROBLOX_CLIENT_ID && env.ROBLOX_CLIENT_SECRET ? { roblox: { oauth: { clientId: env.ROBLOX_CLIENT_ID, clientSecret: env.ROBLOX_CLIENT_SECRET } } } : {}),
    ...(env.VOICE === "on" && webhookSecret ? { voice: { webhookSecret } } : {}),
    publicLinks,
    templateStarts: startsMode,
    referrals: { mode: referralsMode, monthlyUsd: referralsMonthlyUsd },
    rewards: { mode: rewardsMode, monthlyCredits: rewardsMonthlyCredits },
    creators: { mode: creatorsMode },
    ...(env.SHARED_PRESENCE === "on" ? { sharedPresence: true } : {}),
    twitchOff: "off" in twitch ? twitch.off : undefined,
    ...("off" in twitch ? {} : { twitch }),
    heal,
    ...(creditSkus ? { paid: { skus: creditSkus } } : {}),
  } as const;
}
