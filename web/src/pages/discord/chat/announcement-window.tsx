import { lazy, Suspense, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type Bot, type Me } from "@/api";
import { windowMoment } from "@/lib/announcement";
import { announcementWindow, closeAnnouncement, closedHere, setAnnouncementWindow, considerAnnouncementWindow, useAnnouncementWindow } from "@/lib/announcement-state";
import { pendingKickoff, sessionStore } from "@/lib/kickoff";
import { optionalImport } from "@/lib/stale-build";
import { usePaywall } from "@/lib/paywall";
import { announcementRunning, DASHBOARDS_ANNOUNCEMENT } from "@shared/announcements";
import { chatUi, openDashboard, useChatUi } from "./chat-store";

let chunk: Promise<typeof import("./dashboards-window")> | undefined;
const load = () => chunk ??= optionalImport(() => import("./dashboards-window")).then(module => {
  if (!module?.default) throw new Error("Dashboards window did not load");
  return module;
});
const DashboardsWindow = lazy(load);

/** Only eligible people load the window. Its once-per-load state lives outside the chat's mounts. */
export function AnnouncementWindow({ me, bots, panel, newest, botsLoaded, historyRead, builderPending, status, copyServer, templateWaiting, waitingCard }: {
  me: Me;
  bots: readonly Bot[];
  panel: Bot | null;
  newest: string | null;
  botsLoaded: boolean;
  historyRead: boolean;
  builderPending: boolean;
  status: string;
  copyServer: boolean;
  templateWaiting: boolean;
  waitingCard: boolean;
}) {
  const client = useQueryClient();
  const window = useAnnouncementWindow();
  const ui = useChatUi();
  const paywall = usePaywall();
  const mounted = useRef(false);
  const requested = useRef(!!ui.request);
  if (ui.request) requested.current = true;
  const mountCue = useRef(ui.cue.tick);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const eligible = me.announcements.includes(DASHBOARDS_ANNOUNCEMENT)
    && announcementRunning(DASHBOARDS_ANNOUNCEMENT, Date.now()) && !closedHere.has(DASHBOARDS_ANNOUNCEMENT);
  const moment = { eligible, botsLoaded, historyRead, builderPending, status, waitingCard,
    request: requested.current, boxFilled: ui.cue.tick !== mountCue.current, kickoff: pendingKickoff(bots, sessionStore()),
    copyServer: copyServer || !!ui.serverPicker, templateWaiting,
    trying: ui.trying, paywall: !!paywall.trigger, termsAgreed: me.termsAgreed, termsChanged: me.termsChanged,
    draft: ui.draft };
  const latest = useRef({ moment, bots });
  latest.current = { moment, bots };
  // Settling never waits for eligibility or the optional chunk: this load gets exactly one decision.
  const settled = botsLoaded && historyRead && !builderPending;
  useEffect(() => {
    if (!settled) return;
    const calm = () => {
      const current = chatUi();
      const running = announcementRunning(DASHBOARDS_ANNOUNCEMENT, Date.now());
      return mounted.current && windowMoment({ ...latest.current.moment,
        eligible: latest.current.moment.eligible && running && !closedHere.has(DASHBOARDS_ANNOUNCEMENT),
        request: requested.current || !!current.request, draft: current.draft,
        boxFilled: current.cue.tick !== mountCue.current,
        kickoff: pendingKickoff(latest.current.bots, sessionStore()),
        trying: current.trying && (globalThis.matchMedia?.("(max-width: 899.98px)").matches ?? false),
        copyServer: latest.current.moment.copyServer || !!current.serverPicker,
        visible: document.visibilityState === "visible",
        dialog: !!document.querySelector('[role="dialog"],[role="alertdialog"]'),
      });
    };
    void considerAnnouncementWindow(calm,
      () => Promise.all([load(), new Promise(resolve => globalThis.setTimeout(resolve, 700))]),
      () => api.announcement(DASHBOARDS_ANNOUNCEMENT, "shown"));
  }, [settled]);

  const close = (action: "tried" | "dismissed") => {
    if (!announcementWindow().open) return;
    setAnnouncementWindow({ open: false });
    closeAnnouncement(client, DASHBOARDS_ANNOUNCEMENT, action);
    if (action === "tried" && panel) openDashboard(panel.id, null, newest, bots);
  };
  return window.shown ? (
    <Suspense fallback={null}>
      <DashboardsWindow open={window.open} me={me} bot={panel} onTry={() => close("tried")} onDismiss={() => close("dismissed")} />
    </Suspense>
  ) : null;
}
