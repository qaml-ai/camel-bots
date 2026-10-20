import type { Bot, Me } from "@/api/types";

/**
 * The camelAI community card (src/api/community-card.ts): for a while after someone's first bot went live, its page
 * invites them to the camelAI Discord. An A/B test: /api/me's `communityCard` says which bot and bucket, the same every
 * time for a person; the holdout never sees it. The page tells the server what happened (eligible, shown, join_clicked,
 * dismissed), and the server keeps each once, in community_cards and as an ops event. Join or × closes it for good, on
 * the server: no other tab or device shows it again.
 */

/** On `bot`'s page: `shown`, the card shows; `holdout`, it would, but this person is in the holdout; null, neither. */
export function communityCardOn(me: Pick<Me, "communityCard"> | null | undefined, bot: Pick<Bot, "id" | "releasedVersion">): "shown" | "holdout" | null {
  const card = me?.communityCard;
  if (!card || card.botId !== bot.id || bot.releasedVersion === null) return null;
  return card.bucket;
}
