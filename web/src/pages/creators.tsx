import { AtSign, ChevronDown, ExternalLink, Hash, ImageOff, Link as LinkIcon, Megaphone, Mic, X, type LucideIcon } from "lucide-react";
import { type Dispatch, type FormEvent, type ReactNode, type SetStateAction, useEffect, useId, useRef, useState } from "react";
import { ApiError, videoState, type AddCreatorVideo, type CreatorMe } from "@/api";
import { useAddCreatorVideo, useApplyCreator, useCreatorCodeCheck, useCreatorMe, useWithdrawCreator } from "@/api/queries";
import { modalContent, modalFooter } from "@/components/discord/modal";
import { useGetHelp } from "@/components/discord/use-get-help";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCreatorCopy } from "@/lib/creators-copy";
import { useI18n } from "@/i18n";
import { REFERRAL_TERMS_URL } from "@/lib/legal";
import { cn } from "@/lib/utils";
import { BOX, CARD_TITLE, Card, Checkbox, Disc, EYEBROW, Fold, Item, LINK, LaterTag, Quote, ROWS, RowText, Section, Select, StatusTag, StepNumber } from "@/pages/creators/parts";
import { CREATORS, CREATOR_PLATFORMS, CREATOR_PLATFORM_NAMES, DECLINE_WORDS, creatorProfile, type CreatorPlatform, type DeclineReason, type VideoState as State } from "@shared/creators";

/**
 * The creator program (docs/creators.md): what it is and the form, for anyone who opens it; then their application, or
 * their code, numbers and date. Everything else about it is one line somewhere else that leads here, once they qualify.
 * Drawn as Discord draws its settings (creators/parts.tsx): small capitals over each group, cards with hairline rows.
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
  const { date } = useI18n();
  if (!creator.enabled) return <main className="p-6">{words.closed}</main>;
  const { status } = creator;
  if (status === "removed") return <Page title={words.removed.title} lead={words.removed.line} />;
  if (status === "pending") return <Pending creator={creator} />;
  if (status === "approved" || status === "ended") {
    // A video waiting for us: past their date, it holds their limits on until we decide.
    const waiting = creator.videos.some((video) => videoState(video) === "waiting");
    const until = date(creator.activeUntil!, { month: "long", day: "numeric", timeZone: "UTC" });
    // The date is the one fact that matters here: it stands out from the sentence around it.
    const dated = (sentence: (date: string) => string) => {
      const [before, after] = sentence("\u0000").split("\u0000");
      return <>{before}<span className="font-semibold whitespace-nowrap text-dc-strong">{until}</span>{after}</>;
    };
    const lead = status === "ended" ? (waiting ? words.ended.waiting : words.ended.lead)
      : !waiting ? dated(words.approved.lead) : Date.parse(creator.activeUntil!) > Date.now() ? dated(words.approved.waiting) : words.approved.held;
    return (
      <Page title={words[status].title} lead={lead}>
        <Tiles off={status === "ended"} />
        <Videos creator={creator} />
        <YourCode code={creator.code!} link={creator.link!} />
        <Numbers creator={creator} />
        <Recipe live={liveOf(creator)} folded />
      </Page>
    );
  }
  return <Offer creator={creator} />;
}

/**
 * The offer, and the same again after a decline. Their first video is posted before they apply, so nothing here asks
 * for a code yet: it's theirs once they're in.
 */
function Offer({ creator }: { creator: CreatorMe }) {
  const words = useCreatorCopy();
  return (
    // After a decline, the notice comes before the button, so "Post another video and apply again" leads into it.
    <Page title={words.offer.title} lead={words.offer.lead} notice={creator.status === "declined" ? <Declined creator={creator} /> : null} action={<ToApply />}>
      <Tiles />
      <How />
      <Basics />
      <Recipe live={null} />
      <Apply creator={creator} />
    </Page>
  );
}

function Page({ title, lead, notice, action, children }: { title: string; lead: ReactNode; notice?: ReactNode; action?: ReactNode; children?: ReactNode }) {
  const copy = useCreatorCopy();
  return (
    <main className="mx-auto grid w-full max-w-[640px] content-start gap-8 px-6 pt-10 pb-14 max-md:gap-7 max-md:px-4 max-md:pt-6 max-md:pb-10">
      <header className="-mb-3 grid gap-1.5">
        <h1 className="text-2xl leading-[30px] font-semibold text-dc-strong">{title}</h1>
        <p className="text-base leading-[22px] text-dc-subtle">{lead}</p>
        {notice ? <div className="pt-3">{notice}</div> : null}
        {action ? <div className={notice ? "pt-2" : "pt-2.5"}>{action}</div> : null}
      </header>
      {children}
      <footer className="text-xs leading-4 text-muted-foreground">
        {copy.footer}{" "}
        <a className={LINK} href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">{copy.terms}</a>
      </footer>
    </main>
  );
}

/**
 * What a creator gets: the number big, as the offer. Greyed while it isn't theirs (applied and waiting, or their limits
 * ended), with what they get for now.
 */
function Tiles({ off = false }: { off?: boolean }) {
  const { t, number } = useI18n();
  const copy = useCreatorCopy();
  // "{credits} credits" in their language, with the number set apart from the word around it.
  const [before, after] = t("{credits} credits", { credits: "\u0000" }).split("\u0000");
  return (
    // Side by side; one over the other where two would squeeze their words onto three lines.
    <div className="@container">
      <div className="grid grid-cols-2 gap-3 @max-[440px]:grid-cols-1 @max-[440px]:gap-2">
        {copy.tiles.map((tile) => (
          <Card key={tile.what} className="grid content-start gap-1 px-4 pt-3.5 pb-4 @max-[440px]:pt-3 @max-[440px]:pb-3.5">
            <p className="flex flex-wrap items-baseline gap-x-1.5">
              {before ? <span className="text-base font-semibold text-dc-text">{before}</span> : null}
              <span className={cn("text-[32px] leading-10 font-bold tracking-[-0.01em] tabular-nums @max-[440px]:text-[28px] @max-[440px]:leading-9", off ? "text-muted-foreground" : "text-dc-strong")}>{number(tile.credits)}</span>
              {after ? <span className={cn("text-base font-semibold", off ? "text-muted-foreground" : "text-dc-text")}>{after.trim()}</span> : null}
            </p>
            <p className="text-sm leading-[18px] text-dc-text">{tile.what}</p>
            <p className="pt-0.5 text-xs leading-4 text-muted-foreground">{off ? tile.ended : tile.note}</p>
          </Card>
        ))}
      </div>
    </div>
  );
}

/** The three steps, numbered as Discord numbers a setup's steps: a grey disc, then the words. */
function How() {
  const copy = useCreatorCopy();
  const { number } = useI18n();
  return (
    <Section title={copy.how.title}>
      <Card>
        <ol className={ROWS}>
          {copy.how.steps.map((step, i) => (
            <li key={i} className="flex items-start gap-3 px-4 py-3">
              <StepNumber className="mt-px">{number(i + 1)}</StepNumber>
              <span className="pt-0.5 text-sm leading-5 text-dc-text">{step}</span>
            </li>
          ))}
        </ol>
      </Card>
    </Section>
  );
}

/** A code's link as someone would say it: this site, no https. */
const linkOf = (code: string) => `${window.location.host}/r/${code}`;

/** Words set apart where they stand in a sentence: the parts someone needs to get right. */
function Marked({ text, marks }: { text: string; marks: string[] }) {
  // An emoji at the end never takes a line of its own (shown only: what's copied keeps its plain space).
  text = text.replace(/ (\p{Extended_Pictographic})/gu, "\u00a0$1");
  const found = marks.filter(Boolean).sort((a, b) => b.length - a.length).map((mark) => mark.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!found.length) return <>{text}</>;
  return <>{text.split(new RegExp(`(${found.join("|")})`)).map((part, i) => (i % 2 ? <span key={i} className="font-semibold text-dc-strong">{part}</span> : part))}</>;
}

/**
 * Their code and link once the code works (approved, and still after their limits end), the link as the server gives
 * it and the Your code box shows it; null before approval, when nothing here asks for a code.
 */
type Live = { code: string; link: string } | null;
const liveOf = (creator: CreatorMe): Live =>
  (creator.status === "approved" || creator.status === "ended") && creator.code && creator.link ? { code: creator.code, link: shortLink(creator.link) } : null;

/** The caption to copy: the tag and #ad, then their code and link once the code works. */
function useCaption(live: Live) {
  const words = useCreatorCopy().basics.caption;
  return live ? words.live(live.code, live.link) : words.before;
}

/** In the caption, what it's there for: the tag, #ad, and their code and link. */
const captionMarks = (live: Live) => ["#ad", "@usecamelAI", ...(live ? [live.code, live.link] : [])];

/** One of the basics, as Discord's server setup checklist draws a row: the icon's disc, the title, one line. */
function BasicRow({ icon, title, line, later = false }: { icon: LucideIcon; title: ReactNode; line: ReactNode; later?: boolean }) {
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <Disc icon={icon} tone={later ? "grey" : "solid"} className="mt-1" />
      <RowText title={title} line={line} />
    </li>
  );
}

/** The four basics in full. Before approval the code is greyed and "Once you're in": the first video can't have one. */
function BasicRows({ live }: { live: Live }) {
  const words = useCreatorCopy().basics;
  const [before, after] = words.code.line("\u0000").split("\u0000");
  // Once they're in, their code set apart in the line, as their link is everywhere else.
  return (
    <ul className={ROWS}>
      <BasicRow icon={Megaphone} title={words.say.title} line={words.say.line} />
      <BasicRow icon={AtSign} title={words.tag.title} line={words.tag.line} />
      <BasicRow icon={Hash} title={words.ad.title} line={words.ad.line} />
      {live ? (
        <BasicRow icon={LinkIcon} title={words.code.title} line={<>{before}<span className="font-semibold wrap-anywhere text-dc-strong">{live.code}</span>{after}</>} />
      ) : (
        <BasicRow later icon={LinkIcon} title={<>{words.code.title}{" "}<LaterTag className="ml-1 -translate-y-px align-middle">{words.later.tag}</LaterTag></>} line={words.later.line} />
      )}
    </ul>
  );
}

/**
 * The caption, ready to paste, in Discord's invite box: the words in the box, Copy at its end. Under it, what it covers
 * and the basic it can't, which they say in the video. Shown wherever Copy is, so nobody copies words they can't see.
 * `titled` puts Discord's small capitals over it (the offer's card); in the weekly strip the box and its note say it.
 */
function CaptionRow({ live, titled = false }: { live: Live; titled?: boolean }) {
  const copy = useCreatorCopy();
  const words = copy.basics.caption;
  const caption = useCaption(live);
  const copier = useCopy(caption);
  return (
    <div className="@container grid gap-2 px-4 py-3">
      {titled ? <h3 className={EYEBROW}>{words.title}</h3> : null}
      {/* The button at the box's end; where a phone leaves the words too narrow, under them. */}
      <div className="flex items-start gap-3 rounded-lg border border-input bg-dc-field py-1 pr-1 pl-3 @max-[400px]:flex-col @max-[400px]:items-stretch @max-[400px]:gap-1 @max-[400px]:pr-2 @max-[400px]:pb-2">
        <p className="min-w-0 flex-1 py-1.5 text-sm leading-5 wrap-anywhere text-dc-text"><Marked text={caption} marks={captionMarks(live)} /></p>
        <CopyButton copier={copier} label={words.copy} className="@max-[400px]:self-start" />
      </div>
      {copier.state === "failed" ? <Refused>{copy.code.copyFailed}</Refused> : null}
      <p className="text-sm leading-5 text-pretty text-dc-subtle">{live ? words.coversLive : words.covers}</p>
    </div>
  );
}

/** The offer's basics: the four rows and the caption, all in view, as they're what the team checks. */
function Basics() {
  const words = useCreatorCopy().basics;
  return (
    <Section title={words.title} line={words.line}>
      <Card className={ROWS}>
        <BasicRows live={null} />
        <CaptionRow live={null} titled />
      </Card>
    </Section>
  );
}

/**
 * The basics for someone who comes back each week, as rows of a card: Discord's small capitals with "What these mean"
 * at the row's end, then the four in a few words each (two columns, one on a phone), or once opened the four full rows
 * in their place; and the caption with Copy under them either way. Before approval the code isn't asked for yet, so
 * three, and its full row says when. `level`: the heading's level where it stands.
 */
function BasicsStrip({ live, level = "h3" }: { live: Live; level?: "h2" | "h3" }) {
  const words = useCreatorCopy().basics;
  const [open, setOpen] = useState(false);
  const id = useId();
  const Heading = level;
  return (
    <div className={ROWS}>
      <div className="@container grid gap-3 px-4 py-3">
        {/* The toggle at the row's end, always: a longer translation of the label wraps beside it. */}
        <div className="flex items-center gap-3">
          <Heading id={`${id}-title`} className={cn(EYEBROW, "min-w-0")}>{words.title}</Heading>
          <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} className={cn(LINK, "ml-auto flex flex-none items-center gap-1 text-sm font-medium whitespace-nowrap")}>
            {open ? words.less : words.more}
            <ChevronDown aria-hidden className={cn("size-4 transition-transform motion-reduce:transition-none", open && "rotate-180")} />
          </button>
        </div>
        {open ? null : (
          // One column, as a checklist: two squeezed the second into broken lines in longer languages (Spanish, German).
          <ul aria-labelledby={`${id}-title`} className="grid gap-y-2">
            <Item icon={Megaphone}>{words.say.item}</Item>
            <Item icon={AtSign}>{words.tag.item}</Item>
            <Item icon={Hash}>{words.ad.item}</Item>
            {live ? <Item icon={LinkIcon}>{words.code.item}</Item> : null}
          </ul>
        )}
      </div>
      {/* Hidden, not left out, so the toggle always has what it controls. */}
      <div id={id} hidden={!open}><BasicRows live={live} /></div>
      <CaptionRow live={live} />
    </div>
  );
}

/** The four beats, then the two habits: rows of a card, the beats a step under the basics as they're tips. */
function Tips({ live }: { live: Live }) {
  const words = useCreatorCopy().recipe;
  const { number } = useI18n();
  // Once they're in, the last beat says their code, set apart as in the code row.
  const last = live ? { title: words.last.title, line: <Marked text={words.last.line(live.code)} marks={[live.code]} /> } : words.lastBefore;
  return (
    <div className={ROWS}>
      <ol className={ROWS}>
        {[...words.beats, last].map((beat, i) => (
          <li key={i} className="flex items-start gap-3 px-4 py-2.5">
            <StepNumber className="-mt-0.5">{number(i + 1)}</StepNumber>
            <RowText small title={beat.title} line={beat.line} />
          </li>
        ))}
      </ol>
      {/* One compact row: side by side, as they're two of a kind; one over the other on a phone. No line between. The icons
          in the steps' 32px column, so the words start on the steps' edge. */}
      <div className="@container px-4 py-3">
        <ul className="grid grid-cols-2 gap-x-4 gap-y-2 @max-[440px]:grid-cols-1">
          {words.habits.map((habit, i) => (
            <Item key={habit.lead} aligned icon={i ? ImageOff : Mic} tone="grey">
              <span className="font-semibold text-dc-strong">{habit.lead}</span> <span className="text-dc-subtle">{habit.line}</span>
            </Item>
          ))}
        </ul>
      </div>
    </div>
  );
}

/**
 * How to make one worth watching. On the offer the beats and habits are in view, with an example script and video
 * ideas a press away. `folded`, for someone who comes back each week: the tips are a press away too.
 */
function Recipe({ live, folded = false }: { live: Live; folded?: boolean }) {
  const copy = useCreatorCopy();
  const words = copy.recipe;
  return (
    <Section title={words.title} line={words.line}>
      <Card className={ROWS}>
        {folded ? <Fold flush title={words.tips}><Tips live={live} /></Fold> : <Tips live={live} />}
        <Fold title={words.script.title}><Script live={live} /></Fold>
        <Fold title={copy.ideas.title}>
          {/* Under the fold's own 16px title, each idea a step down: 14px, its title bold. */}
          <ul className="grid gap-3">
            {copy.ideas.list.map((idea) => (
              <li key={idea.title} className="text-sm leading-5">
                <p className="font-semibold text-dc-strong">{idea.title}</p>
                <p className="text-pretty text-dc-subtle">{idea.line}</p>
              </li>
            ))}
          </ul>
        </Fold>
      </Card>
    </Section>
  );
}

/**
 * The example script, as Discord's compact mode lays out messages: the time small in its own column, then what to say
 * in quotes and what to show under it, on one left edge. The end says their link once it works, else the site.
 */
function Script({ live }: { live: Live }) {
  const words = useCreatorCopy().recipe.script;
  const end = live ? words.sayLive(live.link) : words.sayBefore(window.location.host);
  const lines = [...words.lines, { at: words.end, say: end, show: undefined }];
  return (
    <ol className="grid gap-3">
      {lines.map((line) => (
        // The time in the 32px the steps' numbers take, so the words start on the steps' edge.
        <li key={line.at} className="grid grid-cols-[32px_minmax(0,1fr)] items-start gap-x-3">
          <span className="pt-0.5 text-xs leading-4 text-muted-foreground tabular-nums">{line.at}</span>
          <div className="grid gap-0.5 text-sm leading-5">
            {line.say ? <p className="wrap-anywhere text-dc-strong">“<Marked text={line.say} marks={[live ? live.link : window.location.host]} />”</p> : null}
            {line.show ? <p className="text-pretty text-dc-subtle">{line.show}</p> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** A form field: Discord's small capitals over the box, and its help under it. */
function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className={EYEBROW}>{label}</label>
      {children}
    </div>
  );
}

/** Link boxes take a link as people type it, "tiktok.com/@name" included: the server adds https://. A url box would refuse it. */
const LINK_BOX = { type: "text", inputMode: "url", autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;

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
  if (answer.available) return <p aria-live="polite" className="text-sm leading-5 text-dc-green-text">{copy.form.codeFree(code)}</p>;
  return (
    <p aria-live="polite" className="text-sm leading-5 text-dc-red-soft">
      {answer.reason === "taken" ? copy.form.codeTaken(code) : copy.form.refused.bad_code}
      {answer.suggestion ? <>{" "}<button type="button" className={cn(LINK, "font-medium")} onClick={() => onUse(answer.suggestion!)}>{copy.form.useCode(answer.suggestion)}</button></> : null}
    </p>
  );
}
/** The server names the profile or the video's account in these: our words need its `profile`, which an older node doesn't send. */
const NAMED = ["profile_taken", "video_not_yours", "video_new_profile"];
const refusedWords = (error: unknown, words: Record<string, string>, failed: string) =>
  error instanceof ApiError ? words[error.code] ?? (NAMED.includes(error.code) ? error.message : failed) : failed;

/** A refusal, in Discord's red for words. */
function Refused({ children }: { children: ReactNode }) {
  return <p role="alert" className="text-sm leading-5 text-dc-red-soft">{children}</p>;
}

/** An account a refusal names: its app, the @name as the server spelled it, and its link. */
type Account = NonNullable<ApiError["profile"]>;
/** The account a refusal with this code names, when the server sent one. */
const accountOf = (error: unknown, code: string): Account | null => (error instanceof ApiError && error.code === code && error.profile ? error.profile : null);
/** An app's name as the page shows it: "Other" in their language. */
const appName = (platform: CreatorPlatform, t: (source: string) => string) => (platform === "other" ? t(CREATOR_PLATFORM_NAMES.other) : CREATOR_PLATFORM_NAMES[platform]);

/** Another creator has the account. If it's really theirs, the team sorts it out: Get help opens right here, as from the rail. */
function Taken({ account }: { account: Account }) {
  const copy = useCreatorCopy();
  const { t } = useI18n();
  const help = useGetHelp(null);
  // The button sits where the sentence names it, in any language.
  const [before, after] = copy.profileTaken(account.handle, appName(account.platform, t), "\u0000").split("\u0000");
  return (
    <>
      <Refused>
        {before}
        <button type="button" {...help.trigger} className={cn(LINK, "font-medium")}>{copy.getHelp}</button>
        {after}
      </Refused>
      {help.dialog}
    </>
  );
}

type ProfileRow = { platform: CreatorPlatform; handle: string };
/** A profile as a row of the form: the @name, or the link where a handle can't say it (another site, a YouTube channel/ link). */
const rowOf = ({ platform, handle, url }: Account): ProfileRow => ({ platform, handle: platform === "other" || handle.includes("/") ? url : `@${handle}` });
/** Room in the form for one more profile: an empty row, or a row still to add. */
const roomFor = (rows: ProfileRow[]) => rows.some((row) => !row.handle.trim()) || rows.length < CREATORS.maxProfiles;
/** The rows with the account in: the first empty row takes it, else a new row at the end. */
export function withAccount(rows: ProfileRow[], account: Account): ProfileRow[] {
  const empty = rows.findIndex((row) => !row.handle.trim());
  return empty < 0 ? [...rows, rowOf(account)] : rows.map((row, at) => (at === empty ? rowOf(account) : row));
}
/** Handles are typed, not links: no url keyboard, and no capitals or corrections added to them. */
const HANDLE = { type: "text", autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;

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
    <fieldset aria-describedby="creator-profiles-help" className="grid gap-2">
      <legend className={cn(EYEBROW, "pb-2")}>{copy.form.profiles}</legend>
      {rows.map((row, index) => (
        <div key={index} className="flex gap-2">
          {/* 132px on phones too: narrower cuts "Instagram". */}
          <Select aria-label={copy.form.platformLabel(index + 1)} className="w-[132px]" value={row.platform} onChange={(event) => set(index, { platform: event.target.value as CreatorPlatform })}>
            {CREATOR_PLATFORMS.map((platform) => <option key={platform} value={platform}>{appName(platform, t)}</option>)}
          </Select>
          <Input
            {...HANDLE}
            aria-label={copy.form.handleLabel(index + 1)}
            placeholder={row.platform === "other" ? copy.form.otherHint : copy.form.handleHint}
            value={row.handle}
            onChange={(event) => set(index, { handle: event.target.value })}
            onBlur={() => settle(index)}
            className={cn(BOX, "min-w-0 flex-1")}
          />
          {rows.length > 1 ? (
            <Button type="button" variant="ghost" size="icon" className="size-10 flex-none rounded-lg text-dc-subtle hover:text-dc-strong" aria-label={copy.form.removeProfile(index + 1)} onClick={() => onChange(rows.filter((_, at) => at !== index))}>
              <X aria-hidden className="size-5" />
            </Button>
          ) : null}
        </div>
      ))}
      <p id="creator-profiles-help" className="text-sm leading-5 text-dc-subtle">{copy.form.profilesHelp}</p>
      {rows.length < CREATORS.maxProfiles ? (
        <button type="button" className={cn(LINK, "justify-self-start pt-0.5 text-sm font-medium")} onClick={() => onChange([...rows, { platform: rows.at(-1)?.platform ?? "tiktok", handle: "" }])}>{copy.form.addProfile}</button>
      ) : null}
    </fieldset>
  );
}

/** Their claimed profiles as rows to edit, or one empty TikTok row to start. */
const profileRows = (creator: CreatorMe): ProfileRow[] => (creator.profiles.length ? creator.profiles.map(rowOf) : [{ platform: "tiktok", handle: "" }]);

/**
 * What refused the form, over Apply. A video from an account that isn't in the form comes with a button that adds it
 * while there's room; once pressed, a green line says so where the refusal was, as the new row can be far up the page.
 */
export function ApplyAnswer({ error, added, rows, onAdd }: { error: unknown; added: Account | null; rows: ProfileRow[]; onAdd: (account: Account) => void }) {
  const words = useCreatorCopy().form;
  const { t } = useI18n();
  if (added) return <p role="status" className="text-sm leading-5 text-dc-green-text">{words.accountAdded(appName(added.platform, t), added.handle)}</p>;
  const other = accountOf(error, "video_not_yours"), taken = accountOf(error, "profile_taken");
  if (other) {
    const app = appName(other.platform, t);
    if (!roomFor(rows)) return <Refused>{words.notYoursFull(app, other.handle)}</Refused>;
    return (
      <Refused>
        {words.notYours(app, other.handle)}{" "}
        <button type="button" className={cn(LINK, "font-medium")} onClick={() => onAdd(other)}>{words.addAccount(other.handle)}</button>
      </Refused>
    );
  }
  if (taken) return <Taken account={taken} />;
  return error ? <Refused>{refusedWords(error, words.refused, words.failed)}</Refused> : null;
}

/** The form, to apply or, with onDone, to change an application still waiting: the same request either way. */
function Apply({ creator, onDone }: { creator: CreatorMe; onDone?: () => void }) {
  const copy = useCreatorCopy();
  const apply = useApplyCreator();
  const editing = !!onDone;
  const [profiles, setProfiles] = useState(() => profileRows(creator));
  const [videoUrl, setVideo] = useState(editing ? creator.videoUrl ?? "" : "");
  const [code, setOwn] = useState(creator.code ?? creator.suggestedCode ?? "");
  const [disclosure, setDisclosure] = useState(editing);
  // The account "Add @name" just put in the form: its green line goes once they change anything or apply.
  const [added, setAdded] = useState<Account | null>(null);
  const send = useRef<HTMLButtonElement>(null);
  const setCode = (value: string) => { setOwn(value); setAdded(null); };
  const filled = profiles.filter((row) => row.handle.trim());
  const ready = filled.length && videoUrl.trim() && code.length >= 3 && disclosure;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setAdded(null);
    if (ready) apply.mutate({ profiles: filled.map((row) => ({ platform: row.platform, handle: row.handle.trim() })), videoUrl: videoUrl.trim(), code, disclosure }, { onSuccess: onDone });
  };
  const addAccount = (account: Account) => {
    setProfiles(withAccount(profiles, account));
    apply.reset();
    setAdded(account);
    // The button that said it is gone: Apply is what comes next.
    send.current?.focus();
  };
  return (
    <section aria-labelledby={APPLY}>
      <Card className="grid gap-5 p-4">
        {/*
          Where the header's Apply button lands: focus comes here, not into a box, so no keyboard pops up on a phone. A
          heading isn't a control, so no ring: a screen reader still starts reading here.
        */}
        <h2 id={APPLY} tabIndex={-1} className={cn(CARD_TITLE, "scroll-mt-8 outline-none")}>{editing ? copy.pending.sent : copy.form.title}</h2>
        <form onSubmit={submit} className="grid gap-6">
          <Profiles rows={profiles} onChange={(rows) => { setProfiles(rows); apply.reset(); setAdded(null); }} />
          <Field id="creator-video" label={copy.form.video}>
            <Input id="creator-video" {...LINK_BOX} autoComplete="off" placeholder={copy.form.videoHint} value={videoUrl} onChange={(event) => { setVideo(event.target.value); setAdded(null); }} className={BOX} />
          </Field>
          <Field id="creator-code" label={copy.form.code}>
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
              className={cn(BOX, "font-semibold tracking-[0.04em] placeholder:font-normal placeholder:tracking-normal")}
            />
            <p id="creator-code-help" className="text-sm leading-5 wrap-anywhere text-dc-subtle">{copy.form.codeHelp(linkOf(code || copy.form.codeHint))}</p>
            <CodeCheck code={code} onUse={setCode} />
          </Field>
          <Checkbox checked={disclosure} onChange={(value) => { setDisclosure(value); setAdded(null); }}>{copy.form.sponsored}</Checkbox>
          <ApplyAnswer error={apply.error} added={added} rows={profiles} onAdd={addAccount} />
          <div className="flex flex-wrap gap-2">
            <Button ref={send} type="submit" variant="blurple" className="h-10 min-w-24 rounded-lg px-5" disabled={!ready || apply.isPending}>{apply.isPending ? copy.form.sending : editing ? copy.pending.save : copy.form.send}</Button>
            {editing ? <Button type="button" variant="grey" className="h-10 min-w-24 rounded-lg px-5" onClick={onDone}>{copy.pending.cancel}</Button> : null}
          </div>
        </form>
      </Card>
    </section>
  );
}

/** The form's heading, which the header's Apply button takes them to. */
const APPLY = "creator-apply";

/** The offer's main button, at the top as Discord's Nitro and Boost pages have theirs: it takes them down to the form. */
function ToApply() {
  const copy = useCreatorCopy();
  const go = () => {
    const title = document.getElementById(APPLY);
    if (!title) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    title.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "start" });
    title.focus({ preventScroll: true });
  };
  return <Button type="button" variant="blurple" className="h-10 min-w-24 rounded-lg px-5" onClick={go}>{copy.form.title}</Button>;
}

/**
 * A link out, as Discord shows one: link blue, the arrow saying it opens elsewhere. It wraps rather than cut, and its
 * last letter and the arrow never part, so the arrow can't fall to a line of its own.
 */
function OutLink({ url, text, className }: { url: string; text: string; className?: string }) {
  const letters = Array.from(text), last = letters.pop() ?? "";
  return (
    <a href={url} target="_blank" rel="noreferrer" className={cn(LINK, "max-w-full justify-self-start wrap-anywhere", className)}>
      {letters.join("")}
      <span className="whitespace-nowrap">{last}<ExternalLink aria-hidden className="ml-1 inline size-3.5 align-[-0.15em]" /></span>
    </a>
  );
}

/** One thing they sent, as Discord's account card lists one: small capitals, then the value. */
function Sent({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <dt className={EYEBROW}>{label}</dt>
      <dd className="grid gap-1 text-base leading-5 text-dc-text">{children}</dd>
    </div>
  );
}

/** An application waiting for the team: what they sent, which they can change or take back until someone decides. */
function Pending({ creator }: { creator: CreatorMe }) {
  const copy = useCreatorCopy();
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const sent = useId();
  if (editing) return <Page title={copy.pending.editTitle} lead={copy.pending.lead}><Apply creator={creator} onDone={() => setEditing(false)} /></Page>;
  return (
    <Page title={copy.pending.title} lead={copy.pending.lead}>
      <Tiles off />
      <section aria-labelledby={sent}>
        <Card>
          <div className="grid gap-4 p-4">
            <h2 id={sent} className={CARD_TITLE}>{copy.pending.sent}</h2>
            <dl className="grid gap-5">
            {creator.videoUrl ? <Sent label={copy.pending.video}><OutLink url={creator.videoUrl} text={shortLink(creator.videoUrl)} /></Sent> : null}
            {creator.profiles.length ? (
              <Sent label={copy.pending.profiles}>
                {creator.profiles.map((profile) => (
                  <OutLink key={profile.url} url={profile.url} text={profile.platform === "other" ? `${t(CREATOR_PLATFORM_NAMES.other)} ${profile.url}` : `${CREATOR_PLATFORM_NAMES[profile.platform]} @${profile.handle}`} />
                ))}
              </Sent>
            ) : null}
            {creator.code ? <Sent label={copy.pending.code}><span className="font-semibold tracking-[0.04em] text-dc-strong">{creator.code}</span></Sent> : null}
            </dl>
          </div>
          <div className="flex flex-wrap gap-2 border-t border-border px-4 py-3">
            <Button type="button" variant="grey" size="sm" className="rounded-lg px-4" onClick={() => setEditing(true)}>{copy.pending.change}</Button>
            <Withdraw />
          </div>
        </Card>
      </section>
      {/* Light, as nothing's needed now: their next video needs these, and the code only once they're in. */}
      <section aria-label={copy.basics.title}>
        <Card><BasicsStrip live={null} level="h2" /></Card>
      </section>
      <Recipe live={null} folded />
    </Page>
  );
}

/**
 * Withdrawing, which can't be taken back: Discord's red text button, then its confirm modal, since their code and
 * profiles go free for others and their place in line goes. The modal stays open while it works, says so there if it
 * fails, and gives focus back to the button when it closes.
 */
function Withdraw() {
  const copy = useCreatorCopy();
  const withdraw = useWithdrawCreator();
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (withdraw.isPending) return; withdraw.reset(); setOpen(next); }}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="text-link" size="sm" className="rounded-lg px-3 text-dc-red-text">{copy.pending.withdraw}</Button>
      </AlertDialogTrigger>
      <AlertDialogContent className={cn(modalContent(false), "data-[size=default]:sm:max-w-[440px]")}>
        <div className="grid gap-3 px-6 pt-[22px] pb-6 max-sm:px-4 max-sm:pt-5 max-sm:pb-5">
          <AlertDialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{copy.pending.confirm.title}</AlertDialogTitle>
          <AlertDialogDescription className="text-base leading-[22px] text-dc-text">{copy.pending.confirm.line}</AlertDialogDescription>
          {withdraw.error ? <Refused>{copy.pending.withdrawFailed}</Refused> : null}
        </div>
        <div className={modalFooter}>
          <AlertDialogCancel variant="grey" disabled={withdraw.isPending}>{copy.pending.cancel}</AlertDialogCancel>
          <Button type="button" variant="danger" disabled={withdraw.isPending} onClick={() => withdraw.mutate()}>{withdraw.isPending ? copy.pending.withdrawing : copy.pending.withdraw}</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A declined application, as Discord's danger notice: a red-edged box with its round icon, then why and the team's words. */
function Declined({ creator }: { creator: CreatorMe }) {
  const copy = useCreatorCopy();
  const { t } = useI18n();
  const reason = creator.declineReason && !(creator.declineReason === "other" && creator.declineNote) ? `${t(DECLINE_WORDS[creator.declineReason as DeclineReason])} ` : "";
  return (
    <section aria-label={copy.declined.title} className="flex gap-3 rounded-lg border border-dc-red-text/70 bg-dc-red-text/10 px-4 py-3.5">
      <span aria-hidden className="mt-px grid size-5 flex-none place-items-center rounded-full bg-dc-red-text">
        <X className="size-3 text-black" strokeWidth={4} />
      </span>
      <div className="grid min-w-0 gap-1.5">
        <h2 className="text-base leading-5 font-semibold text-dc-strong">{copy.declined.title}</h2>
        <p className="text-sm leading-5 text-dc-text">{reason}{copy.declined.again}</p>
        {creator.declineNote ? <TeamNote note={creator.declineNote} className="mt-1" /> : null}
      </div>
    </section>
  );
}

/** The team's own words with a decision, in a Discord quote under who they're from. Their words aren't translated. */
function TeamNote({ note, className }: { note: string; className?: string }) {
  const copy = useCreatorCopy();
  return (
    <Quote className={className}>
      <span className="text-xs leading-4 font-semibold text-dc-subtle">{copy.note}</span>
      <p className="text-sm leading-5 whitespace-pre-line wrap-anywhere text-dc-text">{note}</p>
    </Quote>
  );
}

/** A video's link as people read it: no https or www, cut to the line. */
const shortLink = (url: string) => url.replace(/^https?:\/\//, "").replace(/^www\./, "");

/** Videos shown before "Show older videos": the newest, where the news is. */
const NEWEST = 3;

/** The add box: the link as typed, the account we're asking about, and whether they just said it isn't theirs. */
export type AddBox = { url: string; asking: Account | null; notMine: boolean };
const EMPTY_BOX: AddBox = { url: "", asking: null, notMine: false };
/** The add box's link field, which No gives the focus back to. */
const ADD_LINK = "creator-video-link";
/** Add video's size, which Yes and No match: 32px in the box, 40px and rounder where it stands under the box. */
const ADD_BUTTON = "min-w-24 rounded-md px-4 @max-[360px]:h-10 @max-[360px]:rounded-lg";

/**
 * A video from an account that isn't on their profiles: is it theirs too? It stands where the error line would, and
 * takes the focus when it opens, so a screen reader reads the question. Yes shows the add's progress.
 */
function NewAccount({ account, code, busy, onYes, onNo }: { account: Account; code: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  const words = useCreatorCopy().videos;
  const { t } = useI18n();
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus({ preventScroll: true }), []);
  return (
    <div ref={box} tabIndex={-1} role="group" aria-labelledby={`${id}-title`} aria-describedby={`${id}-line`} className="grid gap-1 rounded-lg border border-input bg-dc-embed p-3 outline-none">
      <p id={`${id}-title`} className="text-base leading-5 font-semibold wrap-anywhere text-dc-strong">{words.ask.title(account.handle, appName(account.platform, t))}</p>
      <p id={`${id}-line`} className="text-sm leading-5 text-dc-text">{words.ask.line(code)}</p>
      <div className="flex flex-wrap gap-2 pt-2">
        <Button type="button" variant="blurple" size="sm" className={ADD_BUTTON} disabled={busy} onClick={onYes}>{busy ? words.adding : words.ask.yes}</Button>
        <Button type="button" variant="grey" size="sm" className={ADD_BUTTON} disabled={busy} onClick={onNo}>{words.ask.no}</Button>
      </div>
    </div>
  );
}

/** After No: which videos count, in grey, as nothing went wrong. The link box takes the focus for the next paste. */
function NotMine() {
  const words = useCreatorCopy().videos;
  useEffect(() => document.getElementById(ADD_LINK)?.focus({ preventScroll: true }), []);
  return <p role="status" className="text-sm leading-5 text-dc-subtle">{words.ask.notMine}</p>;
}

/**
 * Adding this week's video. One from an account that isn't on their profiles asks first: Yes claims the account and
 * adds the video in one request (its key in `profile`), No clears the box. The card keeps the state (box, onBox).
 */
export function AddVideo({ code, box, onBox, add }: {
  code: string;
  box: AddBox;
  onBox: Dispatch<SetStateAction<AddBox>>;
  add: Pick<ReturnType<typeof useAddCreatorVideo>, "mutate" | "reset" | "error" | "isPending">;
}) {
  const words = useCreatorCopy().videos;
  const send = (body: AddCreatorVideo) => add.mutate(body, {
    onSuccess: () => onBox(EMPTY_BOX),
    // Only an account they haven't claimed asks; any other refusal shows as a refusal.
    onError: (error) => onBox((now) => ({ ...now, asking: accountOf(error, "video_new_profile") })),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (box.url.trim() && !box.asking) send({ url: box.url.trim() });
  };
  const asking = box.asking, taken = accountOf(add.error, "profile_taken");
  return (
    <>
      {/*
        Discord's add-a-friend box: the button sits inside the box. Where there's no room, the box stands alone and the
        button goes under it, full width. While the question is open, Add video is hidden and the box closes up.
      */}
      <form onSubmit={submit} className="@container">
        <div className={cn("flex items-center gap-2 rounded-lg border border-input bg-dc-field py-1 pl-3 transition-colors focus-within:border-brand @max-[360px]:flex-col @max-[360px]:items-stretch @max-[360px]:border-0 @max-[360px]:bg-transparent @max-[360px]:p-0", asking ? "pr-3" : "pr-1")}>
          <input
            {...LINK_BOX}
            id={ADD_LINK}
            autoComplete="off"
            aria-label={words.label}
            placeholder={words.hint}
            value={box.url}
            onChange={(event) => { onBox({ url: event.target.value, asking: null, notMine: false }); add.reset(); }}
            className="h-8 min-w-0 flex-1 bg-transparent text-base text-dc-text outline-none placeholder:text-muted-foreground @max-[360px]:h-10 @max-[360px]:flex-none @max-[360px]:rounded-lg @max-[360px]:border @max-[360px]:border-input @max-[360px]:bg-dc-field @max-[360px]:px-3 @max-[360px]:transition-colors @max-[360px]:focus:border-brand"
          />
          {asking ? null : <Button type="submit" variant="blurple" size="sm" className={ADD_BUTTON} disabled={!box.url.trim() || add.isPending}>{add.isPending ? words.adding : words.add}</Button>}
        </div>
      </form>
      {asking ? (
        <NewAccount
          account={asking}
          code={code}
          busy={add.isPending}
          onYes={() => send({ url: box.url.trim(), profile: creatorProfile(asking.platform, asking.handle)!.key })}
          onNo={() => { add.reset(); onBox({ ...EMPTY_BOX, notMine: true }); }}
        />
      ) : box.notMine ? <NotMine />
        : taken ? <Taken account={taken} />
        : add.error ? <Refused>{refusedWords(add.error, words.refused, words.failed)}</Refused> : null}
    </>
  );
}

/** The weekly part: add this week's video, and see what we thought of each. */
function Videos({ creator }: { creator: CreatorMe }) {
  const copy = useCreatorCopy();
  const { t, date } = useI18n();
  const add = useAddCreatorVideo();
  const [box, setBox] = useState(EMPTY_BOX);
  const [all, setAll] = useState(false);
  const words = copy.videos;
  // One video waits at a time: until we've watched it, there's nothing to add.
  const waiting = creator.videos.find((video) => videoState(video) === "waiting");
  // One more than the newest isn't worth a click: show them all.
  const folds = creator.videos.length > NEWEST + 1;
  const shown = all || !folds ? creator.videos : creator.videos.slice(0, NEWEST);
  const running = creator.status === "approved" && !!creator.activeUntil && Date.parse(creator.activeUntil) > Date.now();
  const tags: Record<State, string> = { approved: words.approved, rejected: words.notCounted, waiting: words.waiting };

  return (
    // While their limits run: what adding the next one early does, or, with one waiting, that it's doing it. The header has the date.
    <Section title={words.title} line={`${words.line}${running ? ` ${waiting ? words.held : words.early}` : ""}`}>
      <Card className={ROWS}>
        <BasicsStrip live={liveOf(creator)} />
        {/* A container, so the question's buttons stand 40px tall where Add video does. */}
        <div className="@container grid gap-2 px-4 py-3">
          {waiting ? (
            // In place of the box while a video waits: one at a time, and the account it added is checked with it.
            <p className="text-sm leading-5 text-dc-subtle">{waiting.newProfile ? words.checkAccount(waiting.newProfile.handle) : words.oneAtATime}</p>
          ) : (
            <AddVideo code={creator.code!} box={box} onBox={setBox} add={add} />
          )}
        </div>
        {creator.videos.length ? (
          <ul className={ROWS}>
            {shown.map((video) => {
              const state = videoState(video);
              return (
                <li key={video.id} className="@container grid gap-2 px-4 py-3">
                  {/* The tag at the end of the link's line; on a phone, before the date, so the link keeps the width. */}
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-0.5 @max-[400px]:grid-cols-[auto_minmax(0,1fr)] @max-[400px]:items-center @max-[400px]:gap-x-2 @max-[400px]:gap-y-1">
                    <OutLink url={video.url} text={shortLink(video.url)} className="col-start-1 row-start-1 text-sm leading-5 font-medium @max-[400px]:col-span-2" />
                    <span className="col-start-1 row-start-2 text-xs leading-4 text-muted-foreground @max-[400px]:col-start-2">{date(video.addedAt, { month: "long", day: "numeric", timeZone: "UTC" })}</span>
                    <span className="col-start-2 row-start-1 flex pt-0.5 @max-[400px]:col-start-1 @max-[400px]:row-start-2 @max-[400px]:pt-0"><StatusTag state={state}>{tags[state]}</StatusTag></span>
                  </div>
                  {state === "rejected" && !(video.reason === "other" && video.note) ? <p className="text-sm leading-5 text-dc-text">{t(DECLINE_WORDS[video.reason ?? "other"])}</p> : null}
                  {video.note ? <TeamNote note={video.note} /> : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        {folds ? (
          <div className="px-4 py-2.5">
            <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className={cn(LINK, "flex items-center gap-1 text-sm font-medium")}>
              {all ? words.fewer : words.older(creator.videos.length - NEWEST)}
              <ChevronDown aria-hidden className={cn("size-4 transition-transform", all && "rotate-180")} />
            </button>
          </div>
        ) : null}
      </Card>
    </Section>
  );
}

type Copier = { state: "idle" | "copied" | "failed"; copy: () => void };
/** Copying a value, as Discord's invite box does: "Copied" for two seconds, or a failure to say so. */
function useCopy(value: string): Copier {
  const [state, setState] = useState<Copier["state"]>("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  // No clipboard at all (an http page, some in-app browsers) throws before a promise exists: that's a failure too.
  const copy = () => {
    try {
      navigator.clipboard.writeText(value).then(() => setState("copied"), () => setState("failed"));
    } catch {
      setState("failed");
    }
  };
  return { state, copy };
}

/** The invite box's button: grey, green once copied. `label` is what a screen reader hears where "Copy" alone says less. */
function CopyButton({ copier, label, children, className }: { copier: Copier; label?: string; children?: ReactNode; className?: string }) {
  const words = useCreatorCopy().code;
  return (
    <Button type="button" variant={copier.state === "copied" ? "green" : "grey"} size="sm" aria-label={copier.state === "copied" ? undefined : label} className={cn("min-w-[76px] flex-none rounded-lg px-3", className)} onClick={copier.copy}>
      {copier.state === "copied" ? words.copied : children ?? words.button}
    </Button>
  );
}

/** A thing to copy, as Discord's invite box offers one: the value, and a button that turns green once it's copied. */
function CopyRow({ value, label, children }: { value: string; label: string; children: ReactNode }) {
  const copy = useCreatorCopy();
  const copier = useCopy(value);
  return (
    <div className="grid gap-1.5 px-4 py-3">
      {/* The button always at the end of the row; a long value wraps beside it rather than being cut. */}
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1 wrap-anywhere">{children}</div>
        <CopyButton copier={copier} label={label} />
      </div>
      {copier.state === "failed" ? <Refused>{copy.code.copyFailed}</Refused> : null}
    </div>
  );
}

/** Their link beside its button: smaller on a phone, and when it can't fit, it breaks before the code, never inside it. */
function BreakableLink({ link }: { link: string }) {
  const at = link.lastIndexOf("/") + 1;
  return <span className="text-base leading-5 text-dc-text @max-[400px]:text-sm">{link.slice(0, at)}<wbr />{link.slice(at)}</span>;
}

function YourCode({ code, link }: { code: string; link: string }) {
  const copy = useCreatorCopy();
  return (
    <Section title={copy.code.title} footnote={copy.code.line}>
      <Card className={cn(ROWS, "@container")}>
        <CopyRow value={code} label={copy.code.copy}><span className="text-xl leading-7 font-bold tracking-[0.06em] text-dc-strong">{code}</span></CopyRow>
        <CopyRow value={link} label={copy.code.copyLink}><BreakableLink link={shortLink(link)} /></CopyRow>
      </Card>
    </Section>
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
    <Section title={copy.numbers.title} footnote={copy.numbers.invites}>
      {/* Three across; on a phone, rows with the number at the end, as Discord's mobile settings show a value. */}
      <Card className="@container">
        <dl className="grid grid-cols-3 divide-x divide-border @max-[400px]:grid-cols-1 @max-[400px]:divide-x-0 @max-[400px]:divide-y">
          {figures.map((figure) => (
            <div key={figure.label} className="flex flex-col-reverse justify-end gap-0.5 px-4 py-3 @max-[400px]:flex-row @max-[400px]:items-center @max-[400px]:justify-between">
              <dt className="text-sm leading-5 text-dc-subtle">{figure.label}</dt>
              <dd className="text-2xl leading-8 font-bold text-dc-strong tabular-nums @max-[400px]:text-lg @max-[400px]:leading-6">{number(figure.value)}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </Section>
  );
}
