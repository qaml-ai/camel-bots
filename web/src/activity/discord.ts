import { ACTIVITY_SCOPES } from "@shared/activity";

/**
 * What the shell needs of Discord's Embedded App SDK: who the app is, the instance, and four commands. The real one
 * talks to the Discord client around the frame (`@discord/embedded-app-sdk`); mock mode's (mock-discord.ts) answers
 * by itself, so the shell runs in a plain tab and in the end-to-end tests.
 */
export interface DiscordLink {
  clientId: string;
  instanceId: string;
  /** A code for POST /api/session. Asks nothing of someone who agreed before (`prompt: "none"`). */
  authorize(): Promise<string>;
  authenticate(accessToken: string): Promise<void>;
  /** Discord's own "leaving Discord" step; a frame can't open a tab itself. */
  openLink(url: string): void;
  /** Hears whether Discord shows the Activity in picture-in-picture (its layout mode), when the client says. */
  onLayout(listener: (pip: boolean) => void): void;
}

/** Discord's layout mode for picture-in-picture (the SDK's LayoutModeTypeObject.PIP). */
const PIP = 1;

/** How long the Discord client has to answer the handshake: a frame opened anywhere else waits for nothing. */
const READY_MS = 15_000;

/**
 * The app's id: the first label of `<app id>.discordsays.com`, where Discord serves the Activity, else the
 * `client_id` in the address (the shell opened from our own host).
 */
export function clientIdOf(location: Pick<Location, "hostname" | "search">): string | null {
  const label = location.hostname.split(".")[0] ?? "";
  if (location.hostname.endsWith(".discordsays.com") && /^\d{17,20}$/.test(label)) return label;
  const asked = new URLSearchParams(location.search).get("client_id");
  return asked && /^\d{17,20}$/.test(asked) ? asked : null;
}

/** Discord's SDK, ready: made once for the page (a second one would start a second handshake). */
export async function connectDiscord(): Promise<DiscordLink> {
  if (import.meta.env.VITE_API === "mock") return (await import("./mock-discord")).mockDiscord();
  const clientId = clientIdOf(window.location);
  if (!clientId) throw new Error("No Discord app id");
  const { DiscordSDK, Events } = await import("@discord/embedded-app-sdk");
  // It throws when the frame wasn't started by Discord (no frame_id or instance_id in the address).
  const sdk = new DiscordSDK(clientId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([sdk.ready(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Discord didn't answer")), READY_MS); })])
    .finally(() => clearTimeout(timer));
  return {
    clientId,
    instanceId: sdk.instanceId,
    authorize: async () => (await sdk.commands.authorize({ client_id: clientId, response_type: "code", state: "", prompt: "none", scope: [...ACTIVITY_SCOPES] })).code,
    authenticate: async (accessToken) => { await sdk.commands.authenticate({ access_token: accessToken }); },
    openLink: (url) => void sdk.commands.openExternalLink({ url }).catch(() => {}),
    // A client that doesn't send it leaves the shell to its height alone (layout.ts).
    onLayout: (listener) => void sdk.subscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, ({ layout_mode }) => listener(layout_mode === PIP)).catch(() => {}),
  };
}
