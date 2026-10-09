import "@fontsource-variable/inter";
import "./index.css";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { ApiError } from "@/api";
import { ThemeProvider } from "@/lib/theme";
import { pageUi } from "@/lib/ui-flag";
import { router } from "./router";

// The Discord-style UI, the default (?ui=classic picks the classic one for now): its colours apply under `.discord`,
// and it's dark only. On <html>, so dialogs and menus (portalled to <body>) get them too (index.html adds them before
// the first paint). It's called Camel (index.html's title). The classic UI keeps its theme toggle and its old name.
const discord = pageUi() === "discord";
if (discord) document.documentElement.classList.add("discord", "dark");
else document.title = "camel bots";

// A session that ended (401 anywhere): back to the landing page, with a word about why.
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
    <ThemeProvider forced={discord ? "dark" : undefined}>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} context={{ queryClient: client }} />
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
);
