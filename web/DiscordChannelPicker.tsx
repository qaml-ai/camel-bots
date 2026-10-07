import { useEffect, useId, useRef, useState } from "react";
export type DiscordChannelChoice = { guildId: string; channelIds: string[] };
type Item = { id: string; name: string };
export function DiscordChannelPicker({
  projectId,
  csrf,
  multiple = false,
  disabled = false,
  managed = false,
  onChange,
}: {
  projectId: string;
  csrf: string;
  multiple?: boolean;
  disabled?: boolean;
  managed?: boolean;
  onChange(value: DiscordChannelChoice | null): void;
}) {
  const [servers, setServers] = useState<Item[]>([]),
    [channels, setChannels] = useState<Item[]>([]),
    [guild, setGuild] = useState(""),
    [selected, setSelected] = useState<string[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [needsAuth, setNeedsAuth] = useState(false);
  const requestId = useRef(0),
    ids = useId(),
    onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  async function request(path: string, body?: unknown) {
    const response = await fetch(
      `/api/bots/${projectId}/discord-directory${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers:
          body === undefined
            ? {}
            : { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    if (!response.ok)
      throw Error(
        "Could not load Discord choices. Reload your servers; check that the bot is installed and can view and send in the channel.",
      );
    return response.json();
  }
  useEffect(() => {
    let active = true;
    ++requestId.current;
    setGuild("");
    setSelected([]);
    setChannels([]);
    setServers([]);
    setLoading(true);
    setError("");
    onChangeRef.current(null);
    void request("")
      .then((value) => {
        if (active) {
          setServers(value.servers);
          setNeedsAuth(value.authorizationRequired);
        }
      })
      .catch(() => {
        if (active) setError("Discord server selection is unavailable.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      ++requestId.current;
    };
  }, [projectId, csrf, managed]);
  async function chooseGuild(value: string) {
    const id = ++requestId.current;
    setGuild(value);
    setChannels([]);
    setSelected([]);
    onChangeRef.current(null);
    setError("");
    if (!value) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const result = await request(
        `/${value}/channels${managed ? "?managed=true" : ""}`,
      );
      if (id === requestId.current) setChannels(result.channels);
    } catch (e) {
      if (id === requestId.current) setError((e as Error).message);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }
  return (
    <div className="discord-picker">
      <button
        className="secondary"
        disabled={disabled || loading}
        onClick={() => {
          setLoading(true);
          setError("");
          void request("/authorize", {})
            .then((value) => window.location.assign(value.url))
            .catch(() => {
              setError("Discord authorization could not start.");
              setLoading(false);
            });
        }}
      >
        {needsAuth ? "Load my Discord servers" : "Refresh Discord servers"}
      </button>
      {needsAuth && (
        <p>
          Authorize access to your server list in Discord. Only servers you
          administer are shown.
        </p>
      )}
      <label htmlFor={ids + "server"}>Discord server</label>
      <select
        id={ids + "server"}
        value={guild}
        disabled={disabled || loading || !servers.length}
        onChange={(e) => void chooseGuild(e.target.value)}
      >
        <option value="">Choose a server</option>
        {servers.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
      <label htmlFor={ids + "channel"}>
        {multiple ? "Discord channels" : "Discord channel"}
      </label>
      <select
        id={ids + "channel"}
        multiple={multiple}
        value={multiple ? selected : (selected[0] ?? "")}
        disabled={disabled || loading || !guild || !channels.length}
        onChange={(e) => {
          const values = Array.from(e.target.selectedOptions)
            .map((o) => o.value)
            .filter(Boolean);
          if (values.length > 16) {
            setError("Choose up to 16 channels.");
            return;
          }
          setSelected(values);
          onChangeRef.current(
            values.length ? { guildId: guild, channelIds: values } : null,
          );
        }}
      >
        {!multiple && <option value="">Choose a channel</option>}
        {channels.map((c) => (
          <option key={c.id} value={c.id}>
            #{c.name}
          </option>
        ))}
      </select>
      {loading && <p role="status">Loading Discord choices…</p>}
      {!loading && !needsAuth && !error && servers.length === 0 && (
        <p>No servers with Manage Server or Administrator access were found.</p>
      )}
      {!loading && guild && channels.length === 0 && !error && (
        <p>
          No text channels are available. Install the bot in this server and
          allow View Channel and Send Messages, then refresh.
        </p>
      )}
      {managed && guild && !loading && channels.length === 0 && (
        <button
          className="secondary"
          disabled={disabled}
          onClick={() => {
            setLoading(true);
            setError("");
            void request("/install", { guildId: guild })
              .then((value) => window.location.assign(value.url))
              .catch(() => {
                setError(
                  "Bot installation could not start. Reload your servers and try again.",
                );
                setLoading(false);
              });
          }}
        >
          Install platform bot in this server
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
