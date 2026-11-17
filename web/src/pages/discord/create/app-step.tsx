import { Check, ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Me } from "@/api";
import { useCamelBot } from "@/api/queries";
import { CamelLimitsNote } from "@/components/discord/camel-limits-note";
import { Button } from "@/components/ui/button";
import { PICTURE_COLORS, type AppChoice, type KindInfo } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { CompareDialog } from "./compare-dialog";
import { Pill } from "./discord-bits";
import { SceneCarousel } from "./scene-carousel";
import type { Look } from "./scenes";
import { StepHead } from "./step-head";

import {T, useI18n} from "@/i18n";

/**
 * Step 2, "Choose how your bot appears in Discord": Camel's app (recommended) or the bot's own app, four short facts
 * each (Camel's app with a quieter note on its DM and kick limits under them, your own app with a fifth fact: none of
 * those limits), "See every difference", and one preview showing only the picked option. From 1100 px the cards (with
 * Back and Continue, `nav`) sit on the left and the preview on the right; narrower, the cards come first, then the
 * preview.
 * On Camel's app the examples show the bot with its look (on by default): its name and its emoji as its picture.
 */
export function AppStep({ app, onApp, name, appName, look, emoji, connected, kind, me, nav }: {
  app: AppChoice;
  onApp: (app: AppChoice) => void;
  /** The suggested name, cleaned as a command (`mochi`), and its own app's name (`Mochi`) and look. */
  name: string;
  appName: string;
  look: Look;
  /** Its picture: on Camel's app, its look in its servers is this emoji on its colour, as Create draws it. */
  emoji: string;
  /** Your own app is connected already (after "Connect your Discord app"): its card says so. */
  connected: boolean;
  kind: KindInfo;
  me: Me;
  nav: ReactNode;
}) {
  const { t } = useI18n();
  const [comparing, setComparing] = useState(false);
  const camelLook: Look = { emoji, color: PICTURE_COLORS[emoji] ?? "#5865f2" };
  const camel = useCamelBot();
  return (
    <>
      <StepHead title={t("Choose how your bot appears in Discord")} focus><T source={"This changes how your bot looks and how people talk to it in Discord. You can switch later."} /></StepHead>
      <div className="grid gap-3 min-[1100px]:mt-1 min-[1100px]:grid-cols-[380px_minmax(0,520px)] min-[1100px]:gap-10">
        <div className="grid content-start gap-2.5">
          <AppCards app={app} onApp={onApp} name={name} command={kind.command.name} connected={connected ? appName : null} className="min-[1100px]:grid-cols-1" />
          {/* Right under the cards, so the button bar never covers it. It opens the comparison, which gives focus back to it. */}
          <CompareDialog
            open={comparing}
            onOpenChange={setComparing}
            app={app}
            onChoose={onApp}
            who={{ name, appName, look, camelLook, camel }}
            kind={kind}
            trigger={
              <Button variant="grey" size="sm" className="mt-0.5 mb-2 h-7 justify-self-start gap-1 px-2.5 text-[13px]">
                 <T source={"See every difference"} /> <ChevronRight className="size-3.5" />
              </Button>
            }
          />
          <div data-slot="app-nav" className="hidden items-center justify-between gap-3 min-[1100px]:flex">
            {nav}
          </div>
        </div>
        <SceneCarousel app={app} name={name} appName={appName} look={look} camelLook={camelLook} camel={camel} kind={kind} me={me} />
      </div>
    </>
  );
}

const OPTIONS: Array<{ kind: AppChoice; title: string; recommended?: boolean; lines: (name: string, command: string, connected: string | null) => ReactNode[]; note?: ReactNode }> = [
  {
    kind: "camel",
    title: "Camel's app",
    recommended: true,
    lines: (name, command) => [
      "Custom name and picture in your servers",
      <>
         <T source={"Commands like"} /> <Pill>{`/${name} ${command}`}</Pill>
      </>,
      "Ready now, nothing to set up",
      "Post its link and anyone can add it",
    ],
    // Camel's app's limits (docs/operations/camel-app-rules.md): the ones a bot is most likely to meet.
    note: <CamelLimitsNote />,
  },
  {
    kind: "own",
    title: "Your own app",
    lines: (_name, command, connected) => [
      "Custom name and picture everywhere, DMs too",
      <>
         <T source={"Commands like"} /> <Pill>/{command}</Pill>
      </>,
      connected ? (
        <span className="inline-flex items-center gap-1 font-medium text-dc-green-text">
           <T source={"Connected:"} /> {connected} <Check aria-hidden className="size-3.5" />
        </span>
      ) : (
        "About 5 minutes on Discord's developer site. We walk you through it."
      ),
      "Anyone with its link can add it",
      <T source={"No Camel's app limits on DMs or kicks"} />,
    ],
  },
];

/** The two choices, as radio cards. */
export function AppCards({ app, onApp, name, command, connected, className }: {
  app: AppChoice;
  onApp: (app: AppChoice) => void;
  name: string;
  command: string;
  /** The name of your own app when it's connected already. */
  connected: string | null;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div role="radiogroup" aria-label={t("How your bot appears in Discord")} className={cn("mt-1 grid grid-cols-2 gap-3 max-md:grid-cols-1 max-md:gap-2", className)}>
      {OPTIONS.map((option) => {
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
                {option.recommended ? <span className="rounded-full bg-success/18 px-[7px] py-px text-[11.5px] font-bold whitespace-nowrap text-dc-green-text"><T source={"Recommended"} /></span> : null}
              </span>
              <span className="grid gap-0.5 text-[13.5px] text-muted-foreground">
                {option.lines(name, command, connected).map((line, index) => (
                  <span key={index}>{line}</span>
                ))}
              </span>
              {option.note ? <span className="mt-1 block">{option.note}</span> : null}
            </span>
          </label>
        );
      })}
    </div>
  );
}
