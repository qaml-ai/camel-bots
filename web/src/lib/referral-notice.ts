import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { FREE_CREDIT_DAYS } from "@shared/rewards";
import type { Referrals } from "@/api";
import { translate } from "@/i18n";

export function referralNotice(invitedBy: Referrals["invitedBy"]): string | null {
  if (!invitedBy) return null;
  const name = invitedBy.name;
  const credits = invitedBy.amount ?? REFERRAL_CREDITS;
  return invitedBy.credits === "pending"
    ? translate("Welcome! You and {name} each get {credits} credits when you send your first message to camel-builder.", { name, credits })
    : invitedBy.credits === "granted"
    ? `${translate("Welcome! {name}'s invite added {credits} credits to your balance.", { name, credits })} ${translate("They last {value1} days.", { value1: String(FREE_CREDIT_DAYS) })}`
    : translate("Welcome! Your {credits} credits from {name}'s invite arrive next month.", { name, credits });
}
