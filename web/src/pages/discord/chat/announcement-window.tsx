import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Bot, Me } from "@/api";
import { windowMoment } from "@/lib/announcement";
import { announcementWindow, closeAnnouncement, closedHere, setAnnouncementWindow, tell, useAnnouncementWindow } from "@/lib/announcement-state";
import { usePaywall } from "@/lib/paywall";
import { announcementRunning, DASHBOARDS_ANNOUNCEMENT } from "@shared/announcements";
import { chatUi, openDashboard, useChatUi } from "./chat-store";

let chunk: Promise<typeof import("./dashboards-window")> | undefined;
let loaded = false;
const load = () => chunk ??= import("./dashboards-window").then(module => { loaded = true; return module; });
const DashboardsWindow = lazy(load);

/** Only eligible people load the window. Its once-per-load state lives outside the chat's mounts. */
export function AnnouncementWindow({ me, bots, panel, newest, botsLoaded, historyRead, builderPending, status, copyServer, templateWaiting }: {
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
}) {
  const client = useQueryClient();
  const window = useAnnouncementWindow();
  const ui = useChatUi();
  const paywall = usePaywall();
  const [chunkLoaded, setChunkLoaded] = useState(loaded);
  const [failed, setFailed] = useState(false);
  // A busy moment is tried again on the next chat mount, never during this one.
  const attempted = useRef(false);
  const eligible = me.announcements.includes(DASHBOARDS_ANNOUNCEMENT)
    && announcementRunning(DASHBOARDS_ANNOUNCEMENT, Date.now()) && !closedHere.has(DASHBOARDS_ANNOUNCEMENT);
  useEffect(() => {
    if (!eligible || window.shown) return;
    let here = true;
    void load().then(() => { if (here) setChunkLoaded(true); }, () => { if (here) setFailed(true); });
    return () => { here = false; };
  }, [eligible, window.shown]);

  const moment = { eligible, botsLoaded, historyRead, builderPending, chunkLoaded, status,
    request: !!ui.request, copyServer: copyServer || !!ui.serverPicker, templateWaiting,
    trying: ui.trying, paywall: !!paywall.trigger, termsAgreed: me.termsAgreed, termsChanged: me.termsChanged,
    draft: ui.draft };
  const latest = useRef(moment);
  latest.current = moment;
  const settled = botsLoaded && historyRead && !builderPending && chunkLoaded;
  useEffect(() => {
    if (!eligible || !settled || failed || window.shown || attempted.current) return;
    const timer = globalThis.setTimeout(() => {
      attempted.current = true;
      const current = chatUi();
      const running = announcementRunning(DASHBOARDS_ANNOUNCEMENT, Date.now());
      if (announcementWindow().shown || !windowMoment({ ...latest.current,
        eligible: latest.current.eligible && running && !closedHere.has(DASHBOARDS_ANNOUNCEMENT),
        request: !!current.request, draft: current.draft,
        trying: current.trying && (globalThis.matchMedia?.("(max-width: 899.98px)").matches ?? false),
        copyServer: latest.current.copyServer || !!current.serverPicker,
        visible: document.visibilityState === "visible",
        dialog: !!document.querySelector('[role="dialog"],[role="alertdialog"]'),
      })) return;
      setAnnouncementWindow({ shown: true, open: true });
      tell(client, DASHBOARDS_ANNOUNCEMENT, "shown");
    }, 700);
    return () => globalThis.clearTimeout(timer);
  }, [client, eligible, settled, failed, window.shown]);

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
