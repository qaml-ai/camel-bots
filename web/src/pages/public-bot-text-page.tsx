import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronLeft, Link2Off, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { PRIVACY_URL } from "@shared/legal";
import { api, ApiError } from "@/api";
import type { PublicBotText, PublicTextKind } from "@/api/types";
import { errorText } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { Gate, gateCta, MAKE_OFF, ReportDialog, tintOf } from "./public-bot-page";
import { ownerBlocks, publicTextKey, readyMadeBlocks, readyMadeText, type TextBlock } from "./public-bot-text";

/**
 * A bot's Terms of Service or Privacy Policy (`/b/<code>/terms`, `/b/<code>/privacy`), as the approved About-Terms and
 * About-Privacy boards draw them: the strip with the mark, the way back to its page (its picture and name), Terms and
 * Privacy, the title and when it changed, the text, and a footer with both and Report this bot. The ready-made text is
 * ours, in the reader's language (src/shared/bot-legal.ts). Its owner's is plain text, said to be theirs under the
 * date: never a link, never markup, and never able to push our lines out of reach. A link that stopped working, or a
 * page that didn't load, is the About page's calm card.
 */
export function PublicBotTextPage({ code, kind }: { code: string; kind: PublicTextKind }) {
  const { t } = useI18n();
  const found = useQuery({ queryKey: publicTextKey(code, kind), queryFn: () => api.publicBotText(code, kind), retry: false });
  const [reporting, setReporting] = useState(false);
  // As on the About page: after Try again the focus goes to the heading of whatever comes.
  const title = useRef<HTMLHeadingElement>(null);
  const retried = useRef(false);
  const settled = found.status !== "pending";
  useEffect(() => {
    if (!settled || !retried.current) return;
    retried.current = false;
    title.current?.focus();
  }, [settled]);
  const heading = kind === "terms" ? t("Terms of Service") : t("Privacy Policy");
  const name = found.data?.bot.name;
  useEffect(() => {
    if (name) document.title = `${heading} · ${name}`;
  }, [heading, name]);

  const make = `/b/${encodeURIComponent(code)}/make`;
  // Once per text, not on every render (opening Report, say): a long text is read in one pass.
  const data = found.data;
  const ours = useMemo(() => (data && data.text === null ? readyMadeText(kind, data, t) : null), [data, kind, t]);
  const blocks = useMemo(() => (!data ? [] : ours === null ? ownerBlocks(data.text ?? "") : readyMadeBlocks(ours)), [data, ours]);
  let body: ReactNode;
  if (found.isError || (found.data && found.data.text === null && ours === null)) {
    const off = found.error instanceof ApiError && found.error.status === 404;
    body = off ? (
      <Gate titleRef={title} icon={<Link2Off aria-hidden className="size-8" />} title={t("This link doesn't work anymore")} note={t("Ask whoever posted it for a new one.")}>
        <Button asChild variant="blurple" className={gateCta}><a href={MAKE_OFF}>{t("Make your own bot")}</a></Button>
      </Gate>
    ) : (
      <Gate titleRef={title} icon={<TriangleAlert aria-hidden className="size-8" />} title={t("Couldn't load this bot")} note={<span role="alert">{found.error ? errorText(found.error) : t("Try again in a moment.")}</span>}>
        <Button
          variant="grey"
          className={gateCta}
          onClick={() => {
            retried.current = true;
            void found.refetch();
          }}
        >
          {t("Try again")}
        </Button>
      </Gate>
    );
  } else if (!found.data) {
    body = <Loading code={code} kind={kind} />;
  } else {
    body = <Doc data={found.data} kind={kind} heading={heading} blocks={blocks} ours={ours !== null} titleRef={title} />;
  }
  return (
    <div className="ab-page">
      <header className="ab-top">
        <a className="ab-mark ab-focus" href={make}>camelAI</a>
      </header>
      <div className="flex flex-[1_0_auto] flex-col">{body}</div>
      <footer className="ab-foot">
        {found.data ? (
          <nav className="ab-foot-links" aria-label={t("About this page")}>
            <Link to="/b/$code/terms" params={{ code }} className="ab-focus">{t("Terms")}</Link>
            <Link to="/b/$code/privacy" params={{ code }} className="ab-focus">{t("Privacy")}</Link>
            <button type="button" onClick={() => setReporting(true)} className="ab-focus">{t("Report this bot")}</button>
          </nav>
        ) : null}
        <p className="ab-made">{t("Made with camelAI.")} <a className="ab-link ab-focus" href={make}>{t("Build your own bot.")}</a></p>
      </footer>
      {found.data ? <ReportDialog code={code} name={found.data.bot.name} page={kind} open={reporting} onClose={() => setReporting(false)} /> : null}
    </div>
  );
}

/** Back to its page, then Terms and Privacy: the same above the text and while it loads. */
function Top({ code, kind, back }: { code: string; kind: PublicTextKind; back: ReactNode }) {
  const { t } = useI18n();
  return (
    <>
      {back}
      <nav className="ab-doc-tabs" aria-label={t("Terms and Privacy")}>
        <Link to="/b/$code/terms" params={{ code }} className="ab-doc-tab ab-focus" aria-current={kind === "terms" ? "page" : undefined}>{t("Terms")}</Link>
        <Link to="/b/$code/privacy" params={{ code }} className="ab-doc-tab ab-focus" aria-current={kind === "privacy" ? "page" : undefined}>{t("Privacy")}</Link>
      </nav>
    </>
  );
}

function Doc({ data, kind, heading, blocks, ours, titleRef }: { data: PublicBotText; kind: PublicTextKind; heading: string; blocks: TextBlock[]; ours: boolean; titleRef: Ref<HTMLHeadingElement> }) {
  const { t, date } = useI18n();
  const { bot } = data;
  const tint = tintOf(bot);
  // A date, not a time (YYYY-MM-DD): read as the day it names wherever the reader is.
  const updated = date(`${data.updatedAt.slice(0, 10)}T00:00:00Z`, { dateStyle: "long", timeZone: "UTC" });
  const maker = t("Written by {name}'s maker, not camelAI.", { name: bot.name });
  const back = (
    // Exact: this address starts with its page's, and the router would mark that one as the page people are on.
    <Link to="/b/$code" params={{ code: data.code }} activeOptions={{ exact: true }} className="ab-back ab-focus" aria-label={t("Back to {name}", { name: bot.name })}>
      <ChevronLeft aria-hidden />
      <span aria-hidden className="ab-back-pic">
        <BotPicture picture={bot.picture} emoji={bot.avatarEmoji ?? "🤖"} color={tint ?? "var(--brand)"} className="size-full text-[1.2em]" />
      </span>
      <span className="ab-back-name">{bot.name}</span>
    </Link>
  );
  return (
    <main className="ab-doc" style={tint ? ({ "--ab-tint": tint } as CSSProperties) : undefined}>
      <div className="ab-doc-col">
        <Top code={data.code} kind={kind} back={back} />
        <article className="ab-prose" aria-labelledby="ab-doc-title">
          <h1 id="ab-doc-title" ref={titleRef} tabIndex={-1}>{heading}</h1>
          <p className="ab-updated">{t("Last updated {date}", { date: updated })}</p>
          {/* Its owner's words, never ours: said under the date, before any of them, and again after the last. */}
          {ours ? null : <p className="ab-updated ab-by">{maker}</p>}
          <div className={cn("ab-prose-text", !ours && "ab-theirs")}>
            {blocks.map((block, index) => block.kind === "heading" ? <h2 key={index}>{block.text}</h2>
              : block.kind === "list" ? <ul key={index}>{block.items.map((item, at) => <li key={at}>{item}</li>)}</ul>
              : <p key={index}>{ours ? <OurLinks text={block.text} code={data.code} name={bot.name} /> : block.text}</p>)}
          </div>
          {ours ? null : <p className="ab-updated ab-by-end">{maker}</p>}
        </article>
      </div>
    </main>
  );
}

/**
 * The ready-made text's two links, ours alone: in the Terms, "Privacy Policy" in the sentence that names it opens the
 * bot's own Privacy Policy, in the reader's language; in the Privacy Policy, camelAI's address. An owner's text never
 * reaches here.
 */
function OurLinks({ text, code, name }: { text: string; code: string; name: string }) {
  const { t } = useI18n();
  const sentence = t("The Privacy Policy says what {name} sees and keeps.", { name }), term = t("Privacy Policy");
  const at = text.indexOf(sentence), inSentence = at < 0 ? -1 : sentence.indexOf(term);
  if (inSentence >= 0) {
    const start = at + inSentence;
    return (
      <>
        {text.slice(0, start)}
        <Link to="/b/$code/privacy" params={{ code }} className="ab-link ab-focus">{term}</Link>
        {text.slice(start + term.length)}
      </>
    );
  }
  const [before, after] = text.split(PRIVACY_URL);
  if (after === undefined) return text;
  return (
    <>
      {before}
      <a className="ab-link ab-focus" href={PRIVACY_URL} target="_blank" rel="noreferrer">{PRIVACY_URL.replace(/^https:\/\//, "")}</a>
      {after}
    </>
  );
}

/** The page's shape while the text loads: Terms and Privacy are there at once, the rest is quiet. */
function Loading({ code, kind }: { code: string; kind: PublicTextKind }) {
  const { t } = useI18n();
  return (
    <main className="ab-doc" aria-busy="true">
      <div className="ab-doc-col">
        <span className="sr-only">{t("Loading…")}</span>
        <Top code={code} kind={kind} back={<span aria-hidden className="ab-back"><span className="ab-skel block h-5 w-28" /></span>} />
        <div aria-hidden className="ab-prose grid gap-3">
          <span className="ab-skel block h-8 w-56" />
          <span className="ab-skel block h-4 w-40" />
          <span className="ab-skel mt-6 block h-4 w-full" />
          <span className="ab-skel block h-4 w-full" />
          <span className="ab-skel block h-4 w-2/3" />
        </div>
      </div>
    </main>
  );
}
