import { useI18n as useMessageTranslation } from "@/i18n";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { useRef, useState } from "react";
import { api, ApiError, type DiscordApp } from "@/api";
import { appsUnavailable, storeApp, useApp, useApps, useMe } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { OwnAppPlanNote } from "@/components/discord/own-app-plan";
import { AppChecks, CreateAppHelp, SetupStep, TokenHelp } from "@/components/discord/own-app-setup";
import { TokenField } from "@/components/discord/token-field";
import { Button } from "@/components/ui/button";
import { setupErrorText } from "@/lib/app-setup";
import { ownAppLimit } from "@/lib/own-app-room";
import { AppTag } from "./create/discord-bits";
import { StepHead } from "./create/step-head";

import {T, useI18n} from "@/i18n";

/**
 * Set up your own Discord app (`/apps/new`), on a page of its own: where camel-builder sends someone who wants a bot
 * with its own @name, or a second bot that chats in a server, and anyone setting one up outside the create flow. The
 * guided steps on Discord's developer site, the private token field, then the live checks on the app (intents switched
 * on here) and the button that adds it to a server, watched until it's there. `name`: what to call the app; `app`: an
 * app of theirs connected already, to check and finish. With no room on their plan for another app: the plan it comes
 * with, and See plans, instead of the steps.
 */
export function OwnAppPage({ name, appId }: { name?: string; appId?: string }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const apps = useApps();
  const [connected, setConnected] = useState<{ id: string; codeGrant: boolean } | null>(appId ? { id: appId, codeGrant: false } : null);
  const live = useApp(connected?.id ?? null).data;
  const me = useMe().data;
  const planFull = connected ? null : ownAppLimit(me, apps.data);
  // An app whose Interactions Endpoint URL points somewhere else: connecting points it at camel bots, so that waits for
  // "Connect anyway" and the token pasted again (the token is never kept).
  const [elsewhere, setElsewhere] = useState<{ id: string; name: string; url: string; confirmed: boolean } | null>(null);
  const round = useRef(0);

  const connect = async (token: string) => {
    const mine = ++round.current;
    let app: DiscordApp;
    let codeGrant: boolean;
    try {
      const check = await api.checkAppToken(token);
      if (mine !== round.current) return;
      if (check.endpointElsewhere && !(elsewhere?.id === check.id && elsewhere.confirmed)) {
        setElsewhere({ id: check.id, name: check.name, url: check.endpointElsewhere, confirmed: false });
        return;
      }
      codeGrant = check.requiresCodeGrant;
      app = await api.connectApp(token);
    } catch (error) {
      if (error instanceof ApiError && error.code === "invalid_token") throw error;
      throw new Error(setupErrorText(error));
    }
    storeApp(client, app);
    setElsewhere(null);
    if (mine === round.current) setConnected({ id: app.id, codeGrant });
  };

  if (apps.isError && appsUnavailable(apps.error))
    return (
      <Page>
        <StepHead title={t("Set up your own Discord app")} focus>
           <T source={"Using your own Discord app isn't switched on here yet."} /></StepHead>
      </Page>
    );
  if (planFull)
    return (
      <Page>
        <StepHead title={t("Set up your own Discord app")} focus>
          <T source={"Its own Discord account, profile, and /commands."} />
        </StepHead>
        <OwnAppPlanNote limit={planFull} placement="own_app_page" className="mt-1" />
        <Button asChild variant="grey" size="sm" className="mt-1 justify-self-start px-3.5">
          <Link to="/"><T source={"Back to camel-builder"} /></Link>
        </Button>
      </Page>
    );
  return (
    <Page>
      <StepHead title={t("Set up your own Discord app")} focus>
         <T source={"Your bot gets its own @name, picture and About me everywhere in Discord, DMs too, and can chat in a server next to your other bots. About 5 minutes on Discord's developer site; we check each step."} /></StepHead>
      <ol className="mt-2 grid">
        <SetupStep n={1} state={connected ? "done" : "todo"} title={t("Create an application")}>
          <CreateAppHelp appName={name} />
        </SetupStep>
        <SetupStep n={2} state={connected ? "done" : "todo"} title={t("Copy its bot token")}>
          <TokenHelp />
        </SetupStep>
        <SetupStep n={3} state={connected ? "done" : "current"} title={connected ? translateMessage("Connected") : translateMessage("Paste it here")} keepBody>
          {live ? (
            <div data-slot="found-app" className="flex flex-wrap items-center gap-x-3.5 gap-y-1 rounded-xl border border-success/45 bg-success/8 px-4 py-3 max-md:px-3">
              <BotPicture picture={live.avatarUrl} emoji="🤖" className="size-10 text-[40px]" />
              <span className="flex min-w-0 flex-1 basis-40 items-center gap-1.5 text-base text-dc-strong">
                <strong className="truncate font-semibold">{live.name}</strong>
                <AppTag />
              </span>
              <Button variant="text-link" size="sm" className="-mx-1.5 h-auto px-1.5 py-0 text-[13px] text-dc-link" onClick={() => setConnected(null)}>
                 <T source={"Use a different token"} /></Button>
            </div>
          ) : connected ? (
            <p aria-busy="true" className="text-sm text-muted-foreground">
               <T source={"Loading…"} /></p>
          ) : (
            <>
              {elsewhere ? (
                <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/35 bg-warning/10 px-4 py-3 text-sm">
                  <TriangleAlert aria-hidden className="size-[18px] shrink-0 text-warning" />
                  <span className="min-w-[200px] flex-1">
                    {elsewhere.confirmed ? (
                      <><T source={"Paste"} /> {elsewhere.name}<T source={"'s token again to connect it."} /></>
                    ) : (
                      <>
                        {elsewhere.name}<T source={"'s Interactions Endpoint URL points to"} /> <span className="break-all">{elsewhere.url}</span><T source={". Connecting points it at camel bots instead, so its commands come here."} /></>
                    )}
                  </span>
                  {elsewhere.confirmed ? null : (
                    <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" onClick={() => setElsewhere({ ...elsewhere, confirmed: true })}>
                       <T source={"Connect anyway"} /></Button>
                  )}
                </div>
              ) : null}
              <TokenField key={elsewhere?.confirmed ? "again" : "first"} bare autoFocus={!!elsewhere?.confirmed} onToken={connect} />
            </>
          )}
        </SetupStep>
        <SetupStep n={4} state={live ? "current" : "todo"} title={t("Intents and a server")} last keepBody={!!live}>
          {live ? (
            <AppChecks app={live} codeGrant={connected?.codeGrant} invite />
          ) : (
            <p className="text-[13px] text-muted-foreground"><T source={"Once it's connected: the settings it needs, each one click, and a button that adds it to your server."} /></p>
          )}
        </SetupStep>
      </ol>
      {live ? (
        <p className="mt-2 text-sm text-muted-foreground">
           <T source={"Next, tell camel-builder which bot runs on"} /> {live.name}<T source={": a new one, or one of yours moved onto it. Its slash commands become"} /> {live.name}<T source={"'s own."} /></p>
      ) : null}
      <Button asChild variant={live ? "blurple" : "grey"} size="sm" className="mt-1 justify-self-start px-3.5">
        <Link to="/"><T source={"Back to camel-builder"} /></Link>
      </Button>
    </Page>
  );
}

const Page = ({ children }: { children: React.ReactNode }) => <main className="mx-auto grid w-full max-w-[640px] content-start gap-3 px-6 py-10 max-md:px-4 max-md:py-6">{children}</main>;
