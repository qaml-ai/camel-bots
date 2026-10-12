import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, ExternalLink, Info, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { api, ApiError, type DiscordApp } from "@/api";
import { errorText, storeApp } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { TokenField } from "@/components/discord/token-field";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { AppTag } from "./discord-bits";
import { StepHead } from "./step-head";

const PORTAL = "https://discord.com/developers/applications";
/** The most Discord apps one account can connect (the server's MAX_APPS_PER_OWNER). */
export const MAX_APPS = 5;
/** Mock mode only: a token the pretend Discord accepts. */
const SAMPLE_TOKEN = import.meta.env.VITE_API === "mock" ? "MTMwMDAwMDAwMDAwMDAwMDA0Mg.GmOcK1.mockSecretPartOfTheTokenDoNotU" : null;

/** What "Connect your Discord app" found: the app, and how. */
export interface FoundApp {
  app: DiscordApp;
  /** Picked from the apps you connected before, rather than connected with a token now. */
  before: boolean;
  /** Its token check found Requires OAuth2 Code Grant on: adding it to servers won't work. */
  codeGrant: boolean;
}

/**
 * Step 3 on your own app, "Connect your Discord app" (docs/discord-ui.md). You make the app in Discord and paste its bot
 * token into the private token field: it's checked as it's pasted (`POST /api/apps/check`) and connected (`POST
 * /api/apps`), and Camel sets up the rest itself. The token is never kept in the page. Or pick an app you connected
 * before that runs no bot; at the limit of 5 apps, only those work.
 */
export function ConnectStep({ appName, found, apps, appsOff, reads, onFound, onClear, onCamel }: {
  /** What to name the app in Discord: the suggested name, capitalized. */
  appName: string;
  found: FoundApp | null;
  /** Your connected apps; undefined while they load. */
  apps: DiscordApp[] | undefined;
  /** This server doesn't offer own apps. */
  appsOff: boolean;
  /** The bot reads ordinary messages, so Message Content matters. */
  reads: boolean;
  onFound: (found: FoundApp) => void;
  onClear: () => void;
  onCamel: () => void;
}) {
  const client = useQueryClient();
  const free = apps?.filter((candidate) => candidate.status === "ready" && !candidate.botId) ?? [];
  // Apps deleted on Discord don't count toward the limit.
  const full = (apps?.filter((candidate) => candidate.status !== "deleted").length ?? 0) >= MAX_APPS;
  // An app whose Interactions Endpoint URL points somewhere else: connecting would point it at Camel, so it waits for
  // "Connect anyway" and the token pasted again (the token is never kept). Only the app's id is remembered.
  const [elsewhere, setElsewhere] = useState<{ id: string; name: string; url: string; confirmed: boolean } | null>(null);
  // Each pick, clear or found app starts a new round: a token check still on its way from before is then ignored.
  const round = useRef(0);
  // The token field comes back focused after "Use a different token" or "paste its token again".
  const [again, setAgain] = useState(false);
  const pick = (next: FoundApp) => {
    round.current++;
    setElsewhere(null);
    onFound(next);
  };
  const clear = () => {
    round.current++;
    setAgain(true);
    onClear();
  };

  const connect = async (token: string) => {
    const mine = ++round.current;
    const check = await api.checkAppToken(token);
    if (mine !== round.current) return;
    const runsABot = `${check.name} already runs one of your bots, and one app runs one bot. Use another app, or Camel's app.`;
    if (apps?.some((candidate) => candidate.id === check.id && candidate.botId)) throw new Error(runsABot);
    if (check.endpointElsewhere && !(elsewhere?.id === check.id && elsewhere.confirmed)) {
      setElsewhere({ id: check.id, name: check.name, url: check.endpointElsewhere, confirmed: false });
      return;
    }
    let app: DiscordApp;
    try {
      app = await api.connectApp(token);
    } catch (error) {
      if (error instanceof ApiError && error.code === "limit") throw new Error(`You've connected ${MAX_APPS} Discord apps, the most one account can have.`);
      throw error;
    }
    storeApp(client, app);
    // Connected before, to a bot: its token is fresh now, but it can't run this one too.
    if (app.botId) throw new Error(runsABot);
    if (mine !== round.current) return;
    setElsewhere(null);
    onFound({ app, before: false, codeGrant: check.requiresCodeGrant });
  };

  if (appsOff)
    return (
      <>
        <StepHead title="Connect your Discord app" focus>
          Using your own Discord app isn't switched on here yet.
        </StepHead>
        <CamelInstead onCamel={onCamel} />
      </>
    );
  return (
    <>
      <StepHead title="Connect your Discord app" focus>
        {found?.before ? `Using ${found.app.name}, which you connected before.` : `You make ${appName} in Discord, then paste its token here. About 5 minutes.`}
      </StepHead>
      {full && !found ? (
        <Notice tone="warn">
          You've connected {MAX_APPS} Discord apps, the most one account can have. {free.length ? "Use one you connected before, or" : "Use"} Camel's app instead. A
          new token for one of yours that needs it works too. To free one up, open a bot's Settings and click Change next to its Discord app.
        </Notice>
      ) : null}
      {!found && free.length > 0 ? (
        <div role="group" aria-label="Apps you connected before" className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">Or use one you connected before:</span>
          {free.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              onClick={() => pick({ app: candidate, before: true, codeGrant: false })}
              className="inline-flex items-center gap-1.5 rounded-full border border-input bg-muted py-1 pr-3 pl-1.5 text-[13px] text-foreground transition-colors outline-none hover:border-[#46474f] hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <BotPicture picture={candidate.avatarUrl} emoji="🤖" className="size-5 text-[20px]" />
              {candidate.name}
            </button>
          ))}
        </div>
      ) : null}
      {found?.before ? (
        <Found found={found} reads={reads} onClear={clear} />
      ) : (
        <ol className="mt-1 grid">
          <Item n={1} state={found ? "done" : "todo"} title="Create an application">
            <p>
              In the{" "}
              <a href={PORTAL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-dc-link hover:underline">
                Discord Developer Portal
                <ExternalLink aria-hidden className="size-3" />
              </a>
              , click <strong className="text-dc-strong">New Application</strong> and name it <strong className="text-dc-strong">{appName}</strong>.
            </p>
          </Item>
          <Item n={2} state={found ? "done" : "todo"} title="Copy its bot token">
            <p>
              Open <strong className="text-dc-strong">Bot</strong> in the side menu, click <strong className="text-dc-strong">Reset Token</strong>, then{" "}
              <strong className="text-dc-strong">Copy</strong>.
            </p>
            <Collapsible>
              <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded-sm text-[13px] text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                How do I find my token?
                <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-2 rounded-lg bg-muted px-3.5 py-3 text-sm">
                It's on your application's <strong className="text-dc-strong">Bot</strong> page. Discord shows a token only once, so Reset Token makes a new one (it may
                ask for your password or 2FA code). It's a long line of letters and numbers with two dots in it.
              </CollapsibleContent>
            </Collapsible>
          </Item>
          <Item n={3} state={found && !found.codeGrant ? "done" : "current"} title={found ? "Checked with Discord" : "Paste it here"} last keepBody>
            {found ? (
              <Found found={found} reads={reads} onClear={clear} />
            ) : (
              <>
                {elsewhere ? (
                  <Notice
                    tone="warn"
                    alert
                    action={
                      elsewhere.confirmed ? null : (
                        <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" onClick={() => setElsewhere({ ...elsewhere, confirmed: true })}>
                          Connect anyway
                        </Button>
                      )
                    }
                  >
                    {elsewhere.confirmed ? (
                      <>Paste {elsewhere.name}'s token again to connect it.</>
                    ) : (
                      <>
                        {elsewhere.name}'s Interactions Endpoint URL points to <span className="break-all">{elsewhere.url}</span>. Connecting points it at Camel instead, so
                        its commands come here.
                      </>
                    )}
                  </Notice>
                ) : null}
                <TokenField key={elsewhere?.confirmed ? "again" : "first"} bare autoFocus={again || !!elsewhere?.confirmed} onToken={connect} />
                {SAMPLE_TOKEN ? (
                  <p className="text-xs text-muted-foreground">
                    Mock mode:{" "}
                    <button type="button" className="text-dc-link hover:underline" onClick={() => void connect(SAMPLE_TOKEN).catch((error: unknown) => toast.error(errorText(error)))}>
                      use a sample token
                    </button>
                  </p>
                ) : null}
              </>
            )}
          </Item>
        </ol>
      )}
      <CamelInstead onCamel={onCamel} />
    </>
  );
}

const CamelInstead = ({ onCamel }: { onCamel: () => void }) => (
  <Button variant="text-link" className="mt-1 h-auto justify-self-start p-0 text-sm text-dc-link" onClick={onCamel}>
    Use Camel's app instead
  </Button>
);

/** One of the three steps: a number (a check once done) on a line down to the next. */
function Item({ n, state, title, last, keepBody, children }: { n: number; state: "done" | "todo" | "current"; title: string; last?: boolean; keepBody?: boolean; children: ReactNode }) {
  return (
    <li className={cn("relative flex gap-3.5", !last && "pb-5")}>
      <span
        aria-hidden
        className={cn(
          "relative z-[1] grid size-7 flex-none place-items-center rounded-full bg-secondary text-[13px] font-bold text-foreground transition-colors",
          state === "current" && "bg-brand text-white",
          state === "done" && "bg-dc-green text-white",
        )}
      >
        {state === "done" ? <Check className="size-3.5" strokeWidth={3} /> : n}
      </span>
      <div className="grid min-w-0 flex-1 gap-1.5 pt-[3px]">
        <span className={cn("text-[15px] font-semibold text-dc-strong", state === "done" && "font-medium text-muted-foreground")}>
          {title}
          {state === "done" ? <span className="sr-only"> (done)</span> : null}
        </span>
        {state !== "done" || keepBody ? <div className="grid min-w-0 gap-2 text-sm text-foreground">{children}</div> : null}
      </div>
      {last ? null : <span aria-hidden className={cn("absolute top-8 bottom-1 left-[13.5px] w-px bg-input", state === "done" && "bg-success/50")} />}
    </li>
  );
}

/** The app that was found: its picture and name, and only what applies (Code Grant, Message Content). */
function Found({ found, reads, onClear }: { found: FoundApp; reads: boolean; onClear: () => void }) {
  const { app, before, codeGrant } = found;
  const client = useQueryClient();
  const [turning, setTurning] = useState(false);
  const [turnedOn, setTurnedOn] = useState(false);
  // Found (pasted, or picked from before): focus goes to it, so it's read out.
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => card.current?.focus(), []);
  const turnOn = async () => {
    setTurning(true);
    try {
      storeApp(client, await api.enableMessageContent(app.id));
      setTurnedOn(true);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setTurning(false);
    }
  };
  return (
    <div className="grid gap-2.5">
      <div
        ref={card}
        tabIndex={-1}
        data-slot="found-app"
        className={cn(
          "flex animate-in items-center gap-3.5 rounded-xl border border-success/45 bg-success/8 px-4 py-3.5 duration-250 outline-none fade-in slide-in-from-bottom-1.5 focus-visible:outline-2 focus-visible:outline-ring max-md:px-3",
          codeGrant && "border-warning/50 bg-warning/8",
        )}
      >
        <BotPicture picture={app.avatarUrl} emoji="🤖" className="size-12 text-[48px]" />
        <div className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5 text-base text-dc-strong">
            <span className="truncate">
              {before ? (
                <strong className="font-semibold">{app.name}</strong>
              ) : (
                <>
                  Found <strong className="font-semibold">{app.name}</strong>
                </>
              )}
            </span>
            <AppTag />
          </span>
          {before ? null : <span className="text-[13px] text-muted-foreground">Connected. It stays connected if you stop here; you can pick it next time.</span>}
        </div>
        <span className={cn("grid size-7 flex-none place-items-center rounded-full bg-dc-green text-white", codeGrant && "bg-warning text-[#1a1a1e]")}>
          {codeGrant ? <TriangleAlert aria-label="Needs a change" className="size-4" /> : <Check aria-label="Token works" className="size-4" strokeWidth={3} />}
        </span>
      </div>
      {before ? null : (
        <Notice tone="warn">
          <strong className="text-dc-strong">Keep this token private.</strong> Don't click Reset Token again or paste it anywhere else (a Discord message, GitHub, a
          chat): Discord then turns it off and {app.name} goes offline.
        </Notice>
      )}
      {codeGrant ? (
        <p className="text-sm text-foreground">
          <strong className="text-dc-strong">Requires OAuth2 Code Grant</strong> is on, so adding {app.name} to a server won't work. Switch it off on its{" "}
          <a href={app.portalUrl} target="_blank" rel="noreferrer" className="text-dc-link hover:underline">
            Bot page
          </a>
          , then{" "}
          <button type="button" onClick={onClear} className="text-dc-link hover:underline">
            paste its token again
          </button>
          .
        </p>
      ) : null}
      {reads && (!app.messageContent || turnedOn) ? (
        turnedOn ? (
          <p className="flex items-center gap-1.5 text-sm text-dc-green-text">
            <Check aria-hidden className="size-3.5 shrink-0" /> Message Content is on: {app.name} reads every message in its channels.
          </p>
        ) : (
          <Notice
            tone="info"
            action={
              <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" disabled={turning} onClick={() => void turnOn()}>
                Turn it on
              </Button>
            }
          >
            Discord's <strong className="text-dc-strong">Message Content</strong> setting is off, so {app.name} only reads messages that mention it, reply to it, or are
            DMs.
          </Notice>
        )
      ) : null}
      <Button variant="text-link" className="h-auto justify-self-start p-0 text-[13px] text-dc-link" onClick={onClear}>
        {before ? "Use a different app" : "Use a different token"}
      </Button>
    </div>
  );
}

/** `alert`: it comes up after something the person did (a pasted token), so screen readers say it at once. */
function Notice({ tone, alert, action, children }: { tone: "warn" | "info"; alert?: boolean; action?: ReactNode; children: ReactNode }) {
  const Icon = tone === "warn" ? TriangleAlert : Info;
  return (
    <div
      role={alert ? "alert" : undefined}
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3 text-sm text-foreground",
        tone === "warn" ? "border-warning/35 bg-warning/10" : "border-brand/35 bg-brand/12",
      )}
    >
      <Icon aria-hidden className={cn("size-[18px] shrink-0", tone === "warn" ? "text-warning" : "text-dc-blurple-text")} />
      <span className="min-w-[200px] flex-1">{children}</span>
      {action}
    </div>
  );
}
