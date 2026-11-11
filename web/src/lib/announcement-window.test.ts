import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { meSchema } from "@/api/types";
import { AnnouncementWindow } from "@/pages/discord/chat/announcement-window";
import { pendingKickoff, sessionStore } from "./kickoff";

const state = vi.hoisted(() => ({ decision: "pending" as "pending" | "waiting" | "declined" | "shown", shown: false, open: false }));
vi.mock("@/api", () => ({ api: {} }));
vi.mock("./announcement-state", () => ({
  useAnnouncementWindow: () => state, announcementWindow: () => state, closedHere: new Set(),
  closeAnnouncement: vi.fn(), setAnnouncementWindow: vi.fn(), considerAnnouncementWindow: vi.fn(),
}));
vi.mock("./kickoff", () => ({ pendingKickoff: vi.fn(() => false), sessionStore: vi.fn(() => null) }));
vi.mock("./paywall", () => ({ usePaywall: () => ({ trigger: null }) }));
vi.mock("@/pages/discord/chat/chat-store", () => ({
  useChatUi: () => ({ request: null, cue: { tick: 0 }, draft: { text: "" }, trying: false, serverPicker: null }),
  chatUi: vi.fn(), openDashboard: vi.fn(),
}));
vi.mock("@/pages/discord/chat/dashboards-window", () => ({ default: () => null }));

it("stops reading kickoff storage on renders after this load's decision", () => {
  const client = new QueryClient();
  const props = { me: meSchema.parse({ id: "u1", name: "Rowan", announcements: [] }), bots: [], panel: null, newest: null,
    botsLoaded: true, historyRead: true, connected: true, builderPending: false, status: "ready",
    copyServer: false, templateWaiting: false, waitingCard: false };
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(AnnouncementWindow, props)));
  render();
  state.decision = "waiting";
  render();
  expect(pendingKickoff).toHaveBeenCalledTimes(2);
  expect(sessionStore).toHaveBeenCalledTimes(2);
  for (const decision of ["declined", "shown"] as const) {
    state.decision = decision;
    state.shown = decision === "shown";
    state.open = state.shown;
    render();
    render();
  }
  expect(pendingKickoff).toHaveBeenCalledTimes(2);
  expect(sessionStore).toHaveBeenCalledTimes(2);
  client.clear();
});
