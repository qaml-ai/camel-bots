import {
  BotAlias,
  type EventSubscriptions,
} from "../server/discord-capabilities.ts";
import type { EventCapabilityView } from "../server/discord-event-support.ts";
import {
  DiscordEventSettings,
  emptyEventSubscriptions,
} from "./DiscordEventSettings.tsx";
import {
  DiscordChannelPicker,
  type DiscordChannelChoice,
} from "./DiscordChannelPicker.tsx";
import { useState } from "react";
import "./ManagedBindings.css";

export type ManagedBindingView = {
  bindingId: string;
  guildId: string;
  channelIds: string[];
  selector: string;
  defaultMessages: boolean;
  expiresAt: number | null;
  state: "active" | "revoked";
  usable?: boolean;
  commandRoot?: string;
  topLevelCommands?: string[];
};
type Selection = {
  alias?: string;
  events?: EventSubscriptions;
  guildId: string;
  channelIds: string[];
  defaultMessages: boolean;
};
export function ManagedBindings({
  bindings,
  onAuthorize,
  onDisconnect,
  disabled = false,
  projectId,
  csrf,
  identityKind = "managed",
  capabilities,
}: {
  projectId: string;
  csrf: string;
  identityKind?: "managed" | "byob";
  capabilities?: EventCapabilityView;
  bindings: ManagedBindingView[];
  onAuthorize: (selection: Selection) => Promise<void>;
  onDisconnect: (bindingId: string) => Promise<void>;
  disabled?: boolean;
}) {
  const [choice, setChoice] = useState<DiscordChannelChoice | null>(null),
    [defaultMessages, setDefault] = useState(true),
    [routing, setRouting] = useState({
      alias: "",
      events: { ...emptyEventSubscriptions },
    }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const validAlias =
    identityKind !== "managed" ||
    !routing.alias ||
    BotAlias.safeParse(routing.alias).success;
  async function authorize() {
    setError("");
    setBusy(true);
    try {
      if (!choice) throw Error("Choose a server and channels.");
      if (!validAlias) throw Error("Choose a valid, unreserved bot alias.");
      if (
        Object.entries(routing.events).some(
          ([key, enabled]) =>
            enabled &&
            !capabilities?.[key as keyof EventSubscriptions].available,
        )
      )
        throw Error("Choose only available events. Refresh the connection.");
      await onAuthorize({
        guildId: choice.guildId,
        channelIds: choice.channelIds,
        defaultMessages,
        ...(identityKind === "managed" && routing.alias
          ? { alias: routing.alias }
          : {}),
        ...(Object.values(routing.events).some(Boolean)
          ? { events: routing.events }
          : {}),
      });
    } catch (e) {
      setError(
        e instanceof Error && /^Use |^Choose /.test(e.message)
          ? e.message
          : "Discord connection could not be verified. Start again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="managed-bindings"
      aria-label="Managed Discord connections"
    >
      <h3>Discord servers and channels</h3>
      <p>
        Connect up to four servers. Each connection verifies your server access
        and the bot’s channel permissions.
      </p>
      <DiscordChannelPicker
        projectId={projectId}
        csrf={csrf}
        multiple
        disabled={disabled || busy}
        onChange={setChoice}
      />
      <label>
        <input
          type="checkbox"
          checked={defaultMessages}
          onChange={(e) => setDefault(e.target.checked)}
          disabled={disabled || busy}
        />{" "}
        Handle mentions without a project selector
      </label>
      <p>
        One project can handle unselected mentions in a channel. Other projects
        use their displayed selector or slash command.
      </p>
      <DiscordEventSettings
        identityKind={identityKind}
        alias={routing.alias}
        value={routing.events}
        capabilities={capabilities}
        disabled={disabled || busy}
        onChange={setRouting}
      />
      <button
        className="secondary"
        disabled={
          disabled ||
          busy ||
          !choice ||
          !validAlias ||
          bindings.filter(
            (b) =>
              b.state === "active" &&
              b.usable !== false &&
              (b.expiresAt === null || b.expiresAt > Date.now()),
          ).length >= 4
        }
        onClick={() => void authorize()}
      >
        {busy ? "Verifying…" : "Authorize server and channels"}
      </button>
      {error && <p role="alert">{error}</p>}
      <ul>
        {bindings.map((b) => (
          <li key={b.bindingId}>
            Server {b.guildId} · {b.channelIds.length} channels ·{" "}
            {b.state === "revoked"
              ? "Disconnected"
              : b.expiresAt !== null && b.expiresAt <= Date.now()
                ? "Authorization expired"
                : b.usable === false
                  ? "Needs authorization"
                  : b.expiresAt === null
                    ? "Authorized until disconnected"
                    : "Connected"}
            <br />
            Mention selector: <code>{b.selector}</code>
            {b.topLevelCommands?.length ? (
              <>
                {" "}
                · Slash commands:{" "}
                {b.topLevelCommands.map((name) => `/${name}`).join(", ")}
              </>
            ) : (
              b.commandRoot && (
                <>
                  {" "}
                  · Slash command: <code>/{b.commandRoot}</code>
                </>
              )
            )}
            <br />
            <button
              className="secondary"
              disabled={disabled || busy || b.state !== "active"}
              onClick={() => {
                setBusy(true);
                setError("");
                void onDisconnect(b.bindingId)
                  .catch(() =>
                    setError(
                      "Connection could not be disconnected. Try again.",
                    ),
                  )
                  .finally(() => setBusy(false));
              }}
            >
              Disconnect this connection
            </button>
          </li>
        ))}
      </ul>
      <p>
        Modals and scheduled events are not available in this release. Event
        subscriptions require an authorized connection.
      </p>
    </section>
  );
}
