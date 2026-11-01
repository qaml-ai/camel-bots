import { InviteShare } from "@/components/discord/invite-share";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, ApiError, type ReferralInvite, type Referrals } from "@/api";
import { useMe, useReferrals } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { DiscordSignIn } from "@/pages/discord/signed-out";
import { REFERRAL_TERMS_URL, TERMS_VERSION } from "@/lib/legal";
import { REFERRAL_COPY as copy, referralDate } from "@shared/referral-copy";

export function ReferralsPage() {
  const referrals = useReferrals();
  if (referrals.isError) return <p role="alert" className="p-6">{copy.loadFailed}</p>;
  if (!referrals.data) return <main className="min-h-dvh" aria-busy="true" />;
  return <ReferralsView data={referrals.data} />;
}

export function ReferralsView({ data }: { data: Referrals }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!data.enabled) return <main className="p-6">{copy.closed}</main>;
  return <main className="mx-auto grid w-full max-w-2xl gap-6 p-6 sm:p-10">
    <h1 className="text-2xl font-semibold">{copy.title}</h1>
    {!data.eligible ? <>
      <p>{copy.ineligible}</p>
      <Button asChild><a href="/">{copy.bots}</a></Button>
    </> : <>
      <p>{copy.lead}</p>
      <InviteShare link={data.link!} trigger="referrals" preview />
      <section className="grid gap-3 rounded-lg border border-input p-4">
        <label htmlFor="referral-link" className="font-medium">{copy.link}</label>
        <input id="referral-link" className="w-full rounded border border-input bg-background p-2" value={data.link ?? ""} readOnly />
        <Button variant="grey" onClick={async () => {
          try { await navigator.clipboard.writeText(data.link!); setCopied(true); setFailed(false); }
          catch { setFailed(true); }
        }}>{copied ? copy.copied : copy.copy}</Button>
        {failed ? <p role="alert">{copy.copyFailed}</p> : null}
      </section>
      {copy.steps.map(step => <p key={step} className="text-sm text-muted-foreground">{step}</p>)}
      <div className="grid gap-2 rounded-lg border border-input p-4">
        <p>{copy.month(data.thisMonth)}</p><p>{copy.total(data.totalCredits)}</p>
      </div>
      {data.thisMonth >= data.cap ? <p>{copy.cap(referralDate(data.resetsOn))}</p> : null}
      {data.friends.length ? <ul className="divide-y divide-input">{data.friends.map((friend, index) =>
        <li key={index} className="flex flex-wrap justify-between gap-2 py-3"><span>{friend.name}</span><span className="text-muted-foreground">{copy.statuses(friend.credits)[friend.status]}</span></li>)}</ul> : <p>{copy.empty}</p>}
    </>}
    <footer className="text-sm text-muted-foreground">{copy.footer}{" "}<a className="underline" href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">{copy.terms}</a></footer>
  </main>;
}

export function ReferralLanding({ code }: { code: string }) {
  const me = useMe();
  const invite = useQuery({ queryKey: ["referral-invite", code], queryFn: () => api.referralInvite(code), retry: false, enabled: !me.isPending && !me.data });
  if (me.isPending || (!me.data && invite.isPending)) return <main className="min-h-dvh" aria-busy="true" />;
  if (me.isError || (invite.isError && !(invite.error instanceof ApiError && invite.error.status === 404))) return <p role="alert" className="p-6">{copy.loadFailed}</p>;
  return <ReferralLandingView code={code} signedIn={!!me.data} invite={invite.data ?? null} />;
}

export function ReferralLandingView({ code, signedIn, invite }: { code: string; signedIn: boolean; invite: ReferralInvite | null }) {
  return <main className="mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-5 p-6 text-center">
    {signedIn ? <><p>{copy.existing}</p><Button asChild><a href="/">{copy.open}</a></Button></> : <>
      {invite?.rewards ? <><h1 className="text-2xl font-semibold">{copy.heading(invite.referrer.name)}</h1><p>{copy.body}</p></> : invite ? null : <p>{copy.invalid}</p>}
      <DiscordSignIn onClick={() => api.signIn({ agree: TERMS_VERSION, ...(invite ? { referral: code } : {}) })} />
      {invite?.rewards ? <a className="text-sm underline" href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">{copy.terms}</a> : null}
    </>}
  </main>;
}
