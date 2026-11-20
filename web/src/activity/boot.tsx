import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { activityBase } from "@shared/activity";
import { ApiError } from "@/api/types";
import { configureApi } from "@/api/runtime";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { setTabReload } from "@/lib/reload-tab";
import { ActivityApp } from "./app";
import { setPip, watchCompact } from "./layout";
import { activityPagesKey } from "./pages";
import { sendLinksThroughDiscord } from "./links";
import { ActivitySession } from "./session";

/**
 * The Discord Activity's shell, loaded by main.tsx: a bot's pages inside Discord, at https://<app id>.discordsays.com,
 * whose proxy sends `/` to bots.camelai.com/activity (src/shared/activity.ts). No router, no cookie and no sign-in:
 * the session is Discord's, and its bearer lives in memory only (session.ts).
 */

// A 401 is the session ending: it's renewed (runtime.ts calls `lost`), so nothing here signs anyone out.
const unauthorized = (error: unknown) => error instanceof ApiError && error.status === 401;
const client: QueryClient = new QueryClient({
  // As the app's (main.tsx), but a 401 isn't asked again before the session is renewed.
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: (count, error) => count < 2 && !unauthorized(error) && (!(error instanceof ApiError) || error.status >= 500 || (error.status === 429 && (error.retryAfter ?? 1) <= 10)),
      retryDelay: (count, error) => error instanceof ApiError && error.retryAfter ? error.retryAfter * 1000 : Math.min(1000 * 2 ** count, 30_000),
      refetchOnWindowFocus: false,
    },
  },
});

const session = new ActivitySession({
  // A new start keeps nothing of the last one.
  onReset: () => client.clear(),
  // A renewed session asks again for what the old one was refused, and for its page list's new image key. What
  // worked stays as it is (a manager's unsaved Settings among it).
  onRenewed: () => {
    void client.invalidateQueries({ predicate: query => query.state.status === "error" });
    void client.invalidateQueries({ queryKey: activityPagesKey() });
  },
  // Picture-in-picture, as Discord says (layout.ts; a short frame counts too).
  onLayout: setPip,
});
watchCompact();
configureApi({ base: activityBase(window.location.hostname), onUnauthorized: session.lost });
// The frame is Discord's to load: a page that needs a newer build asks them to close it and open it again.
setTabReload(null);
sendLinksThroughDiscord(session.openLink);
void session.start();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <I18nProvider>
        <TooltipProvider delayDuration={300}>
          <ActivityApp session={session} />
          <Toaster position="bottom-right" />
        </TooltipProvider>
      </I18nProvider>
    </QueryClientProvider>
  </StrictMode>,
);
