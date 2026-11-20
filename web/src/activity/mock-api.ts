import { api } from "@/api";
import { mockActivity } from "@/api/mock/activity";
import { activityPagesId } from "@/api/pages";
import type { ActivityApi } from "./api";

/** The Activity's routes in mock mode, after a moment as the server would (`?fast`: a short one). */
const latency = () => new Promise(resolve => setTimeout(resolve, new URLSearchParams(window.location.search).has("fast") ? 20 : 400));

export const mockActivityApi: ActivityApi = {
  async session(body) { await latency(); return mockActivity.session(body.code); },
  async bots() { await latency(); return mockActivity.bots(); },
  async choose(bot) { await latency(); return mockActivity.choose(bot); },
  async pages(guild, bot) {
    return { pages: await api.botPages(activityPagesId(bot), { guild, preview: false, activity: true }), imageKey: "mock-image-key" };
  },
};
