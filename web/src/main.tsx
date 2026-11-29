import "@/lib/dom-translate-guard";
import "@fontsource-variable/inter";
import "./index.css";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { ApiError } from "@/api";
import { dropFreshMark, reloadOnStaleBuild } from "@/lib/stale-build";
import { router } from "./router";
import { startBotJourney } from "@/lib/bot-journey";
import { AccountLanguage } from "@/i18n/account-language";
import { I18nProvider, translate } from "@/i18n";

void startBotJourney(capture => { router.subscribe("onResolved", capture); }).catch(() => {});

dropFreshMark();
reloadOnStaleBuild();

// A session that ended (401 anywhere): back to the sign-in page, with a word about why.
const signedOut = (error: unknown) => {
  if (!(error instanceof ApiError && error.status === 401) || client.getQueryData(["me"]) === null) return;
  client.setQueryData(["me"], null);
  toast(translate("You're signed out. Sign in again to keep going."));
};

const client: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError: signedOut }),
  mutationCache: new MutationCache({ onError: signedOut }),
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: (count, error) => count < 2 && (!(error instanceof ApiError) || error.status >= 500 || (error.status === 429 && (error.retryAfter ?? 1) <= 10)),
      // A 429's or 503's Retry-After (Discord's limits, a database failover), else the usual backoff.
      retryDelay: (count, error) => error instanceof ApiError && error.retryAfter ? error.retryAfter * 1000 : Math.min(1000 * 2 ** count, 30_000),
      refetchOnWindowFocus: false,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <I18nProvider>
        <AccountLanguage>
          <RouterProvider router={router} context={{ queryClient: client }} />
        </AccountLanguage>
      </I18nProvider>
    </QueryClientProvider>
  </StrictMode>,
);
