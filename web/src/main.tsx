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

void startBotJourney(capture => { router.subscribe("onResolved", capture); }).catch(() => {});

dropFreshMark();
reloadOnStaleBuild();

// A session that ended (401 anywhere): back to the sign-in page, with a word about why.
const signedOut = (error: unknown) => {
  if (!(error instanceof ApiError && error.status === 401) || client.getQueryData(["me"]) === null) return;
  client.setQueryData(["me"], null);
  toast("You're signed out. Sign in again to keep going.");
};

const client: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError: signedOut }),
  mutationCache: new MutationCache({ onError: signedOut }),
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
      refetchOnWindowFocus: false,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <RouterProvider router={router} context={{ queryClient: client }} />
    </QueryClientProvider>
  </StrictMode>,
);
