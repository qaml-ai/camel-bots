import { translate as translateText } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { CircleHelp, Loader2, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { newNameRefusal } from "@shared/known-names";
import { api, ApiError, type AppPatch, type Bot, type DiscordApp, type Me } from "@/api";
import { errorText, keys, storeApp, useApps, useBots } from "@/api/queries";
import { CamelMark } from "@/components/discord/camel-mark";
import { useGetHelp } from "@/components/discord/use-get-help";
import { Button } from "@/components/ui/button";
import { keyboardOnly, Tip, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  appName,
  appNameProblem,
  flowSteps,
  isKnownName,
  KINDS,
  nameFix,
  nameProblem,
  reachableStep,
  readsMessages,
  STEP_LABEL,
  suggestName,
  suggestPicture,
  pictureColor,
  usedPictures as usedPicturesOf,
  forgetWords,
  keepWords,
  keptWords,
  type EmojiPicture,
  type AppPicture,
  type FlowDraft,
  type FlowStep,
} from "@/lib/create-flow";
import { emojiPicture } from "@/lib/image";
import { KICKOFF_KEY, sessionStore } from "@/lib/kickoff";
import { camelLook, ownLookChanges } from "@/lib/look";
import { ownAppLimit } from "@/lib/own-app-room";
import { screenKind, startScreen, startWords } from "@/lib/start-screens";
import { startInChat } from "../chat/chat-store";
import { shortDescription, slugName } from "@/lib/naming";
import { cn } from "@/lib/utils";
import { AppStep } from "./app-step";
import { ConnectStep, type FoundApp } from "./connect-step";
import { DescribeStep } from "./describe-step";
import { NameStep } from "./name-step";
import { OwnNameStep, type TooSoon } from "./own-name-step";

import { T, useI18n } from "@/i18n";
import { LanguagePicker } from "@/i18n/language-picker";

/**
 * Making a bot in the Discord-style UI (docs/discord-ui.md): one stepped flow for brand-new users and for +, with
 * progress dots. 3 steps on Camel's app, 4 on your own app. The step is in the address (`/new?step=`), every choice is
 * kept going back and forth, and nothing is built until "Create <name>". `/new?for=<slug>` opens it on a start screen
 * (lib/start-screens.ts), which stays in the address from step to step; `&add=<id>,<id>` starts it with those add-ons
 * on, and goes once step 1 is left. A reload, or a link, past step 1 starts on step 1: with the words Continue last
 * left it with in this tab, else the screen's own.
 */
export function CreateFlow({ me }: { me: Me }) {
  const { t } = useI18n();
  const search = useSearch({ from: "/new" });
  const navigate = useNavigate({ from: "/new" });
  const bots = useBots();
  const screen = useMemo(() => {
    const source = startScreen(search.for);
    return {
      ...source,
      title: t(source.title),
      subtitle: t(source.subtitle),
      prefill: t(source.prefill),
      placeholder: t(source.placeholder),
      ideasLabel: t(source.ideasLabel),
      ideas: source.ideas.map(idea => ({ ...idea, label: t(idea.label), prompt: t(idea.prompt) })),
      addOnsLabel: t(source.addOnsLabel),
      addOnGroups: source.addOnGroups.map(group => ({ ...group, label: group.label ? t(group.label) : null, addOns: group.addOns.map(addOn => ({ ...addOn, label: t(addOn.label), sentence: t(addOn.sentence) })) })),
    };
  }, [search.for, t]);
  const [draft, setDraft] = useState<FlowDraft>(() => {
    const kept = search.step ? keptWords(sessionStore(), screen.slug) : null;
    return { words: kept ?? startWords(screen, search.add), described: false, app: "camel" };
  });
  const patch = (change: Partial<FlowDraft>) => setDraft((current) => ({ ...current, ...change }));

  // Your own app: your connected apps (once it's picked), and the one found on "Connect your Discord app". It's the
  // list's copy when there is one (it follows Turn it on), else the one just connected.
  const apps = useApps(draft.app === "own");
  const appsOff = apps.error instanceof ApiError && apps.error.code === "apps_unavailable";
  const [connected, setConnected] = useState<DiscordApp | null>(null);
  // The app connected on step 3 stays in the draft when Camel's app is picked instead (for switching back), but only
  // your own app's path uses it.
  const appConnected = draft.appId ? (apps.data?.find((candidate) => candidate.id === draft.appId) ?? (connected?.id === draft.appId ? connected : undefined)) : undefined;
  const ownApp = draft.app === "own" ? appConnected : undefined;
  const found: FoundApp | null = appConnected ? { app: appConnected, before: !!draft.appBefore, codeGrant: !!draft.codeGrant } : null;
  const clearApp = { appId: undefined, appBefore: undefined, codeGrant: undefined, appName: undefined, appPicture: undefined, appBanner: undefined, appAbout: undefined };
  // No room on their plan for another own app (and none of theirs free to use): that choice opens the paywall instead,
  // and the flow is on Camel's app (lib/own-app-room.ts).
  const ownLimit = ownAppLimit(me, apps.data, { reuse: true });
  const noOwnRoom = !!ownLimit;
  useEffect(() => {
    if (noOwnRoom && draft.app === "own" && !draft.appId) setDraft((current) => ({ ...current, app: "camel" }));
  }, [noOwnRoom, draft.app, draft.appId]);

  const step = reachableStep(search.step, draft, !!ownApp);
  const steps = flowSteps(draft.app);
  const at = steps.indexOf(step);
  // When the step last changed, or a change was asked for (performance.now()): Back and Continue ignore a press made
  // within SETTLE_MS of it (below).
  const changed = useRef(-Infinity);
  const go = useCallback(
    (to: FlowStep, replace = false) => {
      // Not when the address is put right (below): the step shown stays, and so do Back and Continue.
      if (to !== step) changed.current = performance.now();
      void navigate({ search: (prev) => ({ for: prev.for, ...(to === "describe" ? { add: prev.add } : {}), ...(prev.lang ? { lang: prev.lang } : {}), step: to === "describe" ? undefined : to }), replace });
    },
    [navigate, step],
  );
  // An address past what's filled in (a reload, an old link) shows the step it reaches, and says so.
  useEffect(() => {
    if ((search.step ?? "describe") !== step) go(step, true);
  }, [search.step, step, go]);

  // Suggestions avoid your bots' names and the pictures they show in the rail (a bot on its own app shows the app's).
  const yourNames = useMemo(() => bots.data?.map((bot) => bot.name) ?? [], [bots.data]);
  const usedPictures = useMemo(() => usedPicturesOf(bots.data ?? []), [bots.data]);
  // The kind of bot the previews show, and the name and picture are suggested for: a start screen's own while the words
  // are still its own, else guessed from the words.
  const kindName = screenKind(screen, draft.words);
  const kind = useMemo(() => {
    const source = KINDS[kindName];
    return { ...source, command: { ...source.command, description: t(source.command.description) },
      reply: t(source.reply), button: source.button ? t(source.button) : undefined, earlier: t(source.earlier),
      profile: { status: t(source.profile.status), about: t(source.profile.about) } };
  }, [kindName, t]);
  const suggested = useMemo(() => suggestName(draft.words, yourNames, kindName), [draft.words, yourNames, kindName]);
  const name = draft.name ?? suggested;
  // Its picture: an emoji on a colour (picked together, else the suggestion), or on Camel's app one uploaded.
  const suggestedPicture = useMemo(() => suggestPicture(draft.words, usedPictures, kindName), [draft.words, usedPictures, kindName]);
  const emoji = draft.emoji ?? suggestedPicture.emoji;
  const color = draft.emoji !== undefined ? (draft.color ?? pictureColor(draft.emoji) ?? GREY) : suggestedPicture.color;
  // Commands always use the cleaned name ("Dicey Bot" → "dicey-bot"); a known one (a popular bot's) never shows.
  const command = (isKnownName(name) ? "" : slugName(name)) || suggested;
  // Your own app's name and picture: changed on "Name your bot", else as Discord has them, else the suggestion. An app
  // with no picture yet gets the suggested preset, which goes to Discord at Create like a picked one.
  const discordName = appConnected?.name ?? appName(command);
  const ownName = draft.appName ?? discordName;
  const preset = usePresetPicture(appConnected && !appConnected.avatarUrl && draft.appPicture === undefined ? { emoji, color } : null);
  const ownPicture = draft.appPicture === null ? undefined : (draft.appPicture ?? preset ?? undefined);
  const ownLook = { emoji: ownPicture?.emoji ?? emoji, avatarUrl: ownPicture?.uri ?? appConnected?.avatarUrl };
  // What its emoji is drawn on for the bot under its own app: its preset's colour.
  const ownColor = ownPicture?.emoji ? (ownPicture.color ?? pictureColor(ownPicture.emoji) ?? GREY) : color;

  // A name the server turns down stays put (it isn't swapped for a new suggestion when your bots are read again).
  const create = useCreate(
    (refusedName) => patch({ name: refusedName }),
    // Pushed to Discord: the app has them now, so a second try doesn't send them again. The picture's emoji stays, for
    // the bot a second try makes.
    (pushed, sent) => {
      if (connected?.id === pushed.id) setConnected(pushed);
      patch(sent);
    },
  );
  const ownProblem = appNameProblem(ownName, appConnected?.name);
  // The server's word on a name it turned down, while that's still the name.
  const refused = create.refused?.name === name ? create.refused : null;
  const problem = nameProblem(name, yourNames) ?? refused?.text ?? null;
  // For a known name (a popular bot's), the one fix offered is the name camel suggested.
  const fix = problem ? nameFix(name, refused ? [...yourNames, name] : yourNames, suggested) : null;
  // A known name never shows as the bot's, not even on Create (the words under the field still quote it).
  const ownRefused = !!appConnected && !!newNameRefusal(ownName, appConnected.name);

  // Just after a step changes, Back and Continue ignore presses: the second click of a double-click (or a double tap)
  // would otherwise land on the next step's button, and skip it, or create the bot. What counts is when the press was
  // made, not when it's handled: a busy phone can get to a double tap's second tap only once the next step is up, and
  // it's still ignored. While the step settles they say so (aria-disabled).
  const [settling, setSettling] = useState(true);
  useLayoutEffect(() => {
    changed.current = performance.now();
    setSettling(true);
    const timer = window.setTimeout(() => setSettling(false), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [step]);
  const steady = (action: () => void, once = false) => (event: MouseEvent) => {
    if (pressedAt(event) < changed.current + SETTLE_MS || (once && event.detail > 1)) return;
    action();
  };

  // Where Continue came from, so "Use Camel's app instead" can go back to the choice rather than add it again.
  const arrived = useRef<{ to: FlowStep; from: FlowStep } | null>(null);
  const next = () => {
    if (at >= steps.length - 1) return;
    arrived.current = { to: steps[at + 1], from: step };
    // Step 1 is done: its words are the person's now, and a reload past it brings them back.
    if (step === "describe") {
      patch({ described: true });
      keepWords(sessionStore(), screen.slug, draft.words);
    }
    go(steps[at + 1]);
  };
  const router = useRouter();
  let primary: { label: ReactNode; disabled?: boolean; go: () => void };
  if (step === "describe") primary = { label: t("Continue"), disabled: !draft.words.trim(), go: next };
  else if (step === "app") primary = { label: t("Continue"), go: next };
  else if (step === "connect") primary = { label: found?.codeGrant ? t("Continue anyway") : t("Continue"), disabled: !found, go: next };
  else if (ownApp)
    primary = {
      label: create.isPending ? (
        <>
          <Loader2 className="animate-spin" />
          <span className="truncate">{t("Creating {name}…", { name: ownName.trim() })}</span>
        </>
      ) : (
        <span className="truncate">{t("Create {name}", { name: ownRefused ? t("your bot") : ownName.trim() || ownApp.name })}</span>
      ),
      disabled: !!ownProblem || create.isPending,
      go: () =>
        create.mutate({
          appId: ownApp.id,
          changes: ownLookChanges(ownApp, { name: ownName, avatar: ownPicture?.uri, banner: draft.appBanner, about: draft.appAbout }),
          emoji: ownPicture?.emoji ?? emoji,
          color: ownColor,
          words: draft.words.trim(),
        }),
    };
  else
    primary = {
      label: create.isPending ? (
        <>
          <Loader2 className="animate-spin" />
          <span className="truncate">{t("Creating {name}…", { name })}</span>
        </>
      ) : (
        <span className="truncate">{t("Create {name}", { name: (isKnownName(name) ? "" : name) || t("your bot") })}</span>
      ),
      disabled: !!problem || create.isPending,
      go: () => create.mutate({ name, emoji, color, picture: draft.picture, words: draft.words.trim(), look: draft.discordLook ?? true, banner: draft.banner, about: draft.about }),
    };
  const back = at > 0 ? () => go(steps[at - 1]) : null;

  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useStuck(scroller, step);
  const nav = (
    <>
      {back ? (
        <Button variant="grey" className="h-[38px] px-[18px] text-[15px]" disabled={create.isPending} aria-disabled={settling || undefined} onClick={steady(back)}>
           <T source={"Back"} /></Button>
      ) : (
        <span />
      )}
      <Button
        variant="blurple"
        className="h-[38px] min-w-0 shrink px-[18px] text-[15px]"
        disabled={primary.disabled}
        aria-disabled={settling || undefined}
        onClick={steady(primary.go, step === "name")}
      >
        {primary.label}
      </Button>
    </>
  );
  const brandNew = bots.data?.length === 0;
  // While they have no bots, the server is told each step they reach (once a step a visit), so a sign-up who leaves
  // before making one shows where they stopped (scripts/ops.ts signups, the watcher's funnel_drop), with the start
  // screen they came with (`/new?for=`), so they can be counted by the page they came from. A failure is ignored.
  const told = useRef(new Set<FlowStep>());
  useEffect(() => {
    if (!brandNew || told.current.has(step)) return;
    told.current.add(step);
    api.createFlowStep(step, screen.slug ?? undefined).catch(() => {});
  }, [brandNew, step, screen.slug]);
  // Step 2 is two columns from 1100 px: a wider column.
  const wide = step === "app";

  return (
    <main data-step={step} className="flex h-dvh min-w-0 flex-col bg-background">
      <header className="grid h-14 flex-none grid-cols-[1fr_auto_1fr] items-center gap-3 pr-3 pl-4 max-md:h-12 max-md:grid-cols-[auto_1fr_auto] max-md:pr-2">
        <div className="flex min-w-0 items-center gap-2 max-md:empty:hidden">
          {brandNew ? (
            <>
              <CamelMark className="size-7 text-white" />
              <span className="sr-only"><T source={"Camel"} /></span>
            </>
          ) : null}
        </div>
        <Dots steps={steps} at={at} onPick={(to) => go(to)} />
        <div className="flex min-w-0 items-center justify-end gap-2">
          <LanguagePicker compact />
          {/* Where the rail isn't beside the flow: before the first bot, and on phones (it steps aside there). */}
          <GetHelp className={brandNew ? undefined : "md:hidden"} />
          {brandNew ? null : (
            <Tip text={t("Close")} side="bottom" describe={false}>
              <Button asChild variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground">
                <Link to="/" aria-label={t("Close")}>
                  <X className="size-5" />
                </Link>
              </Button>
            </Tip>
          )}
        </div>
      </header>
      {/* Tab scrolls a control into view above Back and Continue and their fade (about 60 px on phones, 95 px
          wider, plus 20 px), not under them. Only for keyboard focus: a click on a card doesn't scroll. */}
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col overflow-y-auto [&_:focus-visible]:scroll-mb-28 max-md:[&_:focus-visible]:scroll-mb-20">
        <div
          key={step}
          className={cn(
            "mx-auto grid w-full max-w-[720px] flex-none animate-in content-start gap-3 px-6 pt-[clamp(24px,7vh,80px)] pb-8 duration-300 fade-in slide-in-from-bottom-[6px] max-md:gap-2.5 max-md:px-4 max-md:pt-3 max-md:pb-10",
            // Step 2 is the tallest: on short screens it starts higher, so it fits 1280x720 in every language.
            wide && "min-[1100px]:max-w-[968px] min-[1100px]:[@media(max-height:780px)]:pt-5",
          )}
        >
          {step === "describe" ? (
            <DescribeStep
              screen={screen}
              words={draft.words}
              onWords={(words) => patch({ words })}
              // A chip click is its own report, when it happens: the step above was told before anyone clicked, and a
              // chip's use would otherwise only be guessed from the text.
              onIdea={(label) => {
                const index = screen.ideas.findIndex(idea => idea.label === label);
                const sourceLabel = startScreen(search.for).ideas[index]?.label ?? label;
                if (brandNew) api.createFlowStep("describe", screen.slug ?? undefined, sourceLabel).catch(() => {});
              }}
              onNext={primary.go}
            />
          ) : null}
          {step === "app" ? (
            <AppStep app={draft.app} onApp={(app) => patch({ app })} name={command} appName={ownName.trim() || discordName} look={ownLook} emoji={emoji} connected={appConnected?.name ?? null} kind={kind} me={me} nav={nav} limit={ownLimit} />
          ) : null}
          {step === "connect" ? (
            <ConnectStep
              appName={appName(command)}
              found={found}
              apps={apps.data}
              appsOff={appsOff}
              reads={readsMessages(draft.words)}
              onFound={(next) => {
                setConnected(next.app);
                create.clearTooSoon();
                patch({ ...clearApp, appId: next.app.id, appBefore: next.before, codeGrant: next.codeGrant });
              }}
              onClear={() => {
                create.clearTooSoon();
                patch(clearApp);
              }}
              onCamel={() => {
                patch({ app: "camel" });
                // Back to the choice it came from, rather than the choice again on top of it.
                if (arrived.current?.to === "connect" && arrived.current.from === "app") {
                  arrived.current = null;
                  router.history.back();
                } else go("app", true);
              }}
            />
          ) : null}
          {step === "name" && ownApp ? (
            <OwnNameStep
              app={ownApp}
              name={ownName}
              onName={(value) => patch({ appName: value })}
              picture={ownPicture}
              onPicture={(value) => patch({ appPicture: value })}
              banner={draft.appBanner}
              // Removing a banner the app doesn't have in Discord is no change.
              onBanner={(value) => patch({ appBanner: value === null && !ownApp.bannerUrl ? undefined : value })}
              about={draft.appAbout}
              onAbout={(value) => patch({ appAbout: value })}
              usedPictures={usedPictures}
              tooSoon={create.tooSoon}
              kind={kind}
              onEnter={() => !primary.disabled && primary.go()}
            />
          ) : null}
          {step === "name" && !ownApp ? (
            <NameStep
              me={me}
              name={name}
              onName={(value) => patch({ name: value })}
              emoji={emoji}
              color={color}
              onEmoji={(value) => patch({ emoji: value.emoji, color: value.color, picture: undefined })}
              picture={draft.picture}
              onPicture={(value) => patch({ picture: value })}
              look={draft.discordLook ?? true}
              onLook={(value) => patch({ discordLook: value })}
              banner={draft.banner}
              onBanner={(value) => patch({ banner: value })}
              about={draft.about ?? ""}
              onAbout={(value) => patch({ about: value })}
              usedPictures={usedPictures}
              problem={problem}
              refused={refused}
              fix={fix}
              kind={kind}
              onEnter={() => !primary.disabled && primary.go()}
            />
          ) : null}
        </div>
        {/* Back and Continue sit right under the step, and stick to the bottom only when it's taller than the window
            (phones: docked at the bottom on every step). The fade above them shows only while content scrolls under. */}
        <footer
          data-stuck={stuck || undefined}
          className={cn(
            "sticky bottom-0 z-10 flex-none bg-background before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-5 before:bg-linear-to-b before:from-transparent before:to-background before:opacity-0 before:transition-opacity before:duration-150 data-[stuck]:before:opacity-100 max-md:mt-auto max-md:border-t",
            // From 1100 px, step 2 has them under its cards instead.
            wide && "min-[1100px]:hidden",
          )}
        >
          <div className="mx-auto flex w-full max-w-[720px] items-center justify-between gap-3 px-6 pt-4 pb-10 max-md:px-4 max-md:py-2.5">{nav}</div>
        </footer>
      </div>
    </main>
  );
}

/** Get help, as quiet as Close beside it: a ? with its tooltip (on hover and keyboard focus, never after a tap). */
function GetHelp({ className }: { className?: string }) {
  const { t } = useI18n();
  const help = useGetHelp(null);
  return (
    <>
      <Tooltip disableHoverableContent>
        <TooltipTrigger asChild onFocus={keyboardOnly}>
          <Button {...help.trigger} variant="ghost" size="icon-sm" aria-label={t("Get help")} className={cn("text-muted-foreground hover:text-foreground", className)}>
            <CircleHelp aria-hidden className="size-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom"><T source={"Get help"} /></TooltipContent>
      </Tooltip>
      {help.dialog}
    </>
  );
}

/** Progress dots: a wide one for the current step, and done ones go back in one click. */
function Dots({ steps, at, onPick }: { steps: FlowStep[]; at: number; onPick: (step: FlowStep) => void }) {
  const { t } = useI18n();
  return (
    <nav aria-label={t("Steps")} className="flex items-center gap-3 max-md:justify-self-start">
      <ol className="flex items-center gap-2">
        {steps.map((step, index) => (
          <li key={step} className="flex">
            {/* The tip is there for every dot, saying something only on a done one, so a dot never remounts (and
                zooms in again) as its step is done. */}
            <Tip text={index < at ? t("Back to: {label}", { label: t(STEP_LABEL[step]) }) : null} side="bottom" describe={false}>
              <button
                type="button"
                disabled={index >= at}
                aria-current={index === at ? "step" : undefined}
                aria-label={t(index < at ? "Step {number}: {label}, go back" : "Step {number}: {label}", { number: index + 1, label: t(STEP_LABEL[step]) })}
                onClick={() => onPick(step)}
                className={cn(
                  "relative h-2 w-2 animate-in rounded-full bg-[#3a3b42] transition-[width,background-color,box-shadow] duration-250 zoom-in before:absolute before:-inset-x-1 before:-inset-y-2 before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default",
                  index === at && "w-6 bg-brand",
                  index < at && "bg-[#9096a8] hover:bg-dc-strong hover:shadow-[0_0_0_4px_rgb(255_255_255/0.08)]",
                )}
              />
            </Tip>
          </li>
        ))}
      </ol>
      <span className="text-[13px] whitespace-nowrap text-muted-foreground tabular-nums max-[480px]:sr-only">
         <T source={"Step"} /> {at + 1}  <T source={"of"} /> {steps.length}
      </span>
    </nav>
  );
}

/** Whether content is scrolling under the bar at the bottom: the step is taller than the window, and not at its end. */
function useStuck(scroller: RefObject<HTMLDivElement | null>, step: FlowStep) {
  const [stuck, setStuck] = useState(false);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    element.scrollTop = 0;
    const measure = () => setStuck(element.scrollHeight - Math.ceil(element.scrollTop) - element.clientHeight > 2);
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    for (const child of element.children) watch.observe(child);
    element.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => {
      watch.disconnect();
      element.removeEventListener("scroll", measure);
    };
  }, [scroller, step]);
  return stuck;
}

/** A preset picture (an emoji on its colour, drawn as the image Discord takes), for `emoji`; null for none. */
function usePresetPicture(picture: EmojiPicture | null): AppPicture | null {
  const emoji = picture?.emoji;
  const color = picture?.color;
  return useMemo(() => (emoji && color ? { emoji, color, uri: emojiPicture(emoji, color) } : null), [emoji, color]);
}

/** How long Back and Continue ignore presses after a step changes. */
const SETTLE_MS = 400;

/**
 * When a press was made, on performance.now()'s clock: its event's timeStamp, which a press handled late still has. A
 * browser that gives none (0), or a time on another clock (ahead of now), gets the time it's handled.
 */
function pressedAt(event: MouseEvent) {
  const made = event.nativeEvent.timeStamp;
  return made > 0 ? Math.min(made, performance.now()) : performance.now();
}

/** What an emoji with no colour of its own is drawn on. */
const GREY = "#4f545c";

/** A name the server turned down, and how many times it has: each one moves focus back to the name. */
export interface Refusal {
  name: string;
  text: string;
  count: number;
}

/**
 * What Create makes: a bot on Camel's app with its name (and its look in Discord, with a banner and an About me), or
 * one under your own app, with changes to its profile.
 */
type NewBotInput = { emoji: string; color: string; words: string } & (
  | { name: string; picture?: string; look: boolean; banner?: string; about?: string }
  | { appId: string; changes: ReturnType<typeof ownLookChanges> }
);

/** What of a new bot's look in Discord didn't save: all of it (the first save), only its banner, or nothing. */
type LookFailed = "look" | "banner" | null;

/**
 * "Create <name>": makes the bot, then opens it with the build kicked off. On Camel's app, a name the server turns down
 * (409: one you have already, or one Camel keeps) shows under the name; its look in Discord is saved once it's made, and
 * if that fails, the bot stands and a notice says where to set it. On your own app, changes to its name, picture, banner
 * and About me go to Discord first (`PATCH /api/apps/{id}`), and the bot is made under it, named after it; when Discord
 * says a change is too soon, nothing is made, and it says so.
 */
function useCreate(onRefused: (name: string) => void, onPushed: (app: DiscordApp, sent: Partial<FlowDraft>) => void) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [refused, setRefused] = useState<Refusal | null>(null);
  const [tooSoon, setTooSoon] = useState<TooSoon | null>(null);
  // On your own app, which change to Discord a failure came from: what "too soon" offers to keep follows it.
  const pushing = useRef<"user" | "banner" | "about" | null>(null);
  const mutation = useMutation({
    mutationFn: async (input: NewBotInput): Promise<{ bot: Bot; words: string; lookFailed: LookFailed }> => {
      const description = shortDescription(input.words);
      if ("name" in input) {
        // Its picture in Camel: its emoji on its colour, or the one uploaded.
        const bot = await api.createBot({ name: input.name, description, avatarEmoji: input.emoji, avatarColor: input.color, ...(input.picture ? { picture: input.picture } : {}) });
        // Its look in Discord: the same picture (its name is its own) with its About me, then its banner, one image a
        // request (the server takes 1 MB). The bot stands without them: a notice says what didn't save, and Settings has
        // it too.
        let lookFailed: LookFailed = null;
        if (input.look) {
          const [look, banner] = camelLook(input.picture ?? emojiPicture(input.emoji, input.color), input);
          lookFailed = await api.saveServerProfile(bot.id, look).then(
            () => (banner ? api.saveServerProfile(bot.id, banner).then(() => null, () => "banner" as const) : null),
            () => "look" as const,
          );
        }
        return { bot, words: input.words, lookFailed };
      }
      // Its name and picture (the bot user's), its banner, then its About me (the application's), one image a request:
      // each one, once Discord has it, isn't sent again by a second try.
      const { user, banner, about } = input.changes;
      const push = async (step: "user" | "banner" | "about", patch: AppPatch, sent: Partial<FlowDraft>) => {
        pushing.current = step;
        const pushed = await api.updateApp(input.appId, patch);
        storeApp(client, pushed);
        onPushed(pushed, sent);
      };
      if (Object.keys(user).length) await push("user", user, { appName: undefined, appPicture: undefined, emoji: input.emoji });
      if (banner !== undefined) await push("banner", { banner }, { appBanner: undefined });
      if (about !== undefined) await push("about", { description: about }, { appAbout: undefined });
      pushing.current = null;
      return { bot: await api.createBot({ appId: input.appId, description, avatarEmoji: input.emoji, avatarColor: input.color }), words: input.words, lookFailed: null };
    },
    onMutate: () => {
      setRefused(null);
      setTooSoon(null);
    },
    onSuccess: async ({ bot, words, lookFailed }) => {
      // camel-builder starts on what was asked (all of it, not the short description), once, in the person's chat:
      // "@mochi <what it should do>" (the chat page sends it, and forgets it once sent).
      try {
        window.sessionStorage.setItem(KICKOFF_KEY(bot.id), words);
      } catch {
        // Without storage camel-builder waits for the first message.
      }
      forgetWords(sessionStore());
      client.setQueryData(keys.bot(bot.id), bot);
      // The chat, with the new bot's test channel beside it.
      startInChat({ id: bot.id, name: bot.name });
      await navigate({ to: "/", replace: true });
      // Only after leaving, so the flow never shows its own name as taken.
      client.setQueryData<Bot[]>(keys.bots, (list) => list && [bot, ...list.filter((other) => other.id !== bot.id)]);
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      if (bot.app) void client.invalidateQueries({ queryKey: keys.apps });
      // Made, but without all of its look in Discord: say what didn't save, plainly, and where to set it, until it's
      // dismissed or a while. At the top, clear of the message boxes at the bottom of the chat and the test channel.
      if (lookFailed) {
        const notice = {
          action: { label: "Open Settings", onClick: () => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { tab: "settings" } }) },
          duration: 20_000,
          position: "top-right" as const,
        };
        if (lookFailed === "look") {
          toast.error(translateText("{value1}'s look didn't save", { value1: String(bot.name) }), { description: translateText("{value1} is made, but replies as camelBot for now. Try again in Settings, in the Look in Discord section.", { value1: String(bot.name) }), ...notice });
        } else {
          toast.error(translateText("{value1}'s banner didn't save", { value1: String(bot.name) }), { description: "The rest of its look did. Try again in Settings, in the Look in Discord section.", ...notice });
        }
      }
    },
    onError: (error, input) => {
      if (!("name" in input)) {
        // Discord limits how often a bot's profile changes: say so, with a way to keep what that change was about.
        const { user } = input.changes;
        const step = pushing.current;
        pushing.current = null;
        if (error instanceof ApiError && error.status === 429) {
          return void setTooSoon({ text: errorText(error), name: step === "user" && user.name !== undefined, picture: step === "user" && user.avatar !== undefined, banner: step === "banner" });
        }
        return void toast.error(errorText(error));
      }
      const name = input.name;
      if (!(error instanceof ApiError && error.status === 409)) return void toast.error(errorText(error));
      // Your bots changed since the flow read them (another tab, say): read them again.
      onRefused(name);
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      setRefused((last) => ({ name, text: error.code === "name_taken" ? translateText("You already have a bot called {value1}.", { value1: String(name) }) : errorText(error), count: (last?.count ?? 0) + 1 }));
    },
  });
  return Object.assign(mutation, { refused, tooSoon, clearTooSoon: () => setTooSoon(null) });
}
