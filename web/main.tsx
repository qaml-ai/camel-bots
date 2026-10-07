import { PlaygroundReset } from "./PlaygroundReset.tsx";
import { McpAccess } from "./McpAccess.tsx";
import { nativeModelContext, registerBuilderWebMcp } from "./builder-webmcp.ts";
import {
  DiscordChannelPicker,
  type DiscordChannelChoice,
} from "./DiscordChannelPicker.tsx";
import React, { useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import type { Bot } from "../server/domain";
import { isPublishRequest } from "../server/builder-intent.ts";
import "./style.css";
import {
  DiscordConnections,
  type DiscordFeatures,
} from "./DiscordConnections.tsx";
type Session = {
  csrf: string;
  builder: string;
  hosting: string;
  authMode: string;
  sourceWorkspace: string;
  connectorChoice: string;
  gatewayApplicationId?: string;
  enrollment?: boolean;
  discordFeatures?: DiscordFeatures;
};
function App() {
  const deletedIds = useRef(new Set<string>());
  const [agentAccess, setAgentAccess] = useState(false);
  const activeSession = useRef<string | null>(null);

  const [session, setSession] = useState<Session | null>(null),
    [auth, setAuth] = useState<{
      mode: string;
      publicAccess: boolean;
      builder: string;
    } | null>(null),
    [bots, setBots] = useState<Bot[]>([]),
    [bot, setBot] = useState<Bot | null>(null),
    [tab, setTab] = useState("playground"),
    [text, setText] = useState(""),
    [busy, setBusy] = useState(""),
    [error, setError] = useState(""),
    [password, setPassword] = useState(""),
    [preview, setPreview] = useState<any>(null),
    [sample, setSample] = useState("@Mochi hey there!"),
    [file, setFile] = useState("bot.js"),
    [code, setCode] = useState(""),
    [logs, setLogs] = useState<any[]>([]),
    [setup, setSetup] = useState(false),
    [channelChoice, setChannelChoice] = useState<
      (DiscordChannelChoice & { projectId: string }) | null
    >(null),
    [name, setName] = useState("Mochi"),
    [rollback, setRollback] = useState<string | null>(null),
    [deleteTarget, setDeleteTarget] = useState<{
      id: string;
      name: string;
    } | null>(null),
    [deleteName, setDeleteName] = useState(""),
    [deleting, setDeleting] = useState(false),
    [deletions, setDeletions] = useState<
      { id: string; name: string; status: string }[]
    >([]),
    [notice, setNotice] = useState("");
  activeSession.current = session?.csrf || null;
  useEffect(() => {
    if (!session) return;
    const context = nativeModelContext();
    if (!context) return;
    const csrf = session.csrf,
      controller = new AbortController();
    let registration: ReturnType<typeof registerBuilderWebMcp> | undefined;
    let closed = false;
    void fetch("/api/builder/tools", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw Error("Sign in to use browser tools");
        return response.json();
      })
      .then(({ tools }) => {
        if (closed) return;
        registration = registerBuilderWebMcp({
          context,
          tools,
          call: async (tool, input, signal) => {
            if (activeSession.current !== csrf)
              throw Error("Builder session changed");
            const response = await fetch(
              "/api/builder/tools/" + encodeURIComponent(tool),
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-CSRF-Token": csrf,
                },
                body: JSON.stringify(input),
                signal,
              },
            );
            const result = await response.json();
            if (!response.ok)
              throw Error(result.error || "Builder tool failed");
            return result;
          },
          onActivity: (name) =>
            setNotice(
              "Agent is using " +
                name.replace(/^camel_/, "").replaceAll("_", " "),
            ),
          onError: setError,
          onResult: async (result) => {
            await fetch("/api/bots", { signal: controller.signal })
              .then((response) => {
                if (!response.ok) throw Error("Session changed");
                return response.json();
              })
              .then((list) => {
                if (closed || activeSession.current !== csrf) return;
                setBots(
                  list.filter((item: Bot) => !deletedIds.current.has(item.id)),
                );
                const target =
                  result && typeof result === "object" && "id" in result
                    ? String(result.id)
                    : undefined;
                setBot(
                  (current) =>
                    list.find(
                      (item: Bot) => item.id === (target || current?.id),
                    ) || null,
                );
                if (result && typeof result === "object" && "actions" in result)
                  setPreview(result);
                if (
                  result &&
                  typeof result === "object" &&
                  "logs" in result &&
                  Array.isArray(result.logs)
                )
                  setLogs(result.logs);

                setNotice("Agent action completed. Your bots are up to date.");
              })
              .catch(() => {});
          },
        });
      })
      .catch(() => {});
    return () => {
      closed = true;
      controller.abort();
      registration?.dispose();
    };
  }, [session?.csrf]);
  async function api(path: string, body?: unknown, key?: string) {
    const r = await fetch("/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers:
        body === undefined
          ? {}
          : {
              "Content-Type": "application/json",
              "X-CSRF-Token": session?.csrf || "",
              "Idempotency-Key": key || crypto.randomUUID(),
            },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Request failed");
    return path === "bots" && Array.isArray(data)
      ? data.filter((b: Bot) => !deletedIds.current.has(b.id))
      : data;
  }
  async function run(label: string, fn: () => Promise<void>) {
    if (busy) return;
    setBusy(label);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function refresh() {
    const list = await api("bots");
    setBots(list);
    if (bot) setBot(list.find((b: Bot) => b.id === bot.id) || null);
    setDeletions(await api("deletions"));
  }
  async function removeBot(target: { id: string; name: string }) {
    if (deleting) return;
    setDeleting(true);
    setError("");
    try {
      const result = await api("bots/" + target.id + "/delete", {
        confirmName: target.name,
        acknowledgeRetention: true,
      });
      deletedIds.current.add(target.id);
      const list = await api("bots");
      setBots(list);
      setBot((current) => (current?.id === target.id ? null : current));
      setSetup(false);
      setDeleteTarget(null);
      setDeleteName("");
      setPreview(null);
      setLogs([]);
      setRollback(null);
      setDeletions(await api("deletions"));
      setNotice(
        result.status === "archived"
          ? "Bot removed and disconnected. Data and private source versions are retained; recovery needs operator help."
          : "Bot removed. Runtime disconnection is pending; retry below. Data is retained.",
      );
      history.replaceState(null, "", "/");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDeleting(false);
    }
  }
  useEffect(() => {
    api("auth/config")
      .then(setAuth)
      .catch(() =>
        setError("Sign-in configuration unavailable. Refresh to retry."),
      );
    api("session")
      .then(async (s) => {
        setSession(s);
        const list = await api("bots");
        setBots(list);
        setDeletions(await api("deletions"));
        const connected = new URLSearchParams(window.location.search).get(
          "connected",
        );
        if (connected) {
          const selected = list.find((b: Bot) => b.id === connected);
          if (selected) {
            setBot(selected);
            setSetup(true);
          }
          history.replaceState(null, "", "/");
        }
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    const reload = () => {
      void api("bots")
        .then((list) => {
          setBots(list);
          setBot((current) =>
            current ? list.find((b: Bot) => b.id === current.id) || null : null,
          );
        })
        .catch(() => {});
    };
    window.addEventListener("pageshow", reload);
    window.addEventListener("popstate", reload);
    return () => {
      window.removeEventListener("pageshow", reload);
      window.removeEventListener("popstate", reload);
    };
  }, [session?.csrf]);
  useEffect(() => {
    setCode(bot?.files[file] || "");
    setPreview(null);
  }, [bot?.id, bot?.updatedAt, file]);
  async function action(action: string, body: unknown = {}) {
    if (!bot) return;
    const data = await api("bots/" + bot.id + "/" + action, body);
    if (data.id && !deletedIds.current.has(data.id)) {
      setBot(data);
      setBots(await api("bots"));
    }
    return data;
  }
  async function send(value = text, allowDeployment = false) {
    if (!value.trim()) return;
    if (isPublishRequest(value) && !allowDeployment) {
      await run("Publishing", async () => {
        await action("publish");
        setText("");
        setTab("releases");
        setNotice("Published the tested release through the platform.");
      });
      return;
    }
    await run(
      allowDeployment ? "Building and deploying" : "Building",
      async () => {
        const updated = await action("chat", {
          text: value,
          ...(allowDeployment ? { allowDeployment: true } : {}),
        });
        setText("");
        if (allowDeployment && updated?.deployment?.state === "started") {
          setTab("releases");
          setNotice(
            "The builder published a tested release through the platform.",
          );
        }
      },
    );
  }
  if (!session)
    return (
      <div className="login">
        <div className="brand">
          <span>c</span> camel bots
        </div>
        <p className="eyebrow">A LITTLE CHARACTER FOR YOUR SERVER</p>
        <h1>
          Your idea.
          <br />
          Your Discord bot.
        </h1>
        <p>Describe what it does. Try it out. Give it a home.</p>
        {["oidc", "discord"].includes(auth?.mode || "") ? (
          <button
            disabled={!!busy}
            onClick={() =>
              void run("Signing in", async () => {
                const { url } = await api("auth/start", {});
                window.location.assign(url);
              })
            }
          >
            {auth?.mode === "discord"
              ? "Continue with Discord →"
              : "Sign in or create an account →"}
          </button>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run("Signing in", async () => {
                await api("login", { password });
                setSession(await api("session"));
                setBots(await api("bots"));
              });
            }}
          >
            <label>
              Owner password{" "}
              {auth?.mode === "local" && (
                <small>Leave blank for this local preview</small>
              )}
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
              />
            </label>
            <button disabled={!!busy || !auth}>Open workspace →</button>
          </form>
        )}
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        <small>
          {auth?.publicAccess
            ? auth.builder === "camelrun"
              ? "Sign in to build your own Discord bot"
              : "Public staging · sign in to create your own bots · fixture builder"
            : "Private local preview · no paid resources provisioned"}
        </small>
      </div>
    );
  return (
    <div className="shell">
      {agentAccess && (
        <McpAccess api={api} onClose={() => setAgentAccess(false)} />
      )}
      <aside>
        <div className="brand">
          <span>c</span> camel bots
        </div>
        <button
          className="new"
          onClick={() => {
            setBot(null);
            setSetup(false);
          }}
        >
          ＋ New bot
        </button>
        <p className="nav-label">YOUR LITTLE CREW</p>
        <nav>
          {bots.map((b) => (
            <button
              className={bot?.id === b.id ? "selected" : ""}
              key={b.id}
              onClick={() => {
                setBot(b);
                setSetup(false);
                setTab("playground");
              }}
            >
              <span className="bot-icon">✳</span>
              <span>
                {b.name}
                <small>
                  {b.deployment?.state === "started"
                    ? "Running"
                    : b.deployment?.state === "stopped"
                      ? "Stopped"
                      : "Draft"}
                </small>
              </span>
            </button>
          ))}
        </nav>
        <div className="aside-bottom">
          <div className="avatar">M</div>
          <span>
            Your workspace
            <small>
              {session.authMode === "local"
                ? "Local development"
                : "Private account"}
            </small>
          </span>
          <button
            aria-label="Sign out"
            onClick={() =>
              void run("Signing out", async () => {
                await api("logout", {});
                activeSession.current = null;
                setAgentAccess(false);
                setSession(null);
                setBot(null);
              })
            }
          >
            ↗
          </button>
        </div>
      </aside>
      <main>
        <div className="mobile-crew">
          {bots.map((b) => (
            <button
              className="secondary"
              key={b.id}
              onClick={() => {
                setBot(b);
                setSetup(false);
              }}
            >
              {b.name}
            </button>
          ))}
        </div>
        <header>
          <button className="secondary" onClick={() => setAgentAccess(true)}>
            Agent access
          </button>
          <div>
            Workspace <span>/</span> {bot?.name || "Create a bot"}
          </div>
          <div className="mode">
            <i />{" "}
            {session.builder === "fixture"
              ? "Fixture builder"
              : "camelRun connected"}{" "}
            ·{" "}
            {session.hosting === "mock" ? "simulated hosting" : "Linux gVisor"}
          </div>
          {bot && (
            <button
              className="secondary"
              disabled={deleting}
              onClick={() => {
                setDeleteTarget({ id: bot.id, name: bot.name });
                setDeleteName("");
              }}
            >
              Delete bot
            </button>
          )}
        </header>
        {notice && <p role="status">{notice}</p>}
        {deletions
          .filter((d) => d.status === "runtime-pending")
          .map((d) => (
            <div key={d.id} role="status">
              {d.name}: removed; runtime disconnection pending.{" "}
              <button disabled={deleting} onClick={() => void removeBot(d)}>
                Retry disconnection
              </button>
            </div>
          ))}
        {deleteTarget && (
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-title"
            className="delete-confirmation"
          >
            <h2 id="delete-title">Delete {deleteTarget.name}?</h2>
            <p>
              This removes the bot from your dashboard and stops its Discord
              connection. Bot data, private source versions and backups are
              retained with no automatic purge. Recovery requires operator help.
              Your Discord application is kept.
            </p>
            <p>
              Work already sent to Discord may complete. Retained data still
              counts toward storage capacity.
            </p>
            <label>
              Type the bot name to confirm
              <input
                aria-label="Bot name confirmation"
                value={deleteName}
                onChange={(e) => setDeleteName(e.target.value)}
                autoFocus
              />
            </label>
            <button
              disabled={deleting || deleteName !== deleteTarget.name}
              onClick={() => void removeBot(deleteTarget)}
            >
              Confirm deletion
            </button>
            <button
              className="secondary"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              Cancel deletion
            </button>
          </section>
        )}
        {error && (
          <div role="alert" className="error">
            {error}
            <button onClick={() => setError("")} aria-label="Dismiss error">
              ×
            </button>
          </div>
        )}
        {!bot ? (
          <section className="welcome">
            <div className="label">
              <i /> SMALL BOTS. BIG PERSONALITY.
            </div>
            <h1>
              Make your server
              <br />a little more <em>you.</em>
            </h1>
            <p>
              A welcome committee. A game night co-host. That one bot
              <br className="desktop" /> that keeps everyone coming back. Start
              with an idea.
            </p>
            <form
              className="create"
              onSubmit={(e) => {
                e.preventDefault();
                void run("Creating", async () => {
                  const b = await api("bots", { name });
                  setBot(b);
                  setBots(await api("bots"));
                });
              }}
            >
              <label>
                Give your bot a name
                <input
                  aria-label="Bot name"
                  value={name}
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Mochi"
                  required
                />
              </label>
              <button disabled={!!busy}>{busy || "Meet your bot"} →</button>
            </form>
            <div className="idea-grid">
              {[
                [
                  "✳",
                  "The friendly regular",
                  "Replies to mentions and remembers a running count.",
                ],
                [
                  "◇",
                  "Your own voice",
                  "Ask for a custom reply and shape its personality.",
                ],
                [
                  "↗",
                  "A home for your bot",
                  "Test a release, publish, and keep its data.",
                ],
              ].map(([icon, title, desc]) => (
                <div key={title}>
                  <b>{icon}</b>
                  <h3>{title}</h3>
                  <p>{desc}</p>
                </div>
              ))}
            </div>
            <p className="footnote">
              Local preview: open-ended generation needs a camelRun key. Hosting
              is simulated until approved.
            </p>
          </section>
        ) : (
          <>
            <div className="bot-heading">
              <div>
                <span className="eyebrow">YOUR BOT, TAKING SHAPE</span>
                <h2>
                  <span className="large-icon">✳</span>
                  {bot.name}
                  <span className="badge">
                    {bot.deployment?.state || "Draft"}
                  </span>
                </h2>
              </div>
              <button className="secondary" onClick={() => setSetup(!setup)}>
                ◎ Discord setup
              </button>
            </div>
            {setup && (
              <section className="setup">
                <h3>Give {bot.name} a Discord identity</h3>
                {(session.discordFeatures?.byob ||
                  session.discordFeatures?.bindings) && (
                  <DiscordConnections
                    key={bot.id}
                    projectId={bot.id}
                    csrf={session.csrf}
                    features={session.discordFeatures}
                  />
                )}
                {(!session.discordFeatures?.bindings || session.enrollment) && (
                  <>
                    <p>
                      {session.connectorChoice === "platform-managed"
                        ? "The platform manages the Discord connection. Connect a channel in a server you administer, then publish your bot. Your bot never receives the connection token."
                        : "The connector choice is pending: a bot you own or a managed Camel identity. No token is collected in chat or browser storage."}
                    </p>
                    {session.enrollment ? (
                      <>
                        {bot.connector.secretReady ? (
                          <p role="status">
                            Connected to your Discord channel. This bot keeps
                            its server, channel and saved data across releases.
                          </p>
                        ) : (
                          <p>
                            You need Manage Server or Administrator permission.
                            Discord will ask you to let the platform bot view
                            and send messages.
                          </p>
                        )}
                        {!bot.connector.secretReady && (
                          <DiscordChannelPicker
                            key={bot.id}
                            projectId={bot.id}
                            csrf={session.csrf}
                            managed
                            disabled={!!busy}
                            onChange={(choice) =>
                              setChannelChoice(
                                choice
                                  ? { ...choice, projectId: bot.id }
                                  : null,
                              )
                            }
                          />
                        )}
                        {!bot.connector.secretReady && (
                          <button
                            disabled={
                              !!busy ||
                              !channelChoice ||
                              channelChoice.projectId !== bot.id
                            }
                            onClick={() =>
                              void run("Connecting Discord", async () => {
                                const result = await action("connect-discord", {
                                  guildId: channelChoice!.guildId,
                                  channelId: channelChoice!.channelIds[0],
                                });
                                window.location.assign(result.url);
                              })
                            }
                          >
                            Connect Discord server →
                          </button>
                        )}
                        <button
                          className="secondary"
                          disabled={!!busy}
                          onClick={() =>
                            void run("Checking connection", async () => {
                              const connected = await api(
                                "bots/" + bot.id + "/discord",
                              );
                              setBot(connected);
                              setBots(await api("bots"));
                            })
                          }
                        >
                          Check connection
                        </button>
                      </>
                    ) : (
                      <ol>
                        <li>
                          {session.connectorChoice === "platform-managed"
                            ? "Authorize the platform bot in a Discord server you administer."
                            : "Create or select an application in the Discord developer portal."}
                        </li>
                        <li>
                          Authorize one server with only View Channel and Send
                          Messages permissions.
                        </li>
                        <li>
                          {session.connectorChoice === "platform-managed"
                            ? "Provide your bot project and target channel to the operator for verified enrollment. The platform already owns the connection token."
                            : "An operator adds the token privately in the trusted gateway after approval."}
                        </li>
                      </ol>
                    )}
                    <p className="footnote">
                      Mentions work with Guilds + GuildMessages intents. General
                      message content and arbitrary dependencies are outside
                      this first slice.
                    </p>
                  </>
                )}
                <button className="secondary" onClick={() => setSetup(false)}>
                  Back to building
                </button>
              </section>
            )}
            <div className="builder-grid">
              <section className="chat">
                <div className="panel-heading">
                  Build together <span>✦</span>
                </div>
                <div className="messages">
                  <div className="message assistant">
                    <div className="speaker">✳ {bot.name}’s builder</div>
                    <p>
                      Let’s give {bot.name} a first trick. I’ve started a
                      mention reply with a counter that remembers every hello.
                    </p>
                    <p>Describe a change, then try it in the playground.</p>
                  </div>
                  {bot.messages.map((m, i) => (
                    <div key={i} className={"message " + m.role}>
                      <div className="speaker">
                        {m.role === "user"
                          ? "You"
                          : m.role === "tool"
                            ? "✓ Project updated"
                            : "✳ Builder"}
                      </div>
                      <p>{m.text}</p>
                    </div>
                  ))}
                  {!bot.messages.length && (
                    <button
                      className="suggestion"
                      disabled={!!busy}
                      onClick={() =>
                        void send(
                          'Make a friendly mention counter with the reply "Hi {author}! Hello number {count}."',
                        )
                      }
                    >
                      Make it a friendly mention counter ↗
                    </button>
                  )}
                  {busy && (
                    <p className="working" role="status">
                      <i />
                      {busy}…
                    </p>
                  )}
                </div>
                <form
                  className="composer"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void send();
                  }}
                >
                  <textarea
                    aria-label="Describe your bot"
                    placeholder="What should your bot do?"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    maxLength={4000}
                    rows={3}
                  />
                  <div>
                    <small>Keep tokens out of chat</small>
                    <button
                      type="button"
                      className="secondary"
                      disabled={
                        !!busy ||
                        !text.trim() ||
                        (Boolean(session.enrollment) &&
                          !bot.connector.secretReady)
                      }
                      onClick={() => void send(text, true)}
                      title="Let the agent modify, test and publish this bot to its existing connected channel"
                    >
                      Build &amp; deploy
                    </button>
                    <button
                      disabled={!!busy || !text.trim()}
                      aria-label="Send message"
                    >
                      ↑
                    </button>
                  </div>
                </form>
              </section>
              <section className="workbench">
                <div className="tabs">
                  {["playground", "source", "releases"].map((t) => (
                    <button
                      className={tab === t ? "active" : ""}
                      onClick={() => setTab(t)}
                      key={t}
                    >
                      {t[0].toUpperCase() + t.slice(1)}
                    </button>
                  ))}
                </div>
                {tab === "playground" ? (
                  <div className="tab-content">
                    <div className="eyebrow">TRY BEFORE IT FLIES</div>
                    <h3>A tiny Discord rehearsal.</h3>
                    <p>
                      Send a simulated mention. Test data persists for this
                      project across messages and restarts. Nothing is posted to
                      Discord.
                    </p>
                    <div className="discord-preview">
                      <div className="channel">
                        # general <span>SIMULATED</span>
                      </div>
                      <div className="discord-msg">
                        <div className="avatar purple">M</div>
                        <div>
                          <strong>
                            Miguel <small>just now</small>
                          </strong>
                          <input
                            aria-label="Simulated message"
                            value={sample}
                            maxLength={4000}
                            onChange={(e) => setSample(e.target.value)}
                          />
                        </div>
                      </div>
                      {preview && (
                        <div className="discord-msg">
                          <div className="avatar green">✳</div>
                          <div>
                            <strong>
                              {bot.name} <span className="bot-tag">APP</span>
                            </strong>
                            <p>
                              {preview.actions[0]?.text ||
                                "No reply for this event."}
                            </p>
                            <small>Persistent project test data</small>
                          </div>
                        </div>
                      )}
                    </div>
                    <button
                      className="secondary full"
                      disabled={!!busy}
                      onClick={() =>
                        void run("Simulating", async () =>
                          setPreview(
                            await action("simulate", {
                              version: 1,
                              kind: "discord.message",
                              guildId:
                                bot.connector.guildId || "1556799757756661770",
                              id: crypto.randomUUID(),
                              channelId: "general",
                              author: "Miguel",
                              text: sample,
                              mentioned: sample.includes("@"),
                            }),
                          ),
                        )
                      }
                    >
                      ▷ Send test message
                    </button>
                    <PlaygroundReset
                      key={bot.id}
                      name={bot.name}
                      busy={!!busy}
                      reset={async () => {
                        let success = false;
                        await run("Resetting test data", async () => {
                          const result = await action("reset-playground", {
                            confirmProjectId: bot.id,
                          });
                          setPreview(null);
                          setNotice(
                            "Test data reset. Previous data retained for recovery: " +
                              result.recoveryId,
                          );
                          success = true;
                        });
                        return success;
                      }}
                    />
                    <div className="test-box">
                      <div>
                        <h4>Release checks</h4>
                        <p>Test your current source before publishing.</p>
                      </div>
                      <button
                        className="secondary"
                        disabled={!!busy}
                        onClick={() =>
                          void run("Testing", async () => {
                            await action("test");
                          })
                        }
                      >
                        Run checks
                      </button>
                    </div>
                    {bot.test && (
                      <div className="checks">
                        {bot.test.cases.map((c) => (
                          <div key={c.name}>
                            <span className={c.passed ? "pass" : "fail"}>
                              {c.passed ? "✓" : "×"}
                            </span>
                            <div>
                              {c.name}
                              <small>{c.detail}</small>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="limits">
                      150 ms / event · 128 MB container · native SQLite · 2
                      replies / event
                    </div>
                  </div>
                ) : tab === "source" ? (
                  <div className="tab-content source">
                    <p>
                      {bot.workspace
                        ? "Source workspace. Releases freeze a private package."
                        : "Persistent source. Each release freezes a copy."}
                    </p>
                    {!bot.workspace &&
                      session.sourceWorkspace !== "disabled" && (
                        <>
                          <button
                            className="secondary"
                            disabled={!!busy}
                            onClick={() =>
                              void run("Copying source", async () => {
                                await action("source-workspace", {
                                  acknowledgeSourceCopy: true,
                                });
                              })
                            }
                          >
                            Use source workspace
                          </button>
                          <p className="footnote">
                            Copy these files into a source workspace. Existing
                            releases and bot data stay available.{" "}
                            {session.sourceWorkspace === "local"
                              ? "This preview uses a local synthetic volume."
                              : "Creates a private camelRun source volume."}
                          </p>
                        </>
                      )}
                    {bot.workspace && (
                      <p className="footnote">
                        {bot.workspace.status === "ready"
                          ? `${bot.sourceRelease?.fileCount || 0} files in the last immutable package`
                          : "Source migration needs operator reconciliation."}
                      </p>
                    )}
                    <div className="file-tabs">
                      {Object.keys(bot.files).map((f) => (
                        <button
                          className={f === file ? "active" : ""}
                          key={f}
                          onClick={() => setFile(f)}
                        >
                          {f}
                        </button>
                      ))}
                    </div>
                    <textarea
                      aria-label="Source code"
                      spellCheck={false}
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                    />
                    <button
                      disabled={!!busy || code === bot.files[file]}
                      onClick={() =>
                        void run("Saving", async () => {
                          if (bot.workspace)
                            await action("source-file", {
                              path: file,
                              text: code,
                              version: bot.sourceVersions?.[file] || 0,
                            });
                          else
                            await action("files", {
                              files: { ...bot.files, [file]: code },
                            });
                        })
                      }
                    >
                      Save source
                    </button>
                    <p className="footnote">
                      Worker JavaScript/TypeScript in pinned workerd inside
                      gVisor. Static relative project imports are supported. No
                      Node APIs, network, or dependency installation.
                    </p>
                  </div>
                ) : (
                  <div className="tab-content">
                    <div className="eyebrow">SHIP WITH A SAFETY NET</div>
                    <h3>A home for every version.</h3>
                    <p>
                      Each bot has private native Durable Object SQLite and a
                      bounded event sandbox. Code rollback keeps the current
                      database.
                    </p>
                    <div className="hosting-card">
                      <span>✳</span>
                      <div>
                        <strong>
                          {bot.deployment?.state === "started"
                            ? "Running"
                            : bot.deployment?.state === "stopped"
                              ? "Stopped"
                              : "Ready when you are"}
                        </strong>
                        <small>
                          {session.hosting === "mock"
                            ? "Local simulation · no cloud resources"
                            : "Linux gVisor · event driven"}
                        </small>
                      </div>
                    </div>
                    <button
                      className="full"
                      disabled={
                        !!busy ||
                        !bot.test?.passed ||
                        (Boolean(session.enrollment) &&
                          !bot.connector.secretReady)
                      }
                      onClick={() =>
                        void run("Publishing", async () => {
                          await action("publish");
                        })
                      }
                    >
                      {session.hosting === "mock"
                        ? "Publish simulated release"
                        : "Publish to runner"}{" "}
                      ↗
                    </button>
                    {session.enrollment && !bot.connector.secretReady && (
                      <button
                        className="secondary"
                        onClick={() => setSetup(true)}
                      >
                        Connect Discord before publishing
                      </button>
                    )}
                    {bot.deploymentAttempt && (
                      <button
                        disabled={!!busy}
                        onClick={() =>
                          void run("Reconciling", async () => {
                            await action("reconcile");
                          })
                        }
                      >
                        Reconcile uncertain release
                      </button>
                    )}
                    {bot.deployment && (
                      <div className="runtime-actions">
                        <button
                          className="secondary"
                          disabled={!!busy}
                          onClick={() =>
                            void run("Stopping", async () => {
                              await action("stop");
                            })
                          }
                        >
                          Stop bot
                        </button>
                        <button
                          className="secondary"
                          disabled={!!busy}
                          onClick={() =>
                            void run("Refreshing", async () => {
                              const r = await api(
                                "bots/" + bot.id + "/runtime",
                              );
                              setLogs(r.logs);
                              await refresh();
                            })
                          }
                        >
                          Refresh status & logs
                        </button>
                      </div>
                    )}
                    <div className="versions">
                      {[...bot.versions].reverse().map((v, i) => (
                        <div key={v.id}>
                          <div>
                            <strong>Version {bot.versions.length - i}</strong>
                            <small>
                              {v.hash.slice(0, 10)} ·{" "}
                              {new Date(v.createdAt).toLocaleTimeString()}
                            </small>
                          </div>
                          <button
                            className="secondary"
                            disabled={!!busy}
                            onClick={() => setRollback(v.id)}
                          >
                            Redeploy
                          </button>
                        </div>
                      ))}
                    </div>
                    {rollback && (
                      <div className="rollback">
                        <strong>Redeploy this code?</strong>
                        <p>
                          The current counter and data stay. Code expecting an
                          older data shape can fail. Only schema 1 is supported.
                        </p>
                        <button
                          disabled={!!busy}
                          onClick={() =>
                            void run("Redeploying", async () => {
                              await action("publish", {
                                version: rollback,
                                acknowledgeData: true,
                              });
                              setRollback(null);
                            })
                          }
                        >
                          Keep data & redeploy
                        </button>
                        <button
                          className="secondary"
                          onClick={() => setRollback(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                    {logs.length > 0 && (
                      <pre className="logs">
                        {logs.map((l) => l.at + " " + l.text).join("\n")}
                      </pre>
                    )}
                    <p className="footnote">
                      Persistent hosting needs an owner-approved deployment
                      allowance. Billing integration is pending.
                    </p>
                  </div>
                )}
              </section>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
