import { REFERRAL_COPY as copy } from "@shared/referral-copy";
import type { Referrals } from "@/api";

export function referralNotice(invitedBy: Referrals["invitedBy"]): string | null {
  return invitedBy ? copy.welcome[invitedBy.credits](invitedBy.name, invitedBy.amount) : null;
}
