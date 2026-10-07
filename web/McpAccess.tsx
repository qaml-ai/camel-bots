import React, { useEffect, useState } from "react";
type Grant = { id: string; name: string; scopes: string[]; expiresAt: number };
export function McpAccess({
  api,
  onClose,
  chatgptPlugin = false,
}: {
  api: (path: string, body?: unknown) => Promise<any>;
  onClose: () => void;
  chatgptPlugin?: boolean;
}) {
  const [grants, setGrants] = useState<Grant[]>([]),
    [name, setName] = useState("My MCP client"),
    [scopes, setScopes] = useState(["read"]),
    [ack, setAck] = useState(false),
    [token, setToken] = useState(""),
    [endpoint, setEndpoint] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let closed = false;
    api("mcp/grants")
      .then((data) => {
        if (!closed) {
          setGrants(data.grants);
          setEndpoint(data.endpoint);
        }
      })
      .catch(() => {
        if (!closed) setError("Unable to load MCP access");
      });
    return () => {
      closed = true;
    };
  }, []);
  useEffect(() => {
    if (!token) return;
    const timer = setTimeout(() => setToken(""), 60000);
    return () => clearTimeout(timer);
  }, [token]);
  async function mutate(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="agent-access-overlay">
      <section role="dialog" aria-modal="true" aria-label="Agent access">
        <h2>Agent access</h2>
        <p>
          Remote MCP clients can use the permissions you choose for one hour,
          while this sign-in remains active. Sign out or revoke access to stop
          new requests.
        </p>
        <p>
          Endpoint: <code>{endpoint}</code>
        </p>
        <p>
          Use an MCP client that supports a private Authorization header.
          {chatgptPlugin ? (
            <>
              {" "}
              For ChatGPT,{" "}
              <a href="/chatgpt/connect">connect with your account</a> and
              choose permissions on the separate consent page.
            </>
          ) : (
            " ChatGPT account connection is awaiting provider setup."
          )}
        </p>
        <label>
          Client name
          <input
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {[
          ["read", "Read bots and source"],
          ["write", "Create, edit and test bots"],
          ["build", "Build with model budget"],
          ["deploy", "Publish, stop and reconcile deployments"],
        ].map(([value, label]) => (
          <label key={value}>
            <input
              type="checkbox"
              checked={scopes.includes(value)}
              onChange={(e) =>
                setScopes(
                  e.target.checked
                    ? [...scopes, value]
                    : scopes.filter((s) => s !== value),
                )
              }
            />
            {label}
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
          />
          I authorize this client to access my bots with these permissions.
        </label>
        <button
          disabled={busy || !ack || !name.trim() || !scopes.length}
          onClick={() =>
            void mutate(async () => {
              setToken("");
              const result = await api("mcp/grants", {
                name,
                scopes,
                acknowledgeExternalAccess: true,
              });
              setToken(result.token);
              setAck(false);
              const data = await api("mcp/grants");
              setGrants(data.grants);
            })
          }
        >
          Create one-hour access
        </button>
        {token && (
          <label>
            Copy private access token now (hidden after one minute)
            <input
              readOnly
              type="password"
              value={token}
              autoComplete="off"
              onFocus={(e) => e.target.select()}
            />
            <button
              onClick={() =>
                void mutate(async () => {
                  await navigator.clipboard.writeText(token);
                })
              }
            >
              Copy access token
            </button>
          </label>
        )}
        <ul>
          {grants.map((grant) => (
            <li key={grant.id}>
              {grant.name} · {grant.scopes.join(", ")} · expires{" "}
              {new Date(grant.expiresAt).toLocaleTimeString()}{" "}
              <button
                disabled={busy}
                onClick={() =>
                  void mutate(async () => {
                    await api(`mcp/grants/${grant.id}/revoke`, {});
                    setToken("");
                    setGrants((await api("mcp/grants")).grants);
                  })
                }
              >
                Revoke {grant.name}
              </button>
            </li>
          ))}
        </ul>
        {error && <p role="alert">{error}</p>}
        <button disabled={busy} onClick={onClose}>
          Close agent access
        </button>
      </section>
    </div>
  );
}
