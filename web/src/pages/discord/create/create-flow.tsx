import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Loader2, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { api, ApiError, type Bot, type Me } from "@/api";
import { errorText, keys, useBots } from "@/api/queries";
import { CamelMark } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { appName, flowSteps, KINDS, kindOf, nameFix, nameProblem, reachableStep, STEP_LABEL, suggestName, suggestPicture, type FlowDraft, type FlowStep } from "@/lib/create-flow";
import { KICKOFF_KEY } from "@/lib/kickoff";
import { shortDescription, slugName } from "@/lib/naming";
import { cn } from "@/lib/utils";
import { AppStep } from "./app-step";
import { ConnectStep } from "./connect-step";
import { DescribeStep } from "./describe-step";
import { NameStep } from "./name-step";

/**
 * Making a bot in the Discord-style UI (docs/discord-ui.md): one stepped flow for brand-new users and for +, with
 * progress dots. 3 steps on Camel's app, 4 on your own app. The step is in the address (`/new?step=`), every choice is
 * kept going back and forth, and nothing is built until "Create <name>".
 */
export function CreateFlow({ me }: { me: Me }) {
  const search = useSearch({ from: "/new" });
  const navigate = useNavigate({ from: "/new" });
  const bots = useBots();
  const [draft, setDraft] = useState<FlowDraft>({ words: "", app: "camel" });
  const patch = (change: Partial<FlowDraft>) => setDraft((current) => ({ ...current, ...change }));

  const step = reachableStep(search.step, draft);
  const steps = flowSteps(draft.app);
  const at = steps.indexOf(step);
  const go = useCallback((to: FlowStep, replace = false) => void navigate({ search: { step: to === "describe" ? undefined : to }, replace }), [navigate]);
  // An address past what's filled in (a reload, an old link) shows the step it reaches, and says so.
  useEffect(() => {
    if ((search.step ?? "describe") !== step) go(step, true);
  }, [search.step, step, go]);

  // Suggestions avoid your bots' names and the pictures they show in the rail (a bot on its own app shows the app's).
  const yourNames = useMemo(() => bots.data?.map((bot) => bot.name) ?? [], [bots.data]);
  const usedPictures = useMemo(() => bots.data?.filter((bot) => !bot.app?.avatarUrl).map((bot) => bot.avatarEmoji) ?? [], [bots.data]);
  const kind = KINDS[kindOf(draft.words)];
  const suggested = useMemo(() => suggestName(draft.words, yourNames), [draft.words, yourNames]);
  const name = draft.name ?? suggested;
  const emoji = draft.emoji ?? suggestPicture(draft.words, usedPictures);
  // Commands always use the cleaned name ("Dicey Bot" → "dicey-bot").
  const command = slugName(name) || suggested;

  // A name the server turns down stays put (it isn't swapped for a new suggestion when your bots are read again).
  const create = useCreate((refusedName) => patch({ name: refusedName }));
  // The server's word on a name it turned down, while that's still the name.
  const refused = create.refused?.name === name ? create.refused : null;
  const problem = nameProblem(name, yourNames) ?? refused?.text ?? null;
  const fix = problem ? nameFix(name, refused ? [...yourNames, name] : yourNames) : null;

  // Just after a step changes, Back and Continue ignore clicks: the second click of a double-click (or a double tap)
  // would otherwise land on the next step's button, and skip it, or create the bot.
  const [settling, setSettling] = useState(true);
  useLayoutEffect(() => {
    setSettling(true);
    const timer = window.setTimeout(() => setSettling(false), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [step]);
  const steady = (action: () => void, once = false) => (event: MouseEvent) => {
    if (settling || (once && event.detail > 1)) return;
    action();
  };

  const next = () => at < steps.length - 1 && go(steps[at + 1]);
  let primary: { label: ReactNode; disabled?: boolean; go: () => void };
  if (step === "describe") primary = { label: "Continue", disabled: !draft.words.trim(), go: next };
  else if (step === "app") primary = { label: "Continue", go: next };
  else if (step === "connect") primary = { label: "Continue", disabled: true, go: next };
  else
    primary = {
      label: create.isPending ? (
        <>
          <Loader2 className="animate-spin" />
          <span className="truncate">Creating {name}…</span>
        </>
      ) : (
        <span className="truncate">Create {name || "your bot"}</span>
      ),
      disabled: !!problem || create.isPending,
      go: () => create.mutate({ name, emoji, words: draft.words.trim() }),
    };
  const back = at > 0 ? () => go(steps[at - 1]) : null;

  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useStuck(scroller, step);
  const nav = (
    <>
      {back ? (
        <Button variant="grey" className="h-[38px] px-[18px] text-[15px]" disabled={create.isPending} aria-disabled={settling || undefined} onClick={steady(back)}>
          Back
        </Button>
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
  // Step 2 is two columns from 1100 px: a wider column.
  const wide = step === "app";

  return (
    <main data-step={step} className="flex h-dvh min-w-0 flex-col bg-background">
      <header className="grid h-14 flex-none grid-cols-[1fr_auto_1fr] items-center gap-3 pr-3 pl-4 max-md:h-12 max-md:grid-cols-[auto_1fr_auto] max-md:pr-2">
        <div className="flex min-w-0 items-center gap-2 max-md:empty:hidden">
          {brandNew ? (
            <>
              <CamelMark className="size-7 text-white" />
              <span className="sr-only">Camel</span>
            </>
          ) : null}
        </div>
        <Dots steps={steps} at={at} onPick={(to) => go(to)} />
        <div className="flex min-w-0 items-center justify-end gap-2">
          {brandNew ? null : (
            <Button asChild variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground">
              <Link to="/" aria-label="Close" title="Close">
                <X className="size-5" />
              </Link>
            </Button>
          )}
        </div>
      </header>
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div
          key={step}
          className={cn(
            "mx-auto grid w-full max-w-[720px] flex-none animate-in content-start gap-3 px-6 pt-[clamp(24px,7vh,80px)] pb-2 duration-300 fade-in slide-in-from-bottom-[6px] max-md:gap-2.5 max-md:px-4 max-md:pt-3 max-md:pb-6",
            wide && "min-[1100px]:max-w-[968px]",
          )}
        >
          {step === "describe" ? <DescribeStep words={draft.words} onWords={(words) => patch({ words })} onNext={primary.go} /> : null}
          {step === "app" ? (
            <AppStep app={draft.app} onApp={(app) => patch({ app })} name={command} appName={appName(command)} look={{ emoji }} kind={kind} me={me} nav={nav} />
          ) : null}
          {step === "connect" ? (
            <ConnectStep
              onCamel={() => {
                patch({ app: "camel" });
                go("app", true);
              }}
            />
          ) : null}
          {step === "name" ? (
            <NameStep
              me={me}
              name={name}
              onName={(value) => patch({ name: value })}
              emoji={emoji}
              onEmoji={(value) => patch({ emoji: value })}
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

/** Progress dots: a wide one for the current step, and done ones go back in one click. */
function Dots({ steps, at, onPick }: { steps: FlowStep[]; at: number; onPick: (step: FlowStep) => void }) {
  return (
    <nav aria-label="Steps" className="flex items-center gap-3 max-md:justify-self-start">
      <ol className="flex items-center gap-2">
        {steps.map((step, index) => (
          <li key={step} className="flex">
            <button
              type="button"
              disabled={index >= at}
              aria-current={index === at ? "step" : undefined}
              aria-label={`Step ${index + 1}: ${STEP_LABEL[step]}${index < at ? ", go back" : ""}`}
              title={index < at ? `Back to: ${STEP_LABEL[step]}` : undefined}
              onClick={() => onPick(step)}
              className={cn(
                "relative h-2 w-2 animate-in rounded-full bg-[#3a3b42] transition-[width,background-color,box-shadow] duration-250 outline-none zoom-in before:absolute before:-inset-x-1 before:-inset-y-2 before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default",
                index === at && "w-6 bg-brand",
                index < at && "bg-[#9096a8] hover:bg-dc-strong hover:shadow-[0_0_0_4px_rgb(255_255_255/0.08)]",
              )}
            />
          </li>
        ))}
      </ol>
      <span className="text-[13px] whitespace-nowrap text-muted-foreground tabular-nums max-[480px]:sr-only">
        Step {at + 1} of {steps.length}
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

/** How long Back and Continue ignore clicks after a step changes. */
const SETTLE_MS = 400;

/** A name the server turned down, and how many times it has: each one moves focus back to the name. */
export interface Refusal {
  name: string;
  text: string;
  count: number;
}

/**
 * "Create <name>" on Camel's app: makes the bot, then opens it with the build kicked off. A name the server turns down
 * (409: one you have already, or one Camel keeps) shows under the name.
 */
function useCreate(onRefused: (name: string) => void) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [refused, setRefused] = useState<Refusal | null>(null);
  const mutation = useMutation({
    mutationFn: async ({ name, emoji, words }: { name: string; emoji: string; words: string }) => ({
      bot: await api.createBot({ name, description: shortDescription(words), avatarEmoji: emoji }),
      words,
    }),
    onMutate: () => setRefused(null),
    onSuccess: async ({ bot, words }) => {
      // TODO: the new camel-builder chat (one per user) will start the build there. Until then, the bot's own builder
      // starts on what was asked (all of it, not the short description), once, as the classic UI does.
      try {
        window.sessionStorage.setItem(KICKOFF_KEY(bot.id), words);
      } catch {
        // Without storage the builder waits for the first message.
      }
      client.setQueryData(keys.bot(bot.id), bot);
      // The bot's builder (for now; its dashboard is the page without ?tab=build).
      await navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { tab: "build" }, replace: true });
      // Only after leaving, so the flow never shows its own name as taken.
      client.setQueryData<Bot[]>(keys.bots, (list) => list && [bot, ...list.filter((other) => other.id !== bot.id)]);
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    },
    onError: (error, { name }) => {
      if (!(error instanceof ApiError && error.status === 409)) return void toast.error(errorText(error));
      // Your bots changed since the flow read them (another tab, say): read them again.
      onRefused(name);
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      setRefused((last) => ({ name, text: error.code === "name_taken" ? `You already have a bot called ${name}.` : errorText(error), count: (last?.count ?? 0) + 1 }));
    },
  });
  return Object.assign(mutation, { refused });
}
