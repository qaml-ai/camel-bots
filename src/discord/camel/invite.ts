import type { Referrals } from "../../app/referrals.ts";
import { isAccountBanned, type Builder } from "../../api/builder.ts";
import { ACCOUNT_BANNED } from "../../app/bans.ts";
import { REFERRAL_COPY as copy } from "../../shared/referral-copy.ts";
import { OptionType } from "../api.ts";
import type { CamelSubcommand } from "./index.ts";

/** /camel invite: private counts and a link, while referrals cover the owner. */
export function inviteCommand(referrals: Pick<Referrals, "covered" | "summary">, builder: Pick<Builder, "discordUser">, publicUrl: string): CamelSubcommand {
  return {
    def: { type: OptionType.SUB_COMMAND, name: "invite", description: copy.description },
    async run(invocation) {
      if (!referrals.covered(invocation.user.id)) return copy.closed;
      const user = invocation.interaction.member?.user ?? invocation.interaction.user!;
      // A banned account (src/app/bans.ts) gets no link.
      try { await builder.discordUser(user, { locale: invocation.interaction.locale }); }
      catch (error) { if (isAccountBanned(error)) return ACCOUNT_BANNED; throw error; }
      const summary = await referrals.summary(invocation.user.id, publicUrl);
      return summary.link ? copy.discord(summary.link, summary.waiting, summary.thisMonth) : copy.discordIneligible;
    },
  };
}
