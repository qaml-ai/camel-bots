import { REFERRAL_CREDITS } from "@shared/referral-copy";
import type { Referrals } from "@/api";
import { translate } from "@/i18n";

export function referralNotice(invitedBy: Referrals["invitedBy"]): string | null {
  if (!invitedBy) return null;
  const name = invitedBy.name;
  const credits = invitedBy.amount ?? REFERRAL_CREDITS;
  return invitedBy.credits === "granted"
    ? translate("Welcome! {name}'s invite added {credits} credits to your balance.", { name, credits })
    : translate("Welcome! Your {credits} credits from {name}'s invite arrive next month.", { name, credits });
}
