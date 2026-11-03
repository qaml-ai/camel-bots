import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Info, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { api, ApiError, type DiscordApp } from "@/api";
import { errorText, storeApp, useApp } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { AppChecks, CreateAppHelp, SetupStep, TokenHelp } from "@/components/discord/own-app-setup";
import { TokenField } from "@/components/discord/token-field";
import { Button } from "@/components/ui/button";
import { MAX_APPS, setupErrorText } from "@/lib/app-setup";
import { cn } from "@/lib/utils";
import { AppTag } from "./discord-bits";
import { StepHead } from "./step-head";


import {T, useI18n} from "@/i18n";

/** Checking or connecting failed: Discord refusing the token as the token field says it, anything else in words that say what to click. */
const setupFailed = (error: unknown): never => {
  if (error instanceof ApiError && error.code === "invalid_token") throw error;
  throw new Error(setupErrorText(error));
};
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
 * before that runs no bot; at the limit of MAX_APPS apps, only those work.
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
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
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
    const check = await api.checkAppToken(token).catch(setupFailed);
    if (mine !== round.current) return;
    const runsABot = translateText("{value1} already runs one of your bots, and one app runs one bot. Use another app, or Camel's app.", { value1: String(check.name) });
    if (apps?.some((candidate) => candidate.id === check.id && candidate.botId)) throw new Error(runsABot);
    if (check.endpointElsewhere && !(elsewhere?.id === check.id && elsewhere.confirmed)) {
      setElsewhere({ id: check.id, name: check.name, url: check.endpointElsewhere, confirmed: false });
      return;
    }
    let app: DiscordApp;
    try {
      app = await api.connectApp(token);
    } catch (error) {
      return setupFailed(error);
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
        <StepHead title={t("Connect your Discord app")} focus>
           <T source={"Using your own Discord app isn't switched on here yet."} /> </StepHead>
        <CamelInstead onCamel={onCamel} />
      </>
    );
  return (
    <>
      <StepHead title={t("Connect your Discord app")} focus>
        {found?.before ? translateMessage("Using {value1}, which you connected before.", { value1: found.app.name }) : translateMessage("You make {value1} in Discord, then paste its token here. About 5 minutes.", { value1: appName })}
      </StepHead>
      {full && !found ? (
        <Notice tone="warn">
           <T source={"You've connected"} /> {MAX_APPS}  <T source={"Discord apps, the most one account can have."} /> {free.length ? translateMessage("Use one you connected before, or") : translateMessage("Use")}  <T source={"Camel's app instead. A new token for one of yours that needs it works too. To free one up, open a bot's Settings and click Change next to its Discord app."} /> </Notice>
      ) : null}
      {!found && free.length > 0 ? (
        <div role="group" aria-label={t("Apps you connected before")} className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground"><T source={"Or use one you connected before:"} /></span>
          {free.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              onClick={() => pick({ app: candidate, before: true, codeGrant: false })}
              className="inline-flex items-center gap-1.5 rounded-full border border-input bg-muted py-1 pr-3 pl-1.5 text-[13px] text-foreground transition-colors hover:border-[#46474f] hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
          <SetupStep n={1} state={found ? "done" : "todo"} title={t("Create an application")}>
            <CreateAppHelp appName={appName} />
          </SetupStep>
          <SetupStep n={2} state={found ? "done" : "todo"} title={t("Copy its bot token")}>
            <TokenHelp />
          </SetupStep>
          <SetupStep n={3} state={found && !found.codeGrant ? "done" : "current"} title={found ? translateMessage("Checked with Discord") : translateMessage("Paste it here")} last keepBody>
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
                           <T source={"Connect anyway"} /> </Button>
                      )
                    }
                  >
                    {elsewhere.confirmed ? (
                      <><T source={"Paste"} /> {elsewhere.name}<T source={"'s token again to connect it."} /></>
                    ) : (
                      <>
                        {elsewhere.name}<T source={"'s Interactions Endpoint URL points to"} /> <span className="break-all">{elsewhere.url}</span><T source={". Connecting points it at Camel instead, so its commands come here."} /> </>
                    )}
                  </Notice>
                ) : null}
                <TokenField key={elsewhere?.confirmed ? "again" : "first"} bare autoFocus={again || !!elsewhere?.confirmed} onToken={connect} />
                {SAMPLE_TOKEN ? (
                  <p className="text-xs text-muted-foreground">
                     <T source={"Mock mode:"} />{" "}
                    <button type="button" className="text-dc-link hover:underline" onClick={() => void connect(SAMPLE_TOKEN).catch((error: unknown) => toast.error(errorText(error)))}>
                       <T source={"use a sample token"} /> </button>
                  </p>
                ) : null}
              </>
            )}
          </SetupStep>
        </ol>
      )}
      <CamelInstead onCamel={onCamel} />
    </>
  );
}

/** Padding with a matching negative margin: room for the focus ring, while the words stay where they were. */
const CamelInstead = ({ onCamel }: { onCamel: () => void }) => (
  <Button variant="text-link" className="mt-1 -mx-1.5 h-auto justify-self-start px-1.5 py-0 text-sm text-dc-link" onClick={onCamel}>
     <T source={"Use Camel's app instead"} /> </Button>
);

/** The app that was found: its picture and name, and only what applies (Code Grant, Message Content). */
function Found({ found, reads, onClear }: { found: FoundApp; reads: boolean; onClear: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const { app, before, codeGrant } = found;
  // As the checks below change it (an intent switched on).
  const live = useApp(app.id).data ?? app;
  // Found (pasted, or picked from before): focus goes to it, so it's read out.
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => card.current?.focus(), []);
  return (
    <div className="grid gap-2.5">
      <div
        ref={card}
        tabIndex={-1}
        data-slot="found-app"
        className={cn(
          "flex animate-in items-center gap-3.5 rounded-xl border border-success/45 bg-success/8 px-4 py-3.5 duration-250 outline-none fade-in slide-in-from-bottom-1.5 max-md:px-3",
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
                   <T source={"Found"} /> <strong className="font-semibold">{app.name}</strong>
                </>
              )}
            </span>
            <AppTag />
          </span>
          {before ? null : <span className="text-[13px] text-muted-foreground"><T source={"Connected. It stays connected if you stop here; you can pick it next time."} /></span>}
        </div>
        <span className={cn("grid size-7 flex-none place-items-center rounded-full bg-dc-green text-white", codeGrant && "bg-warning text-[#1a1a1e]")}>
          {codeGrant ? <TriangleAlert aria-label={t("Needs a change")} className="size-4" /> : <Check aria-label={t("Token works")} className="size-4" strokeWidth={3} />}
        </span>
      </div>
      {before ? null : (
        <Notice tone="warn">
          <strong className="text-dc-strong"><T source={"Keep this token private."} /></strong>  <T source={"Don't click Reset Token again or paste it anywhere else (a Discord message, GitHub, a chat): Discord then turns it off and"} /> {app.name}  <T source={"goes offline."} /> </Notice>
      )}
      {codeGrant ? (
        <p className="text-sm text-foreground">
          <strong className="text-dc-strong"><T source={"Requires OAuth2 Code Grant"} /></strong>  <T source={"is on, so adding"} /> {app.name}  <T source={"to a server won't work. Switch it off on its"} />{" "}
          <a href={app.portalUrl} target="_blank" rel="noreferrer" className="text-dc-link hover:underline">
             <T source={"Bot page"} /> </a>
           <T source={", then"} />{" "}
          <button type="button" onClick={onClear} className="text-dc-link hover:underline">
             <T source={"paste its token again"} /> </button>
          .
        </p>
      ) : null}
      <AppChecks app={live} codeGrant={codeGrant} reads={reads} />
      <Button variant="text-link" className="-mx-1.5 h-auto justify-self-start px-1.5 py-0 text-[13px] text-dc-link" onClick={onClear}>
        {before ? translateMessage("Use a different app") : translateMessage("Use a different token")}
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
