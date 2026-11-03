import { Check, Copy, ExternalLink, Lightbulb, Send, Ticket, TrendingUp, Video, X } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ApiError, type CreatorMe } from "@/api";
import { useAddCreatorVideo, useApplyCreator, useCreatorCodeCheck, useCreatorMe, useWithdrawCreator } from "@/api/queries";
import { Way } from "@/pages/free-credits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCreatorCopy } from "@/lib/creators-copy";
import { useI18n } from "@/i18n";
import { REFERRAL_TERMS_URL } from "@/lib/legal";
import { CREATORS, CREATOR_PLATFORMS, CREATOR_PLATFORM_NAMES, DECLINE_WORDS, creatorProfile, type CreatorPlatform, type DeclineReason } from "@shared/creators";

/**
 * The creator program (docs/creators.md): what it is and the form, for someone who can apply; then their application, or
 * their code, numbers and date. Everything else about it is one line somewhere else that leads here.
 */
export function CreatorsPage() {
  const words = useCreatorCopy();
  const creator = useCreatorMe();
  if (creator.isError) return <p role="alert" className="p-6">{words.loadFailed}</p>;
  if (creator.isPending) return <main className="min-h-dvh" aria-busy="true" />;
  return <CreatorsView creator={creator.data} />;
}

export function CreatorsView({ creator }: { creator: CreatorMe }) {
  const words = useCreatorCopy();
  const { t, date } = useI18n();
  if (!creator.enabled) return <main className="p-6">{words.closed}</main>;
  const { status } = creator;
  if (status === "locked") return <main className="p-6">{words.locked}</main>;
  if (status === "removed") return <Page title={words.removed.title} lead={words.removed.line} />;
  if (status === "pending") return <Pending creator={creator} />;
  if (status === "approved" || status === "ended") {
    return (
      <Page title={words[status].title} lead={status === "approved" ? words.approved.lead(date(creator.activeUntil!, { month: "long", day: "numeric", timeZone: "UTC" })) : words.ended.lead}>
        {status === "approved" ? <Tiles /> : null}
        <Videos creator={creator} />
        <YourCode code={creator.code!} link={creator.link!} />
        <Numbers creator={creator} />
        <Ideas code={creator.code!} />
      </Page>
    );
  }
  return (
    <Page title={words.offer.title} lead={words.offer.lead}>
      {status === "declined" ? (
        <section className="rounded-lg border border-input bg-card p-3.5 text-[13px] leading-[18px] text-dc-text">
          <h2 className="text-sm font-semibold text-dc-strong">{words.declined.title}</h2>
          <p className="mt-0.5">{creator.declineReason ? `${t(DECLINE_WORDS[creator.declineReason as DeclineReason])} ` : ""}{words.declined.again}</p>
        </section>
      ) : null}
      <Tiles />
      <Way icon={TrendingUp} title={words.how.title}>
        <ol className="grid list-outside list-decimal gap-1 pl-4">{words.how.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
      </Way>
      <Ideas code={creator.suggestedCode ?? words.form.codeHint} />
      <Apply creator={creator} />
    </Page>
  );
}

function Page({ title, lead, children }: { title: string; lead: string; children?: ReactNode }) {
  const copy = useCreatorCopy();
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

/** What the limits are, side by side: the whole offer in two numbers. */
function Tiles() {
  const { t, number } = useI18n();
  const copy = useCreatorCopy();
  return (
    <section className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
      {copy.tiles.map((tile) => (
        <div key={tile.what} className="grid gap-0.5 rounded-lg border border-brand/30 bg-brand/10 p-3.5">
          <p className="text-[13px] leading-[18px] text-dc-text">{t("{credits} credits", { credits: number(tile.credits) })}</p>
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
  const copy = useCreatorCopy();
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
  const copy = useCreatorCopy();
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
/** The server names the profile or the video's account in these, which no fixed words could. */
const NAMED = ["profile_taken", "video_not_yours"];
const refusedWords = (error: unknown, words: Record<string, string>, failed: string) =>
  error instanceof ApiError ? words[error.code] ?? (NAMED.includes(error.code) ? error.message : failed) : failed;

type ProfileRow = { platform: CreatorPlatform; handle: string };
/** Handles are typed, not links: no url keyboard, and no capitals or corrections added to them. */
const HANDLE = { type: "text", autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;
const SELECT = "h-9 flex-none rounded-md border border-input bg-transparent px-2 text-base text-dc-text shadow-xs outline-none focus-visible:border-ring md:text-sm dark:bg-input/30";

/** Where they post: an app and an @name for each, up to three. A pasted link sets the app itself once they leave the box. */
function Profiles({ rows, onChange }: { rows: ProfileRow[]; onChange: (rows: ProfileRow[]) => void }) {
  const copy = useCreatorCopy();
  const { t } = useI18n();
  const set = (index: number, change: Partial<ProfileRow>) => onChange(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));
  const settle = (index: number) => {
    const row = rows[index], parsed = row.handle.trim() ? creatorProfile(row.platform, row.handle) : null;
    if (parsed && parsed.platform !== row.platform) set(index, { platform: parsed.platform });
  };
  return (
    <fieldset className={FIELD}>
      <legend className="pb-1 text-sm leading-none font-medium">{copy.form.profiles}</legend>
      <p className="text-xs text-muted-foreground">{copy.form.profilesHelp}</p>
      {rows.map((row, index) => (
        <div key={index} className="flex gap-2">
          <select aria-label={copy.form.platformLabel(index + 1)} className={SELECT} value={row.platform} onChange={(event) => set(index, { platform: event.target.value as CreatorPlatform })}>
            {CREATOR_PLATFORMS.map((platform) => <option key={platform} value={platform}>{platform === "other" ? t(CREATOR_PLATFORM_NAMES[platform]) : CREATOR_PLATFORM_NAMES[platform]}</option>)}
          </select>
          <Input
            {...HANDLE}
            aria-label={copy.form.handleLabel(index + 1)}
            placeholder={row.platform === "other" ? copy.form.otherHint : copy.form.handleHint}
            value={row.handle}
            onChange={(event) => set(index, { handle: event.target.value })}
            onBlur={() => settle(index)}
            className="min-w-0 flex-1"
          />
          {rows.length > 1 ? (
            <Button type="button" variant="ghost" size="icon" aria-label={copy.form.removeProfile(index + 1)} onClick={() => onChange(rows.filter((_, at) => at !== index))}>
              <X aria-hidden />
            </Button>
          ) : null}
        </div>
      ))}
      {rows.length < CREATORS.maxProfiles ? (
        <button type="button" className="justify-self-start text-[13px] text-dc-link hover:underline" onClick={() => onChange([...rows, { platform: rows.at(-1)?.platform ?? "tiktok", handle: "" }])}>{copy.form.addProfile}</button>
      ) : null}
    </fieldset>
  );
}

/** Their claimed profiles as rows to edit, or one empty TikTok row to start. */
const profileRows = (creator: CreatorMe): ProfileRow[] =>
  creator.profiles.length ? creator.profiles.map(({ platform, handle, url }) => ({ platform, handle: platform === "other" || handle.includes("/") ? url : `@${handle}` })) : [{ platform: "tiktok", handle: "" }];

/** The form, to apply or, with onDone, to change an application still waiting: the same request either way. */
function Apply({ creator, onDone }: { creator: CreatorMe; onDone?: () => void }) {
  const copy = useCreatorCopy();
  const apply = useApplyCreator();
  const editing = !!onDone;
  const [profiles, setProfiles] = useState(() => profileRows(creator));
  const [videoUrl, setVideo] = useState(editing ? creator.videoUrl ?? "" : "");
  const [code, setCode] = useState(creator.code ?? creator.suggestedCode ?? "");
  const [disclosure, setDisclosure] = useState(editing);
  const filled = profiles.filter((row) => row.handle.trim());
  const ready = filled.length && videoUrl.trim() && code.length >= 3 && disclosure;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) apply.mutate({ profiles: filled.map((row) => ({ platform: row.platform, handle: row.handle.trim() })), videoUrl: videoUrl.trim(), code, disclosure }, { onSuccess: onDone });
  };
  return (
    <Way lead icon={Send} title={editing ? copy.pending.sent : copy.form.title}>
      <form onSubmit={submit} className="grid gap-3">
        <Profiles rows={profiles} onChange={(rows) => { setProfiles(rows); apply.reset(); }} />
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
        {apply.error ? <p role="alert" className="text-dc-red-text">{refusedWords(apply.error, copy.form.refused, copy.form.failed)}</p> : null}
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
  const copy = useCreatorCopy();
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const withdraw = useWithdrawCreator();
  if (editing) return <Page title={copy.pending.editTitle} lead={copy.pending.lead}><Apply creator={creator} onDone={() => setEditing(false)} /></Page>;
  return (
    <Page title={copy.pending.title} lead={copy.pending.lead}>
      <Way icon={Video} title={copy.pending.sent}>
        {creator.videoUrl ? <SentLink label={copy.pending.video} url={creator.videoUrl} /> : null}
        {creator.profiles.length ? (
          <div className="grid gap-0.5">
            <span className="text-muted-foreground">{copy.pending.profiles}</span>
            {creator.profiles.map((profile) => (
              <a key={profile.url} href={profile.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 wrap-anywhere text-dc-link hover:underline">
                {profile.platform === "other" ? t(CREATOR_PLATFORM_NAMES[profile.platform]) : CREATOR_PLATFORM_NAMES[profile.platform]} {profile.platform === "other" ? profile.url : `@${profile.handle}`}
                <ExternalLink aria-hidden className="size-3 flex-none" />
              </a>
            ))}
          </div>
        ) : null}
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
  const copy = useCreatorCopy();
  const { t, date } = useI18n();
  const add = useAddCreatorVideo();
  const [url, setUrl] = useState("");
  const words = copy.videos;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (url.trim()) add.mutate({ url: url.trim() }, { onSuccess: () => setUrl("") });
  };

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
      {add.error ? <p role="alert" className="text-dc-red-text">{refusedWords(add.error, words.refused, words.failed)}</p> : null}
      {creator.videos.length ? (
        <ul className="divide-y divide-input">
          {creator.videos.map((video) => (
            <li key={video.id} className="grid gap-0.5 py-2">
              <a href={video.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 wrap-anywhere text-dc-link hover:underline">{video.url}<ExternalLink aria-hidden className="size-3 flex-none" /></a>
              <span className="text-muted-foreground">
                {date(video.addedAt, { month: "long", day: "numeric", timeZone: "UTC" })}
                {video.rejected ? ` · ${words.notCounted} ${t(DECLINE_WORDS[video.reason ?? "other"])}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </Way>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const copy = useCreatorCopy();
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
  const copy = useCreatorCopy();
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
  const copy = useCreatorCopy();
  const { number } = useI18n();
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
            <dd className="text-xl leading-6 font-semibold text-dc-strong tabular-nums">{number(figure.value)}</dd>
            <dt className="text-xs text-muted-foreground">{figure.label}</dt>
          </div>
        ))}
      </dl>
      <p className="text-muted-foreground">{copy.numbers.invites}</p>
    </Way>
  );
}
