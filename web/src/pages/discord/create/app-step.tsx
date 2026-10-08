import type { ReactNode } from "react";
import type { AppChoice } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { Pill } from "./discord-bits";
import { StepHead } from "./step-head";

/**
 * Step 2, "Choose how your bot appears in Discord": Camel's app (recommended) or the bot's own app, three short facts
 * each. `name` is the suggested name, cleaned as a command; `command`, the bot's first command.
 */
export function AppStep({ app, onApp, name, command }: { app: AppChoice; onApp: (app: AppChoice) => void; name: string; command: string }) {
  return (
    <>
      <StepHead title="Choose how your bot appears in Discord" focus>This changes how your bot looks and how people talk to it in Discord. You can switch later.</StepHead>
      <AppCards app={app} onApp={onApp} name={name} command={command} />
    </>
  );
}

const OPTIONS: Array<{ kind: AppChoice; title: string; recommended?: boolean; lines: (name: string, command: string) => ReactNode[] }> = [
  {
    kind: "camel",
    title: "Camel's app",
    recommended: true,
    lines: (name, command) => [
      "Replies as camel",
      <>
        Commands like <Pill>{`/${name} ${command}`}</Pill>
      </>,
      "Ready now, nothing to set up",
    ],
  },
  {
    kind: "own",
    title: "Your own app",
    lines: (_name, command) => [
      "Replies with its own name and picture",
      <>
        Commands like <Pill>/{command}</Pill>
      </>,
      "About 5 minutes on Discord's developer site. We walk you through it.",
    ],
  },
];

/** The two choices, as radio cards. */
export function AppCards({ app, onApp, name, command, className }: { app: AppChoice; onApp: (app: AppChoice) => void; name: string; command: string; className?: string }) {
  return (
    <div role="radiogroup" aria-label="How your bot appears in Discord" className={cn("mt-1 grid grid-cols-2 gap-3 max-md:grid-cols-1 max-md:gap-2", className)}>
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
                {option.recommended ? <span className="rounded-full bg-success/18 px-[7px] py-px text-[11.5px] font-bold whitespace-nowrap text-dc-green-text">Recommended</span> : null}
              </span>
              <span className="grid gap-0.5 text-[13.5px] text-muted-foreground">
                {option.lines(name, command).map((line, index) => (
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
