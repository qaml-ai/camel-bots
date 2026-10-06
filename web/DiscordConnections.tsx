import { useEffect, useState } from "react";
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
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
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
  async function refresh() {
    setSelection(await request<Selection>("discord-identity"));
    if (features.bindings)
      setBindings(
        (await request<{ bindings: ManagedBindingView[] }>("discord-bindings"))
          .bindings,
      );
  }
  useEffect(() => {
    let active = true;
    setSelection(null);
    setBindings([]);
    setError("");
    void Promise.all([
      request<Selection>("discord-identity"),
      features.bindings
        ? request<{ bindings: ManagedBindingView[] }>("discord-bindings")
        : Promise.resolve({ bindings: [] }),
    ])
      .then(([selected, connected]) => {
        if (active) {
          setSelection(selected);
          setBindings(connected.bindings);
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
      {features.bindings && (
        <ManagedBindings
          bindings={bindings}
          disabled={busy || !selection?.identity}
          onAuthorize={async (channels) => {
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
    </section>
  );
}
