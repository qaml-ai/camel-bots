import type { EventCapabilityView } from "../server/discord-event-support.ts";
import { useEffect, useRef, useState } from "react";
import { ByobIdentity } from "./ByobIdentity.tsx";
import {
  ManagedBindings,
  type ManagedBindingView,
} from "./ManagedBindings.tsx";
import type { RoutingIdentity } from "../server/discord-capabilities.ts";
export type DiscordFeatures = {
  byob: boolean;
  bindings: boolean;
  managedIdentity: boolean;
  guildAuthorization?: boolean;
  commands?: boolean;
};
type Selection = {
  selectedIdentityId: string | null;
  identity: RoutingIdentity | null;
  managedIdentity: RoutingIdentity | null;
};
// Metadata only. Credentials stay in ByobIdentity's isolated private document.
export function DiscordConnections({
  projectId,
  csrf,
  features,
}: {
  projectId: string;
  csrf: string;
  features: DiscordFeatures;
}) {
  const [selection, setSelection] = useState<Selection | null>(null),
    [bindings, setBindings] = useState<ManagedBindingView[]>([]),
    [capabilities, setCapabilities] = useState<EventCapabilityView>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [commandPlan, setCommandPlan] = useState<{
      bindingId: string;
      digest: string;
      root: string;
      topLevel?: boolean;
      manifest: { commands: { name: string; description: string }[] };
    } | null>(null);
  async function request<T>(suffix: string, body?: unknown): Promise<T> {
    const response = await fetch(`/api/bots/${projectId}/${suffix}`, {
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
      throw Error("Discord connections unavailable. Refresh and retry.");
    return response.json();
  }
  const currentContext = useRef({ projectId, csrf });
  currentContext.current = { projectId, csrf };
  async function refresh() {
    const [selected, connected] = await Promise.all([
      request<Selection>("discord-identity"),
      features.bindings
        ? request<{
            bindings: ManagedBindingView[];
            capabilities?: EventCapabilityView;
          }>("discord-bindings")
        : Promise.resolve({ bindings: [], capabilities: undefined }),
    ]);
    if (
      currentContext.current.projectId !== projectId ||
      currentContext.current.csrf !== csrf
    )
      return;
    setSelection(selected);
    setBindings(connected.bindings);
    setCapabilities(connected.capabilities);
    setCommandPlan(null);
  }
  useEffect(() => {
    let active = true;
    setSelection(null);
    setBindings([]);
    setCapabilities(undefined);
    setCommandPlan(null);
    setError("");
    void Promise.all([
      request<Selection>("discord-identity"),
      features.bindings
        ? request<{
            bindings: ManagedBindingView[];
            capabilities?: EventCapabilityView;
          }>("discord-bindings")
        : Promise.resolve({ bindings: [], capabilities: undefined }),
    ])
      .then(([selected, connected]) => {
        if (active) {
          setSelection(selected);
          setBindings(connected.bindings);
          setCapabilities(connected.capabilities);
        }
      })
      .catch(() => {
        if (active) setError("Discord connections are unavailable.");
      });
    return () => {
      active = false;
    };
  }, [projectId, csrf, features.bindings]);
  async function select(identityId: string) {
    setCapabilities(undefined);
    setCommandPlan(null);
    setBusy(true);
    setError("");
    try {
      await request("discord-identity", { identityId });
      await refresh();
    } catch {
      setError("Identity selection could not be saved. Refresh and retry.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Discord connections">
      <p role="status">
        {selection?.identity
          ? `Selected ${selection.identity.kind === "byob" ? "your own bot" : "platform bot"}: application ${selection.identity.applicationId}.`
          : "Select a verified Discord identity for this project."}
      </p>
      {error && <p role="alert">{error}</p>}
      {!features.byob && <p>Bring your own bot is pending setup.</p>}
      {!features.commands && <p>Slash commands are pending approval.</p>}
      {features.managedIdentity && selection?.managedIdentity && (
        <button
          disabled={busy || selection.managedIdentity.status !== "ready"}
          onClick={() => void select(selection.managedIdentity!.identityId)}
        >
          Use platform Discord bot
        </button>
      )}
      {features.byob && (
        <ByobIdentity
          key={projectId}
          projectId={projectId}
          csrf={csrf}
          selectedIdentityId={selection?.selectedIdentityId ?? undefined}
          onSelected={async (identity) => {
            await select(identity.identityId);
          }}
        />
      )}
      {features.guildAuthorization && (
        <p>
          Authorize your server access with Discord. Existing hosting enrollment
          is required; this connection does not add a hosting slot.
        </p>
      )}
      {features.bindings && (
        <ManagedBindings
          key={[
            projectId,
            selection?.selectedIdentityId ?? "none",
            selection?.identity?.credentialGeneration ?? 0,
            selection?.identity?.status ?? "pending",
          ].join(":")}
          identityKind={selection?.identity?.kind ?? "managed"}
          capabilities={capabilities}
          projectId={projectId}
          csrf={csrf}
          bindings={bindings}
          disabled={busy || !selection?.identity}
          onAuthorize={async (channels) => {
            if (features.guildAuthorization) {
              const authorization = await request<{ url: string }>(
                "discord-guild-authorization",
                channels,
              );
              window.location.assign(authorization.url);
              return;
            }
            const proof = await request("discord-bindings/proof", channels);
            await request("discord-bindings", proof);
            await refresh();
          }}
          onDisconnect={async (bindingId) => {
            await request("discord-bindings/disconnect", { bindingId });
            await refresh();
          }}
        />
      )}
      {features.commands && (
        <section aria-label="Slash command registration">
          <h3>Slash commands</h3>
          <p>
            Review commands from the active tested release before registering
            them in a connected server.
          </p>
          {bindings
            .filter(
              (binding) =>
                binding.state === "active" &&
                binding.usable &&
                (binding.expiresAt === null || binding.expiresAt > Date.now()),
            )
            .map((binding) => (
              <button
                key={binding.bindingId}
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  setError("");
                  void request<typeof commandPlan>("discord-commands/plan", {
                    bindingId: binding.bindingId,
                  })
                    .then(setCommandPlan)
                    .catch(() =>
                      setError(
                        "Commands could not be planned. Publish a tested release and authorize this connection first.",
                      ),
                    )
                    .finally(() => setBusy(false));
                }}
              >
                Review commands for server {binding.guildId}
              </button>
            ))}
          {commandPlan && (
            <div>
              <p>
                {commandPlan.topLevel
                  ? "Register top-level commands "
                  : `Register /${commandPlan.root} with `}
                {commandPlan.manifest.commands
                  .map((command) =>
                    commandPlan.topLevel ? `/${command.name}` : command.name,
                  )
                  .join(", ")}
                .
              </p>
              <button
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  setError("");
                  void request("discord-commands/register", {
                    bindingId: commandPlan.bindingId,
                    digest: commandPlan.digest,
                    confirm: true,
                  })
                    .then(async () => {
                      setCommandPlan(null);
                      await refresh();
                    })
                    .catch(() =>
                      setError(
                        "Registration could not be verified. Review the current release and connection before retrying.",
                      ),
                    )
                    .finally(() => setBusy(false));
                }}
              >
                Confirm command registration
              </button>
              <button disabled={busy} onClick={() => setCommandPlan(null)}>
                Cancel
              </button>
            </div>
          )}
        </section>
      )}
    </section>
  );
}
