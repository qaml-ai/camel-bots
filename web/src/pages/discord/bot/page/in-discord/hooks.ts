import { useCallback, useRef, useState } from "react";
import type { Bot } from "@/api/types";
import { mappingKey, remember, remembered, stepStatuses } from "./logic";

/**
 * Where a bot's own app stands in the 4 steps, for the Dashboard tab's card and camel-builder's card alike: `marked`,
 * step 1 counted on this device (Discord can't tell us), `status` per step, `done` once all 4 are checked, and the
 * window's last checks (one at most every 5 seconds, wherever it opens from).
 */
export function useSetupState(bot: Bot | null) {
  const app = bot?.app ?? null;
  const appId = app?.id ?? null;
  // The current visit remembers a mark even when storage is off.
  const [markedHere, setMarkedHere] = useState<string | null>(null);
  const marked = !!appId && (markedHere === appId || remembered(mappingKey(appId)));
  const mark = useCallback(() => {
    if (!appId) return;
    remember(mappingKey(appId));
    setMarkedHere(appId);
  }, [appId]);
  const status = stepStatuses(app?.activity, marked);
  const done = !!app && status.every(s => s === "checked");
  const lastChecks = useRef({ 2: 0, 3: 0 });
  return { app, marked, mark, status, done, lastChecks: lastChecks.current };
}
