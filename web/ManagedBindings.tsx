import { useState } from "react";
import "./ManagedBindings.css";

export type ManagedBindingView = {
  bindingId: string;
  guildId: string;
  channelIds: string[];
  selector: string;
  defaultMessages: boolean;
  expiresAt: number;
  state: "active" | "revoked";
  usable?: boolean;
  commandRoot?: string;
};
type Selection = {
  guildId: string;
  channelIds: string[];
  defaultMessages: boolean;
};
export function ManagedBindings({
  bindings,
  onAuthorize,
  onDisconnect,
  disabled = false,
}: {
  bindings: ManagedBindingView[];
  onAuthorize: (selection: Selection) => Promise<void>;
  onDisconnect: (bindingId: string) => Promise<void>;
  disabled?: boolean;
}) {
  const [links, setLinks] = useState(""),
    [defaultMessages, setDefault] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function authorize() {
    setError("");
    setBusy(true);
    try {
      const rows = links
        .split(/\s+/)
        .filter(Boolean)
        .map((link) => {
          const url = new URL(link),
            m = url.pathname.match(/^\/channels\/(\d{17,20})\/(\d{17,20})\/?$/);
          if (
            url.origin !== "https://discord.com" ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            !m
          )
            throw Error("Use Discord server channel links.");
          return { guildId: m[1], channelId: m[2] };
        });
      if (
        !rows.length ||
        rows.length > 16 ||
        rows.some((r) => r.guildId !== rows[0].guildId) ||
        new Set(rows.map((r) => r.channelId)).size !== rows.length
      )
        throw Error(
          "Choose up to 16 different channels in one server per connection.",
        );
      await onAuthorize({
        guildId: rows[0].guildId,
        channelIds: rows.map((r) => r.channelId),
        defaultMessages,
      });
      setLinks("");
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
      <label>
        Channel links{" "}
        <textarea
          aria-label="Discord channel links"
          value={links}
          onChange={(e) => setLinks(e.target.value)}
          disabled={disabled || busy}
          placeholder="https://discord.com/channels/server/channel"
        />
      </label>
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
      <button
        className="secondary"
        disabled={
          disabled ||
          busy ||
          bindings.filter(
            (b) =>
              b.state === "active" &&
              b.usable !== false &&
              b.expiresAt > Date.now(),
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
              : b.expiresAt <= Date.now()
                ? "Authorization expired"
                : b.usable === false
                  ? "Needs authorization"
                  : "Connected"}
            <br />
            Mention selector: <code>{b.selector}</code>
            {b.commandRoot && (
              <>
                {" "}
                · Slash command: <code>/{b.commandRoot}</code>
              </>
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
        Buttons, modals, DMs and scheduled events are not available in this
        release.
      </p>
    </section>
  );
}
