import { mockActivityCalls, mockActivityMode } from "@/api/mock/activity";
import type { DiscordLink } from "./discord";

/**
 * Discord's SDK in mock mode: the handshake, the sign-in and the links answer by themselves, after a moment, as
 * the Discord client would (`?mockActivity=decline`: they close the sign-in window). What reached it is counted on
 * `window.mockActivity` (src/api/mock/activity.ts).
 */
export function mockDiscord(): DiscordLink {
  const fast = new URLSearchParams(window.location.search).has("fast");
  const wait = () => new Promise(resolve => setTimeout(resolve, fast ? 20 : 300));
  return {
    clientId: "1300000000000000001",
    instanceId: "i-1440000000000000001-gc-900000000000000002-930000000000000002",
    async authorize() {
      await wait();
      mockActivityCalls.authorizations += 1;
      if (mockActivityMode === "decline") throw Object.assign(new Error("User closed the authorization window"), { code: 5000 });
      return `mock-code-${mockActivityCalls.authorizations}`;
    },
    async authenticate() {
      await wait();
      mockActivityCalls.authentications += 1;
    },
    openLink(url) {
      mockActivityCalls.links.push(url);
    },
    // `?mockActivityLayout=pip`: Discord says it shows the Activity in picture-in-picture, whatever the frame's size.
    onLayout(listener) {
      if (new URLSearchParams(window.location.search).get("mockActivityLayout") === "pip") void wait().then(() => listener(true));
    },
  };
}
