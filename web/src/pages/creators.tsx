import { Check, Copy, ExternalLink, Lightbulb, Send, Ticket, TrendingUp, Video } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ApiError, type CreatorMe } from "@/api";
import { useAddCreatorVideo, useApplyCreator, useCreatorCodeCheck, useCreatorMe, useWithdrawCreator } from "@/api/queries";
import { Way } from "@/pages/free-credits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CREATOR_WORDS as copy } from "@/lib/creators-copy";
import { REFERRAL_TERMS_URL } from "@/lib/legal";
import { DECLINE_WORDS, type DeclineReason } from "@shared/creators";
import { referralDate } from "@shared/referral-copy";

/**
 * The creator program (docs/creators.md): what it is and the form, for someone who can apply; then their application, or
 * their code, numbers and date. Everything else about it is one line somewhere else that leads here.
 */
export function CreatorsPage() {
  const creator = useCreatorMe();
  if (creator.isError) return <p role="alert" className="p-6">{copy.loadFailed}</p>;
  if (creator.isPending) return <main className="min-h-dvh" aria-busy="true" />;
  return <CreatorsView creator={creator.data} />;
}

export function CreatorsView({ creator }: { creator: CreatorMe }) {
  if (!creator.enabled) return <main className="p-6">{copy.closed}</main>;
  const { status } = creator;
  if (status === "locked") return <main className="p-6">{copy.locked}</main>;
  if (status === "removed") return <Page title={copy.removed.title} lead={copy.removed.line} />;
  if (status === "pending") return <Pending creator={creator} />;
  if (status === "approved" || status === "ended") {
    return (
      <Page title={copy[status].title} lead={status === "approved" ? copy.approved.lead(referralDate(creator.activeUntil!.slice(0, 10))) : copy.ended.lead}>
        {status === "approved" ? <Tiles /> : null}
        <Videos creator={creator} />
        <YourCode code={creator.code!} link={creator.link!} />
        <Numbers creator={creator} />
        <Ideas code={creator.code!} />
      </Page>
    );
  }
  return (
    <Page title={copy.offer.title} lead={copy.offer.lead}>
      {status === "declined" ? (
        <section className="rounded-lg border border-input bg-card p-3.5 text-[13px] leading-[18px] text-dc-text">
          <h2 className="text-sm font-semibold text-dc-strong">{copy.declined.title}</h2>
          <p className="mt-0.5">{creator.declineReason ? `${DECLINE_WORDS[creator.declineReason as DeclineReason]} ` : ""}{copy.declined.again}</p>
        </section>
      ) : null}
      <Tiles />
      <Way icon={TrendingUp} title={copy.how.title}>
        <ol className="grid list-outside list-decimal gap-1 pl-4">{copy.how.steps.map((step) => <li key={step}>{step}</li>)}</ol>
      </Way>
      <Ideas code={creator.suggestedCode ?? copy.form.codeHint} />
      <Apply creator={creator} />
    </Page>
  );
}

function Page({ title, lead, children }: { title: string; lead: string; children?: ReactNode }) {
  return (
    <main className="mx-auto grid w-full max-w-[640px] content-start gap-3 px-6 py-10 max-md:px-4 max-md:py-6">
      <header className="grid gap-1 pb-1">
        <h1 className="text-2xl leading-tight font-semibold text-dc-strong">{title}</h1>
        <p className="text-sm text-muted-foreground">{lead}</p>
      </header>
      {children}
      <footer className="pt-1 text-xs text-muted-foreground">
        {copy.footer}{" "}
        <a className="text-dc-link hover:underline" href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">{copy.terms}</a>
      </footer>
    </main>
  );
}

/** What the limits are: the whole offer in one number. Bots already get the same for everyone, so they're not in it. */
function Tiles() {
  return (
    <section className="grid gap-3">
      {copy.tiles.map((tile) => (
        <div key={tile.what} className="grid gap-0.5 rounded-lg border border-brand/30 bg-brand/10 p-3.5">
          <p className="text-[13px] leading-[18px] text-dc-text"><span className="text-2xl leading-7 font-semibold text-dc-strong tabular-nums">{tile.credits}</span> credits</p>
          <p className="text-[13px] leading-[18px] text-dc-text">{tile.what}</p>
          <p className="text-xs text-muted-foreground">{tile.note}</p>
        </div>
      ))}
    </section>
  );
}

/** A code's link as someone would say it: this site, no https. */
const linkOf = (code: string) => `${window.location.host}/r/${code}`;

/** Most people who see the offer haven't posted yet, and these are what gets them started: never folded away. */
function Ideas({ code }: { code: string }) {
  return (
    <Way icon={Lightbulb} title={copy.ideas.title}>
      <ul className="grid list-outside list-disc gap-1 pl-4">
        {copy.ideas.list.map((idea) => <li key={idea}>{idea}</li>)}
      </ul>
      <h3 className="pt-1 font-semibold text-dc-strong">{copy.ideas.every}</h3>
      <ul className="grid list-outside list-disc gap-1 pl-4">
        <li>{copy.ideas.say(linkOf(code))}</li>
        <li>{copy.ideas.sponsored}</li>
      </ul>
    </Way>
  );
}

const FIELD = "grid gap-1";
/** Link boxes take a link as people type it, "tiktok.com/@name" included: the server adds https://. A url box would refuse it. */
const LINK = { type: "text", inputMode: "url", autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;

/** The code as typed, once typing pauses: one check per pause, not per letter. */
function useSettled(value: string, ms = 400) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** Whether the code is free, under its box while they type; a taken one offers the nearest free one in a press. */
function CodeCheck({ code, onUse }: { code: string; onUse: (code: string) => void }) {
  const settled = useSettled(code);
  const answer = useCreatorCodeCheck(settled).data;
  // An answer for a code they've since changed would mislead.
  if (!answer || answer.code !== code) return null;
  if (answer.available) return <p aria-live="polite" className="text-xs text-dc-green-text">{copy.form.codeFree(code)}</p>;
  return (
    <p aria-live="polite" className="text-xs text-dc-red-text">
      {answer.reason === "taken" ? copy.form.codeTaken(code) : copy.form.refused.bad_code}
      {answer.suggestion ? <>{" "}<button type="button" className="text-dc-link hover:underline" onClick={() => onUse(answer.suggestion!)}>{copy.form.useCode(answer.suggestion)}</button></> : null}
    </p>
  );
}
const refusedWords = (error: unknown) => (error instanceof ApiError ? copy.form.refused[error.code] : undefined) ?? copy.form.failed;

/** The form, to apply or, with onDone, to change an application still waiting: the same request either way. */
function Apply({ creator, onDone }: { creator: CreatorMe; onDone?: () => void }) {
  const apply = useApplyCreator();
  const editing = !!onDone;
  const [socialUrl, setSocial] = useState(creator.socialUrl ?? "");
  const [videoUrl, setVideo] = useState(editing ? creator.videoUrl ?? "" : "");
  const [code, setCode] = useState(creator.code ?? creator.suggestedCode ?? "");
  const [disclosure, setDisclosure] = useState(editing);
  const ready = socialUrl.trim() && videoUrl.trim() && code.length >= 3 && disclosure;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) apply.mutate({ socialUrl: socialUrl.trim(), videoUrl: videoUrl.trim(), code, disclosure }, { onSuccess: onDone });
  };
  return (
    <Way lead icon={Send} title={editing ? copy.pending.sent : copy.form.title}>
      <form onSubmit={submit} className="grid gap-3">
        <div className={FIELD}>
          <Label htmlFor="creator-profile">{copy.form.profile}</Label>
          <Input id="creator-profile" {...LINK} autoComplete="url" placeholder={copy.form.profileHint} value={socialUrl} onChange={(event) => setSocial(event.target.value)} />
        </div>
        <div className={FIELD}>
          <Label htmlFor="creator-video">{copy.form.video}</Label>
          <Input id="creator-video" {...LINK} autoComplete="off" placeholder={copy.form.videoHint} value={videoUrl} onChange={(event) => setVideo(event.target.value)} />
        </div>
        <div className={FIELD}>
          <Label htmlFor="creator-code">{copy.form.code}</Label>
          <Input
            id="creator-code"
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            maxLength={20}
            placeholder={copy.form.codeHint}
            value={code}
            aria-describedby="creator-code-help"
            onChange={(event) => setCode(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
          />
          <p id="creator-code-help" className="text-xs text-muted-foreground wrap-anywhere">{copy.form.codeHelp(linkOf(code || copy.form.codeHint))}</p>
          <CodeCheck code={code} onUse={setCode} />
        </div>
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5 size-4 flex-none accent-brand" checked={disclosure} onChange={(event) => setDisclosure(event.target.checked)} />
          <span>{copy.form.sponsored}</span>
        </label>
        {apply.error ? <p role="alert" className="text-dc-red-text">{refusedWords(apply.error)}</p> : null}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="blurple" disabled={!ready || apply.isPending}>{apply.isPending ? copy.form.sending : editing ? copy.pending.save : copy.form.send}</Button>
          {editing ? <Button type="button" variant="grey" onClick={onDone}>{copy.pending.cancel}</Button> : null}
        </div>
      </form>
    </Way>
  );
}

function SentLink({ label, url }: { label: string; url: string }) {
  return (
    <p className="grid gap-0.5">
      <span className="text-muted-foreground">{label}</span>
      <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 wrap-anywhere text-dc-link hover:underline">{url}<ExternalLink aria-hidden className="size-3 flex-none" /></a>
    </p>
  );
}

/** An application waiting for the team: what they sent, which they can change or take back until someone decides. */
function Pending({ creator }: { creator: CreatorMe }) {
  const [editing, setEditing] = useState(false);
  const withdraw = useWithdrawCreator();
  if (editing) return <Page title={copy.pending.editTitle} lead={copy.pending.lead}><Apply creator={creator} onDone={() => setEditing(false)} /></Page>;
  return (
    <Page title={copy.pending.title} lead={copy.pending.lead}>
      <Way icon={Video} title={copy.pending.sent}>
        {creator.videoUrl ? <SentLink label={copy.pending.video} url={creator.videoUrl} /> : null}
        {creator.socialUrl ? <SentLink label={copy.pending.profile} url={creator.socialUrl} /> : null}
        {creator.code ? <p className="grid gap-0.5"><span className="text-muted-foreground">{copy.pending.code}</span><span className="font-semibold">{creator.code}</span></p> : null}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button type="button" variant="grey" onClick={() => { withdraw.reset(); setEditing(true); }}>{copy.pending.change}</Button>
          <Button type="button" variant="grey" disabled={withdraw.isPending} onClick={() => withdraw.mutate()}>{withdraw.isPending ? copy.pending.withdrawing : copy.pending.withdraw}</Button>
        </div>
        {withdraw.error ? <p role="alert" className="text-dc-red-text">{copy.pending.withdrawFailed}</p> : null}
      </Way>
    </Page>
  );
}

/** The weekly part: add this week's video, and see which ones counted. */
function Videos({ creator }: { creator: CreatorMe }) {
  const add = useAddCreatorVideo();
  const [url, setUrl] = useState("");
  const words = copy.videos;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (url.trim()) add.mutate({ url: url.trim() }, { onSuccess: () => setUrl("") });
  };
  const refused = add.error instanceof ApiError ? words.refused[add.error.code] : undefined;
  return (
    <Way lead icon={Video} title={words.title}>
      <p>{words.line}</p>
      <form onSubmit={submit} className="flex gap-2 max-sm:flex-col">
        <Input
          {...LINK}
          autoComplete="off"
          aria-label={words.label}
          placeholder={words.hint}
          value={url}
          onChange={(event) => { setUrl(event.target.value); add.reset(); }}
          className="min-w-0 flex-1"
        />
        <Button type="submit" variant="blurple" disabled={!url.trim() || add.isPending}>{add.isPending ? words.adding : words.add}</Button>
      </form>
      {add.error ? <p role="alert" className="text-dc-red-text">{refused ?? words.failed}</p> : null}
      {creator.videos.length ? (
        <ul className="divide-y divide-input">
          {creator.videos.map((video) => (
            <li key={video.id} className="grid gap-0.5 py-2">
              <a href={video.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 wrap-anywhere text-dc-link hover:underline">{video.url}<ExternalLink aria-hidden className="size-3 flex-none" /></a>
              <span className="text-muted-foreground">
                {referralDate(video.addedAt.slice(0, 10))}
                {video.rejected ? ` · ${words.notCounted} ${DECLINE_WORDS[video.reason ?? "other"]}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </Way>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <>
      <Button
        type="button"
        variant="grey"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setState("copied");
          } catch {
            setState("failed");
          }
        }}
      >
        {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
        {state === "copied" ? copy.code.copied : label}
      </Button>
      {state === "failed" ? <span role="alert" className="basis-full text-dc-red-text">{copy.code.copyFailed}</span> : null}
    </>
  );
}

function YourCode({ code, link }: { code: string; link: string }) {
  return (
    <Way icon={Ticket} title={copy.code.title}>
      <p className="text-2xl leading-8 font-semibold tracking-wide wrap-anywhere text-dc-strong">{code}</p>
      <p className="wrap-anywhere text-dc-text">{link}</p>
      <p>{copy.code.line}</p>
      <div className="flex flex-wrap gap-2">
        <CopyButton value={code} label={copy.code.copy} />
        <CopyButton value={link} label={copy.code.copyLink} />
      </div>
    </Way>
  );
}

function Numbers({ creator }: { creator: CreatorMe }) {
  const figures = [
    { label: copy.numbers.views, value: creator.stats.views },
    { label: copy.numbers.signups, value: creator.stats.signups },
    { label: copy.numbers.makers, value: creator.stats.makers },
  ];
  return (
    <Way icon={TrendingUp} title={copy.numbers.title}>
      <dl className="grid grid-cols-3 gap-2">
        {figures.map((figure) => (
          <div key={figure.label} className="grid content-start gap-0.5 rounded-md bg-dc-field px-3 py-2">
            <dd className="text-xl leading-6 font-semibold text-dc-strong tabular-nums">{figure.value.toLocaleString("en-US")}</dd>
            <dt className="text-xs text-muted-foreground">{figure.label}</dt>
          </div>
        ))}
      </dl>
      <p className="text-muted-foreground">{copy.numbers.invites}</p>
    </Way>
  );
}
