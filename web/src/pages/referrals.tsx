import { useQuery } from "@tanstack/react-query";
import { api, ApiError, type ReferralInvite } from "@/api";
import { useMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { DiscordSignIn } from "@/pages/discord/signed-out";
import { REFERRAL_TERMS_URL, TERMS_VERSION } from "@/lib/legal";
import { REFERRAL_COPY as copy, REFERRAL_CREDITS } from "@shared/referral-copy";
import { useI18n } from "@/i18n";

export function ReferralLanding({ code }: { code: string }) {
  const { t } = useI18n();
  const me = useMe();
  const invite = useQuery({ queryKey: ["referral-invite", code], queryFn: () => api.referralInvite(code), retry: false, enabled: !me.isPending && !me.data });
  if (me.isPending || (!me.data && invite.isPending)) return <main className="min-h-dvh" aria-busy="true" />;
  if (me.isError || (invite.isError && !(invite.error instanceof ApiError && invite.error.status === 404))) return <p role="alert" className="p-6">{t(copy.loadFailed)}</p>;
  return <ReferralLandingView code={code} signedIn={!!me.data} invite={invite.data ?? null} />;
}

export function ReferralLandingView({ code, signedIn, invite }: { code: string; signedIn: boolean; invite: ReferralInvite | null }) {
  const { t, number } = useI18n();
  return <main className="mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-5 p-6 text-center">
    {signedIn ? <><p>{t(copy.existing)}</p><Button asChild><a href="/">{t(copy.open)}</a></Button></> : <>
      {invite?.rewards ? <><h1 className="text-2xl font-semibold">{invite.creator ? t("Get {credits} free credits from {name}", { credits: number(REFERRAL_CREDITS), name: invite.referrer.name }) : t("{name} invited you to camelBot", { name: invite.referrer.name })}</h1><p>{t("Describe a Discord bot and camel-builder makes it. Sign in with Discord and send your first message to get {credits} free credits for camel-builder and your bots.", { credits: number(REFERRAL_CREDITS) })}</p></> : invite ? null : <p>{t(copy.invalid)}</p>}
      <DiscordSignIn onClick={() => api.signIn({ agree: TERMS_VERSION, ...(invite ? { referral: code } : {}) })} />
      {invite?.rewards ? <a className="text-sm underline" href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">{t(copy.terms)}</a> : null}
    </>}
  </main>;
}
