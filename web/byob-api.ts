import type { PublicBotIdentity } from "../server/bot-identity.ts";
import type {
  ByobProfileInput,
  ByobProfileResult,
} from "../server/byob-profile.ts";
export type ByobReadiness = {
  status: string;
  gatewayReady: boolean;
  installUrl?: string;
};
// Metadata/lifecycle only. Raw credential intake uses the isolated private
// document; never add a token argument to this reusable API helper.
export function byobApi(projectId: string, csrf: string) {
  if (!/^[a-f0-9-]{36}$/.test(projectId)) throw Error("Invalid project");
  const root = "/api/bots/" + projectId + "/byob";
  async function request<T>(path: string, body?: unknown): Promise<T> {
    const response = await fetch(root + path, {
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers:
        body === undefined
          ? {}
          : { "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok)
      throw Error("Identity request failed. Refresh and retry.");
    return response.json();
  }
  const identityPath = (id: string) => {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid identity");
    return "/" + id;
  };
  return {
    list: () => request<PublicBotIdentity[]>(""),
    profile: (id: string, input: ByobProfileInput) =>
      request<ByobProfileResult>(identityPath(id) + "/profile", input),
    disconnect: (id: string) =>
      request(identityPath(id) + "/disconnect", { confirm: true }),
    remove: (id: string) =>
      request(identityPath(id) + "/delete", { confirm: true }),
    readiness: (id: string, guildId: string, channelId: string) =>
      request<ByobReadiness>(identityPath(id) + "/readiness", {
        guildId,
        channelId,
      }),
    privateEntry: (id?: string) =>
      root +
      "/private-entry" +
      (id ? "?identityId=" + identityPath(id).slice(1) : ""),
  };
}
