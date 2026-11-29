import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { onTestFinished } from "vitest";

/** Mount a unit under React Query and dispose of its subscriptions and cache after the test. */
export function renderWithClient(ui: ReactNode, client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity } },
})) {
  const view = document.createElement("div");
  document.body.append(view);
  const root = createRoot(view);
  onTestFinished(() => {
    root.unmount();
    client.clear();
    view.remove();
  });
  flushSync(() => root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>));
  return view;
}
