import React, { useEffect, useState } from "react";
import type { PublicBotIdentity } from "../server/bot-identity.ts";
import { byobApi, type ByobReadiness } from "./byob-api.ts";
import { ByobProfile } from "./ByobProfile.tsx";
export function ByobIdentity({
  projectId,
  csrf,
  onSelected,
  selectedIdentityId,
}: {
  projectId: string;
  csrf: string;
  onSelected?: (identity: PublicBotIdentity) => void | Promise<void>;
  selectedIdentityId?: string;
}) {
  const [identities, setIdentities] = useState<PublicBotIdentity[]>([]),
    [entry, setEntry] = useState<string | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [guildId, setGuildId] = useState(""),
    [channelId, setChannelId] = useState(""),
    [readiness, setReadiness] = useState<Record<string, ByobReadiness>>({});
  const api = byobApi(projectId, csrf);
  async function refresh() {
    setIdentities(await api.list());
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError("Identity request could not be completed. Refresh and retry.");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let active = true;
    void api
      .list()
      .then((result) => {
        if (active) setIdentities(result);
      })
      .catch(() => {
        if (active) setError("Identities are unavailable.");
      });
    const message = (event: MessageEvent) => {
      const iframe = document.querySelector<HTMLIFrameElement>(
        'iframe[title="Private Discord credential"]',
      );
      if (
        event.origin === location.origin &&
        event.source === iframe?.contentWindow &&
        event.data?.type === "camel-byob-updated"
      )
        void api
          .list()
          .then((result) => {
            if (active) setIdentities(result);
          })
          .catch(() => {});
    };
    addEventListener("message", message);
    return () => {
      active = false;
      removeEventListener("message", message);
    };
  }, [projectId, csrf]);
  return (
    <section aria-label="Your Discord identity">
      <h3>Use your own Discord bot</h3>
      <p>
        Edit your verified bot’s name and avatar below, or use the Discord
        Developer Portal. Your Camel project name remains a separate label.
      </p>
      <p>
        Connect a bot you own, or an application where you are a team owner,
        admin or developer. Disconnecting stops Camel’s access; resetting the
        token in Discord revokes the credential everywhere.
      </p>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy} onClick={() => setEntry(api.privateEntry())}>
        Connect my Discord application
      </button>
      {entry && (
        <div>
          <iframe
            key={entry}
            title="Private Discord credential"
            src={entry}
            referrerPolicy="no-referrer"
            style={{ width: "100%", height: 370, border: "1px solid #ddd" }}
          />
          <button
            onClick={() => {
              setEntry(null);
              void run(refresh);
            }}
          >
            Close private form and refresh
          </button>
        </div>
      )}
      <label>
        Server ID{" "}
        <input
          value={guildId}
          onChange={(event) => setGuildId(event.target.value)}
          inputMode="numeric"
        />
      </label>
      <label>
        Channel ID{" "}
        <input
          value={channelId}
          onChange={(event) => setChannelId(event.target.value)}
          inputMode="numeric"
        />
      </label>
      <ul>
        {identities.map((identity) => (
          <li key={identity.identityId}>
            {identity.avatarUrl && (
              <img
                src={identity.avatarUrl}
                alt=""
                width="32"
                height="32"
                referrerPolicy="no-referrer"
              />
            )}{" "}
            <strong>{identity.displayName}</strong> — application{" "}
            {identity.applicationId}, {identity.status}
            <ByobProfile
              key={
                identity.identityId +
                ":" +
                identity.credentialGeneration +
                ":" +
                identity.displayName +
                ":" +
                identity.avatarUrl
              }
              identity={identity}
              disabled={busy}
              update={(input) => api.profile(identity.identityId, input)}
              refresh={refresh}
            />
            <button
              disabled={busy || identity.status !== "ready"}
              onClick={() =>
                void run(async () => {
                  const result = await api.readiness(
                    identity.identityId,
                    guildId,
                    channelId,
                  );
                  setReadiness((current) => ({
                    ...current,
                    [identity.identityId]: result,
                  }));
                })
              }
            >
              Check installation
            </button>
            {readiness[identity.identityId] && (
              <p>
                Installation: {readiness[identity.identityId].status}. Gateway:{" "}
                {readiness[identity.identityId].gatewayReady
                  ? "connected"
                  : "pending"}
                .{" "}
                {readiness[identity.identityId].installUrl && (
                  <a
                    href={readiness[identity.identityId].installUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Install this application in Discord
                  </a>
                )}
              </p>
            )}
            <button
              disabled={
                busy ||
                identity.status !== "ready" ||
                selectedIdentityId === identity.identityId ||
                !onSelected
              }
              onClick={() =>
                void run(async () => {
                  await onSelected?.(identity);
                })
              }
            >
              {selectedIdentityId === identity.identityId
                ? "Selected for this project"
                : "Use this verified identity"}
            </button>
            <button
              disabled={busy}
              onClick={() => setEntry(api.privateEntry(identity.identityId))}
            >
              Replace private token
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.disconnect(identity.identityId);
                  setReadiness({});
                  await refresh();
                })
              }
            >
              Disconnect
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.remove(identity.identityId);
                  setReadiness({});
                  await refresh();
                })
              }
            >
              Remove identity from Camel
            </button>
          </li>
        ))}
      </ul>
      <p>
        Removing an identity disconnects it and queues private credential
        cleanup. It does not delete your Discord application or project data.
      </p>
    </section>
  );
}
