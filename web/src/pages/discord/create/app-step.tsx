import { Check, ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Me } from "@/api";
import { Button } from "@/components/ui/button";
import type { AppChoice, KindInfo } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { CompareDialog } from "./compare-dialog";
import { Pill } from "./discord-bits";
import { SceneCarousel } from "./scene-carousel";
import type { Look } from "./scenes";
import { StepHead } from "./step-head";

/**
 * Step 2, "Choose how your bot appears in Discord": Camel's app (the default), or the bot's own app behind "Advanced",
 * three short facts each, "See every difference", and one preview showing only the picked option. From 1100 px the
 * cards (with Back and Continue, `nav`) sit on the left and the preview on the right; narrower, the cards come first,
 * then the preview. Own apps cost new people the most (a token to make, keep and replace), so that card shows only once
 * "Advanced" is opened, or when it's the one picked already.
 */
export function AppStep({ app, onApp, name, appName, look, connected, kind, me, nav }: {
  app: AppChoice;
  onApp: (app: AppChoice) => void;
  /** The suggested name, cleaned as a command (`mochi`), and its own app's name (`Mochi`) and look. */
  name: string;
  appName: string;
  look: Look;
  /** Your own app is connected already (after "Connect your Discord app"): its card says so. */
  connected: boolean;
  kind: KindInfo;
  me: Me;
  nav: ReactNode;
}) {
  const [comparing, setComparing] = useState(false);
  // Once shown (opened, or picked from "See every difference"), it stays, so picking Camel's app again keeps both.
  const [showOwn, setShowOwn] = useState(app === "own" || connected);
  if (!showOwn && (app === "own" || connected)) setShowOwn(true);
  return (
    <>
      <StepHead title="Choose how your bot appears in Discord" focus>This changes how your bot looks and how people talk to it in Discord. You can switch later.</StepHead>
      <div className="grid gap-3 min-[1100px]:mt-1 min-[1100px]:grid-cols-[360px_minmax(0,520px)] min-[1100px]:gap-10">
        <div className="grid content-start gap-2.5">
          <AppCards app={app} onApp={onApp} name={name} command={kind.command.name} connected={connected ? appName : null} showOwn={showOwn} className="min-[1100px]:grid-cols-1" />
          {showOwn ? null : (
            <Button variant="grey" size="sm" aria-expanded={false} className="h-7 justify-self-start gap-1 px-2.5 text-[13px]" onClick={() => {
                setShowOwn(true);
                // The button goes, so focus moves to the card it showed.
                requestAnimationFrame(() => document.querySelector<HTMLInputElement>('input[name="show-up"][value="own"]')?.focus());
              }}>
              Advanced: use your own Discord app
              <ChevronRight className="size-3.5" />
            </Button>
          )}
          {/* Right under the cards, so the button bar never covers it. It opens the comparison, which gives focus back to it. */}
          <CompareDialog
            open={comparing}
            onOpenChange={setComparing}
            app={app}
            onChoose={onApp}
            who={{ name, appName, look }}
            kind={kind}
            trigger={
              <Button variant="grey" size="sm" className="mt-0.5 mb-2 h-7 justify-self-start gap-1 px-2.5 text-[13px]">
                See every difference
                <ChevronRight className="size-3.5" />
              </Button>
            }
          />
          <div data-slot="app-nav" className="mt-2.5 hidden items-center justify-between gap-3 min-[1100px]:flex">
            {nav}
          </div>
        </div>
        <SceneCarousel app={app} name={name} appName={appName} look={look} kind={kind} me={me} />
      </div>
    </>
  );
}

const OPTIONS: Array<{ kind: AppChoice; title: string; recommended?: boolean; lines: (name: string, command: string, connected: string | null) => ReactNode[] }> = [
  {
    kind: "camel",
    title: "Camel's app",
    recommended: true,
    lines: (name, command) => [
      "Replies as camel",
      <>
        Commands like <Pill>{`/${name} ${command}`}</Pill>
      </>,
      "Works instantly, with no bot token to manage",
    ],
  },
  {
    kind: "own",
    title: "Your own app",
    lines: (_name, command, connected) => [
      "Replies with its own name and picture",
      <>
        Commands like <Pill>/{command}</Pill>
      </>,
      connected ? (
        <span className="inline-flex items-center gap-1 font-medium text-dc-green-text">
          Connected: {connected} <Check aria-hidden className="size-3.5" />
        </span>
      ) : (
        "About 5 minutes on Discord's developer site. We walk you through it."
      ),
    ],
  },
];

/** The two choices, as radio cards; your own app's only with `showOwn`. */
export function AppCards({ app, onApp, name, command, connected, showOwn = true, className }: {
  app: AppChoice;
  onApp: (app: AppChoice) => void;
  name: string;
  command: string;
  /** The name of your own app when it's connected already. */
  connected: string | null;
  showOwn?: boolean;
  className?: string;
}) {
  const options = showOwn ? OPTIONS : OPTIONS.filter((option) => option.kind !== "own");
  return (
    <div role="radiogroup" aria-label="How your bot appears in Discord" className={cn("mt-1 grid gap-3 max-md:grid-cols-1 max-md:gap-2", options.length > 1 ? "grid-cols-2" : "grid-cols-1", className)}>
      {options.map((option) => {
        const on = app === option.kind;
        return (
          <label
            key={option.kind}
            className={cn(
              "flex cursor-pointer items-start gap-3 rounded-xl border border-input bg-card px-4 py-3.5 transition-[border-color,box-shadow] duration-150 hover:border-[#4a4b53] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-3 has-[:focus-visible]:outline-ring max-md:px-3.5 max-md:py-3",
              on && "border-brand shadow-[0_0_0_1px_var(--brand)] hover:border-brand",
            )}
          >
            <input type="radio" name="show-up" value={option.kind} className="sr-only" checked={on} onChange={() => onApp(option.kind)} />
            <span
              aria-hidden
              className={cn(
                "relative mt-px size-5 flex-none rounded-full border-2 border-[#5c5e66] transition-colors after:absolute after:inset-[3px] after:scale-0 after:rounded-full after:bg-brand after:transition-transform after:content-['']",
                on && "border-brand after:scale-100",
              )}
            />
            <span className="grid min-w-0 gap-1">
              <span className="flex flex-wrap items-center gap-2 text-[15px] text-dc-strong">
                <strong className="font-semibold">{option.title}</strong>
                {option.recommended ? <span className="rounded-full bg-success/18 px-[7px] py-px text-[11.5px] font-bold whitespace-nowrap text-dc-green-text">Recommended</span> : null}
              </span>
              <span className="grid gap-0.5 text-[13.5px] text-muted-foreground">
                {option.lines(name, command, connected).map((line, index) => (
                  <span key={index}>{line}</span>
                ))}
              </span>
            </span>
          </label>
        );
      })}
    </div>
  );
}
