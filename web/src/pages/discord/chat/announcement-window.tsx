import { lazy, Suspense, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { api, type Bot, type Me } from "@/api";
import { activeWindowAnnouncement, windowMoment } from "@/lib/announcement";
import { announcementWindow, closeAnnouncement, closedHere, setAnnouncementWindow, considerAnnouncementWindow, useAnnouncementWindow } from "@/lib/announcement-state";
import { pendingKickoff, sessionStore } from "@/lib/kickoff";
import { optionalImport } from "@/lib/stale-build";
import { usePaywall } from "@/lib/paywall";
import { announcementRunning, DASHBOARDS_ANNOUNCEMENT, PLANS_ANNOUNCEMENT, type WindowAnnouncement } from "@shared/announcements";
import { chatUi, openDashboard, useChatUi } from "./chat-store";

let plansChunk: Promise<typeof import("./plans-window")> | undefined;
const loadPlans = () => plansChunk ??= optionalImport(() => import("./plans-window")).then(module => {
  if (!module?.default) throw new Error("Plans window did not load");
  return module;
});
const PlansWindow = lazy(loadPlans);

let dashboardsChunk: Promise<typeof import("./dashboards-window")> | undefined;
const loadDashboards = () => dashboardsChunk ??= optionalImport(() => import("./dashboards-window")).then(module => {
  if (!module?.default) throw new Error("Dashboards window did not load");
  return module;
});
const DashboardsWindow = lazy(loadDashboards);

const loadWindow = (id: WindowAnnouncement) => (id === PLANS_ANNOUNCEMENT ? loadPlans() : loadDashboards());

/** Only eligible people load a window. Its once-per-load state lives outside the chat's mounts. */
export function AnnouncementWindow({ me, bots, panel, newest, botsLoaded, historyRead, connected, builderPending, status, copyServer, templateWaiting, waitingCard }: {
  me: Me;
  bots: readonly Bot[];
  panel: Bot | null;
  newest: string | null;
  botsLoaded: boolean;
  historyRead: boolean;
  connected: boolean;
  builderPending: boolean;
  status: string;
  copyServer: boolean;
  templateWaiting: boolean;
  waitingCard: boolean;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const announcement = useAnnouncementWindow();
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
  const deciding = announcement.decision === "pending" || announcement.decision === "waiting";
  const target = deciding ? activeWindowAnnouncement(me.announcements, closedHere, Date.now()) : null;
  const moment = deciding ? {
    eligible: target !== null,
    botsLoaded, historyRead, connected, builderPending, status, waitingCard,
    request: requested.current, boxFilled: ui.cue.tick !== mountCue.current, kickoff: pendingKickoff(bots, sessionStore()),
    copyServer: copyServer || !!ui.serverPicker, templateWaiting,
    trying: ui.trying, paywall: !!paywall.trigger, termsAgreed: me.termsAgreed, termsChanged: me.termsChanged,
    draft: ui.draft } : null;
  const latest = useRef({ moment, bots, target, announcements: me.announcements });
  latest.current = { moment, bots, target, announcements: me.announcements };
  // Settling never waits for eligibility or the optional chunk: this load gets exactly one decision.
  const settled = botsLoaded && historyRead && !builderPending;
  useEffect(() => {
    if (!settled || announcementWindow().decision !== "pending") return;
    const candidate = latest.current.target;
    const calm = () => {
      const moment = latest.current.moment;
      if (!mounted.current || !moment || !candidate) return false;
      const current = chatUi();
      const running = announcementRunning(candidate, Date.now());
      return windowMoment({ ...moment,
        eligible: latest.current.announcements.includes(candidate) && running && !closedHere.has(candidate),
        request: requested.current || !!current.request, draft: current.draft,
        boxFilled: current.cue.tick !== mountCue.current,
        kickoff: pendingKickoff(latest.current.bots, sessionStore()),
        trying: current.trying && (globalThis.matchMedia?.("(max-width: 899.98px)").matches ?? false),
        copyServer: moment.copyServer || !!current.serverPicker,
        visible: document.visibilityState === "visible",
        dialog: !!document.querySelector('[role="dialog"],[role="alertdialog"]'),
      });
    };
    void considerAnnouncementWindow(
      calm,
      () => Promise.all([loadWindow(candidate!), new Promise(resolve => globalThis.setTimeout(resolve, 700))]),
      () => api.announcement(candidate!, "shown"),
      candidate ?? undefined,
    );
  }, [settled]);

  const active = announcement.id ?? DASHBOARDS_ANNOUNCEMENT;
  const close = (action: "tried" | "dismissed") => {
    const state = announcementWindow();
    if (!state.open) return;
    const id = state.id ?? DASHBOARDS_ANNOUNCEMENT;
    setAnnouncementWindow({ open: false });
    closeAnnouncement(client, id, action);
    if (action === "tried") {
      if (id === PLANS_ANNOUNCEMENT) void navigate({ to: "/credits" });
      else if (panel) openDashboard(panel.id, null, newest, bots);
    }
  };
  if (!announcement.shown) return null;
  return (
    <Suspense fallback={null}>
      {active === PLANS_ANNOUNCEMENT ? (
        <PlansWindow open={announcement.open} onTry={() => close("tried")} onDismiss={() => close("dismissed")} />
      ) : (
        <DashboardsWindow open={announcement.open} me={me} bot={panel} onTry={() => close("tried")} onDismiss={() => close("dismissed")} />
      )}
    </Suspense>
  );
}
