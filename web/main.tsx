import {
  saveSetupDraft,
  clearSetupDraft,
  takeSetupDraft,
  type SetupDraft,
} from "./setup-draft.ts";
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
import {
  draftOnly,
  deploymentLabel,
  confirmedRelease,
  commandState,
  commandOutcome,
} from "./conversation.ts";
import { isPublishRequest } from "../server/builder-intent.ts";
import "./style.css";
import {
  DiscordConnections,
  type DiscordFeatures,
} from "./DiscordConnections.tsx";
type Session = {
  csrf: string;
  owner: string;
  builder: string;
  hosting: string;
  authMode: string;
  sourceWorkspace: string;
  connectorChoice: string;
  gatewayApplicationId?: string;
  enrollment?: boolean;
  discordFeatures?: DiscordFeatures;
  chatgptPlugin?: boolean;
};
type ConversationRun = {
  projectId: string;
  text: string;
  key: string;
  at: string;
  status: "working" | "done" | "failed";
  summary: string;
  stopping?: boolean;
};
function App() {
  const selectedId = useRef<string | null>(null);
  const drafts = useRef<Record<string, string>>({});
  const running = useRef<ConversationRun | null>(null);
  const creating = useRef(false);
  // A lost creation response must replay the same request, never create again.
  const creationAttempt = useRef<{
    csrf: string;
    body: { name: string };
    key: string;
    operationId: string;
  } | null>(null);
  const intentRevision = useRef(0);
  const liveResumeIntent = useRef<SetupDraft | null>(null);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const detailsTrigger = useRef<HTMLButtonElement>(null);
  const detailsClose = useRef<HTMLButtonElement>(null);
  const [conversation, setConversation] = useState<ConversationRun | null>(
    null,
  );
  const [details, setDetails] = useState(false);
  const [resumeIntent, setResumeIntent] = useState<SetupDraft | null>(null);
  function updateResumeIntent(value: SetupDraft | null) {
    liveResumeIntent.current = value;
    setResumeIntent(value);
  }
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
  const operationBusy = Boolean(busy || conversation?.status === "working");
  activeSession.current = session?.csrf || null;
  selectedId.current = bot?.id || null;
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
    if (busy || running.current) return;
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
    setBot((current) =>
      current ? list.find((b: Bot) => b.id === current.id) || null : null,
    );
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
      clearSetupDraft();
      updateResumeIntent(null);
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
        const list = await api("bots");
        setBots(list);
        setDeletions(await api("deletions"));
        const connected = new URLSearchParams(window.location.search).get(
          "connected",
        );
        const saved = new URLSearchParams(window.location.search).get("bot");
        if (saved && !connected)
          setBot(list.find((b: Bot) => b.id === saved) || null);
        if (connected) {
          const selected = list.find((b: Bot) => b.id === connected);
          if (selected) {
            setBot(selected);
            setSetup(!selected.connector.secretReady);
            const draft = takeSetupDraft(s.csrf, s.owner, selected.id);
            if (draft && selected.owner === s.owner) {
              drafts.current[selected.id] = draft.text;
              setText(draft.text);
              if (draft.authorized) updateResumeIntent(draft);
            }
          }
          history.replaceState(
            null,
            "",
            selected ? "?bot=" + selected.id : "/",
          );
        }
        setSession(s);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    const reload = () => {
      ++intentRevision.current;
      updateResumeIntent(null);
      setDetails(false);
      setSetup(false);
      const destination = new URLSearchParams(location.search).get("bot");
      selectedId.current = destination;
      setText(drafts.current[destination || "new"] || "");
      void api("bots")
        .then((list) => {
          setBots(list);
          setBot(
            () =>
              list.find(
                (b: Bot) =>
                  b.id === new URLSearchParams(location.search).get("bot"),
              ) || null,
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
  function updateText(value: string) {
    ++intentRevision.current;
    updateResumeIntent(null);
    drafts.current[bot?.id || "new"] = value;
    setText(value);
  }
  function selectBot(next: Bot | null, push = true) {
    if (creating.current) return;
    ++intentRevision.current;
    updateResumeIntent(null);
    drafts.current[bot?.id || "new"] = text;
    setText(drafts.current[next?.id || "new"] || "");
    selectedId.current = next?.id || null;
    setBot(next);
    setSetup(false);
    setDetails(false);
    setError("");
    setNotice("");
    setPreview(null);
    setLogs([]);
    setRollback(null);
    if (push) history.pushState(null, "", next ? "?bot=" + next.id : "/");
  }
  useEffect(() => {
    if (!details) return;
    detailsClose.current?.focus();
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setDetails(false);
        detailsTrigger.current?.focus();
      }
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [details]);
  useEffect(() => {
    messagesEnd.current?.scrollIntoView({ block: "nearest" });
  }, [bot?.messages.length, conversation?.summary]);
  useEffect(() => {
    const resize = () =>
      messagesEnd.current?.scrollIntoView({ block: "nearest" });
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    if (conversation?.status !== "working") return;
    const csrf = session?.csrf;
    let closed = false;
    const timer = window.setInterval(() => {
      void api("bots")
        .then((list: Bot[]) => {
          if (closed || activeSession.current !== csrf) return;
          setBots(list);
          const updated = list.find(
            (item) => item.id === conversation.projectId,
          );
          if (updated && selectedId.current === updated.id) setBot(updated);
        })
        .catch(() => {});
    }, 1500);
    return () => {
      closed = true;
      window.clearInterval(timer);
    };
  }, [conversation?.status, conversation?.projectId, session?.csrf]);
  useEffect(() => {
    if (
      !bot ||
      bot.deployment?.state !== "started" ||
      commandState(bot) !== "pending"
    )
      return;
    const id = bot.id,
      csrf = session?.csrf;
    let closed = false,
      checking = false;
    const check = async () => {
      if (checking || document.hidden || running.current) return;
      checking = true;
      try {
        const receipt = await api("bots/" + id + "/runtime");
        if (
          closed ||
          activeSession.current !== csrf ||
          selectedId.current !== id ||
          !receipt.deployment
        )
          return;
        const updated = { ...bot, deployment: receipt.deployment };
        setBot((current) =>
          current?.id === id
            ? { ...current, deployment: receipt.deployment }
            : current,
        );
        setBots((list) =>
          list.map((item) =>
            item.id === id ? { ...item, deployment: receipt.deployment } : item,
          ),
        );
        setConversation((current) =>
          current?.projectId === id && current.status === "done"
            ? {
                ...current,
                summary:
                  commandOutcome(updated) ||
                  (confirmedRelease(updated)
                    ? updated.deployment.mode === "mock"
                      ? "Simulated release ready. Nothing was deployed to Discord."
                      : "Live. Your tested change is running."
                    : current.summary),
              }
            : current,
        );
      } catch {
        /* Keep pending truthful; manual status refresh remains available. */
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void check(), 3000);
    return () => {
      closed = true;
      window.clearInterval(timer);
    };
  }, [
    bot?.id,
    bot?.deployment?.version,
    bot && commandState(bot),
    bot?.test?.hash,
    bot?.sourceRelease?.packageHash,
    conversation?.status,
    session?.csrf,
  ]);
  async function action(action: string, body: unknown = {}) {
    if (!bot) return;
    const data = await api("bots/" + bot.id + "/" + action, body);
    if (data.id && !deletedIds.current.has(data.id)) {
      if (selectedId.current === data.id) setBot(data);
      setBots(await api("bots"));
    }
    return data;
  }
  async function send(
    value = text,
    retry?: ConversationRun,
    resumed?: SetupDraft,
  ) {
    if (!value.trim() || running.current || creating.current || busy) return;
    let target = retry ? bots.find((item) => item.id === retry.projectId) : bot;
    const csrf = session?.csrf;
    let creationOperationId: string | undefined;
    if (!target) {
      if (retry) return;
      creating.current = true;
      setBusy("Creating your bot");
      setError("");
      try {
        if (!creationAttempt.current || creationAttempt.current.csrf !== csrf)
          creationAttempt.current = {
            csrf: csrf!,
            body: { name: name.trim() || "Mochi" },
            key: crypto.randomUUID(),
            operationId: crypto.randomUUID(),
          };
        const attempt = creationAttempt.current;
        target = await api("bots", attempt.body, attempt.key);
        if (activeSession.current !== csrf) return;
        creationOperationId = attempt.operationId;
        creationAttempt.current = null;
        setBots((list) => [
          ...list.filter((item) => item.id !== target!.id),
          target!,
        ]);
        setBot(target!);
        selectedId.current = target!.id;
        drafts.current[target!.id] = value;
        history.replaceState(null, "", "?bot=" + target!.id);
      } catch (e) {
        setError((e as Error).message);
        return;
      } finally {
        creating.current = false;
        setBusy("");
      }
    }
    const project = target!;
    const publishOnly = isPublishRequest(value);
    const allowDeployment =
      !draftOnly(value) && (resumed ? resumed.allowDeployment : true);
    const operationId =
      retry?.key ||
      resumed?.operationId ||
      creationOperationId ||
      crypto.randomUUID();
    if (
      (publishOnly || allowDeployment) &&
      (session?.enrollment || session?.builder === "camelrun") &&
      !project.connector.secretReady
    ) {
      setText(value);
      updateResumeIntent({
        projectId: project.id,
        owner: session!.owner,
        csrf: session!.csrf,
        text: value,
        at: Date.now(),
        operationId,
        allowDeployment,
        authorized: true,
      });
      setSetup(true);
      setNotice(
        "Connect Discord once, then send your idea. No model run has started.",
      );
      return;
    }
    if (project.deploymentAttempt) {
      setDetails(true);
      setTab("releases");
      setError(
        "Check the pending deployment before sending another change. Reconcile it in Details.",
      );
      return;
    }
    const job: ConversationRun = {
      projectId: project.id,
      text: value,
      key: operationId,
      at: retry?.at || new Date().toISOString(),
      status: "working",
      summary: publishOnly
        ? "Publishing the tested release…"
        : allowDeployment
          ? "The agent is editing, testing, and publishing your change…"
          : "The agent is editing your draft…",
    };
    running.current = job;
    setConversation({ ...job });
    setError("");
    setNotice("");
    try {
      const updated: Bot = await api(
        "bots/" + project.id + "/" + (publishOnly ? "publish" : "chat"),
        publishOnly
          ? {}
          : {
              text: value,
              ...(allowDeployment ? { allowDeployment: true } : {}),
            },
        job.key,
      );
      if (activeSession.current !== csrf || deletedIds.current.has(project.id))
        return;
      setBots(await api("bots"));
      if (selectedId.current === project.id) {
        setBot(updated);
        setText((current) => (current === job.text ? "" : current));
      }
      if (drafts.current[project.id] === job.text)
        drafts.current[project.id] = "";
      const confirmed =
        confirmedRelease(updated) && (publishOnly || allowDeployment);
      setConversation({
        ...job,
        status: "done",
        summary: confirmed
          ? updated.deployment?.mode === "mock"
            ? "Simulated release ready. Nothing was deployed to Discord."
            : job.stopping
              ? "The release was confirmed before stopping finished. Your bot is Live."
              : "Live. Your tested change is running."
          : commandOutcome(updated)
            ? commandOutcome(updated)
            : job.stopping
              ? "Agent stopped. Check saved changes in Details; work already sent may have finished."
              : allowDeployment
                ? "Changes saved. A deployment was not confirmed. Review the agent’s reply before retrying."
                : "Draft saved. Your changes are unpublished.",
      });
    } catch (e) {
      if (activeSession.current !== csrf || deletedIds.current.has(project.id))
        return;
      setConversation({
        ...job,
        status: "failed",
        summary: job.stopping
          ? "Stop requested. Check saved changes and deployment status before retrying."
          : (e as Error).message,
      });
      await api("bots")
        .then((list: Bot[]) => {
          setBots(list);
          if (selectedId.current === project.id)
            setBot(list.find((item) => item.id === project.id) || null);
        })
        .catch(() => {});
    } finally {
      running.current = null;
    }
  }
  useEffect(() => {
    if (
      !resumeIntent ||
      !bot?.connector.secretReady ||
      bot.id !== resumeIntent.projectId ||
      session?.csrf !== resumeIntent.csrf ||
      session?.owner !== resumeIntent.owner ||
      bot.owner !== resumeIntent.owner ||
      busy ||
      running.current
    )
      return;
    updateResumeIntent(null);
    if (Date.now() - resumeIntent.at < 10 * 60 * 1000)
      void send(resumeIntent.text, undefined, resumeIntent);
  }, [resumeIntent, bot?.id, bot?.connector.secretReady, session?.csrf, busy]);
  async function interrupt() {
    const job = running.current;
    if (!job || job.stopping) return;
    job.stopping = true;
    setConversation({ ...job, summary: "Requesting a stop…" });
    try {
      await api("bots/" + job.projectId + "/interrupt", {});
      if (running.current === job)
        setConversation({
          ...job,
          summary:
            "Stop requested; work already sent may finish. Waiting for the agent…",
        });
    } catch (e) {
      job.stopping = false;
      if (running.current === job)
        setConversation({
          ...job,
          summary: "Could not request a stop: " + (e as Error).message,
        });
    }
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
            disabled={operationBusy}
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
            <button disabled={operationBusy || !auth}>Open workspace →</button>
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
        <McpAccess
          api={api}
          chatgptPlugin={session.chatgptPlugin}
          onClose={() => setAgentAccess(false)}
        />
      )}
      <aside>
        <div className="brand">
          <span>c</span> camel bots
        </div>
        <button
          className="new"
          onClick={() => {
            selectBot(null);
          }}
        >
          ＋ New bot
        </button>
        <p className="nav-label">YOUR BOTS</p>
        <nav>
          {bots.map((b) => (
            <button
              className={bot?.id === b.id ? "selected" : ""}
              key={b.id}
              onClick={() => {
                selectBot(b);
              }}
            >
              <span className="bot-icon">✳</span>
              <span>
                {b.name}
                <small>{deploymentLabel(b)}</small>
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
        </div>
      </aside>
      <main>
        <div className="mobile-crew">
          {bots.map((b) => (
            <button
              className="secondary"
              key={b.id}
              onClick={() => {
                selectBot(b);
              }}
            >
              {b.name}
            </button>
          ))}
        </div>
        <header>
          <div className="workspace-title">
            {bot?.name || "New conversation"}
          </div>
          {session.builder === "fixture" || session.hosting === "mock" ? (
            <div className="mode">
              {session.builder === "fixture" && "Fixture builder"}
              {session.builder === "fixture" &&
                session.hosting === "mock" &&
                " · "}
              {session.hosting === "mock" && "simulated hosting"}
            </div>
          ) : (
            <div className="mode">Your private bot workspace</div>
          )}
          {bot && (
            <button
              className="secondary"
              ref={detailsTrigger}
              aria-expanded={details}
              onClick={() => setDetails(!details)}
            >
              Details
            </button>
          )}
          <details className="workspace-menu">
            <summary aria-label="Workspace options">•••</summary>
            <div>
              <button
                className="secondary"
                onClick={() => setAgentAccess(true)}
              >
                Agent access
              </button>
              <button
                className="secondary"
                disabled={!!running.current || operationBusy}
                onClick={() =>
                  void run("Signing out", async () => {
                    await api("logout", {});
                    clearSetupDraft();
                    ++intentRevision.current;
                    updateResumeIntent(null);
                    creationAttempt.current = null;
                    activeSession.current = null;
                    setSession(null);
                    setBot(null);
                    setAgentAccess(false);
                  })
                }
              >
                Sign out
              </button>
            </div>
          </details>
        </header>
        {notice && (
          <p className="notice" role="status">
            {notice}
          </p>
        )}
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
            <div className="label">FROM AN IDEA TO YOUR DISCORD SERVER</div>
            <h1>
              What should your
              <br />
              <em>bot do?</em>
            </h1>
            <p>
              Tell the agent. It will write the code, test it, and bring your
              bot to life.
            </p>
            <form
              className="create conversation-create"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <label className="name-field">
                Bot name{" "}
                <input
                  aria-label="Bot name"
                  value={name}
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Mochi"
                />
              </label>
              <textarea
                aria-label="Describe your bot"
                placeholder="A friendly bot that welcomes people and remembers every hello…"
                value={text}
                maxLength={4000}
                rows={4}
                onChange={(e) => updateText(e.target.value)}
              />
              <div className="create-footer">
                <small>
                  Send lets the agent edit, test, and publish this bot.
                  <br />
                  Say “draft only” to keep changes unpublished.
                </small>
                <button
                  aria-label="Send message"
                  disabled={
                    operationBusy ||
                    conversation?.status === "working" ||
                    !text.trim()
                  }
                >
                  Send <span aria-hidden="true">↑</span>
                </button>
              </div>
            </form>
            <div className="starter-ideas">
              {[
                "A friendly mention counter",
                "A game night co-host",
                "A welcome bot with its own personality",
              ].map((idea) => (
                <button
                  key={idea}
                  className="suggestion"
                  onClick={() => updateText(idea)}
                >
                  {idea}
                </button>
              ))}
            </div>
            {session.builder === "fixture" && (
              <p className="footnote">
                Fixture preview supports mention counters and quoted replies.
                Hosting is simulated.
              </p>
            )}
          </section>
        ) : (
          <>
            <div className="bot-heading">
              <div>
                <span className="eyebrow">ONE IDEA AT A TIME</span>
                <h2>
                  <span className="large-icon">✳</span>
                  {bot.name}
                  <span className="badge">{deploymentLabel(bot)}</span>
                </h2>
              </div>
              {session.enrollment && !bot.connector.secretReady && (
                <button className="secondary" onClick={() => setSetup(!setup)}>
                  Connect Discord
                </button>
              )}
            </div>
            {setup && (
              <section className="setup">
                <h3>Connect {bot.name} to Discord</h3>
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
                            disabled={operationBusy}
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
                              operationBusy ||
                              !channelChoice ||
                              channelChoice.projectId !== bot.id
                            }
                            onClick={() =>
                              void run("Connecting Discord", async () => {
                                const revision = intentRevision.current,
                                  intent = liveResumeIntent.current,
                                  projectId = bot.id,
                                  csrf = session.csrf;
                                const result = await action("connect-discord", {
                                  guildId: channelChoice!.guildId,
                                  channelId: channelChoice!.channelIds[0],
                                });
                                if (
                                  selectedId.current !== projectId ||
                                  activeSession.current !== csrf ||
                                  intentRevision.current !== revision ||
                                  liveResumeIntent.current !== intent
                                )
                                  return;
                                saveSetupDraft({
                                  projectId,
                                  csrf: session.csrf,
                                  text,
                                  owner: session.owner,
                                  operationId:
                                    resumeIntent?.operationId ||
                                    crypto.randomUUID(),
                                  allowDeployment:
                                    resumeIntent?.allowDeployment || false,
                                  authorized: Boolean(
                                    resumeIntent &&
                                    resumeIntent.text === text &&
                                    resumeIntent.projectId === bot.id &&
                                    resumeIntent.csrf === session.csrf &&
                                    resumeIntent.owner === session.owner &&
                                    Date.now() - resumeIntent.at <
                                      10 * 60 * 1000,
                                  ),
                                  at: resumeIntent?.at || Date.now(),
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
                          disabled={operationBusy}
                          onClick={() =>
                            void run("Checking connection", async () => {
                              const connected = await api(
                                "bots/" + bot.id + "/discord",
                              );
                              if (selectedId.current === connected.id)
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
                  </>
                )}
                <button className="secondary" onClick={() => setSetup(false)}>
                  Back to conversation
                </button>
              </section>
            )}
            <div className="builder-grid">
              <section className="chat">
                <div className="panel-heading">
                  Conversation <span>✦</span>
                </div>
                <div className="messages">
                  <div className="message assistant">
                    <div className="speaker">✳ {bot.name}’s builder</div>
                    <p>
                      Tell me what you want {bot.name} to do. I’ll take care of
                      the code, checks, and release.
                    </p>
                    <p>You can keep shaping it here, one message at a time.</p>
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
                      {m.role === "tool" ? (
                        <details className="tool-detail">
                          <summary>Project activity</summary>
                          <p>{m.text}</p>
                        </details>
                      ) : (
                        <p>{m.text}</p>
                      )}
                    </div>
                  ))}
                  {!bot.messages.length && (
                    <button
                      className="suggestion"
                      disabled={operationBusy}
                      onClick={() =>
                        void send(
                          'Make a friendly mention counter with the reply "Hi {author}! Hello number {count}."',
                        )
                      }
                    >
                      Make it a friendly mention counter ↗
                    </button>
                  )}
                  {conversation?.projectId === bot.id &&
                    !bot.messages.some(
                      (m) =>
                        m.role === "user" &&
                        m.text === conversation.text &&
                        m.at >= conversation.at,
                    ) && (
                      <div className="message user">
                        <div className="speaker">You</div>
                        <p>{conversation.text}</p>
                      </div>
                    )}
                  {conversation?.projectId === bot.id && (
                    <div
                      className={"conversation-status " + conversation.status}
                      role={
                        conversation.status === "failed" ? "alert" : "status"
                      }
                    >
                      <div className="speaker">
                        {conversation.status === "working"
                          ? "✦ Agent is working"
                          : conversation.status === "failed"
                            ? "Needs attention"
                            : "✓ Update"}
                      </div>
                      <p>{conversation.summary}</p>
                      {conversation.status === "working" && (
                        <button
                          className="secondary"
                          disabled={conversation.stopping}
                          onClick={() => void interrupt()}
                        >
                          {conversation.stopping ? "Stopping…" : "Stop agent"}
                        </button>
                      )}
                      {conversation.status === "failed" &&
                        !conversation.stopping &&
                        !bot.deploymentAttempt && (
                          <button
                            className="secondary"
                            disabled={operationBusy || !!running.current}
                            onClick={() =>
                              void send(conversation.text, conversation)
                            }
                          >
                            Retry
                          </button>
                        )}
                      {(bot.deploymentAttempt || commandOutcome(bot)) && (
                        <button
                          className="secondary"
                          onClick={() => {
                            setDetails(true);
                            setTab("releases");
                          }}
                        >
                          Check deployment
                        </button>
                      )}
                    </div>
                  )}
                  {busy && (
                    <p className="working" role="status">
                      <i />
                      {busy}…
                    </p>
                  )}
                  <div ref={messagesEnd} />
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
                    onChange={(e) => updateText(e.target.value)}
                    maxLength={4000}
                    rows={3}
                  />
                  <div>
                    <small>
                      {draftOnly(text)
                        ? "Draft only · changes stay unpublished"
                        : "Send lets the agent edit, test, and publish this bot."}
                      <br />
                      Say “draft only” to keep changes unpublished.
                    </small>
                    <button
                      disabled={
                        operationBusy ||
                        conversation?.status === "working" ||
                        !text.trim()
                      }
                      aria-label="Send message"
                    >
                      Send <span aria-hidden="true">↑</span>
                    </button>
                  </div>
                </form>
              </section>
              {details && (
                <section className="workbench" aria-label="Bot details">
                  <div className="details-heading">
                    <h3>Details</h3>
                    <button
                      className="secondary"
                      onClick={() => setDetails(false)}
                      ref={detailsClose}
                      aria-label="Close details"
                    >
                      ×
                    </button>
                  </div>
                  <div className="detail-actions">
                    <button
                      className="secondary"
                      onClick={() => {
                        setSetup(true);
                        setDetails(false);
                      }}
                    >
                      Discord setup
                    </button>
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
                  </div>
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
                        project across messages and restarts. Nothing is posted
                        to Discord.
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
                        disabled={operationBusy}
                        onClick={() =>
                          void run("Simulating", async () =>
                            setPreview(
                              await action("simulate", {
                                version: 1,
                                kind: "discord.message",
                                guildId:
                                  bot.connector.guildId ||
                                  "1556799757756661770",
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
                        busy={operationBusy}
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
                          disabled={operationBusy}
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
                              disabled={operationBusy}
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
                        disabled={operationBusy || code === bot.files[file]}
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
                        gVisor. Static relative project imports are supported.
                        No Node APIs, network, or dependency installation.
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
                              ? deploymentLabel(bot)
                              : bot.deployment?.state === "stopped"
                                ? "Stopped"
                                : "Ready when you are"}
                          </strong>
                          {commandOutcome(bot) && (
                            <p className="command-status" role="status">
                              {commandOutcome(bot)}
                            </p>
                          )}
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
                          operationBusy ||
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
                          disabled={operationBusy}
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
                            disabled={operationBusy}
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
                            disabled={operationBusy}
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
                              disabled={operationBusy}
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
                            older data shape can fail. Only schema 1 is
                            supported.
                          </p>
                          <button
                            disabled={operationBusy}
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
              )}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
