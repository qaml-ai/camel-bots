// Throwaway Discord-style UI prototype for camel-bots. Fake data only: no
// server, camelRun or Discord calls. Design notes live in docs/discord-ui.md.
import {
  StrictMode,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import camel from "./camel.svg";
import { Icon, type IconName } from "./icons.tsx";
import {
  type Activity,
  type Behavior,
  type Bot,
  type Card,
  type CardState,
  type ChatItem,
  type CommandSpec,
  type Component,
  type DashTab,
  type AppChoice,
  type DiscordBot,
  type Draft,
  type EventIcon,
  type FlowStep,
  type Found,
  type Look,
  type Modal,
  type PgMessage,
  type Reply,
  type Settings,
  type State,
  COMMANDS,
  ICONS,
  MAX_DISCORD_BOTS,
  PORTAL,
  SCHEDULES,
  SERVERS,
  SHARED,
  SHARED_NAME,
  USER,
  channelLink,
  commandText,
  dotFor,
  editInDiscord,
  freeDiscordBots,
  inDiscord,
  iso,
  missingServers,
  needsToken,
  newDraft,
  ownBot,
  publishText,
  seed,
  slugName,
  statusText,
  talkLines,
  testChannel,
  uid,
  usedBy,
  whereText,
} from "./data.ts";
import {
  type Step,
  type TestInput,
  type TokenTarget,
  askForToken,
  builderTurn,
  fakeAppId,
  addAppToServer,
  applyLook,
  cardAction,
  connectOwnApp,
  connected,
  createFromDraft,
  deleteBot,
  disconnectApp,
  discordNameProblem,
  findBot,
  logEvent,
  looksLikeToken,
  markRevoked,
  mentionPattern,
  mentions,
  needsMessages,
  newNameProblem,
  patchBot,
  publishNow,
  removeChannel,
  renameBot,
  renameProblem,
  resetTestData,
  rollbackTo,
  setPaused,
  suggestBot,
  switchApp,
  takenLooks,
  testTurn,
  tokenAccepted,
  tokenize,
  waitText,
} from "./script.ts";
import { PICTURES, pictureSrc } from "./pictures.ts";
import "./style.css";

type Actions = {
  s: State;
  set: (f: (s: State) => State) => void;
  run: (steps: Step[]) => void;
  home: () => void;
  openBot: (id: string, tab?: DashTab) => void;
  focusBot: (id: string | null) => void;
  // "Try it": the side panel, or full screen on phones.
  tryBot: (id: string) => void;
  // "Build" (and other ways to change a bot): the chat with this bot
  // focused, its test channel beside it, and "@mochi " ready in the box.
  build: (id: string, ask?: string) => void;
  compose: (text: string, botId?: string) => void;
  card: (itemId: string, action: string, arg?: string) => void;
  modal: (m: Modal) => void;
  connect: (bot: Bot, cardId?: string) => void;
  test: (botId: string, input: TestInput) => void;
  askToken: (t: TokenTarget, hint?: boolean) => void;
  tokenPasted: () => void;
  // The create flow ("+", and a brand-new user's first screen).
  startNew: (patch?: Partial<Draft>) => void;
  draft: (patch: Partial<Draft>) => void;
  create: (d: Draft) => void;
  // "Use my own app" for a bot that exists: the flow's connect step.
  ownApp: (botId: string) => void;
  connectOwn: (botId: string, f: Found) => void;
  toast: (text: string) => void;
};
const Ctx = createContext<Actions>(null!);
const useApp = () => useContext(Ctx);
const accent = (color: string) => ({ "--accent": color }) as CSSProperties;

const dayKey = (at: string) => new Date(at).toDateString();
const fmtTime = (at: string) =>
  new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const fmtDay = (at: string) =>
  new Date(at).toLocaleDateString([], {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
const fmtShort = (at: string) =>
  new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
function fmtStamp(at: string) {
  const d = new Date(at);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === new Date().toDateString())
    return `Today at ${fmtTime(at)}`;
  if (d.toDateString() === yesterday.toDateString())
    return `Yesterday at ${fmtTime(at)}`;
  return `${d.toLocaleDateString([], { month: "numeric", day: "numeric", year: "2-digit" })}, ${fmtTime(at)}`;
}
function ago(at: string) {
  const min = Math.round((Date.now() - new Date(at).getTime()) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}
const minutesApart = (a: string, b: string) =>
  Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 60000;

function App() {
  const [s, setS] = useState<State>(() =>
    seed({
      demo: true,
      discord: "works",
      token: "content",
      scenario: "returning",
    }),
  );
  const timers = useRef<number[]>([]);
  const lanes = useRef<Record<string, number>>({});
  const play = (steps: Step[], lane: string) => {
    let t = Math.max(0, (lanes.current[lane] ?? 0) - Date.now());
    for (const st of steps) {
      t += st.wait;
      timers.current.push(window.setTimeout(() => setS(st.apply), t));
    }
    lanes.current[lane] = Date.now() + t;
  };
  const reset = (settings: Settings) => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    lanes.current = {};
    setS(seed(settings));
  };
  useEffect(() => {
    if (!s.toast) return;
    const t = window.setTimeout(
      () => setS((st) => ({ ...st, toast: null })),
      3200,
    );
    return () => clearTimeout(t);
  }, [s.toast]);

  const actions: Actions = {
    s,
    set: setS,
    run: (steps) => play(steps, "card"),
    home: () => setS((st) => ({ ...st, view: { kind: "home" } })),
    openBot: (id, tab = "activity") =>
      setS((st) => ({ ...st, view: { kind: "bot", botId: id, tab } })),
    focusBot: (id) => setS((st) => ({ ...st, focus: id, panel: true })),
    tryBot: (id) =>
      setS((st) => ({
        ...st,
        view: { kind: "home" },
        focus: id,
        pinned: st.pinned && st.pinned !== id ? null : st.pinned,
        panel: true,
        phoneTry: window.matchMedia("(max-width: 900px)").matches,
      })),
    build: (id, ask) =>
      setS((st) => {
        const b = findBot(st, id);
        if (!b) return st;
        // `ask`: a request ready to send ("/roll is failing, can you fix
        // it?"), after the mention.
        const bare = `@${b.name}`;
        const mention = `${bare} ` + (ask ?? "");
        const draft = (st.drafts.home ?? "").trim();
        // A draft about another bot is kept for that bot (it comes back
        // when you build it again); a draft about no bot gets the mention
        // in front.
        const other = st.bots.find(
          (o) => o.id !== id && draft.startsWith(`@${o.name}`),
        );
        const drafts = { ...st.drafts };
        if (other) drafts["home:" + other.id] = draft;
        let keptFor = other?.name;
        let kept: string | undefined;
        if (ask) {
          // A ready request replaces the box; what you were writing is
          // kept for this bot, for later.
          if (!other && draft && draft !== bare) {
            drafts["home:" + id] = draft;
            keptFor = b.name;
          }
          drafts.home = mention;
        } else {
          kept = drafts["home:" + id];
          delete drafts["home:" + id];
          drafts.home = kept
            ? kept
            : draft.startsWith(mention.trim())
              ? draft
              : other || !draft
                ? mention
                : mention + draft;
        }
        return {
          ...st,
          view: { kind: "home" },
          focus: id,
          pinned: st.pinned && st.pinned !== id ? null : st.pinned,
          panel: true,
          phoneTry: false,
          drafts,
          focusTick: st.focusTick + 1,
          composerCaret: kept ? null : mention.length,
          glowTick: st.glowTick + 1,
          toast: keptFor
            ? {
                id: uid(),
                text: `Your draft for ${keptFor} is kept for later`,
              }
            : st.toast,
        };
      }),
    compose: (text, botId) =>
      setS((st) => ({
        ...st,
        view: { kind: "home" },
        focus: botId ?? st.focus,
        panel: true,
        drafts: { ...st.drafts, home: text },
        focusTick: st.focusTick + 1,
        composerCaret: null,
      })),
    card: (itemId, action, arg) => {
      const item = s.chat.find((i) => i.id === itemId);
      const c = item?.kind === "card" ? item.card : undefined;
      const bot =
        c && "botId" in c && c.botId ? findBot(s, c.botId) : undefined;
      if (c?.type === "connect" && action === "connect" && bot)
        return actions.connect(bot, itemId);
      if (c?.type === "delete" && action === "delete" && bot)
        return setS((st) => ({
          ...st,
          modal: { kind: "delete", botId: bot.id },
        }));
      if (c?.type === "switch" && action === "switch" && bot)
        return setS((st) => ({
          ...st,
          modal: {
            kind: "connect",
            botId: bot.id,
            start: "app",
            switching: true,
          },
        }));
      play(cardAction(s, itemId, action, arg), "card");
    },
    modal: (m) => setS((st) => ({ ...st, modal: m })),
    connect: (bot, cardId) => {
      const broken = needsToken(s, bot);
      if (broken)
        return actions.askToken({
          purpose: "replace",
          botId: bot.id,
          discordBotId: broken.id,
        });
      setS((st) => ({
        ...st,
        modal: { kind: "connect", botId: bot.id, cardId, start: "pick" },
      }));
    },
    test: (botId, input) => play(testTurn(s, botId, input), "pg:" + botId),
    askToken: (t, hint) => {
      setS((st) => ({ ...st, view: { kind: "home" }, modal: null }));
      play(askForToken(s, t, { hint }), "card");
    },
    tokenPasted: () => {
      const bot = s.focus ? findBot(s, s.focus) : undefined;
      const broken = bot && needsToken(s, bot);
      actions.askToken(
        bot && !bot.app && !bot.channels.length
          ? { purpose: "new", botId: bot.id }
          : bot && broken
            ? { purpose: "replace", botId: bot.id, discordBotId: broken.id }
            : { purpose: "add" },
        true,
      );
    },
    startNew: (patch) =>
      setS((st) => ({
        ...st,
        modal: null,
        view: { kind: "new", draft: newDraft(patch) },
      })),
    draft: (patch) =>
      setS((st) =>
        st.view.kind === "new"
          ? {
              ...st,
              view: { kind: "new", draft: { ...st.view.draft, ...patch } },
            }
          : st,
      ),
    create: (d) => {
      const plan = createFromDraft(s, d);
      setS((st) => ({
        ...st,
        view: { kind: "home" },
        focus: plan.bot.id,
        pinned: null,
        panel: true,
      }));
      play(plan.steps, "builder");
    },
    ownApp: (botId) =>
      setS((st) => ({
        ...st,
        modal: null,
        view: {
          kind: "new",
          draft: newDraft({ step: "connect", app: "own", botId }),
        },
      })),
    connectOwn: (botId, f) => play(connectOwnApp(s, botId, f), "own:" + botId),
    toast: (text) => setS((st) => ({ ...st, toast: { id: uid(), text } })),
  };

  const sendHome = (raw: string) => {
    const text = tokenize(s.bots, raw.trim());
    const target = mentions(text)[0];
    setS((st) => ({
      ...st,
      focus: target && findBot(st, target) ? target : st.focus,
      drafts: { ...st.drafts, home: "" },
      chat: [
        ...st.chat,
        { id: uid(), at: iso(), kind: "text", from: "you", text },
      ],
    }));
    play(builderTurn(s, text), "builder");
  };

  const viewBot = s.view.kind === "bot" ? findBot(s, s.view.botId) : undefined;
  const modal = s.modal;
  const modalBot =
    modal && "botId" in modal ? findBot(s, modal.botId) : undefined;
  const close = () => setS((st) => ({ ...st, modal: null }));
  return (
    <Ctx.Provider value={actions}>
      <div className="app">
        <PrototypeStrip onReset={reset} />
        <div
          className={
            "body" +
            (s.view.kind === "new" ? " in-flow" : "") +
            (s.phoneTry ? " phone-try" : "")
          }
        >
          {s.signedOut ? (
            <SignedOut />
          ) : s.view.kind === "new" && !s.bots.length ? (
            <CreateFlow draft={s.view.draft} />
          ) : (
            <>
              <Rail />
              {viewBot && s.view.kind === "bot" ? (
                <BotPage bot={viewBot} tab={s.view.tab} />
              ) : s.view.kind === "new" ? (
                <CreateFlow draft={s.view.draft} />
              ) : (
                <HomeChat onSend={sendHome} />
              )}
            </>
          )}
        </div>
        {modal?.kind === "connect" && modalBot && (
          <ConnectModal
            key={modal.botId + modal.start}
            bot={modalBot}
            start={modal.start}
            switching={modal.switching}
            onClose={close}
            onNewOwn={() => actions.ownApp(modal.botId)}
            onSwitch={(app) =>
              setS((st) => {
                const own = st.discordBots.find((d) => d.id === app);
                return logEvent(
                  switchApp(st, modal.botId, app),
                  "connect",
                  `switched <@${modal.botId}> to ${own ? `Discord app **${own.name}**` : `the ${SHARED_NAME} app`}`,
                  "you",
                );
              })
            }
            onDone={(app, guild, channel) =>
              play(
                connected(s, {
                  botId: modal.botId,
                  cardId: modal.cardId,
                  app,
                  guild,
                  channel,
                }),
                "card",
              )
            }
          />
        )}
        {modal?.kind === "delete" && modalBot && (
          <DeleteModal
            bot={modalBot}
            onClose={close}
            onDelete={() => play(deleteBot(s, modalBot.id), "card")}
          />
        )}
        {modal?.kind === "compare" && (
          <ModalFrame title="Camel's app or your own?" onClose={close} wide>
            <IdentityCompare />
          </ModalFrame>
        )}
        {s.toast && (
          <div className="toast" role="status" key={s.toast.id}>
            {s.toast.text}
          </div>
        )}
      </div>
    </Ctx.Provider>
  );
}

/* ---------- shared bits ---------- */

function BuilderAvatar({ size = 40 }: { size?: number }) {
  return (
    <span
      className="avatar builder-avatar"
      style={{ width: size, height: size }}
    >
      <img src={camel} alt="" />
    </span>
  );
}
function BotAvatar({ bot, size = 40 }: { bot: Look; size?: number }) {
  const pic = pictureSrc(bot.picture);
  if (pic)
    return (
      <span
        className="avatar bot-avatar pic"
        style={{ width: size, height: size }}
      >
        <img src={pic} alt="" />
      </span>
    );
  return (
    <span
      className="avatar bot-avatar"
      style={{
        width: size,
        height: size,
        background: bot.color,
        fontSize: size * 0.52,
      }}
    >
      {bot.emoji}
    </span>
  );
}
// The shared Discord app every bot's messages come from: the camel mark on
// a white disc, as in the rail.
const CamelMark = ({ size = 40 }: { size?: number }) => (
  <BuilderAvatar size={size} />
);
function UserAvatar({ size = 40 }: { size?: number }) {
  return (
    <span
      className="avatar user-avatar"
      style={{
        width: size,
        height: size,
        background: USER.color,
        fontSize: size * 0.42,
      }}
    >
      {USER.name[0].toUpperCase()}
    </span>
  );
}
function ServerIcon({ name, size = 32 }: { name: string; size?: number }) {
  const initials = name
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .slice(0, 2);
  return (
    <span
      className="avatar server-icon"
      style={{
        width: size,
        height: size,
        background: SERVERS[name]?.color ?? "#34353b",
        fontSize: size * 0.38,
      }}
    >
      {initials}
    </span>
  );
}
const AppTag = () => <span className="app-tag">APP</span>;
const Talk = ({ text }: { text: string }) => (
  <code className="talk">{text}</code>
);
function StatusDot({ bot }: { bot: Bot }) {
  const { s } = useApp();
  const kind = dotFor(bot, s);
  return kind ? (
    <span className={"status-dot " + kind} aria-hidden="true" />
  ) : null;
}
// Status, and "Unpublished changes" only when there are some, as one
// small line.
function StatusLine({ bot }: { bot: Bot }) {
  const { s } = useApp();
  const dot = dotFor(bot, s);
  return (
    <span className="status-line">
      <span className="status-text">
        {dot && <span className={"status-dot " + dot} />}
        {statusText(bot, s)}
      </span>
      {bot.released !== undefined && bot.changes && (
        <span className="chip pending">{publishText(bot)}</span>
      )}
    </span>
  );
}
function DemoPill() {
  const { s } = useApp();
  if (!s.settings.demo) return null;
  return (
    <span className="demo-pill" tabIndex={0} aria-describedby="demo-tip">
      Demo mode
      <span className="demo-tip" id="demo-tip" role="tooltip">
        camel-builder gives sample replies, test channels run fake bots, and
        nothing is really put on Discord.
      </span>
    </span>
  );
}
function DemoNote({ children }: { children: ReactNode }) {
  const { s } = useApp();
  return s.settings.demo ? <p className="demo-note">{children}</p> : null;
}
type BtnKind =
  "primary" | "secondary" | "success" | "danger" | "danger-outline" | "link";
function Btn({
  kind = "secondary",
  icon,
  small,
  className,
  children,
  ...rest
}: {
  kind?: BtnKind;
  icon?: IconName;
  small?: boolean;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      className={
        "btn " +
        kind +
        (small ? " small" : "") +
        (className ? " " + className : "")
      }
      {...rest}
    >
      {icon && <Icon name={icon} size={16} />}
      {children}
    </button>
  );
}
function LinkBtn({
  href,
  children,
  kind = "secondary",
  small,
  onClick,
}: {
  href: string;
  children: ReactNode;
  kind?: BtnKind;
  small?: boolean;
  onClick?: () => void;
}) {
  return (
    <a
      className={"btn " + kind + (small ? " small" : "")}
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={onClick}
    >
      {children}
      <Icon name="external" size={14} />
    </a>
  );
}
function Rich({ text }: { text: string }) {
  const app = useApp();
  const parts = text.split(/(<@[\w-]+>|<#[\w-]+>|\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <>
      {parts.map((p, i) => {
        if (p.startsWith("<@") || p.startsWith("<#")) {
          const id = p.slice(2, -1);
          const bot = findBot(app.s, id);
          const name =
            bot?.name ??
            app.s.gone.find((g) => g.id === id)?.name ??
            "deleted-bot";
          if (!bot)
            return (
              <span key={i} className="mention gone" title="Deleted">
                {p.startsWith("<@") ? "@" + name : "#" + testChannel({ name })}
              </span>
            );
          return p.startsWith("<@") ? (
            <button
              key={i}
              className="mention"
              onClick={() => app.build(bot.id)}
              title={`Change ${bot.name} with camel-builder`}
            >
              @{bot.name}
            </button>
          ) : (
            <button
              key={i}
              className="mention"
              onClick={() => app.tryBot(bot.id)}
              title={`${bot.name}'s test channel`}
            >
              #{testChannel(bot)}
            </button>
          );
        }
        if (p.startsWith("**"))
          return <strong key={i}>{p.slice(2, -2)}</strong>;
        if (p.startsWith("`")) return <code key={i}>{p.slice(1, -1)}</code>;
        return p;
      })}
    </>
  );
}

type Person = {
  name: string;
  avatar: ReactNode;
  app?: boolean;
  onClick?: () => void;
};
function Message({
  who,
  at,
  grouped,
  children,
}: {
  who: Person;
  at: string;
  grouped: boolean;
  children: ReactNode;
}) {
  return (
    <div className={"msg" + (grouped ? " grouped" : "")}>
      <div className="msg-gutter">
        {grouped ? (
          <time className="msg-hover-time">{fmtTime(at)}</time>
        ) : (
          <button
            className="msg-avatar"
            onClick={who.onClick}
            tabIndex={-1}
            aria-hidden="true"
          >
            {who.avatar}
          </button>
        )}
      </div>
      <div className="msg-body">
        {!grouped && (
          <div className="msg-head">
            <button className="msg-name" onClick={who.onClick}>
              {who.name}
            </button>
            {who.app && <AppTag />}
            <time className="msg-time">{fmtStamp(at)}</time>
          </div>
        )}
        <div className="msg-content">{children}</div>
      </div>
    </div>
  );
}
const Divider = ({ at }: { at: string }) => (
  <div className="divider" role="separator">
    <span>{fmtDay(at)}</span>
  </div>
);
function Typing({ who }: { who: string | null }) {
  return (
    <div className="typing" aria-live="polite">
      {who && (
        <>
          <span className="dots">
            <i />
            <i />
            <i />
          </span>
          <strong>{who}</strong> is typing…
        </>
      )}
    </div>
  );
}

/* ---------- prototype controls (not part of the design) ---------- */

const TRY_NEW = [
  "Make a dice bot for my D&D group",
  "Make a bot called biscuit that says hi",
  "help",
];
// [bot id, text]: "@" is replaced with the bot's current name.
const TRY: [string | null, string][] = [
  ["mochi", "@ publish"],
  ["mochi", "@ make the replies sound like a pirate"],
  ["mochi", "@ make it friendlier and put it live"],
  ["mochi", "@ add it to another channel"],
  ["mochi", "@ rename it to dicey"],
  ["mochi", "@ change its icon"],
  ["mochi", "@ roll back"],
  ["mochi", "@ pause"],
  ["quizzy", "@ resume it"],
  ["penny", "@ add it to Discord"],
  [null, "Make a bot that shares a fun fact every morning"],
  [null, "make the replies shorter"],
  ["penny", "@ delete it"],
  ["penny", "@ use my own Discord app"],
  [null, "Connect my Discord bot"],
];

function Seg<K extends string>({
  value,
  options,
  onPick,
}: {
  value: K;
  options: [K, string][];
  onPick: (k: K) => void;
}) {
  return (
    <div className="seg">
      {options.map(([k, label]) => (
        <button
          key={k}
          className={value === k ? "on" : ""}
          onClick={() => onPick(k)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function PrototypeStrip({ onReset }: { onReset: (s: Settings) => void }) {
  const { s, set, compose, openBot, tryBot, modal, tokenPasted, startNew } =
    useApp();
  const [open, setOpen] = useState(false);
  const settings = s.settings;
  const change = (patch: Partial<Settings>) =>
    set((st) => ({ ...st, settings: { ...st.settings, ...patch } }));
  const restart = (next: Settings) => {
    setOpen(false);
    onReset(next);
  };
  const tries =
    settings.scenario === "new"
      ? TRY_NEW
      : TRY.flatMap(([id, text]) => {
          if (!id) return [text];
          const bot = s.bots.find((b) => b.id === id);
          return bot ? [text.replace("@", "@" + bot.name)] : [];
        });
  const pages: { label: string; go: () => void }[] = [
    { label: "New bot (“What should your bot do?”)", go: () => startNew() },
    {
      label: "New bot, step 2: pick how it shows up in Discord",
      go: () =>
        startNew({
          step: "app",
          words: "Roll dice for our D&D group, with a button to roll again",
        }),
    },
  ];
  const mochi = findBot(s, "mochi");
  const quizzy = findBot(s, "quizzy");
  if (mochi)
    pages.push({
      label: `Try ${mochi.name} in its test channel: “roll 2d6” or /roll`,
      go: () => tryBot("mochi"),
    });
  if (mochi)
    pages.push({
      label: `${mochi.name}'s dashboard`,
      go: () => openBot("mochi"),
    });
  if (quizzy)
    pages.push({
      label: `${quizzy.name}'s dashboard (paused)`,
      go: () => openBot("quizzy"),
    });
  if (mochi) {
    pages.push({
      label: `${mochi.name}'s settings`,
      go: () => openBot("mochi", "settings"),
    });
    pages.push({
      label: `Switch ${mochi.name}'s app (the picker)`,
      go: () =>
        modal({
          kind: "connect",
          botId: "mochi",
          start: "app",
          switching: true,
        }),
    });
  }
  const pebble = s.discordBots.find((d) => d.id === "pebble");
  if (quizzy && !quizzy.app && pebble && !usedBy(s, pebble))
    pages.push({
      label: `${quizzy.name} on its own app (Pebble), after its token stopped working`,
      go: () => {
        set((st) => {
          const moved = switchApp(st, "quizzy", "pebble");
          return {
            ...markRevoked(moved, "pebble", "needs_token"),
            installed: {
              ...moved.installed,
              pebble: [...new Set(quizzy.channels.map((c) => c.guild))],
            },
          };
        });
        openBot("quizzy");
      },
    });
  if (s.discordBots.length < MAX_DISCORD_BOTS)
    pages.push({
      label: `Connect Discord apps up to the limit (${MAX_DISCORD_BOTS})`,
      go: () =>
        set((st) => {
          let next = st;
          while (next.discordBots.length < MAX_DISCORD_BOTS)
            next = tokenAccepted(next, { purpose: "add" }).st;
          return next;
        }),
    });
  pages.push({
    label: "Camel's app or your own? (the comparison)",
    go: () => modal({ kind: "compare" }),
  });
  pages.push({
    label: "Paste a token into the message box (simulated)",
    go: tokenPasted,
  });
  return (
    <div className="proto-strip">
      <span>Prototype · fake data, nothing talks to camelRun or Discord</span>
      <div className="proto">
        <button
          className="proto-btn"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          Options <Icon name="chevron" size={14} />
        </button>
        {open && (
          <>
            <div className="backdrop" onClick={() => setOpen(false)} />
            <div className="proto-menu">
              <div className="proto-row">
                <span>Start as</span>
                <Seg
                  value={settings.scenario}
                  options={[
                    ["returning", "Has 3 bots"],
                    ["new", "Brand new"],
                  ]}
                  onPick={(k) => restart({ ...settings, scenario: k })}
                />
              </div>
              {
                <>
                  <div className="proto-row">
                    <span>Next name or picture change</span>
                    <Seg
                      value={settings.discord}
                      options={[
                        ["works", "Works"],
                        ["wait", "Too soon"],
                      ]}
                      onPick={(k) => change({ discord: k })}
                    />
                  </div>
                  <label className="proto-row">
                    <span>Checking a token finds</span>
                    <select
                      className="proto-select"
                      value={settings.token}
                      onChange={(e) =>
                        change({
                          token: e.target.value as Settings["token"],
                        })
                      }
                    >
                      <option value="works">All good</option>
                      <option value="content">Message Content off</option>
                      <option value="grant">Code Grant on</option>
                      <option value="rejects">Discord rejects it</option>
                    </select>
                  </label>
                </>
              }
              <label className="proto-row">
                <span>Show “Demo mode” label</span>
                <input
                  type="checkbox"
                  checked={settings.demo}
                  onChange={(e) => change({ demo: e.target.checked })}
                />
              </label>
              <div className="proto-try">
                <span>Things to try in the chat</span>
                {tries.map((t) => (
                  <button
                    key={t}
                    onClick={() => {
                      compose(t);
                      setOpen(false);
                    }}
                  >
                    {t}
                  </button>
                ))}
              </div>
              <div className="proto-try">
                <span>Other things to try</span>
                {pages.map(({ label, go }) => (
                  <button
                    key={label}
                    onClick={() => {
                      go();
                      setOpen(false);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <Btn kind="secondary" onClick={() => restart(settings)}>
                Reset prototype
              </Btn>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ---------- the one side nav ---------- */

function Rail() {
  const { s, home, openBot, startNew } = useApp();
  const [tip, setTip] = useState<{
    text: string;
    sub?: string;
    top: number;
  } | null>(null);
  const hover = (text: string, sub?: string) => {
    const show = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      setTip({ text, sub, top: r.top + r.height / 2 });
    };
    // Hover tips only with a mouse, and on keyboard focus: a tap on a phone
    // would leave one stuck on screen.
    return {
      onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
        if (window.matchMedia("(hover: hover)").matches) show(e.currentTarget);
      },
      onFocus: (e: React.FocusEvent<HTMLElement>) => {
        if (e.currentTarget.matches(":focus-visible")) show(e.currentTarget);
      },
      onMouseLeave: () => setTip(null),
      onBlur: () => setTip(null),
    };
  };
  const isHome = s.view.kind === "home";
  return (
    <>
      <nav className="rail" aria-label="camel-builder and your bots">
        <div className="rail-scroll">
          <div className={"rail-item" + (isHome ? " active" : "")}>
            <span className="rail-pill" />
            <button
              className="rail-btn home"
              aria-label="Chat with camel-builder"
              onClick={home}
              {...hover("camel-builder", "Make and change your bots")}
            >
              <img src={camel} alt="" />
            </button>
          </div>
          <div className="rail-sep" />
          {s.bots.map((b) => {
            const active = s.view.kind === "bot" && s.view.botId === b.id;
            return (
              <div
                key={b.id}
                className={"rail-item new-bot" + (active ? " active" : "")}
              >
                <span className="rail-pill" />
                <button
                  className="rail-btn"
                  style={{ background: b.color }}
                  aria-label={`${b.name}, ${statusText(b, s)}`}
                  onClick={() => openBot(b.id)}
                  {...hover(b.name, statusText(b, s))}
                >
                  {b.picture ? (
                    <img src={pictureSrc(b.picture)} alt="" />
                  ) : (
                    <span className="rail-emoji">{b.emoji}</span>
                  )}
                </button>
                <StatusDot bot={b} />
              </div>
            );
          })}
          <div
            className={"rail-item" + (s.view.kind === "new" ? " active" : "")}
          >
            <span className="rail-pill" />
            <button
              className="rail-btn add"
              aria-label="Make a new bot"
              onClick={() => {
                setTip(null);
                startNew();
              }}
              {...hover("Make a new bot")}
            >
              <Icon name="plus" size={22} />
            </button>
          </div>
        </div>
        <div className="rail-bottom">
          <AccountMenu />
        </div>
      </nav>
      {tip && (
        <div className="rail-tip" style={{ top: tip.top }} role="tooltip">
          <strong>{tip.text}</strong>
          {tip.sub && <span>{tip.sub}</span>}
        </div>
      )}
    </>
  );
}

// The only account-level things: who you're signed in as, and Sign out
// (GET /api/me, POST /auth/logout).
function AccountMenu() {
  const { set } = useApp();
  return (
    <Menu
      className="rail-user"
      menuClassName="account-menu"
      caret={false}
      label={
        <>
          <UserAvatar size={36} />
          <span className="sr-only">{USER.name}: your account</span>
        </>
      }
    >
      {(close) => (
        <>
          <div className="account-head">
            <UserAvatar size={32} />
            <span>
              <strong>{USER.name}</strong>
              <span className="muted small">Signed in with Discord</span>
            </span>
          </div>
          <div className="menu-sep" />
          <button
            role="menuitem"
            className="menu-item"
            onClick={() => {
              close();
              set((st) => ({
                ...st,
                signedOut: true,
                modal: null,
                view: { kind: "home" },
              }));
            }}
          >
            <Icon name="logout" size={16} />
            Sign out
          </button>
        </>
      )}
    </Menu>
  );
}

/* ---------- camel-builder's message box ---------- */

function highlight(value: string, re: RegExp | null) {
  if (!re) return [value];
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of value.matchAll(re)) {
    out.push(value.slice(last, m.index));
    out.push(
      <span key={m.index} className="mention">
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  out.push(value.slice(last));
  return out;
}

function Composer({
  value,
  onChange,
  onSend,
  placeholder,
  bots,
  focusTick = 0,
  caretAt,
  glowTick = 0,
}: {
  value: string;
  onChange: (v: string) => void;
  onSend: (v: string) => void;
  placeholder: string;
  bots: Bot[];
  focusTick?: number;
  caretAt?: number | null;
  glowTick?: number;
}) {
  const { s, tokenPasted } = useApp();
  const ta = useRef<HTMLTextAreaElement>(null);
  const boxEl = useRef<HTMLDivElement>(null);
  // A soft blurple glow for about a second, so you see where to type.
  useEffect(() => {
    const el = boxEl.current;
    if (!glowTick || !el) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // After the next paint, once a prefilled request has grown the box.
    const frame = requestAnimationFrame(() =>
      el.animate(
        [
          {
            boxShadow:
              "0 0 0 2px rgba(88, 101, 242, 0.9), 0 0 24px rgba(88, 101, 242, 0.45)",
          },
          // Holds briefly, then fades.
          {
            offset: 0.3,
            boxShadow:
              "0 0 0 2px rgba(88, 101, 242, 0.9), 0 0 24px rgba(88, 101, 242, 0.45)",
          },
          {
            boxShadow:
              "0 0 0 2px rgba(88, 101, 242, 0), 0 0 24px rgba(88, 101, 242, 0)",
          },
        ],
        { duration: 1200, easing: "ease-out" },
      ),
    );
    return () => cancelAnimationFrame(frame);
  }, [glowTick]);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!focusTick || !el) return;
    el.focus();
    const at = caretAt ?? el.value.length;
    el.setSelectionRange(at, at);
    setCaret(at);
  }, [focusTick]);
  useLayoutEffect(() => {
    if (pendingCaret.current === null || !ta.current) return;
    ta.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
    setCaret(pendingCaret.current);
    pendingCaret.current = null;
  });
  const query = useMemo(
    () => value.slice(0, caret).match(/(?:^|\s)@([^@\n]{0,24})$/)?.[1] ?? null,
    [value, caret],
  );
  useEffect(() => setIndex(0), [query]);
  const matches =
    query === null
      ? []
      : bots.filter((b) =>
          b.name.toLowerCase().startsWith(query.toLowerCase()),
        );
  // A finished mention (ending in a space, as Build inserts) doesn't open
  // suggestions.
  const open =
    matches.length > 0 && dismissed !== query && !/\s$/.test(query ?? "");
  const pattern = useMemo(() => mentionPattern(bots), [bots]);
  const pick = (bot: Bot) => {
    const start = value.slice(0, caret).lastIndexOf("@");
    pendingCaret.current = start + bot.name.length + 2;
    onChange(value.slice(0, start) + "@" + bot.name + " " + value.slice(caret));
    ta.current?.focus();
  };
  return (
    <div className="composer">
      {open && (
        <div className="autocomplete" role="listbox" aria-label="Bots">
          <div className="ac-head">
            Bots matching <strong>@{query}</strong>
          </div>
          {matches.map((b, i) => (
            <button
              key={b.id}
              role="option"
              aria-selected={i === index}
              className={i === index ? "on" : ""}
              onMouseEnter={() => setIndex(i)}
              onMouseDown={(e) => (e.preventDefault(), pick(b))}
            >
              <BotAvatar bot={b} size={24} />
              <span className="ac-name">{b.name}</span>
              <span className="ac-sub">{statusText(b, s)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="composer-box" ref={boxEl}>
        <div className="composer-field">
          <div className="composer-mirror" aria-hidden="true">
            {highlight(value, pattern)}
            {"​"}
          </div>
          <textarea
            ref={ta}
            rows={1}
            value={value}
            placeholder={placeholder}
            aria-label={placeholder}
            onChange={(e) => {
              onChange(e.target.value);
              setCaret(e.target.selectionStart);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onPaste={(e) => {
              // A token never goes into a message: the private card instead.
              if (!looksLikeToken(e.clipboardData.getData("text"))) return;
              e.preventDefault();
              tokenPasted();
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (open) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setIndex(
                    (i) =>
                      (i + (e.key === "ArrowDown" ? 1 : matches.length - 1)) %
                      matches.length,
                  );
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  pick(matches[index]);
                  return;
                }
                if (e.key === "Escape") {
                  setDismissed(query);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (value.trim()) onSend(value);
              }
            }}
          />
        </div>
      </div>
    </div>
  );
}

/* ---------- home: chat with camel-builder, and the right side ---------- */

function useStickyScroll(dep: unknown, force: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && (atBottom.current || force)) el.scrollTop = el.scrollHeight;
  }, [dep, force]);
  // The suggestions take space above the message box (they never cover
  // the chat): when the log gets shorter, keep its last message in view.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const keep = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    keep.observe(el);
    return () => keep.disconnect();
  }, []);
  const onScroll = () => {
    const el = ref.current;
    if (el)
      atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };
  return { ref, onScroll };
}

function HomeChat({ onSend }: { onSend: (text: string) => void }) {
  const { s, set, tryBot } = useApp();
  const last = s.chat[s.chat.length - 1];
  const scroll = useStickyScroll(
    s.chat.length +
      (s.builderTyping ? "t" : "") +
      JSON.stringify(last) +
      s.focus,
    last?.kind === "text" && last.from === "you",
  );
  return (
    <main className={"main" + (s.bots.length && s.panel ? " split" : "")}>
      <div className="chat-col">
        <header className="main-head">
          <BuilderAvatar size={24} />
          <h1 className="home-title">camel-builder</h1>
          <div className="head-actions">
            <DemoPill />
            {s.bots.length > 0 && (
              <Btn
                small
                className="phone-only"
                aria-label={`Try ${panelBot(s)?.name} in its test channel`}
                onClick={() => {
                  const b = panelBot(s);
                  if (b) tryBot(b.id);
                }}
              >
                {panelBot(s) && <BotAvatar bot={panelBot(s)!} size={16} />}
                Try
              </Btn>
            )}
            <button
              className={"icon-btn panel-toggle" + (s.panel ? " on" : "")}
              aria-label={s.panel ? "Hide side panel" : "Show side panel"}
              aria-pressed={s.panel}
              onClick={() => set((st) => ({ ...st, panel: !st.panel }))}
            >
              <Icon name="person" size={20} />
            </button>
          </div>
        </header>
        <div className="log" ref={scroll.ref} onScroll={scroll.onScroll}>
          <div className="log-inner">
            <div className="log-start">
              <BuilderAvatar size={72} />
              <h2>camel-builder</h2>
              <p>
                Tell camel-builder what you want a bot to do. It builds and
                tries the bot, and you publish it when you're happy.{" "}
                {s.bots.length ? (
                  <>
                    Mention a bot, like{" "}
                    <span className="mention static">@{s.bots[0].name}</span>,
                    to change it.
                  </>
                ) : null}
              </p>
            </div>
            <ChatItems items={s.chat} />
          </div>
        </div>
        <div className="composer-area">
          <Composer
            value={s.drafts.home ?? ""}
            onChange={(v) =>
              set((st) => ({ ...st, drafts: { ...st.drafts, home: v } }))
            }
            onSend={onSend}
            placeholder="Message camel-builder"
            bots={s.bots}
            focusTick={s.focusTick}
            caretAt={s.composerCaret}
            glowTick={s.glowTick}
          />
          <Typing who={s.builderTyping ? "camel-builder" : null} />
        </div>
      </div>
      {s.panel && <RightPanel />}
    </main>
  );
}

// The right side of the chat: a bot's test channel, following the bot the
// chat is about. With several bots, "Testing: mochi ▾" picks which one and
// the pin keeps it there; with one bot there's no picker. Kept in one place
// so it's easy to rework (for example into per-bot chats).
function RightPanel() {
  const { s } = useApp();
  if (!s.bots.length) return <BuilderPanel />;
  const bot = panelBot(s);
  return bot ? (
    <TestChannel key={bot.id} bot={bot} picker={s.bots.length > 1} />
  ) : null;
}

// The bot the side panel shows: the pinned one, else the one the chat is
// about, else the first.
function panelBot(s: State) {
  if (s.bots.length === 1) return s.bots[0];
  const focused = s.focus ? findBot(s, s.focus) : undefined;
  return (s.pinned && findBot(s, s.pinned)) || focused || s.bots[0];
}

// A small menu that closes when you click elsewhere.
function Menu({
  label,
  className,
  menuClassName,
  caret = true,
  children,
}: {
  label: ReactNode;
  className?: string;
  menuClassName?: string;
  caret?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // Keep it on screen: align its right edge to the button when it would
  // overflow on the right.
  useLayoutEffect(() => {
    const el = menu.current;
    if (!open || !el) return;
    el.classList.remove("flip");
    if (el.getBoundingClientRect().right > window.innerWidth - 8)
      el.classList.add("flip");
  }, [open]);
  // Escape closes it and puts focus back on its button.
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Only the menu closes, not a dialog behind it.
      e.stopImmediatePropagation();
      setOpen(false);
      button.current?.focus();
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [open]);
  return (
    <span className="menu-wrap">
      <button
        ref={button}
        className={className ?? "picker"}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen(!open)}
      >
        {label} {caret && <Icon name="chevron" size={14} />}
      </button>
      {open && (
        <>
          <div className="backdrop" onClick={() => setOpen(false)} />
          <div
            className={"menu" + (menuClassName ? " " + menuClassName : "")}
            role="menu"
            ref={menu}
          >
            {children(() => setOpen(false))}
          </div>
        </>
      )}
    </span>
  );
}
function BotMenuItems({
  onPick,
  close,
  current,
}: {
  onPick: (id: string) => void;
  close: () => void;
  current?: string;
}) {
  const { s } = useApp();
  return (
    <>
      {s.bots.map((b) => (
        <button
          key={b.id}
          role="menuitem"
          className={"menu-item" + (b.id === current ? " on" : "")}
          onClick={() => {
            onPick(b.id);
            close();
          }}
        >
          <BotAvatar bot={b} size={22} />
          <span>{b.name}</span>
          <span className="muted small">{statusText(b, s)}</span>
        </button>
      ))}
    </>
  );
}
// "Testing: mochi ▾" with a pin to stay on one bot.
function PickerSwitch({ bot }: { bot: Bot }) {
  const { s, set, focusBot } = useApp();
  const pinned = s.pinned === bot.id;
  const chatBot = s.focus ? findBot(s, s.focus) : undefined;
  return (
    <Menu
      className="picker tp-picker"
      label={
        <>
          <BotAvatar bot={bot} size={20} />
          <strong>{bot.name}</strong>
          {pinned && (
            <span
              className="tp-pinned"
              title={
                chatBot && chatBot.id !== bot.id
                  ? `Kept here while the chat is about ${chatBot.name}`
                  : "Kept here while you chat about other bots"
              }
            >
              <Icon name="pin" size={13} />
            </span>
          )}
        </>
      }
    >
      {(close) => (
        <>
          <BotMenuItems
            current={bot.id}
            close={close}
            onPick={(id) =>
              pinned ? set((st) => ({ ...st, pinned: id })) : focusBot(id)
            }
          />
          <div className="menu-sep" />
          <button
            role="menuitemcheckbox"
            aria-checked={pinned}
            className="menu-item"
            onClick={() => {
              set((st) => ({ ...st, pinned: pinned ? null : bot.id }));
              close();
            }}
          >
            <Icon name="pin" size={16} />
            <span>Keep testing {bot.name} here</span>
            {pinned && <Icon name="check" size={16} />}
          </button>
        </>
      )}
    </Menu>
  );
}
function ChatItems({ items }: { items: ChatItem[] }) {
  const { focusBot } = useApp();
  const builder: Person = {
    name: "camel-builder",
    avatar: <BuilderAvatar />,
    onClick: () => focusBot(null),
  };
  const you: Person = { name: USER.name, avatar: <UserAvatar /> };
  const rows: ReactNode[] = [];
  let prev: ChatItem | undefined;
  const author = (i?: ChatItem) =>
    !i
      ? null
      : i.kind === "text"
        ? i.from
        : i.kind === "card"
          ? "builder"
          : null;
  for (const item of items) {
    const newDay = !prev || dayKey(prev.at) !== dayKey(item.at);
    if (newDay) rows.push(<Divider key={"d" + item.id} at={item.at} />);
    const grouped =
      !newDay &&
      author(item) !== null &&
      author(item) === author(prev) &&
      minutesApart(prev!.at, item.at) < 7;
    if (item.kind === "event")
      rows.push(<EventRow key={item.id} item={item} />);
    else if (item.kind === "steps")
      rows.push(<StepsRow key={item.id} item={item} />);
    else
      rows.push(
        <Message
          key={item.id}
          who={author(item) === "you" ? you : builder}
          at={item.at}
          grouped={grouped}
        >
          {item.kind === "text" ? (
            <Rich text={item.text} />
          ) : (
            <CardView itemId={item.id} card={item.card} state={item.state} />
          )}
        </Message>,
      );
    prev = item;
  }
  return <>{rows}</>;
}

const EVENT_ICON: Record<EventIcon, [IconName, string]> = {
  create: ["sparkle", "green"],
  publish: ["rocket", "blurple"],
  pause: ["stop", "muted"],
  connect: ["plug", "blurple"],
  undo: ["undo", "muted"],
  warn: ["warn", "yellow"],
  discord: ["pencil", "blurple"],
  delete: ["trash", "muted"],
};
function EventRow({ item }: { item: Extract<ChatItem, { kind: "event" }> }) {
  const [icon, tone] = EVENT_ICON[item.icon];
  return (
    <div className="event">
      <span className={"event-icon " + tone}>
        <Icon name={icon} size={16} />
      </span>
      <div className="event-body">
        <span className="event-actor">
          {item.actor === "you" ? USER.name : "camel-builder"}
        </span>{" "}
        <Rich text={item.text} />
        <time className="msg-time">{fmtStamp(item.at)}</time>
      </div>
    </div>
  );
}
// A step as it happens: "Reading its code…", "Trying /mochi roll…".
const doing = (step: string) =>
  step
    .replace(/^Read /, "Reading ")
    .replace(/^Wrote /, "Writing ")
    .replace(/^Changed /, "Changing ")
    .replace(/^Set up /, "Setting up ")
    .replace(/^Ran /, "Running ")
    .replace(/^Tried /, "Trying ");
// The builder's work in one line: "Changed its code · Ran 3 checks · Tried
// /roll ✓", expandable to every step, in plain words.
function StepsRow({ item }: { item: Extract<ChatItem, { kind: "steps" }> }) {
  const [open, setOpen] = useState(false);
  const shown = item.steps.filter((x) => !/^Read /.test(x));
  const summary =
    shown.length > 3
      ? `${shown.slice(0, 3).join(" · ")} +${shown.length - 3}`
      : shown.join(" · ");
  const last = item.steps[item.steps.length - 1];
  return (
    <div className="event steps-row">
      <span className="event-icon muted">
        <Icon name="wrench" size={16} />
      </span>
      <div className="event-body">
        <button
          className="steps-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron" size={14} />
          {item.active ? (
            <>
              <span className="spinner dark" /> {doing(last)}…
            </>
          ) : (
            <>
              {item.summary ?? (summary || last)}
              <Icon name="check" size={14} />
            </>
          )}
        </button>
        {open && (
          <ul className="event-details tests">
            {item.steps.map((d, i) => (
              <li key={i}>
                {item.active && i === item.steps.length - 1 ? (
                  <span className="spinner dark" />
                ) : (
                  <Icon name="check" size={14} />
                )}
                {d}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

const Resolved = ({
  children,
  tone = "ok",
}: {
  children: ReactNode;
  tone?: "ok" | "muted" | "warn";
}) => (
  <div className={"resolved " + tone}>
    <Icon
      name={tone === "warn" ? "warn" : tone === "ok" ? "check" : "x"}
      size={16}
    />
    {children}
  </div>
);
function DemoFooter() {
  const { s } = useApp();
  return s.settings.demo ? (
    <div className="embed-footer">
      Demo mode · nothing really goes to Discord
    </div>
  ) : null;
}
const Busy = ({ children }: { children: ReactNode }) => (
  <Btn kind="success" disabled>
    <span className="spinner" /> {children}
  </Btn>
);

// Discord's loading dots, for a button or field that's busy.
const BusyDots = () => (
  <span className="tf-dots" aria-hidden="true">
    <i />
    <i />
    <i />
  </span>
);

// A private field for a Discord bot token, shaped like Discord's Add Friend
// box. The value is never kept in state: it's checked as it's pasted, on
// Enter, with the button inside the field (`submitLabel`), or shortly after
// typing stops when it looks like a token, and cleared after each check.
// Text that isn't a token is caught here and never sent. `submitRef` lets
// the page's Continue check it too.
function SecureTokenField({
  busy,
  error,
  focusKey,
  autoFocus,
  bare,
  appId,
  submitLabel,
  submitRef,
  onTyped,
  onSubmit,
  onCancel,
}: {
  busy?: boolean;
  // Discord didn't accept the last token.
  error?: boolean;
  focusKey?: number;
  autoFocus?: boolean;
  // Inside steps that already say where the token is: no help link, and a
  // line that says pasting is enough (there's no button).
  bare?: boolean;
  // The app it's for, when known: errors link straight to its Bot page.
  appId?: string;
  // The button inside the field ("Connect", "Save"); none without it.
  submitLabel?: string;
  submitRef?: { current: (() => boolean) | null };
  onTyped?: (has: boolean) => void;
  onSubmit: () => void;
  onCancel?: () => void;
}) {
  const { s } = useApp();
  const pause = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(pause.current), []);
  const field = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [hasText, setHasText] = useState(false);
  // "Not a token" is caught here; a "no" from Discord comes in `error`.
  // Either one goes away as soon as you type or paste again.
  const [notToken, setNotToken] = useState(false);
  const [edited, setEdited] = useState(false);
  const wasBusy = useRef(false);
  useEffect(() => {
    if (!focusKey) return;
    box.current?.scrollIntoView({ block: "center" });
    field.current?.focus();
  }, [focusKey]);
  // Keep the dots while checking, then clear them, ready for the next paste.
  useEffect(() => {
    if (wasBusy.current && !busy && field.current) {
      field.current.value = "";
      setHasText(false);
      onTyped?.(false);
      if (error) field.current.focus();
    }
    wasBusy.current = !!busy;
  }, [busy]);
  const submit = (sample?: boolean) => {
    const el = field.current;
    clearTimeout(pause.current);
    if (!el || !el.value.trim() || busy) return false;
    setEdited(false);
    if (!sample && !looksLikeToken(el.value)) {
      el.value = "";
      setHasText(false);
      onTyped?.(false);
      setNotToken(true);
      el.focus();
      return false;
    }
    setNotToken(false);
    onSubmit();
    return true;
  };
  if (submitRef) submitRef.current = () => submit();
  // Demo mode: a stand-in that's checked like a pasted token.
  const sample = () => {
    const el = field.current;
    if (!el || busy) return;
    el.value = "demo-sample-not-a-real-token";
    setHasText(true);
    onTyped?.(true);
    submit(true);
  };
  const problem = edited
    ? null
    : notToken
      ? "not_token"
      : error && !busy
        ? "rejected"
        : null;
  const botPage = (
    <a
      href={appId ? editInDiscord(appId) : PORTAL}
      target="_blank"
      rel="noreferrer"
    >
      Bot page
    </a>
  );
  return (
    <div
      className={
        "token-field" +
        (problem ? " error" : "") +
        (bare ? " bare" : "") +
        (submitLabel ? " has-btn" : "")
      }
      ref={box}
    >
      <div className="tf-row">
        <div className="tf-box">
          <input
            ref={field}
            type="password"
            placeholder={
              problem === "rejected" || appId
                ? "Paste a new token"
                : "Paste your bot token"
            }
            aria-label="Bot token"
            aria-invalid={!!problem}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            autoFocus={autoFocus}
            data-private="true"
            data-1p-ignore=""
            data-lpignore="true"
            readOnly={busy}
            aria-busy={busy}
            enterKeyHint="go"
            onInput={(e) => {
              const v = e.currentTarget.value.trim();
              setHasText(!!v);
              onTyped?.(!!v);
              setEdited(true);
              setNotToken(false);
              clearTimeout(pause.current);
              if (looksLikeToken(v))
                pause.current = window.setTimeout(() => submit(), 300);
            }}
            onPaste={() => window.setTimeout(() => submit(), 0)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
          {submitLabel ? (
            <Btn
              kind="primary"
              className={"tf-go" + (busy ? " busy" : "")}
              disabled={!busy && !hasText}
              aria-disabled={busy || undefined}
              onClick={() => submit()}
            >
              {busy ? (
                <>
                  <BusyDots />
                  <span className="sr-only">Checking</span>
                </>
              ) : (
                submitLabel
              )}
            </Btn>
          ) : (
            busy && (
              <span className="tf-busy">
                <BusyDots />
              </span>
            )
          )}
        </div>
        {onCancel && (
          <Btn
            kind="link"
            className="tf-cancel"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Btn>
        )}
      </div>
      <p className={"tf-status" + (problem ? " error" : "")} aria-live="polite">
        {busy ? (
          "Checking with Discord…"
        ) : problem === "rejected" ? (
          <>
            Discord didn't accept that token. Reset it on your app's {botPage}{" "}
            and paste the new one.
          </>
        ) : problem === "not_token" ? (
          <>
            That's not a bot token. Find it on your app's {botPage}: click Reset
            Token, then Copy.
          </>
        ) : bare ? (
          "It's checked with Discord as soon as you paste it."
        ) : null}
      </p>
      {!bare && (
        <More label="How do I find my token?">
          <ol className="tf-steps">
            <li>
              Open the{" "}
              <a href={PORTAL} target="_blank" rel="noreferrer">
                Discord Developer Portal
                <Icon name="external" size={12} />
              </a>{" "}
              and pick your app.
            </li>
            <li>
              Click <strong>Bot</strong> in the side menu, then{" "}
              <strong>Reset Token</strong>.
            </li>
            <li>
              Click <strong>Copy</strong>, then paste it above.
            </li>
          </ol>
          <p className="tf-note">
            Discord shows each token only once, so Reset Token makes a new one
            and the old one stops working. It may ask for your password first.
          </p>
        </More>
      )}
      <p className="tf-private">
        <Icon name="lock" size={12} />
        <span>
          Goes straight to Camel, not into the chat.{" "}
          <span className="nb">camel-builder</span> never sees it.
        </span>
      </p>
      {s.settings.demo && (
        <p className="pf-demo">
          Demo mode: nothing you paste is saved or sent.{" "}
          <button className="link-btn" disabled={busy} onClick={sample}>
            Use a sample token
          </button>
        </p>
      )}
    </div>
  );
}
function TokenCard({
  itemId,
  card,
  state,
}: {
  itemId: string;
  card: Extract<Card, { type: "token" }>;
  state: CardState;
}) {
  const app = useApp();
  const { s } = app;
  const target = s.discordBots.find((d) => d.id === card.discordBotId);
  const result = s.discordBots.find((d) => d.id === card.result);
  const forBot = card.botId ? findBot(s, card.botId) : undefined;
  const title =
    card.purpose === "replace"
      ? `New token for ${target?.name ?? "your Discord bot"}`
      : forBot
        ? `Connect ${forBot.name}'s Discord app`
        : "Connect your Discord app";
  if (state === "cancelled")
    return <Resolved tone="muted">No token added</Resolved>;
  // Done: only that it was received, never the token.
  if (state === "done" && result)
    return (
      <div className="embed thumb token-card" style={accent("#23a55a")}>
        <div className="embed-title">
          {card.purpose === "replace" ? "Connected again" : "Connected"}:{" "}
          {result.name} <AppTag />
        </div>
        <div className="embed-desc">Name and picture read from Discord.</div>
        <p className="tf-private">
          <Icon name="lock" size={12} />
          <span>
            Token saved privately. <span className="nb">camel-builder</span>{" "}
            never saw it.
          </span>
        </p>
        <span className="embed-thumb">
          <BotAvatar bot={result} size={48} />
        </span>
      </div>
    );
  return (
    <>
      <div className="embed token-card" style={accent("#5865f2")}>
        <div className="embed-title">{title}</div>
        {card.hint && (
          <div className="embed-desc">
            That looked like a bot token, so it wasn't sent to the chat. Paste
            it here instead.
          </div>
        )}
        <SecureTokenField
          busy={card.busy}
          error={card.error}
          appId={target?.appId}
          submitLabel="Connect"
          focusKey={s.tokenFocus?.id === itemId ? s.tokenFocus.tick : undefined}
          onSubmit={() => app.card(itemId, "submit")}
        />
      </div>
      <div className="components">
        <Btn disabled={card.busy} onClick={() => app.card(itemId, "cancel")}>
          Not now
        </Btn>
      </div>
    </>
  );
}

function CardView({
  itemId,
  card,
  state,
}: {
  itemId: string;
  card: Card;
  state: CardState;
}) {
  const app = useApp();
  const { s } = app;
  const act = (action: string, arg?: string) => app.card(itemId, action, arg);
  if (card.type === "which") {
    const chosen = card.choice ? findBot(s, card.choice) : undefined;
    return state === "open" ? (
      <div className="components">
        {s.bots.map((b) => (
          <button
            key={b.id}
            className="btn secondary"
            onClick={() => act("which", b.id)}
          >
            <BotAvatar bot={b} size={20} /> {b.name}
          </button>
        ))}
        <button className="btn secondary" onClick={() => act("which", "all")}>
          All bots
        </button>
      </div>
    ) : (
      <Resolved>
        You picked{" "}
        {card.choice === "all" ? (
          "all bots"
        ) : chosen ? (
          <Rich text={`<@${chosen.id}>`} />
        ) : (
          "a bot"
        )}
      </Resolved>
    );
  }
  if (card.type === "token")
    return <TokenCard itemId={itemId} card={card} state={state} />;
  const gone = s.gone.find((g) => g.id === card.botId);
  const bot = findBot(s, card.botId);
  if (!bot)
    return (
      <Resolved tone="muted">
        {gone ? `${gone.name} was deleted.` : "This bot is gone."}
      </Resolved>
    );
  const where = whereText(bot);
  const own = ownBot(s, bot);

  if (card.type === "icon")
    return (
      <div className="embed" style={accent(bot.color)}>
        <div className="embed-title">Pick a picture for {bot.name}</div>
        <LookPicker
          look={bot}
          label={`Picture for ${bot.name}`}
          disabled={state !== "open"}
          onPick={(look) => act("look", JSON.stringify(look))}
        />
        {card.blocked ? (
          <Resolved tone="warn">
            Discord said not yet, so nothing changed
          </Resolved>
        ) : (
          <div className="embed-footer">
            {own ? "It changes in Discord too." : "Shown in Camel only."}{" "}
            {!own && !bot.channels.length && (
              <button className="link-btn" onClick={() => app.ownApp(bot.id)}>
                Use my own app instead
              </button>
            )}
          </div>
        )}
      </div>
    );

  if (card.type === "discord")
    return own ? (
      <div className="components">
        <LinkBtn href={editInDiscord(own.appId)}>Edit in Discord</LinkBtn>
      </div>
    ) : null;

  if (card.type === "switch")
    return (
      <div className="components">
        <Btn icon="plug" onClick={() => act("switch")}>
          Switch {bot.name}'s app
        </Btn>
      </div>
    );

  if (card.type === "own")
    return own ? (
      <Resolved>Shows up in Discord as {own.name}, its own app</Resolved>
    ) : state === "open" ? (
      <div className="components">
        <Btn icon="plug" onClick={() => app.ownApp(bot.id)}>
          Use my own app
        </Btn>
      </div>
    ) : null;

  if (card.type === "content")
    return own?.messageContent ? (
      <Resolved>Message Content is on</Resolved>
    ) : (
      <div className="components">
        <Btn kind="primary" onClick={() => act("turn-on")}>
          Turn on Message Content
        </Btn>
      </div>
    );

  if (card.type === "servers")
    return (
      <div className="embed" style={accent(bot.color)}>
        <AppServers bot={bot} always />
      </div>
    );

  if (card.type === "delete")
    return (
      <div className="components">
        <Btn kind="danger-outline" icon="trash" onClick={() => act("delete")}>
          Delete {bot.name}…
        </Btn>
        <Btn onClick={() => app.openBot(bot.id, "settings")}>
          Open its settings
        </Btn>
      </div>
    );

  if (card.type === "connect")
    return (
      <>
        <div className="embed" style={accent(bot.color)}>
          {card.intro ? (
            <div className="embed-bot">
              <BotAvatar bot={bot} size={48} />
              <div>
                <div className="embed-title">{bot.name}</div>
                <div className="embed-desc">{bot.description}</div>
              </div>
            </div>
          ) : card.more ? (
            <>
              <div className="embed-title">
                Add {bot.name} to another channel
              </div>
              <div className="embed-desc">
                It reads messages there and answers its commands.
              </div>
            </>
          ) : (
            <>
              <div className="embed-title">Add {bot.name} to Discord</div>
              <div className="embed-desc">
                Pick a server and a channel. Adding it publishes it there.
              </div>
            </>
          )}
        </div>
        <div className="components">
          {state === "open" && !(inDiscord(bot) && !card.more) ? (
            <Btn kind="primary" icon="plug" onClick={() => act("connect")}>
              {card.more ? "Pick a channel" : "Add to Discord"}
            </Btn>
          ) : (
            <Resolved>{statusText(bot, s)}</Resolved>
          )}
          <Btn
            icon="flask"
            className={
              s.view.kind === "home" && s.panel && panelBot(s)?.id === bot.id
                ? "phone-only"
                : undefined
            }
            onClick={() => app.tryBot(bot.id)}
          >
            Try it
          </Btn>
        </div>
      </>
    );

  if (card.type === "publish") {
    const done = state === "done";
    const stale = state === "open" && !card.busy && !bot.changes;
    return (
      <>
        <div className="embed" style={accent(done ? "#23a55a" : "#5865f2")}>
          <div className="embed-title">
            {done
              ? `${bot.name} v${card.version} is published`
              : `Publish ${bot.name}'s changes?`}
          </div>
          {!done && (
            <div className="embed-desc">
              {bot.status === "paused"
                ? `Saves the changes as a new version. ${bot.name} stays paused until you resume it.`
                : `${bot.name} in ${where} switches to the changes you just tried.`}
            </div>
          )}
          <div className="embed-check">
            <Icon name="tests" size={14} /> Checks passed (3 of 3)
          </div>
          <DemoFooter />
        </div>
        <div className="components">
          {stale ? (
            <Resolved tone="muted">Already published</Resolved>
          ) : card.busy ? (
            <Busy>Publishing…</Busy>
          ) : state === "open" ? (
            <>
              <Btn kind="success" icon="rocket" onClick={() => act("publish")}>
                Publish
              </Btn>
              <Btn onClick={() => act("cancel")}>Not now</Btn>
            </>
          ) : state === "cancelled" ? (
            <Resolved tone="muted">Not published</Resolved>
          ) : (
            <Resolved>You published v{card.version}</Resolved>
          )}
        </div>
      </>
    );
  }

  if (card.type === "pause") {
    const pausing = card.mode === "pause";
    return (
      <>
        <div className="embed" style={accent(pausing ? "#da373c" : "#23a55a")}>
          <div className="embed-title">
            {pausing ? `Pause ${bot.name}?` : `Resume ${bot.name}?`}
          </div>
          <div className="embed-desc">
            {pausing
              ? `${bot.name} ignores messages and commands in ${where} until you resume it. Its saved data stays.`
              : `${bot.name} starts answering again in ${where}.`}
          </div>
        </div>
        <div className="components">
          {state === "open" ? (
            <>
              <Btn
                kind={pausing ? "danger" : "success"}
                icon={pausing ? "stop" : "rocket"}
                onClick={() => act("confirm")}
              >
                {pausing ? "Pause" : "Resume"}
              </Btn>
              <Btn onClick={() => act("cancel")}>Cancel</Btn>
            </>
          ) : state === "done" ? (
            <Resolved>
              {pausing ? `You paused ${bot.name}` : `You resumed ${bot.name}`}
            </Resolved>
          ) : (
            <Resolved tone="muted">Left as it was</Resolved>
          )}
        </div>
      </>
    );
  }

  if (card.type === "rename")
    return (
      <>
        <div className="embed" style={accent("#5865f2")}>
          <div className="embed-title">
            Rename {card.from ?? bot.name} to {card.name}?
          </div>
          <div className="embed-desc">
            Its command becomes <Talk text={`/${card.name}`} /> in every server
            it's in.
          </div>
        </div>
        <div className="components">
          {state === "open" ? (
            <>
              <Btn kind="primary" onClick={() => act("rename")}>
                Rename
              </Btn>
              <Btn onClick={() => act("cancel")}>Cancel</Btn>
            </>
          ) : state === "done" ? (
            <Resolved>Renamed to {card.name}</Resolved>
          ) : (
            <Resolved tone="muted">Kept the name</Resolved>
          )}
        </div>
      </>
    );

  if (card.type === "rollback") {
    const v = card.version;
    const date = bot.versions.find((x) => x.n === v)?.at;
    return (
      <>
        <div className="embed" style={accent("#5865f2")}>
          <div className="embed-title">Go back to v{v}?</div>
          <div className="embed-desc">
            Discord uses the version you published
            {date ? ` on ${fmtShort(date)}` : ""} right away. Saved data stays
            as it is; only the code goes back. Newer versions stay, so you can
            publish them again.
          </div>
          <DemoFooter />
        </div>
        <div className="components">
          {state === "open" ? (
            <>
              <Btn kind="primary" icon="undo" onClick={() => act("rollback")}>
                Go back to v{v}
              </Btn>
              <Btn onClick={() => act("cancel")}>Cancel</Btn>
            </>
          ) : state === "done" ? (
            <Resolved>You went back to v{v}</Resolved>
          ) : (
            <Resolved tone="muted">Kept the current version</Resolved>
          )}
        </div>
      </>
    );
  }
  return null;
}

/* ---------- right side: camel-builder, or a bot's test channel ---------- */

function BuilderPanel() {
  const { s, focusBot } = useApp();
  return (
    <aside
      className="profile"
      style={accent("#5865f2")}
      aria-label="camel-builder"
    >
      <div className="profile-banner" />
      <div className="profile-avatar">
        <BuilderAvatar size={80} />
      </div>
      <div className="profile-body">
        <h2 className="profile-name">camel-builder</h2>
        <section className="profile-card">
          <h3>About</h3>
          <p>
            Tell me what you want a Discord bot to do. I'll build it and try it,
            and you put it in your server.
          </p>
        </section>
        <section className="profile-card">
          <h3>Your bots</h3>
          {s.bots.length ? (
            <div className="mini-bots">
              {s.bots.map((b) => (
                <button key={b.id} onClick={() => focusBot(b.id)}>
                  <span className="avatar-wrap">
                    <BotAvatar bot={b} size={28} />
                    <StatusDot bot={b} />
                  </span>
                  <span className="mini-name">{b.name}</span>
                  <span className="mini-sub">{statusText(b, s)}</span>
                </button>
              ))}
            </div>
          ) : (
            <p>No bots yet. Describe one in the chat to get started.</p>
          )}
        </section>
      </div>
    </aside>
  );
}

// Who a bot's messages come from in Discord: the camel app for every bot on
// the shared app (later: its own Discord bot).
function useAuthor(bot: Bot) {
  const { s } = useApp();
  const own = ownBot(s, bot);
  if (own) return { name: own.name, avatar: <BotAvatar bot={own} size={40} /> };
  return { name: SHARED_NAME, avatar: <CamelMark size={40} /> };
}

function TestChannel({ bot, picker }: { bot: Bot; picker?: boolean }) {
  const { s, set, openBot, test, connect, build } = useApp();
  const msgs = s.playground[bot.id] ?? [];
  const typing = s.botTyping === bot.id;
  const last = msgs[msgs.length - 1];
  const scroll = useStickyScroll(
    msgs.length + (typing ? "t" : "") + JSON.stringify(last?.reactions),
    last?.from === "you",
  );
  const channel = testChannel(bot);
  const author = useAuthor(bot);
  // "Add to Discord" once it has answered a test; "Reset" once it saved.
  const replied = msgs.some((m) => m.from === "bot");
  const saved = Object.keys(s.memory[bot.id] ?? {}).length > 0;
  const first = COMMANDS[bot.behavior][0]?.name ?? "help";
  return (
    <section
      className={"test-panel" + (s.phoneTry ? " phone-open" : "")}
      aria-label={`${bot.name}'s test channel`}
    >
      <div className="tp-head">
        <button
          className="icon-btn tp-back"
          aria-label="Back to the chat"
          onClick={() => set((st) => ({ ...st, phoneTry: false }))}
        >
          <Icon name="chevron" size={20} />
        </button>
        {picker ? (
          <PickerSwitch bot={bot} />
        ) : (
          <span className="tp-name">
            <BotAvatar bot={bot} size={20} />
            <strong>{bot.name}</strong>
          </span>
        )}
        <StatusLine bot={bot} />
        <span className="grow" />
        {!inDiscord(bot) && replied && (
          <Btn small kind="primary" icon="plug" onClick={() => connect(bot)}>
            Add to Discord
          </Btn>
        )}
        <button
          className="icon-btn"
          aria-label={`Ask camel-builder to change ${bot.name}`}
          title={`Ask camel-builder to change ${bot.name}`}
          onClick={() => build(bot.id)}
        >
          <Icon name="pencil" size={16} />
        </button>
        <Btn small onClick={() => openBot(bot.id)}>
          Dashboard
        </Btn>
      </div>
      <div className="tp-channel">
        <Icon name="hash" size={20} />
        <strong>{channel}</strong>
        <span
          className="tp-lock"
          tabIndex={0}
          role="img"
          aria-label="Only you see this. Nothing goes to Discord."
          title="Only you see this. Nothing goes to Discord."
        >
          <Icon name="lock" size={14} />
        </span>
        <span className="grow" />
        {saved && (
          <Menu
            className="icon-btn"
            caret={false}
            label={
              <>
                <Icon name="more" size={20} />
                <span className="sr-only">More for #{channel}</span>
              </>
            }
          >
            {(close) => (
              <button
                role="menuitem"
                className="menu-item"
                onClick={() => {
                  set((st) => resetTestData(st, bot.id));
                  close();
                }}
              >
                <Icon name="undo" size={16} />
                <span title={`Clear what ${bot.name} saved while you tried it`}>
                  Reset test data
                </span>
              </button>
            )}
          </Menu>
        )}
      </div>
      <div className="log" ref={scroll.ref} onScroll={scroll.onScroll}>
        <div className="log-inner">
          <div className="log-start">
            <BotAvatar bot={bot} size={56} />
            <h2>Welcome to #{channel}!</h2>
            <p>
              Only you see this. Try <Talk text={commandText(bot, first)} /> or
              just say something.
              {bot.released !== undefined &&
                " What it saves here is kept apart from the live bot's."}
            </p>
          </div>
          {msgs.map((m, i) => (
            <TestMessage
              key={m.id}
              m={m}
              prev={msgs[i - 1]}
              bot={bot}
              author={author}
            />
          ))}
        </div>
      </div>
      <div className="composer-area">
        <SlashComposer
          bot={bot}
          channel={channel}
          onText={(text) => test(bot.id, { kind: "message", text })}
          onCommand={(name, options) =>
            test(bot.id, { kind: "command", name, options })
          }
        />
        <Typing who={typing ? author.name : null} />
      </div>
    </section>
  );
}

function TestMessage({
  m,
  prev,
  bot,
  author,
}: {
  m: PgMessage;
  prev?: PgMessage;
  bot: Bot;
  author: { name: string; avatar: ReactNode };
}) {
  const { test } = useApp();
  if (m.from === "system")
    return (
      <div className="sys-line">
        <span>{m.text}</span>
      </div>
    );
  const mine = m.from === "you";
  const grouped =
    mine &&
    prev?.from === "you" &&
    minutesApart(prev.at, m.at) < 7 &&
    !m.trigger;
  const click = (c: Component, value?: string, label?: string) =>
    test(bot.id, {
      kind: "interaction",
      id: c.id,
      label: label ?? (c.type === "button" ? c.label : c.placeholder),
      value,
    });
  return (
    <div className="dmsg-wrap">
      {!mine && m.trigger && (
        <div className="dmsg-trigger">
          <span className="peek-spine" />
          <UserAvatar size={16} />
          <strong>{USER.name}</strong>{" "}
          {m.trigger.startsWith("used ") ? (
            <>
              used <span className="peek-cmd">{m.trigger.slice(5)}</span>
            </>
          ) : /^(clicked|picked) /.test(m.trigger) ? (
            m.trigger
          ) : (
            <span className="dmsg-quote">{m.trigger}</span>
          )}
        </div>
      )}
      <Message
        who={
          mine
            ? { name: USER.name, avatar: <UserAvatar /> }
            : { name: author.name, avatar: author.avatar, app: true }
        }
        at={m.at}
        grouped={!!grouped}
      >
        {m.text && <Rich text={m.text} />}
        {m.reply && <ReplyView reply={m.reply} onClick={click} />}
        {m.reactions?.length ? (
          <div className="reactions">
            {m.reactions.map((r, i) => (
              <span key={i} className="reaction">
                {r} <b>1</b>
              </span>
            ))}
          </div>
        ) : null}
      </Message>
    </div>
  );
}

// A bot's reply: text, embeds, buttons and selects, like Discord shows them.
function ReplyView({
  reply,
  onClick,
}: {
  reply: Reply;
  onClick: (c: Component, value?: string, label?: string) => void;
}) {
  return (
    <>
      {reply.content && <Rich text={reply.content} />}
      {reply.embeds?.map((e, i) => (
        <div key={i} className="dembed" style={accent(e.color ?? "#4e5058")}>
          {e.title && (
            <div className="dembed-title">
              <Rich text={e.title} />
            </div>
          )}
          {e.description && (
            <div className="dembed-desc">
              <Rich text={e.description} />
            </div>
          )}
          {e.fields?.length ? (
            <div className="dembed-fields">
              {e.fields.map((f, j) => (
                <div key={j} className={f.inline ? "inline" : ""}>
                  <b>{f.name}</b>
                  <span>{f.value}</span>
                </div>
              ))}
            </div>
          ) : null}
          {e.footer && <div className="dembed-footer">{e.footer}</div>}
        </div>
      ))}
      {reply.rows?.map((row, i) => (
        <div key={i} className="drow">
          {row.map((c) =>
            c.type === "button" ? (
              <button
                key={c.id}
                className={"dbtn " + c.style}
                onClick={() => onClick(c)}
              >
                {c.emoji && <span aria-hidden="true">{c.emoji}</span>}
                {c.label}
              </button>
            ) : (
              <select
                key={c.id}
                className="dselect"
                defaultValue=""
                aria-label={c.placeholder}
                onChange={(e) =>
                  onClick(
                    c,
                    e.target.value,
                    c.options.find((o) => o.value === e.target.value)?.label,
                  )
                }
              >
                <option value="" disabled>
                  {c.placeholder}
                </option>
                {c.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ),
          )}
        </div>
      ))}
      {reply.ephemeral && (
        <div className="ephemeral-note">
          <Icon name="info" size={14} /> Only you can see this
        </div>
      )}
    </>
  );
}

// The test channel's message box: plain messages, or slash commands with
// suggestions (`/roll sides:6`; `/mochi roll …` works too).
const OPTION = /(\w+):(?:"([^"]*)"|(\S+))/g;
// Commands as people type them: `/mochi roll` on Camel's app, `/roll` on
// the bot's own app.
function parseSlash(input: string, bot: Bot, commands: CommandSpec[]) {
  const text = input.trim();
  const own = !!bot.app;
  const prefix = own ? "/" : `/${bot.name} `;
  if (!own && !text.toLowerCase().startsWith(prefix.toLowerCase())) {
    const bare = /^\/(\S+)/.exec(text)?.[1];
    const known = commands.find((c) => c.name === bare?.toLowerCase());
    return {
      problem: known
        ? `On Camel's app, ${bot.name}'s commands start with its name: ${commandText(bot, known.name)}`
        : `Type ${prefix.trim()} to see ${bot.name}'s commands.`,
    };
  }
  const m = /^(\S*)\s*(.*)$/s.exec(text.slice(prefix.length));
  if (!m) return null;
  const name = m[1].toLowerCase();
  const cmd = commands.find((c) => c.name === name);
  if (!cmd)
    return {
      problem: name
        ? `${bot.name} doesn't have ${commandText(bot, name)}. Type ${prefix.trim()} to see its commands.`
        : "Type a command name",
    };
  const options: Record<string, string | number> = {};
  const specs = cmd.options ?? [];
  let used = false;
  for (const f of m[2].matchAll(OPTION)) {
    used = true;
    const spec = specs.find((o) => o.name === f[1].toLowerCase());
    if (!spec)
      return { problem: `${commandText(bot, cmd.name)} has no ${f[1]} option` };
    const raw = (f[2] ?? f[3]).replace(/^@/, "");
    if (spec.type === "integer" && !Number.isInteger(Number(raw)))
      return { problem: `${spec.name} needs a whole number` };
    options[spec.name] = spec.type === "integer" ? Number(raw) : raw;
  }
  const bare = m[2].replace(OPTION, "").trim();
  if (bare && !used && specs[0]) {
    const raw = bare.replace(/^@/, "");
    if (specs[0].type === "integer" && !Number.isInteger(Number(raw)))
      return { problem: `${specs[0].name} needs a whole number` };
    options[specs[0].name] = specs[0].type === "integer" ? Number(raw) : raw;
  }
  for (const o of specs)
    if (o.required && !(o.name in options))
      return { problem: `${o.name} is required` };
  return { name: cmd.name, options };
}
function SlashComposer({
  bot,
  channel,
  onText,
  onCommand,
}: {
  bot: Bot;
  channel: string;
  onText: (text: string) => void;
  onCommand: (name: string, options: Record<string, string | number>) => void;
}) {
  const { s, set } = useApp();
  const key = "pg:" + bot.id;
  const value = s.drafts[key] ?? "";
  const setValue = (v: string) =>
    set((st) => ({ ...st, drafts: { ...st.drafts, [key]: v } }));
  const [active, setActive] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const commands = COMMANDS[bot.behavior];
  const full = (c: CommandSpec) => commandText(bot, c.name);
  const typed = value.toLowerCase();
  // The command typed so far (with its options after it), if any.
  const chosen = commands.find((c) =>
    typed.startsWith(full(c).toLowerCase() + " "),
  );
  const suggestions: { label: string; sub: string; apply: string }[] =
    !typed.startsWith("/")
      ? []
      : !chosen
        ? commands
            .filter((c) => full(c).toLowerCase().startsWith(typed.trimEnd()))
            .map((c) => ({
              label: full(c),
              sub: c.description,
              apply: full(c) + " ",
            }))
        : (() => {
            if (/\w+:\S*$/.test(value)) return [];
            const tail = /(\w*)$/.exec(value)?.[1] ?? "";
            const rest = value.slice(full(chosen).length);
            return (chosen.options ?? [])
              .filter(
                (o) => !rest.includes(o.name + ":") && o.name.startsWith(tail),
              )
              .map((o) => ({
                label: `${o.name}:`,
                sub: (o.required ? "required · " : "") + o.description,
                apply: value.replace(/(\w*)$/, `${o.name}:`),
              }));
          })();
  const open = suggestions.length > 0;
  const current = Math.min(active, suggestions.length - 1);
  const exact =
    open && !chosen && commands.some((c) => full(c) === value.trim());
  const submit = () => {
    const text = value.trim();
    if (!text) return;
    if (text.startsWith("/")) {
      const parsed = parseSlash(text, bot, commands);
      if (!parsed || "problem" in parsed)
        return setProblem(parsed?.problem ?? "Type a command name");
      onCommand(parsed.name, parsed.options);
    } else onText(text);
    setValue("");
    setProblem(null);
  };
  return (
    <div className="composer slash">
      {open && (
        <div className="autocomplete" role="listbox" aria-label="Commands">
          <div className="ac-head">
            {chosen ? "Options" : `${bot.name}'s commands`}
          </div>
          {suggestions.map((sg, i) => (
            <button
              key={sg.label}
              role="option"
              aria-selected={i === current}
              className={i === current ? "on" : ""}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                setValue(sg.apply);
              }}
            >
              <span className="ac-name">{sg.label}</span>
              <span className="ac-sub">{sg.sub}</span>
            </button>
          ))}
        </div>
      )}
      <div className="composer-box slash-box">
        <button
          className="slash-btn"
          aria-label="Show commands"
          onClick={() => setValue("/")}
        >
          /
        </button>
        <input
          value={value}
          aria-label={`Message #${channel}`}
          placeholder={`Message #${channel}`}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setValue(e.target.value);
            setActive(0);
            setProblem(null);
          }}
          onKeyDown={(e) => {
            if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              setActive(
                (current +
                  (e.key === "ArrowDown" ? 1 : -1) +
                  suggestions.length) %
                  suggestions.length,
              );
            } else if (open && e.key === "Tab") {
              e.preventDefault();
              setValue(suggestions[current].apply);
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (open && !exact) setValue(suggestions[current].apply);
              else submit();
            }
          }}
        />
      </div>
      {problem && (
        <p className="slash-hint error" aria-live="polite">
          {problem}
        </p>
      )}
    </div>
  );
}

/* ---------- bot page: Build and Dashboard ---------- */

function BotPage({ bot, tab }: { bot: Bot; tab: DashTab }) {
  return (
    <main className="main">
      <div className="chat-col">
        <header className="main-head">
          <BotAvatar bot={bot} size={24} />
          <h1>{bot.name}</h1>
          <div className="head-actions">
            <DemoPill />
          </div>
        </header>
        <Dashboard key={bot.id} bot={bot} tab={tab} />
      </div>
    </main>
  );
}

function PrimaryAction({ bot }: { bot: Bot }) {
  const { connect, set } = useApp();
  if (!inDiscord(bot))
    return (
      <Btn kind="primary" icon="plug" onClick={() => connect(bot)}>
        Add to Discord
      </Btn>
    );
  if (bot.changes)
    return (
      <Btn
        kind="success"
        icon="rocket"
        onClick={() =>
          set((st) => {
            const r = publishNow(st, bot.id, "you");
            return {
              ...r.st,
              toast: { id: uid(), text: `${bot.name} is updated in Discord` },
            };
          })
        }
      >
        Publish changes
      </Btn>
    );
  // Up to date: the status line says so.
  return null;
}

const DASH_TABS: [DashTab, string][] = [
  ["activity", "Activity"],
  ["versions", "Versions"],
  ["channels", "Channels"],
  ["settings", "Settings"],
];
function Dashboard({ bot, tab }: { bot: Bot; tab: DashTab }) {
  const { s, openBot, build } = useApp();
  const events = s.activity[bot.id] ?? [];
  const day = events.filter(
    (e) => Date.now() - new Date(e.at).getTime() < 86400000,
  );
  return (
    <div className="page-scroll">
      <div className="dash" style={accent(bot.color)}>
        <div className="dash-hero">
          <BotAvatar bot={bot} size={64} />
          <div className="dash-id">
            <h2>{bot.name}</h2>
            <div className="dash-meta">
              <StatusLine bot={bot} />
              {events[0] ? <span>Last used {ago(events[0].at)}</span> : null}
            </div>
            <p className="muted">{bot.description}</p>
          </div>
          <div className="dash-actions">
            <Btn
              icon="chat"
              title="Opens the chat with camel-builder"
              aria-label={`Build ${bot.name} in the chat`}
              onClick={() => build(bot.id)}
            >
              Build
            </Btn>
            <PrimaryAction bot={bot} />
          </div>
        </div>
        <BotProblems bot={bot} />
        {events.length > 0 && (
          <div className="stats">
            <div className="stat">
              <span>Last 24 hours</span>
              <b>
                {day.length} {day.length === 1 ? "use" : "uses"}
              </b>
            </div>
          </div>
        )}
        <nav className="subtabs" aria-label="Dashboard sections">
          {DASH_TABS.filter(
            // Versions only matter from the second one.
            ([t]) => t !== "versions" || bot.versions.length > 1,
          ).map(([t, label]) => (
            <button
              key={t}
              className={tab === t ? "on" : ""}
              aria-current={tab === t ? "page" : undefined}
              onClick={() => openBot(bot.id, t)}
            >
              {label}
            </button>
          ))}
        </nav>
        {tab === "activity" && <ActivityPanel bot={bot} events={events} />}
        {tab === "versions" && <VersionsPanel bot={bot} />}
        {tab === "channels" && <ChannelsPanel bot={bot} />}
        {tab === "settings" && <SettingsPanel bot={bot} />}
      </div>
    </div>
  );
}

const ACTIVITY_ICON: Record<Activity["kind"], IconName> = {
  command: "slash",
  message: "chat",
  interaction: "pointer",
  schedule: "clock",
};
// Activity. Problems (failed events) are marked in the list, in plain
// words, with "Ask camel-builder to fix" and the technical error one click
// away. When there are any, a small chip filters to them. No problems, no
// control. (The "Activity" tab above names the section.)
function ActivityPanel({ bot, events }: { bot: Bot; events: Activity[] }) {
  const { build } = useApp();
  const [only, setOnly] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  if (!events.length)
    return (
      <div className="empty">
        <b>Nothing yet</b>
        <span>
          When people use {bot.name} in Discord, it shows up here as it happens.
        </span>
      </div>
    );
  const problems = events.filter((e) => !e.ok).length;
  const shown = only ? events.filter((e) => !e.ok) : events;
  const what = (e: Activity) =>
    e.kind === "command"
      ? commandText(bot, e.name ?? "")
      : e.kind === "interaction"
        ? `the ${e.name} button`
        : e.kind === "schedule"
          ? `its ${e.name} schedule`
          : "a message";
  return (
    <section className="act-section" aria-label="Activity">
      {problems > 0 && (
        <div className="act-head">
          <button
            className={"problem-chip" + (only ? " on" : "")}
            aria-pressed={only}
            onClick={() => setOnly(!only)}
            title={only ? "Show everything" : "Show only problems"}
          >
            <Icon name="warn" size={14} />
            {only
              ? `Showing ${problems} ${problems === 1 ? "problem" : "problems"}`
              : `${problems} ${problems === 1 ? "problem" : "problems"}`}
            {only && <Icon name="x" size={14} />}
          </button>
        </div>
      )}
      <ol className="list">
        {shown.map((e) => (
          <li key={e.id} className={"act" + (e.ok ? "" : " problem")}>
            <span className="act-icon">
              <Icon name={ACTIVITY_ICON[e.kind]} size={16} />
            </span>
            <div className="act-text">
              {e.ok ? (
                <div>
                  {e.kind === "command" ? (
                    <>
                      <b>{e.user}</b> <span className="muted">used</span>{" "}
                      <code>{commandText(bot, e.name ?? "")}</code>
                    </>
                  ) : e.kind === "interaction" ? (
                    <>
                      <b>{e.user}</b> <span className="muted">clicked</span>{" "}
                      {e.name}
                    </>
                  ) : e.kind === "schedule" ? (
                    <>
                      <span className="muted">Ran on schedule</span>{" "}
                      <code>{e.name}</code>
                    </>
                  ) : (
                    <>
                      <b>{e.user}</b>{" "}
                      <span className="muted">sent a message</span>
                    </>
                  )}
                  {e.channel && <span className="muted"> in #{e.channel}</span>}
                </div>
              ) : (
                <>
                  <div>
                    <b>Failed on </b>
                    <code>{what(e)}</code>
                    <span className="muted">
                      {e.user ? ` for ${e.user}` : ""}
                      {e.channel ? ` in #${e.channel}` : ""}
                    </span>
                  </div>
                  <div className="act-fix">
                    <Btn
                      small
                      onClick={() =>
                        build(
                          bot.id,
                          `${
                            e.kind === "command"
                              ? `the ${e.name} command`
                              : what(e)
                          } is failing, can you fix it?`,
                        )
                      }
                    >
                      Ask camel-builder to fix
                    </Btn>
                    {e.error && (
                      <button
                        className="link-btn"
                        aria-expanded={open === e.id}
                        onClick={() => setOpen(open === e.id ? null : e.id)}
                      >
                        Details
                      </button>
                    )}
                  </div>
                  {open === e.id && e.error && (
                    <div className="act-error">{e.error}</div>
                  )}
                </>
              )}
            </div>
            <span className={"act-ok " + (e.ok ? "ok" : "bad")}>
              <Icon name={e.ok ? "check" : "warn"} size={14} />
            </span>
            <time className="muted small act-time">{ago(e.at)}</time>
          </li>
        ))}
      </ol>
    </section>
  );
}

function VersionsPanel({ bot }: { bot: Bot }) {
  const { set } = useApp();
  const [confirming, setConfirming] = useState<number | null>(null);
  const schedules = SCHEDULES[bot.behavior];
  if (!bot.versions.length)
    return (
      <div className="empty">
        <span>
          No versions yet. Each time you publish, a version is saved here, so
          you can always go back.
        </span>
      </div>
    );
  return (
    <>
      <ol className="list">
        {[...bot.versions].reverse().map((v) => {
          const live = v.n === bot.released;
          const newer = bot.released !== undefined && v.n > bot.released;
          return (
            <li key={v.n} className={"ver" + (live ? " live" : "")}>
              <div className="ver-text">
                <div>
                  <b>Version {v.n}</b>
                  {live && <span className="tag live">Live</span>}
                  {newer && <span className="tag">Not published</span>}
                </div>
                <span className="muted small">
                  {v.commands.map((c) => commandText(bot, c)).join(", ") ||
                    "No commands"}{" "}
                  · {fmtDay(v.at)}
                </span>
              </div>
              {inDiscord(bot) && !live ? (
                newer ? (
                  <Btn
                    small
                    kind="primary"
                    onClick={() =>
                      set((st) =>
                        logEvent(
                          {
                            ...st,
                            bots: st.bots.map((b) =>
                              b.id === bot.id ? { ...b, released: v.n } : b,
                            ),
                          },
                          "publish",
                          `published <@${bot.id}> v${v.n}`,
                          "you",
                        ),
                      )
                    }
                  >
                    Publish
                  </Btn>
                ) : confirming === v.n ? (
                  <span className="confirm-inline">
                    <span className="muted small">
                      Discord switches to v{v.n} now. Saved data stays.
                    </span>
                    <Btn
                      small
                      kind="primary"
                      onClick={() => {
                        setConfirming(null);
                        set((st) => rollbackTo(st, bot.id, v.n));
                      }}
                    >
                      Roll back
                    </Btn>
                    <Btn small kind="link" onClick={() => setConfirming(null)}>
                      Cancel
                    </Btn>
                  </span>
                ) : (
                  <Btn small onClick={() => setConfirming(v.n)}>
                    Roll back
                  </Btn>
                )
              ) : null}
            </li>
          );
        })}
      </ol>
      {schedules.length > 0 && (
        <p className="hint">
          Runs on its own: {schedules.join(", ")}. Schedules come with each
          version.
        </p>
      )}
    </>
  );
}

function ChannelsPanel({ bot }: { bot: Bot }) {
  const { s, run, connect } = useApp();
  const lines = talkLines(s, bot);
  return (
    <>
      <ul className="list">
        {bot.channels.map((b) => (
          <li key={b.guild + b.channel} className="chan">
            <ServerIcon name={b.guild} size={32} />
            <div className="chan-text">
              <b>#{b.channel}</b>
              <span className="muted small">{b.guild}</span>
            </div>
            <LinkBtn href={channelLink(b)} small>
              Open in Discord
            </LinkBtn>
            <button
              className="icon-btn"
              aria-label={`Remove from #${b.channel}`}
              title={`Remove from #${b.channel}`}
              onClick={() => run(removeChannel(s, bot.id, b.guild, b.channel))}
            >
              <Icon name="x" size={16} />
            </button>
          </li>
        ))}
        {!bot.channels.length && (
          <li className="empty-row muted">
            {bot.name} isn't in any channel right now.
          </li>
        )}
      </ul>
      <div className="ov-actions-row">
        <Btn icon="plus" onClick={() => connect(bot)}>
          Add a channel
        </Btn>
      </div>
      {bot.channels.length > 0 && (
        <section className="talk-box">
          <h3>How people use it</h3>
          <p className="muted small">
            In its channels, {bot.name} sees every message. Anywhere else in
            those servers:
          </p>
          <ul>
            {lines.map((t) => (
              <li key={t.text}>
                <Talk text={t.text} />
                <span className="muted small">{t.note}</span>
              </li>
            ))}
            <li>
              <span className="muted small">
                or reply to one of its messages
              </span>
            </li>
          </ul>
        </section>
      )}
    </>
  );
}

// Only settings: the Discord app it runs on, its name and picture, and
// (under More) pause, download and delete. Problems that stop it answering
// show above the tabs (BotProblems), with their fix.
function SettingsPanel({ bot }: { bot: Bot }) {
  const { set, modal, toast } = useApp();
  return (
    <div className="settings-list">
      <AppRow bot={bot} />
      <NameRow key={bot.name} bot={bot} />
      <PictureRow bot={bot} />
      <div className="set-row column more-row">
        <More label="Pause, download or delete">
          {bot.released !== undefined && (
            <div className="set-row toggle-row">
              <div>
                <b>Pause</b>
                <span className="muted small">
                  {bot.status === "paused"
                    ? `${bot.name} is paused: it ignores messages and commands.`
                    : "Stop answering in Discord for now. Nothing is lost."}
                </span>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={bot.status === "paused"}
                  onChange={(e) =>
                    set((st) => setPaused(st, bot.id, e.target.checked))
                  }
                />
                <span />
              </label>
            </div>
          )}
          <div className="set-row">
            <div>
              <b>Download its data</b>
              <span className="muted small">
                A copy of everything {bot.name} has saved.
              </span>
            </div>
            <Btn
              small
              onClick={() =>
                toast("Demo mode: there's no real data to download.")
              }
            >
              Download
            </Btn>
          </div>
          <div className="set-row danger">
            <div>
              <b>Delete bot</b>
              <span className="muted small">
                Removes it from Discord and erases its versions and data for
                good.
              </span>
            </div>
            <Btn
              small
              kind="danger-outline"
              icon="trash"
              onClick={() => modal({ kind: "delete", botId: bot.id })}
            >
              Delete
            </Btn>
          </div>
        </More>
      </div>
    </div>
  );
}

// A new token for one of your apps (PUT /api/apps/{id}/token). It keeps its
// bot, channels and commands. `field` is the private token box.
function useReplaceToken(d: DiscordBot | undefined) {
  const { s, set, toast } = useApp();
  const later = useFakeCheck();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const submit = () => {
    if (!d) return;
    setBusy(true);
    setError(false);
    later(1300, () => {
      setBusy(false);
      if (s.settings.token === "rejects") return setError(true);
      const user = usedBy(s, d);
      set((st) =>
        logEvent(
          tokenAccepted(st, { purpose: "replace", discordBotId: d.id }).st,
          "connect",
          `gave Discord app **${d.name}** a new token`,
          "you",
        ),
      );
      setOpen(false);
      toast(
        user?.status === "paused"
          ? `New token saved. ${user.name} stays paused until you resume it.`
          : user
            ? `New token saved. ${user.name} is answering again.`
            : `New token saved. ${d.name} is ready to use.`,
      );
    });
  };
  return {
    open,
    start: () => {
      setError(false);
      setOpen(true);
    },
    field: (
      <SecureTokenField
        busy={busy}
        error={error}
        appId={d?.appId}
        submitLabel="Save"
        autoFocus
        onSubmit={submit}
        onCancel={open ? () => setOpen(false) : undefined}
      />
    ),
  };
}

// What stops the bot answering, with the fix right here: a token Discord
// stopped accepting, an app that's turned off, a pause, or a server its app
// isn't in yet (after switching apps). Above the tabs, so every tab shows
// it; one at a time.
function BotProblems({ bot }: { bot: Bot }) {
  const { s, set, run, modal, toast } = useApp();
  const own = ownBot(s, bot);
  const replace = useReplaceToken(own);
  const [waiting, setWaiting] = useState<string[]>([]);
  if (own?.status === "needs_token")
    return (
      <div className="notice warn">
        <Icon name="warn" size={18} />
        <span>
          Discord stopped accepting {bot.name}'s token, so it isn't answering.
          It keeps its channels.
        </span>
        {replace.open ? (
          replace.field
        ) : (
          <Btn small kind="primary" onClick={replace.start}>
            Paste a new token
          </Btn>
        )}
      </div>
    );
  if (own?.status === "disabled")
    return (
      <div className="notice warn">
        <Icon name="warn" size={18} />
        <span>
          Its Discord app is turned off, so {bot.name} isn't answering. Switch
          to another app to keep it going.
        </span>
        <Btn small kind="primary" onClick={() => modal(SWITCH(bot.id))}>
          Switch app
        </Btn>
      </div>
    );
  if (bot.status === "paused")
    return (
      <div className="notice warn">
        <Icon name="info" size={18} />
        <span>
          {bot.name} is paused. It ignores messages and commands until you
          resume it.
        </span>
        <Btn
          small
          kind="primary"
          onClick={() => {
            set((st) => setPaused(st, bot.id, false));
            toast(`${bot.name} is answering again`);
          }}
        >
          Resume
        </Btn>
      </div>
    );
  const missing = missingServers(s, bot);
  if (!missing.length) return null;
  const app = own?.name ?? SHARED_NAME;
  return (
    <div className="notice warn">
      <Icon name="warn" size={18} />
      <span>
        {app} isn't in {missing.join(" or ")} yet, so it can't answer there.
      </span>
      {missing.map((g) =>
        waiting.includes(g) ? (
          <em key={g} className="muted small waiting">
            <span className="spinner dark" /> Waiting for Discord…
          </em>
        ) : (
          <Btn
            key={g}
            small
            kind="primary"
            onClick={() => {
              setWaiting((w) => [...w, g]);
              run(addAppToServer(s, bot.id, g));
            }}
          >
            {missing.length > 1 ? `Add to ${g}` : "Add to server"}
            <Icon name="external" size={14} />
          </Btn>
        ),
      )}
      {s.settings.demo && (
        <p className="pf-demo">Demo mode: Discord isn't opened.</p>
      )}
    </div>
  );
}

const SWITCH = (botId: string): Modal => ({
  kind: "connect",
  botId,
  start: "app",
  switching: true,
});

// The Discord app it runs on (PUT /api/bots/{id}/app). Change opens the
// Switch app picker. Your own app: a ⋯ menu for what's rarely needed.
function AppRow({ bot }: { bot: Bot }) {
  const { s, set, modal } = useApp();
  const own = ownBot(s, bot);
  const replace = useReplaceToken(own);
  const later = useFakeCheck();
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const cmd = COMMANDS[bot.behavior][0]?.name ?? "help";
  const refresh = () => {
    if (!own) return;
    setAsking(true);
    setNote("");
    later(1000, () => {
      setAsking(false);
      if (s.settings.token !== "rejects")
        return setNote("Up to date with Discord.");
      set((st) =>
        logEvent(
          markRevoked(st, own.id, "needs_token"),
          "warn",
          `updated Discord app **${own.name}** from Discord: Discord no longer accepts its token`,
          "you",
        ),
      );
    });
  };
  return (
    <div className="set-row column">
      <div>
        <b>Discord app</b>
      </div>
      <div className="app-row">
        {own ? <BotAvatar bot={own} size={40} /> : <CamelMark size={40} />}
        <div className="grow">
          <div className="app-title">
            <strong>{own ? own.name : SHARED_NAME}</strong> <AppTag />
            {own && own.status !== "ready" && (
              <span className={"chip " + own.status}>
                {STATUS_LABEL[own.status]}
              </span>
            )}
          </div>
          <p className="muted small">
            {own ? "Your app" : "Camel's app"}. Replies as{" "}
            {own ? own.name : SHARED_NAME}, with{" "}
            <code>{commandText(bot, cmd)}</code>.
          </p>
        </div>
        <div className="app-row-actions">
          <Btn small onClick={() => modal(SWITCH(bot.id))}>
            Change
          </Btn>
          {own && (
            <Menu
              className="icon-btn"
              caret={false}
              label={
                <>
                  <Icon name="more" size={20} />
                  <span className="sr-only">More for {own.name}</span>
                </>
              }
            >
              {(close) => (
                <>
                  <button
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      close();
                      refresh();
                    }}
                  >
                    Update from Discord
                  </button>
                  <button
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      close();
                      replace.start();
                    }}
                  >
                    Paste a new token
                  </button>
                  <a
                    role="menuitem"
                    className="menu-item"
                    href={editInDiscord(own.appId)}
                    target="_blank"
                    rel="noreferrer"
                    onClick={close}
                  >
                    Open Discord's developer site
                    <Icon name="external" size={14} />
                  </a>
                </>
              )}
            </Menu>
          )}
        </div>
      </div>
      {asking && (
        <p className="field-note">
          <span className="spinner dark" /> Asking Discord…
        </p>
      )}
      {note && <p className="field-note">{note}</p>}
      {replace.open && replace.field}
      {own?.status === "ready" &&
        !own.messageContent &&
        needsMessages(bot.description, bot.behavior) && (
          <MessageContentNote d={own} />
        )}
    </div>
  );
}

// Its name. On Camel's app it's also the command (lowercase). On its own
// app it's the app's name in Discord too (PATCH /api/apps/{id}), which
// Discord lets change about twice an hour.
function NameRow({ bot }: { bot: Bot }) {
  const { s, set, toast } = useApp();
  const own = ownBot(s, bot);
  const [name, setName] = useState(bot.name);
  const [wait, setWait] = useState(false);
  const cmd = COMMANDS[bot.behavior][0]?.name ?? "help";
  const next = own ? name.trim() : slugName(name);
  const changed = !!next && next !== bot.name;
  const problem = !changed
    ? null
    : own
      ? discordNameProblem(next)
      : renameProblem(s, bot.id, next);
  const locked = !!own && own.status !== "ready";
  const save = () => {
    if (!changed || problem || locked) return;
    if (own && s.settings.discord === "wait") return setWait(true);
    set((st) =>
      own
        ? logEvent(
            applyLook(st, bot.id, { name: next }),
            "discord",
            `renamed ${bot.name} to <@${bot.id}> in Discord`,
            "you",
          )
        : renameBot(st, bot.id, next),
    );
    toast(own ? `Renamed to ${next}, in Discord too` : `Renamed to ${next}`);
  };
  return (
    <div className="set-row">
      <div>
        <b>Name</b>
        <span className="muted small">
          {own ? (
            locked ? (
              "You can change it once Discord accepts its token again."
            ) : (
              "Changes it in Discord too. Discord allows about two name changes an hour."
            )
          ) : (
            <>
              People use <Talk text={`/${next || bot.name} ${cmd}`} />.
              Lowercase, because it's also the command.
            </>
          )}
        </span>
        {problem && <span className="field-error">{problem}</span>}
        {wait && <span className="wait-text">{waitText("name")}</span>}
      </div>
      <form
        className="row-form"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <input
          value={name}
          maxLength={32}
          aria-label="Name"
          disabled={locked}
          onChange={(e) => {
            setName(e.target.value);
            setWait(false);
          }}
        />
        {changed && !locked && (
          <Btn small kind="primary" type="submit" disabled={!!problem}>
            Save
          </Btn>
        )}
      </form>
    </div>
  );
}

// Its picture: shown in Camel only on Camel's app; on its own app it's the
// app's avatar in Discord too. Own app: About me and custom status are one
// click away.
function PictureRow({ bot }: { bot: Bot }) {
  const { s, set, toast } = useApp();
  const own = ownBot(s, bot);
  const [wait, setWait] = useState(false);
  const locked = !!own && own.status !== "ready";
  return (
    <div className="set-row column">
      <div>
        <b>Picture</b>
        <span className="muted small">
          {!own
            ? "Shown in Camel."
            : locked
              ? "You can change it once Discord accepts its token again."
              : "Changes it in Discord too."}
        </span>
        {wait && <span className="wait-text">{waitText("picture")}</span>}
      </div>
      <LookPicker
        look={bot}
        label={`Picture for ${bot.name}`}
        disabled={locked}
        onPick={(look) => {
          if (!own) return set((st) => patchBot(st, bot.id, look));
          if (s.settings.discord === "wait") return setWait(true);
          set((st) =>
            logEvent(
              applyLook(st, bot.id, look),
              "discord",
              `changed <@${bot.id}>'s picture in Discord`,
              "you",
            ),
          );
          toast(`${bot.name}'s picture is updated in Discord`);
        }}
      />
      {own && !locked && <ProfileMore key={own.id} bot={bot} own={own} />}
    </div>
  );
}
function ProfileMore({ bot, own }: { bot: Bot; own: DiscordBot }) {
  const { set, toast } = useApp();
  const [about, setAbout] = useState(own.about ?? "");
  const [status, setStatus] = useState(own.activity ?? "");
  const changed =
    about !== (own.about ?? "") || status.trim() !== (own.activity ?? "");
  const tips = PROFILE[bot.behavior];
  return (
    <More label="More profile options">
      <label className="field">
        <span>About me</span>
        <textarea
          rows={3}
          maxLength={400}
          value={about}
          placeholder={tips.about}
          onChange={(e) => setAbout(e.target.value)}
        />
      </label>
      <label className="field">
        <span>Custom status</span>
        <input
          maxLength={128}
          value={status}
          placeholder={tips.status}
          onChange={(e) => setStatus(e.target.value)}
        />
      </label>
      {changed && (
        <div className="ov-actions-row">
          <Btn
            small
            kind="primary"
            onClick={() => {
              set((st) =>
                logEvent(
                  {
                    ...st,
                    discordBots: st.discordBots.map((d) =>
                      d.id === own.id
                        ? {
                            ...d,
                            about: about || undefined,
                            activity: status.trim() || undefined,
                          }
                        : d,
                    ),
                  },
                  "discord",
                  `updated **${own.name}**'s profile in Discord`,
                  "you",
                ),
              );
              toast(`${own.name}'s profile is updated in Discord`);
            }}
          >
            Save to Discord
          </Btn>
        </div>
      )}
    </More>
  );
}
// Discord's Message Content setting, with Camel's one-click switch (apps in
// fewer than 100 servers). Only for bots that read ordinary messages.
function MessageContentNote({ d }: { d: DiscordBot }) {
  const { set } = useApp();
  return (
    <div className="notice info">
      <Icon name="info" size={18} />
      <span>
        Message Content is off, so {d.name} only reads messages that mention it,
        reply to it, or are DMs.
      </span>
      <Btn
        small
        onClick={() =>
          set((st) =>
            logEvent(
              {
                ...st,
                discordBots: st.discordBots.map((x) =>
                  x.id === d.id ? { ...x, messageContent: true } : x,
                ),
              },
              "discord",
              `turned on Message Content for **${d.name}**`,
              "you",
            ),
          )
        }
      >
        Turn it on
      </Btn>
    </div>
  );
}
// The servers a bot's channels are in, and whether its app is there yet
// (after moving apps, each needs "Add to server").
function AppServers({ bot, always }: { bot: Bot; always?: boolean }) {
  const { s, run } = useApp();
  const [waiting, setWaiting] = useState<string[]>([]);
  const servers = [...new Set(bot.channels.map((c) => c.guild))];
  const missing = missingServers(s, bot);
  if (!servers.length || (!missing.length && !always)) return null;
  const name = ownBot(s, bot)?.name ?? SHARED_NAME;
  return (
    <div className="app-servers">
      <p className="muted small">
        {missing.length
          ? `Add ${name} to these servers so it can answer there:`
          : `${name} is in all of these servers now:`}
      </p>
      <ul>
        {servers.map((g) => (
          <li key={g}>
            <ServerIcon name={g} size={28} />
            <span className="grow">{g}</span>
            {!missing.includes(g) ? (
              <span className="ok-tag">
                <Icon name="check" size={14} /> Added
              </span>
            ) : waiting.includes(g) ? (
              <span className="muted small">
                <span className="spinner dark" /> Waiting for Discord…
              </span>
            ) : (
              <Btn
                small
                kind="primary"
                onClick={() => {
                  setWaiting((w) => [...w, g]);
                  run(addAppToServer(s, bot.id, g));
                }}
              >
                Add to server <Icon name="external" size={14} />
              </Btn>
            )}
          </li>
        ))}
      </ul>
      {s.settings.demo && (
        <p className="pf-demo">Demo mode: Discord isn't opened.</p>
      )}
    </div>
  );
}

/* ---------- making a bot: one stepped flow for everyone ---------- */

const IDEAS: {
  emoji: string;
  label: string;
  prompt: string;
}[] = [
  {
    emoji: "🎲",
    label: "Dice roller",
    prompt: "Roll dice for our D&D group, with a button to roll again",
  },
  {
    emoji: "🧠",
    label: "Trivia night",
    prompt:
      "Post a trivia question when asked, with answer buttons, and keep score",
  },
  {
    emoji: "👋",
    label: "Welcome people",
    prompt:
      "Welcome new members with a friendly message and show them the rules",
  },
  {
    emoji: "💡",
    label: "Fun facts",
    prompt: "Share a fun fact when asked, and one every morning",
  },
];
const cap = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

const STEP_LABEL: Record<FlowStep, string> = {
  describe: "What it does",
  app: "How it shows up",
  connect: "Connect your app",
  name: "Name and picture",
};
// Camel's app: 3 steps. Your own app: 4. "Use my own app" for a bot that
// exists: only the connect step.
const flowSteps = (d: Draft): FlowStep[] =>
  d.botId
    ? ["connect"]
    : d.app === "own"
      ? ["describe", "app", "connect", "name"]
      : ["describe", "app", "name"];
// The avatar the pretend token check reads from Discord.
const FOUND_PICTURE: Record<Behavior, string> = {
  dice: "dice",
  trivia: "cat",
  welcome: "sunset",
  facts: "sunset",
  hello: "cat",
};

function CreateFlow({ draft }: { draft: Draft }) {
  const app = useApp();
  const { s, home, create, connectOwn } = app;
  const patch = app.draft;
  const forBot = draft.botId ? findBot(s, draft.botId) : undefined;
  const sug = useMemo(
    () => suggestBot(s, draft.words),
    // Suggestions avoid the names of your bots.
    [draft.words, s.bots],
  );
  const behavior = forBot?.behavior ?? sug.behavior;
  const steps = flowSteps(draft);
  const at = Math.max(0, steps.indexOf(draft.step));
  const go = (step: FlowStep) => patch({ step });
  const next = () => at < steps.length - 1 && go(steps[at + 1]);
  const f = draft.found;
  const camelName = draft.camel.name ?? sug.name;
  // Commands always use the cleaned name ("Dicey Bot" → "dicey-bot").
  const command = slugName(camelName) || sug.name;
  const camelLook = draft.camel.look ?? sug.look;
  const ownName = draft.own.name ?? f?.name ?? cap(forBot?.name ?? sug.name);
  const ownLook = draft.own.look ?? f?.look ?? forBot ?? camelLook;
  const tooSoon =
    s.settings.discord === "wait" && f
      ? {
          name: ownName.trim() !== f.name,
          picture:
            ownLook.emoji !== f.look.emoji ||
            ownLook.color !== f.look.color ||
            ownLook.picture !== f.look.picture,
        }
      : { name: false, picture: false };
  const own = draft.app === "own";
  const name = own ? ownName.trim() : camelName;
  // A warning that blocks adding it to servers (Code Grant).
  const blocked = !!f?.codeGrant;
  // At the most apps one account can have, only one connected before works.
  const full = s.discordBots.length >= MAX_DISCORD_BOTS && !f?.id;
  // A typed (not pasted) token: Continue checks it first.
  const [typed, setTyped] = useState(false);
  useEffect(() => setTyped(false), [draft.step]);
  const token = useRef<{ check: (then: () => void) => void } | null>(null);

  let primary: { label: string; disabled?: boolean; go: () => void };
  if (draft.step === "describe")
    primary = { label: "Continue", disabled: !draft.words.trim(), go: next };
  else if (draft.step === "app") primary = { label: "Continue", go: next };
  else if (draft.step === "connect")
    primary =
      forBot && f
        ? {
            label: blocked ? "Connect anyway" : `Connect ${f.name}`,
            disabled: full,
            go: () => connectOwn(forBot.id, f),
          }
        : {
            label: blocked ? "Continue anyway" : "Continue",
            disabled: (!f && !typed) || full,
            go: f ? next : () => token.current?.check(next),
          };
  else
    primary = {
      label: `Create ${name || "your bot"}`,
      disabled: own
        ? !!discordNameProblem(ownName) || tooSoon.name || tooSoon.picture
        : !!newNameProblem(camelName),
      go: () => create(draft),
    };
  const back = at > 0 ? () => go(steps[at - 1]) : null;
  const toCamel = forBot
    ? () => {
        home();
        app.focusBot(forBot.id);
      }
    : () => patch({ app: "camel", step: "app" });
  // The fade above Back and Continue only when the step is taller than the
  // window and content scrolls under the bar.
  const scroller = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(false);
  const measure = () => {
    const el = scroller.current;
    if (el)
      setStuck(el.scrollHeight - Math.ceil(el.scrollTop) - el.clientHeight > 2);
  };
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    for (const child of el.children) watch.observe(child);
    measure();
    return () => watch.disconnect();
  }, [draft.step]);
  const nav = (
    <>
      {back ? (
        <Btn kind="secondary" onClick={back}>
          Back
        </Btn>
      ) : forBot ? (
        <Btn kind="secondary" onClick={toCamel}>
          Cancel
        </Btn>
      ) : (
        <span />
      )}
      <Btn kind="primary" disabled={primary.disabled} onClick={primary.go}>
        {primary.label}
      </Btn>
    </>
  );
  return (
    <main className="flow" data-step={draft.step}>
      <header className="flow-top">
        <div className="flow-side">
          {!s.bots.length && <img className="flow-logo" src={camel} alt="" />}
        </div>
        {steps.length > 1 ? (
          <Dots steps={steps} at={at} onPick={go} />
        ) : (
          <span className="flow-title">
            {forBot ? `${forBot.name}'s own app` : ""}
          </span>
        )}
        <div className="flow-side right">
          <DemoPill />
          {s.bots.length > 0 && (
            <button
              className="icon-btn"
              aria-label="Close"
              title="Close"
              onClick={forBot ? toCamel : home}
            >
              <Icon name="x" size={20} />
            </button>
          )}
        </div>
      </header>
      <div className="flow-scroll" ref={scroller} onScroll={measure}>
        <div className={"flow-body step-" + draft.step} key={draft.step}>
          {draft.step === "describe" && (
            <DescribeStep draft={draft} onNext={primary.go} />
          )}
          {draft.step === "app" && (
            <AppStep
              draft={draft}
              name={command}
              ownName={ownName}
              ownLook={ownLook}
              behavior={behavior}
              nav={nav}
            />
          )}
          {draft.step === "connect" && (
            <ConnectStep
              draft={draft}
              name={ownName}
              look={ownLook}
              behavior={behavior}
              forBot={forBot}
              onCamel={toCamel}
              onTyped={setTyped}
              token={token}
            />
          )}
          {draft.step === "name" && (
            <NameStep
              draft={draft}
              camelName={camelName}
              camelLook={camelLook}
              ownName={ownName}
              ownLook={ownLook}
              behavior={behavior}
              tooSoon={tooSoon}
            />
          )}
        </div>
        <footer className="flow-foot" data-stuck={stuck || undefined}>
          <div className="flow-foot-inner">{nav}</div>
        </footer>
      </div>
    </main>
  );
}

// Progress dots: the current step is a wide pill, done ones go back.
function Dots({
  steps,
  at,
  onPick,
}: {
  steps: FlowStep[];
  at: number;
  onPick: (s: FlowStep) => void;
}) {
  return (
    <nav className="dots" aria-label="Steps">
      <ol>
        {steps.map((st, i) => (
          <li key={st}>
            <button
              className={"dot" + (i === at ? " on" : i < at ? " done" : "")}
              disabled={i >= at}
              aria-current={i === at ? "step" : undefined}
              aria-label={`Step ${i + 1}: ${STEP_LABEL[st]}${i < at ? ", go back" : ""}`}
              title={i < at ? `Back to: ${STEP_LABEL[st]}` : undefined}
              onClick={() => onPick(st)}
            />
          </li>
        ))}
      </ol>
      <span className="dots-text">
        Step {at + 1} of {steps.length}
      </span>
    </nav>
  );
}

// A secondary detail, one click away.
function More({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={"more" + (open ? " open" : "")}>
      <button
        className="link-btn more-btn"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {label} <Icon name="chevron" size={14} />
      </button>
      {open && <div className="more-body">{children}</div>}
    </div>
  );
}

function DescribeStep({ draft, onNext }: { draft: Draft; onNext: () => void }) {
  const { draft: patch } = useApp();
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // Grows with what's typed, from about 4 lines to half the window, then
  // scrolls.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    const max = window.innerHeight * 0.5;
    el.style.height = Math.min(el.scrollHeight, max) + "px";
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [draft.words]);
  return (
    <>
      <h1>What should your bot do?</h1>
      <p className="muted">
        Describe it in your own words. You can change anything later.
      </p>
      <div className="onb-box">
        <textarea
          ref={box}
          value={draft.words}
          rows={4}
          placeholder="Roll dice for our D&D group, with a button to roll again"
          aria-label="What should your bot do?"
          onChange={(e) => patch({ words: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (draft.words.trim()) onNext();
            }
          }}
        />
      </div>
      <div className="onb-chips">
        {IDEAS.map((i) => (
          <button
            key={i.label}
            className="chip-btn"
            onClick={() => {
              patch({ words: i.prompt });
              box.current?.focus();
            }}
          >
            {i.emoji} {i.label}
          </button>
        ))}
      </div>
    </>
  );
}

// Step 2. One preview, showing the picked option (picking the other card
// switches it). From 1100 px the cards (with Back and Continue) sit on the
// left and the preview on the right; below that, the preview is on top.
function AppStep({
  draft,
  name,
  ownName,
  ownLook,
  behavior,
  nav,
}: {
  draft: Draft;
  // The cleaned command name ("dicey-bot"), and the own app's current name.
  name: string;
  ownName: string;
  ownLook: Look;
  behavior: Behavior;
  // Back and Continue, under the cards from 1100 px.
  nav: ReactNode;
}) {
  const { draft: patch, modal } = useApp();
  const cmd = COMMANDS[behavior][0]?.name ?? "help";
  const f = draft.found;
  const options: {
    kind: AppChoice;
    title: string;
    rec?: boolean;
    lines: ReactNode[];
  }[] = [
    {
      kind: "camel",
      title: "Camel's app",
      rec: true,
      lines: [
        <>Replies as camel</>,
        <>
          Commands like <Pill>{`/${name} ${cmd}`}</Pill>
        </>,
        <>Ready now, nothing to set up</>,
      ],
    },
    {
      kind: "own",
      title: "Your own app",
      lines: [
        <>Replies with its own name and picture</>,
        <>
          Commands like <Pill>/{cmd}</Pill>
        </>,
        f ? (
          <span className="pick-ok">
            Connected: {ownName} <Icon name="check" size={14} />
          </span>
        ) : (
          <>
            About 5 minutes on Discord's developer site. We walk you through it.
          </>
        ),
      ],
    },
  ];
  const cards = (
    <div
      className="pick-rows"
      role="radiogroup"
      aria-label="How your bot appears in Discord"
    >
      {options.map((o) => (
        <label
          key={o.kind}
          className={"pick-row" + (draft.app === o.kind ? " on" : "")}
        >
          <input
            type="radio"
            name="show-up"
            className="sr-only"
            checked={draft.app === o.kind}
            onChange={() => patch({ app: o.kind })}
          />
          <span className="pick-radio" aria-hidden="true" />
          <span className="pick-text">
            <span className="pick-head">
              <strong>{o.title}</strong>
              {o.rec && <span className="rec">Recommended</span>}
            </span>
            <span className="pick-line">
              {o.lines.map((l, i) => (
                <span key={i}>{l}</span>
              ))}
            </span>
          </span>
        </label>
      ))}
    </div>
  );
  // Right under the cards, so the button bar can never cover it.
  const compare = (
    <Btn
      small
      className="compare-btn"
      onClick={() => modal({ kind: "compare" })}
    >
      See every difference
      <Icon name="chevron" size={14} />
    </Btn>
  );
  const preview = (
    <SceneCarousel
      app={draft.app}
      name={name}
      Name={ownName}
      look={ownLook}
      behavior={behavior}
    />
  );
  return (
    <>
      <h1>Choose how your bot appears in Discord</h1>
      <p className="muted">
        This changes how your bot looks and how people talk to it in Discord.
        You can switch later.
      </p>
      <div className="app-grid">
        <div className="app-left">
          {cards}
          {compare}
          <div className="app-nav">{nav}</div>
        </div>
        <div className="app-right">{preview}</div>
      </div>
    </>
  );
}

// Discord's pills: @mentions, #channels and slash commands in text.
function Pill({ children }: { children: ReactNode }) {
  return <span className="dpill">{children}</span>;
}
// A soft blurple outline on what differs, and a tiny label placed inline
// after its row (so it never covers anything).
function Callout({ on, children }: { on: boolean; children: ReactNode }) {
  return <span className={"callout" + (on ? " on" : "")}>{children}</span>;
}
function Tag({ on, children }: { on: boolean; children: ReactNode }) {
  return on ? <span className="callout-tag">{children}</span> : null;
}
// What each kind of bot replies with in the previews.
const PEEK: Record<
  Behavior,
  { channel: string; reply: string; button?: string }
> = {
  dice: {
    channel: "dice-tower",
    reply: "🎲 rolled 4 + 5 = **9**",
    button: "🎲 Roll again",
  },
  trivia: {
    channel: "games",
    reply: "🧠 Which planet has the most moons?",
    button: "🪐 Saturn",
  },
  welcome: {
    channel: "general",
    reply: "👋 Welcome, **kit**! Grab a role in #roles.",
    button: "📜 Rules",
  },
  facts: {
    channel: "general",
    reply: "💡 Honey never spoils.",
    button: "💡 Another one",
  },
  hello: { channel: "general", reply: `👋 Hi **${USER.name}**!` },
};

/* ---------- step 2: both outcomes, scene by scene ---------- */

type SceneId = "commands" | "chatting" | "profile" | "dms";
const SCENES: { id: SceneId; label: string }[] = [
  { id: "commands", label: "Commands" },
  { id: "chatting", label: "Chatting" },
  { id: "profile", label: "Profile" },
  { id: "dms", label: "DMs" },
];
// A human pace: about 60 ms a character, holds on each moment.
const TYPE_MS = 60;
const FADE_MS = 350;
const TICK_MS = 50;
// About me and custom status for an own app's profile.
const PROFILE: Record<Behavior, { status: string; about: string }> = {
  dice: { status: "🎲 Rolling dice", about: "Rolls dice for your game night." },
  trivia: {
    status: "🎯 Playing trivia",
    about: "Posts trivia questions and keeps score.",
  },
  welcome: {
    status: "👋 Welcoming people",
    about: "Says hi to new members and shows the rules.",
  },
  facts: {
    status: "💡 Sharing fun facts",
    about: "A fun fact when you ask, and one every morning.",
  },
  hello: { status: "👋 Saying hi", about: "Says hi back." },
};
// One earlier message, so a channel never looks empty.
const EARLIER: Record<Behavior, string> = {
  dice: "who's rolling first?",
  trivia: "trivia time? 🍕",
  welcome: "say hi to kit, everyone!",
  facts: "anyone got a fun fact?",
  hello: "morning!",
};
// One lane: the same moment with one of the two options.
type LaneCtx = {
  own: boolean;
  // The command name (lowercase, cleaned) and the own app's name.
  name: string;
  Name: string;
  look: Look;
  behavior: Behavior;
  t: number;
};
const typed = (text: string, t: number, start: number) =>
  t < start
    ? ""
    : text.slice(
        0,
        Math.min(text.length, Math.floor((t - start) / TYPE_MS) + 1),
      );
const laneAuthor = (c: LaneCtx, size = 28) => ({
  name: c.own ? c.Name : SHARED_NAME,
  avatar: c.own ? (
    <BotAvatar bot={c.look} size={size} />
  ) : (
    <CamelMark size={size} />
  ),
});
const kit = (
  <span
    className="avatar user-avatar"
    style={{ width: 28, height: 28, background: "#3ba55c", fontSize: 12 }}
  >
    K
  </span>
);
// One message as Discord shows it, optionally with a reply header.
function SceneMsg({
  avatar,
  name,
  app,
  header,
  tag,
  children,
  enter,
}: {
  avatar: ReactNode;
  name: ReactNode;
  app?: boolean;
  header?: ReactNode;
  tag?: ReactNode;
  children: ReactNode;
  enter?: boolean;
}) {
  return (
    <div className={"scene-msg" + (enter ? " enter" : "")}>
      {header && (
        <div className="peek-used">
          <span className="peek-spine" />
          {header}
        </div>
      )}
      <div className="peek-msg">
        {avatar}
        <div className="peek-main">
          <div className="peek-name">
            {name} {app && <AppTag />}
            <span className="peek-time">12:27</span>
            {tag}
          </div>
          <div className="peek-text">{children}</div>
        </div>
      </div>
    </div>
  );
}
const you = (
  <>
    <UserAvatar size={16} />
    <span className="peek-user">{USER.name}</span>
  </>
);
function SceneInput({
  channel,
  value,
  caret,
  children,
}: {
  channel: string;
  value: ReactNode;
  caret: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="scene-input">
      {children}
      <div className="shows-box">
        <span className="peek-plus">
          <Icon name="plus" size={12} />
        </span>
        <span className="scene-field">
          {value ? (
            <span className={caret ? "with-caret" : ""}>{value}</span>
          ) : (
            <span className="peek-ph">Message {channel}</span>
          )}
        </span>
      </div>
    </div>
  );
}
function SceneTyping({ who }: { who: string }) {
  return (
    <div className="scene-typing">
      <span className="dots-anim">
        <i />
        <i />
        <i />
      </span>
      <strong>{who}</strong> is typing…
    </div>
  );
}
type Lane = { len: number; view: ReactNode };

// 1. Commands: "/" lists the command under its app; the reply comes from
// camel or the bot's own app. Both lanes send at the same moment.
function commandsLane(c: LaneCtx): Lane {
  const p = PEEK[c.behavior];
  const spec = COMMANDS[c.behavior][0];
  const camelCmd = `/${c.name} ${spec.name}`;
  const cmd = c.own ? `/${spec.name}` : camelCmd;
  const start = 400;
  const sent = start + camelCmd.length * TYPE_MS + 800;
  const len = sent + 600 + 2800;
  const t = Math.min(c.t, len);
  const text = t < sent ? typed(cmd, t, start) : "";
  const author = laneAuthor(c);
  const done = t >= sent + 600;
  return {
    len,
    view: (
      <>
        <div className="scene-log">
          <SceneMsg avatar={kit} name="kit">
            {EARLIER[c.behavior]}
          </SceneMsg>
          {t >= sent && (
            <SceneMsg
              enter
              avatar={author.avatar}
              name={<Callout on={done}>{author.name}</Callout>}
              app
              tag={
                <Tag on={done}>
                  {c.own ? "its own name and picture" : "camel replies"}
                </Tag>
              }
              header={
                <>
                  {you} used{" "}
                  <Callout on={done}>
                    <span className="peek-cmd">{cmd}</span>
                  </Callout>
                </>
              }
            >
              <Rich text={p.reply} />
              {p.button && (
                <div className="peek-btns">
                  <span className="dbtn primary">{p.button}</span>
                </div>
              )}
            </SceneMsg>
          )}
        </div>
        <SceneInput channel={"#" + p.channel} value={text} caret={!!text}>
          {text && (
            <div className="scene-pop">
              <div className="shows-row hit">
                <span className="shows-row-main">
                  <b>{cmd}</b>
                  <span>{spec.description}</span>
                </span>
                <Callout on={t >= start + 500}>
                  <span className="shows-row-app">
                    {laneAuthor(c, 16).avatar}
                    {author.name}
                  </span>
                </Callout>
              </div>
            </div>
          )}
        </SceneInput>
      </>
    ),
  };
}

// 2. Chatting: start with its name (Camel's app), or @mention it.
function chattingLane(c: LaneCtx): Lane {
  const p = PEEK[c.behavior];
  const word = COMMANDS[c.behavior][0].name;
  const author = laneAuthor(c);
  const start = 400;
  // Both lanes send together, after the slower one (picking a mention).
  const at = "@" + c.Name.slice(0, 2);
  const pick = start + at.length * TYPE_MS + 800;
  const restStart = pick + 250;
  const ownDone = restStart + (word.length + 1) * TYPE_MS;
  const camelDone = start + (c.name.length + 2 + word.length) * TYPE_MS;
  const sent = Math.max(ownDone, camelDone) + 600;
  const reply = sent + 900;
  const len = reply + 500 + 2800;
  const t = Math.min(c.t, len);
  let composer: ReactNode = "";
  let popup: ReactNode = null;
  if (t < sent) {
    if (!c.own) composer = typed(`${c.name}, ${word}`, t, start);
    else if (t < pick) {
      composer = typed(at, t, start);
      if (t >= start + 2 * TYPE_MS)
        popup = (
          <div className="scene-pop">
            <div className="shows-row hit member">
              <BotAvatar bot={c.look} size={18} />
              <b>{c.Name}</b>
              <AppTag />
            </div>
          </div>
        );
    } else
      composer = (
        <>
          <Pill>@{c.Name}</Pill>
          {typed(" " + word, t, restStart)}
        </>
      );
  }
  const mine = c.own ? (
    <>
      <Callout on={t >= sent}>
        <Pill>@{c.Name}</Pill>
      </Callout>{" "}
      {word}
    </>
  ) : (
    <>
      <Callout on={t >= sent}>
        <span>{c.name},</span>
      </Callout>{" "}
      {word}
    </>
  );
  return {
    len,
    view: (
      <>
        <div className="scene-log">
          <SceneMsg avatar={kit} name="kit">
            {EARLIER[c.behavior]}
          </SceneMsg>
          {t >= sent && (
            <SceneMsg
              enter
              avatar={<UserAvatar size={28} />}
              name={USER.name}
              tag={
                <Tag on={t >= sent}>
                  {c.own ? "@mention it" : "starts with its name"}
                </Tag>
              }
            >
              {mine}
            </SceneMsg>
          )}
          {t >= sent + 200 && t < reply && <SceneTyping who={author.name} />}
          {t >= reply && (
            <SceneMsg
              enter
              avatar={author.avatar}
              name={<Callout on={t >= reply + 500}>{author.name}</Callout>}
              app
            >
              <Rich text={p.reply} />
            </SceneMsg>
          )}
        </div>
        <SceneInput
          channel={"#" + p.channel}
          value={composer}
          caret={!!composer}
        >
          {popup}
        </SceneInput>
      </>
    ),
  };
}

// 3. Profile: clicking its name opens camel's profile (the same for every
// Camel bot) or the bot's own. The label sits on the card's edge.
function profileLane(c: LaneCtx): Lane {
  const p = PEEK[c.behavior];
  const open = 900;
  const len = open + 3600;
  const t = Math.min(c.t, len);
  const author = laneAuthor(c);
  return {
    len,
    view: (
      <>
        <div className="scene-log">
          <SceneMsg avatar={kit} name="kit">
            {EARLIER[c.behavior]}
          </SceneMsg>
          <SceneMsg
            avatar={author.avatar}
            name={
              <span className={"pp-link" + (t >= 500 ? " hover" : "")}>
                {author.name}
              </span>
            }
            app
          >
            <Rich text={p.reply} />
          </SceneMsg>
        </div>
        {t >= open && (
          <div className="profile-pop enter">
            <Tag on={t >= open + 500}>
              {c.own ? "its own profile" : "the same for every Camel bot"}
            </Tag>
            <div
              className="pp-banner"
              style={{ background: c.own ? c.look.color : "#5865f2" }}
            />
            <div className="pp-avatar">{laneAuthor(c, 44).avatar}</div>
            <div className="pp-body">
              <div className="pp-name">
                {author.name} <AppTag />
              </div>
              <div className="pp-status">
                {c.own ? PROFILE[c.behavior].status : "Camel's shared bot"}
              </div>
              <div className="pp-about">
                {c.own
                  ? PROFILE[c.behavior].about
                  : "Every Camel bot replies as me."}
              </div>
            </div>
          </div>
        )}
      </>
    ),
  };
}

// 4. DMs: straight to the bot, or to camel, which passes them on.
function dmsLane(c: LaneCtx): Lane {
  const p = PEEK[c.behavior];
  const author = laneAuthor(c);
  const word = COMMANDS[c.behavior][0].name;
  const start = 400;
  const sent = start + word.length * TYPE_MS + 700;
  const reply = sent + 900;
  const len = reply + 500 + 2800;
  const t = Math.min(c.t, len);
  return {
    len,
    view: (
      <>
        <div className="scene-log">
          <SceneMsg avatar={author.avatar} name={author.name} app>
            👋 Hi {USER.name}! Ask me anything.
          </SceneMsg>
          {t >= sent && (
            <SceneMsg enter avatar={<UserAvatar size={28} />} name={USER.name}>
              {word}
            </SceneMsg>
          )}
          {t >= sent + 200 && t < reply && <SceneTyping who={author.name} />}
          {t >= reply && (
            <SceneMsg
              enter
              avatar={author.avatar}
              name={<Callout on={t >= reply + 500}>{author.name}</Callout>}
              app
              tag={
                <Tag on={t >= reply + 500}>
                  {c.own
                    ? `straight to ${c.Name}`
                    : `passed to ${c.name}, the bot used last`}
                </Tag>
              }
            >
              <Rich text={p.reply} />
            </SceneMsg>
          )}
        </div>
        <SceneInput
          channel={"@" + author.name}
          value={t < sent ? typed(word, t, start) : ""}
          caret={t >= start && t < sent}
        />
      </>
    ),
  };
}

const LANES: Record<SceneId, (c: LaneCtx) => Lane> = {
  commands: commandsLane,
  chatting: chattingLane,
  profile: profileLane,
  dms: dmsLane,
};

// One Discord window showing the picked option, scene by scene: scenes loop
// at a human pace, tabs jump to one, and hovering or focusing holds on the
// current scene. Picking the other card switches the window to it.
function SceneCarousel({
  app,
  name,
  Name,
  look,
  behavior,
}: {
  app: AppChoice;
  name: string;
  Name: string;
  look: Look;
  behavior: Behavior;
}) {
  const [reduce] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [index, setIndex] = useState(0);
  const [t, setT] = useState(reduce ? 1e9 : 0);
  const [paused, setPaused] = useState(false);
  // "tour": the four scenes play once, in order; "one": a clicked tab's
  // scene plays once; "rest": the end frame stays (after the tour, on
  // Commands). Reduced motion: no autoplay, end frames only.
  const [mode, setMode] = useState<"tour" | "one" | "rest">(
    reduce ? "rest" : "tour",
  );
  const id = SCENES[index].id;
  const own = app === "own";
  const scene = LANES[id]({ own, name, Name, look, behavior, t });
  const length = useRef(scene.len);
  length.current = scene.len;
  useEffect(() => {
    if (mode === "rest") return;
    // During the tour, hovering or focusing holds on the current scene.
    const hold = paused && mode === "tour";
    const timer = window.setInterval(
      () =>
        setT((x) =>
          hold ? Math.min(x + TICK_MS, length.current) : x + TICK_MS,
        ),
      TICK_MS,
    );
    return () => clearInterval(timer);
  }, [mode, paused]);
  useEffect(() => {
    if (mode === "one" && t >= scene.len) {
      setMode("rest");
      setT(1e9);
    }
    if (mode !== "tour" || t < scene.len + FADE_MS) return;
    if (index < SCENES.length - 1) {
      setIndex(index + 1);
      setT(0);
    } else {
      // Done: rest on Commands, its underline full.
      setIndex(0);
      setT(1e9);
      setMode("rest");
    }
  }, [t, scene.len, mode, index]);
  // Switching options keeps the scene where it is (at most its last frame).
  useEffect(() => {
    if (mode !== "rest") setT((x) => Math.min(x, length.current - 1));
  }, [app]);
  const go = (i: number) => {
    setIndex(i);
    setT(reduce ? 1e9 : 0);
    setMode(reduce ? "rest" : "one");
  };
  const leaving = mode === "tour" && t > scene.len;
  const author = own ? Name : SHARED_NAME;
  return (
    <div
      className="carousel"
      // Holds once the pointer moves over it (not when it just appears
      // under a resting pointer), and on keyboard focus.
      onMouseMove={() => !paused && mode === "tour" && setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node))
          setPaused(false);
      }}
    >
      <div
        className="scene-tabs"
        role="tablist"
        aria-label="What changes"
        onKeyDown={(e) => {
          const step =
            e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
          const to =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? SCENES.length - 1
                : step
                  ? (index + step + SCENES.length) % SCENES.length
                  : -1;
          if (to < 0) return;
          e.preventDefault();
          go(to);
          const tabs =
            e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
          tabs[to]?.focus();
        }}
      >
        {SCENES.map((sc, i) => (
          <button
            key={sc.id}
            role="tab"
            aria-selected={i === index}
            tabIndex={i === index ? 0 : -1}
            className={"scene-tab" + (i === index ? " on" : "")}
            onClick={() => go(i)}
          >
            {sc.label}
            {i === index && (
              <span
                className="scene-progress"
                style={{
                  transform: reduce
                    ? "none"
                    : `scaleX(${Math.min(1, t / scene.len)})`,
                }}
              />
            )}
          </button>
        ))}
      </div>
      <div
        className={"stage" + (leaving ? " leaving" : "")}
        role="img"
        aria-label={`${SCENES[index].label}, with ${own ? "your own app" : "Camel's app"}`}
      >
        <div className="lane-win" key={id + app}>
          <div className="scene-bar">
            {id === "dms" ? (
              <>
                <Icon name="at" size={15} /> {author}
              </>
            ) : (
              <>
                <Icon name="hash" size={15} /> {PEEK[behavior].channel}
              </>
            )}
          </div>
          {scene.view}
        </div>
      </div>
    </div>
  );
}

// "Connect your Discord app". The user makes the app in Discord and pastes
// its bot token; it's checked as it's pasted (POST /api/apps/check, nothing
// saved), and Camel sets everything else up itself.
function ConnectStep({
  draft,
  name,
  look,
  behavior,
  forBot,
  onCamel,
  onTyped,
  token,
}: {
  draft: Draft;
  name: string;
  look: Look;
  behavior: Behavior;
  forBot?: Bot;
  onCamel: () => void;
  onTyped: (has: boolean) => void;
  token: { current: { check: (then: () => void) => void } | null };
}) {
  const { s, draft: patch } = useApp();
  const submit = useRef<(() => boolean) | null>(null);
  const after = useRef<(() => void) | null>(null);
  token.current = {
    check: (then) => {
      after.current = then;
      if (!submit.current?.()) after.current = null;
    },
  };
  const f = draft.found;
  const free = freeDiscordBots(s);
  const later = useFakeCheck();
  const [busy, setBusy] = useState(false);
  // Only bots that read ordinary messages need Message Content.
  const reads = needsMessages(
    forBot ? forBot.description : draft.words,
    behavior,
  );
  const check = (again?: Found) => {
    setBusy(true);
    later(again ? 900 : 1100, () => {
      setBusy(false);
      const t = s.settings.token;
      if (again) return patch({ found: { ...again, codeGrant: false } });
      const then = after.current;
      after.current = null;
      if (t === "rejects") return patch({ checkFailed: true });
      onTyped(false);
      patch({
        found: {
          name,
          look: { ...look, picture: FOUND_PICTURE[behavior] },
          appId: fakeAppId(),
          messageContent: t !== "content",
          codeGrant: t === "grant",
        },
        checkFailed: undefined,
        own: {},
      });
      // Continue with a typed token: move on once it's found, unless a
      // warning needs a look first.
      if (then && t !== "grant") then();
    });
  };
  const use = (d: DiscordBot) =>
    patch({
      found: {
        id: d.id,
        name: d.name,
        look: { emoji: d.emoji, color: d.color, picture: d.picture },
        appId: d.appId,
        messageContent: d.messageContent,
        codeGrant: false,
      },
      checkFailed: undefined,
      own: {},
    });
  const item = (
    n: number,
    state: "done" | "todo" | "current",
    title: string,
    body: ReactNode,
  ) => (
    <li className={"check-item " + state}>
      <span className="check-n" aria-hidden="true">
        {state === "done" ? <Icon name="check" size={14} /> : n + 1}
      </span>
      <div className="check-text">
        <span className="check-title">
          {title}
          {state === "done" && <span className="sr-only"> (done)</span>}
        </span>
        {(state !== "done" || n === 2) && (
          <div className="check-body">{body}</div>
        )}
      </div>
      {n < 2 && <span className="check-line" aria-hidden="true" />}
    </li>
  );
  const foundArea = f && (
    <div className="found-area">
      <div className={"found" + (f.codeGrant ? " warn" : "")}>
        <BotAvatar bot={f.look} size={48} />
        <div className="found-text">
          <div className="app-title">
            <span>
              {f.id ? (
                <strong>{f.name}</strong>
              ) : (
                <>
                  Found <strong>{f.name}</strong>
                </>
              )}
            </span>
            <AppTag />
          </div>
          {!f.id && (
            <span className="muted small">
              Nothing is saved until you{" "}
              {forBot ? "connect it" : "create your bot"}
            </span>
          )}
        </div>
        <span
          className="found-ok"
          aria-label={f.codeGrant ? "Needs a change" : "Token works"}
        >
          <Icon name={f.codeGrant ? "warn" : "check"} size={18} />
        </span>
      </div>
      {f.codeGrant && (
        <p className="found-note warn">
          <strong>Requires OAuth2 Code Grant</strong> is on, so adding {f.name}{" "}
          to a server won't work. Switch it off on its{" "}
          <a href={PORTAL} target="_blank" rel="noreferrer">
            Bot page
          </a>
          , then{" "}
          <button className="link-btn" disabled={busy} onClick={() => check(f)}>
            {busy ? "checking…" : "check again"}
          </button>
          .
        </p>
      )}
      {reads &&
        !f.messageContent &&
        (f.turnOn ? (
          <p className="found-note ok">
            <Icon name="check" size={14} /> Message Content is on: {f.name}{" "}
            reads every message in its channels.
          </p>
        ) : (
          <div className="notice info">
            <Icon name="info" size={18} />
            <span>
              Discord's <strong>Message Content</strong> setting is off, so{" "}
              {f.name} only reads messages that mention it, reply to it, or are
              DMs.
            </span>
            <Btn small onClick={() => patch({ found: { ...f, turnOn: true } })}>
              Turn it on
            </Btn>
          </div>
        ))}
      <button className="link-btn" onClick={() => patch({ found: undefined })}>
        {f.id ? "Use a different app" : "Use a different token"}
      </button>
    </div>
  );
  return (
    <>
      <h1>Connect your Discord app</h1>
      <p className="muted">
        {f?.id
          ? `Using ${f.name}, which you connected before.`
          : forBot
            ? `For its own name and picture, ${forBot.name} needs an app of its own in Discord. About 5 minutes.`
            : `You make ${name} in Discord, then paste its token here. About 5 minutes.`}
      </p>
      {s.discordBots.length >= MAX_DISCORD_BOTS && !f?.id && (
        <div className="notice warn">
          <Icon name="warn" size={18} />
          <span>
            You've connected {MAX_DISCORD_BOTS} Discord apps, the most one
            account can have.{" "}
            {free.length ? "Use one you connected before, or" : "Use"} Camel's
            app instead. To free one up, open a bot's Settings and click Change
            next to its Discord app.
          </span>
        </div>
      )}
      {!f && free.length > 0 && (
        <div className="reuse">
          <span className="muted">Or use one you connected before:</span>
          {free.map((d) => (
            <button key={d.id} className="chip-btn" onClick={() => use(d)}>
              <BotAvatar bot={d} size={20} /> {d.name}
            </button>
          ))}
        </div>
      )}
      {f?.id ? (
        // An app connected before: nothing to make or paste.
        foundArea
      ) : (
        <ol className="checklist">
          {item(
            0,
            f ? "done" : "todo",
            "Create an application",
            <p>
              In the{" "}
              <a href={PORTAL} target="_blank" rel="noreferrer">
                Discord Developer Portal
                <Icon name="external" size={12} />
              </a>
              , click <strong>New Application</strong> and name it{" "}
              <strong>{name}</strong>.
            </p>,
          )}
          {item(
            1,
            f ? "done" : "todo",
            "Copy its bot token",
            <>
              <p>
                Open <strong>Bot</strong> in the side menu, click{" "}
                <strong>Reset Token</strong>, then <strong>Copy</strong>.
              </p>
              <More label="How do I find my token?">
                <p>
                  It's on your application's <strong>Bot</strong> page. Discord
                  shows a token only once, so Reset Token makes a new one (it
                  may ask for your password or 2FA code). It's a long line of
                  letters and numbers with two dots in it.
                </p>
              </More>
            </>,
          )}
          {item(
            2,
            f && !f.codeGrant ? "done" : "current",
            f ? "Checked with Discord" : "Paste it here",
            f ? (
              foundArea
            ) : (
              <SecureTokenField
                bare
                busy={busy}
                error={draft.checkFailed}
                submitRef={submit}
                onTyped={onTyped}
                onSubmit={() => check()}
              />
            ),
          )}
        </ol>
      )}
      <button className="link-btn text-link" onClick={onCamel}>
        Use Camel's app instead
      </button>
    </>
  );
}

// "Name your bot": a suggestion and a picture, with live previews that show
// where each one appears.
function NameStep({
  draft,
  camelName,
  camelLook,
  ownName,
  ownLook,
  behavior,
  tooSoon,
}: {
  draft: Draft;
  camelName: string;
  camelLook: Look;
  ownName: string;
  ownLook: Look;
  behavior: Behavior;
  tooSoon: { name: boolean; picture: boolean };
}) {
  const { s, draft: patch } = useApp();
  const f = draft.app === "own" ? draft.found : undefined;
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  if (f) {
    const problem = discordNameProblem(ownName);
    const setOwn = (p: Partial<Draft["own"]>) =>
      patch({ own: { ...draft.own, ...p } });
    return (
      <>
        <h1>Name your bot</h1>
        <p className="muted">
          This is {f.name} in Discord. Changes here update it there too.
        </p>
        <label className="field">
          <span>Name</span>
          <input
            ref={field}
            value={ownName}
            maxLength={40}
            aria-label="Name"
            onChange={(e) => setOwn({ name: e.target.value })}
          />
        </label>
        {problem ? (
          <p className="field-error">{problem}</p>
        ) : tooSoon.name ? (
          <div className="notice warn">
            <Icon name="warn" size={18} />
            <span>{waitText("name")}</span>
            <Btn small onClick={() => setOwn({ name: undefined })}>
              Keep {f.name}
            </Btn>
          </div>
        ) : null}
        <div className="field">
          <span>Picture</span>
          <LookPicker
            look={ownLook}
            label={`Picture for ${ownName}`}
            taken={takenLooks(s)}
            onPick={(look) => setOwn({ look })}
          />
        </div>
        {tooSoon.picture && (
          <div className="notice warn">
            <Icon name="warn" size={18} />
            <span>{waitText("picture")}</span>
            <Btn small onClick={() => setOwn({ look: undefined })}>
              Keep the current one
            </Btn>
          </div>
        )}
        <NamePreviews
          own
          name={ownName.trim() || f.name}
          look={ownLook}
          behavior={behavior}
        />
      </>
    );
  }
  const problem = newNameProblem(camelName);
  const fix = slugName(camelName);
  const mine = s.bots.some((b) => b.name === camelName);
  return (
    <>
      <h1>Name your bot</h1>
      <p className="muted">We suggested one. Change it if you like.</p>
      <label className="field">
        <span>Name</span>
        <input
          ref={field}
          value={camelName}
          maxLength={40}
          spellCheck={false}
          aria-label="Name"
          aria-invalid={!!problem}
          onChange={(e) =>
            patch({ camel: { ...draft.camel, name: e.target.value } })
          }
        />
      </label>
      {problem ? (
        <p className="field-error">
          {problem}
          {fix && fix !== camelName && !newNameProblem(fix) && (
            <>
              {" "}
              <button
                className="link-btn"
                onClick={() => patch({ camel: { ...draft.camel, name: fix } })}
              >
                Use “{fix}”
              </button>
            </>
          )}
        </p>
      ) : mine ? (
        <p className="field-error soft">
          You have another bot called {camelName}. Two bots in one server can't
          share a name.
        </p>
      ) : null}
      <div className="field">
        <span>Picture</span>
        <LookPicker
          look={camelLook}
          label={`Picture for ${camelName}`}
          taken={takenLooks(s)}
          onPick={(look) => patch({ camel: { ...draft.camel, look } })}
        />
      </div>
      <NamePreviews
        own={false}
        name={problem ? fix || camelName : camelName}
        look={camelLook}
        behavior={behavior}
      />
      <p className="field-note">
        Your picture shows in Camel. In Discord, {fix || "your bot"}
        {"'s"} replies come from {SHARED_NAME}.
      </p>
    </>
  );
}

// Where the name and picture show up, as you type: Discord (the command,
// how people start a message, who replies), and Camel's side nav.
function NamePreviews({
  own,
  name,
  look,
  behavior,
}: {
  own: boolean;
  name: string;
  look: Look;
  behavior: Behavior;
}) {
  const spec = COMMANDS[behavior][0];
  const shown = name || "…";
  const author = own ? shown : SHARED_NAME;
  const avatar = (size: number) =>
    own ? <BotAvatar bot={look} size={size} /> : <CamelMark size={size} />;
  const discord = (
    <div className="np-col">
      <span className="preview-label">In Discord</span>
      <div className="np-win">
        <div className="scene-pop np-pop">
          <div className="shows-row hit">
            <span className="shows-row-main">
              <b>
                /
                {own ? (
                  spec.name
                ) : (
                  <>
                    <mark className="np-mark">{slugName(shown) || "…"}</mark>{" "}
                    {spec.name}
                  </>
                )}
              </b>
              <span>{spec.description}</span>
            </span>
            <span className="shows-row-app">
              {avatar(16)}
              {author}
            </span>
          </div>
        </div>
        {!own && (
          <SceneMsg avatar={<UserAvatar size={32} />} name={USER.name}>
            <mark className="np-mark">{slugName(shown) || "…"},</mark>{" "}
            {spec.name}
          </SceneMsg>
        )}
        <SceneMsg
          avatar={avatar(32)}
          name={
            <Callout on>
              <span>{author}</span>
            </Callout>
          }
          app
          tag={
            <Tag on>
              {own
                ? "your bot's own name and picture"
                : "replies come from camel"}
            </Tag>
          }
        >
          <Rich text={PEEK[behavior].reply} />
        </SceneMsg>
      </div>
    </div>
  );
  if (own) return <div className="np">{discord}</div>;
  return (
    <div className="np two">
      {discord}
      <div className="np-col">
        <span className="preview-label">In Camel</span>
        <div className="np-camel">
          <span className="np-tile" style={{ background: look.color }}>
            {look.picture ? (
              <img src={pictureSrc(look.picture)} alt="" />
            ) : (
              look.emoji
            )}
          </span>
          <span className="np-camel-text">
            <strong>{shown}</strong>
            <span className="muted small">Your picture</span>
          </span>
        </div>
      </div>
    </div>
  );
}

// Emoji-and-colour presets, or a picture (sample pictures in the prototype).
// The one picture picker, everywhere.
function LookPicker({
  look,
  label,
  disabled,
  taken = [],
  onPick,
}: {
  look: Look;
  label: string;
  disabled?: boolean;
  // Pictures other bots already use: left out (the create flow).
  taken?: Look[];
  onPick: (l: Look) => void;
}) {
  const free = (l: Look) =>
    l.picture
      ? !taken.some((t) => t.picture === l.picture)
      : !taken.some((t) => !t.picture && t.emoji === l.emoji);
  const [pics, setPics] = useState(false);
  const preset = (i: number) =>
    !look.picture &&
    look.emoji === ICONS[i].emoji &&
    look.color === ICONS[i].color;
  return (
    <div className="look-picker">
      <div className="look-grid" role="radiogroup" aria-label={label}>
        {ICONS.map((ic, i) =>
          !free(ic) && !preset(i) ? null : (
            <button
              key={i}
              role="radio"
              aria-checked={preset(i)}
              aria-label={`Picture ${ic.emoji}`}
              className={"look-opt" + (preset(i) ? " on" : "")}
              style={{ background: ic.color }}
              disabled={disabled}
              onClick={() => onPick({ ...ic, picture: undefined })}
            >
              {ic.emoji}
            </button>
          ),
        )}
        {look.picture && !pics && (
          <button
            role="radio"
            aria-checked="true"
            aria-label="Current picture"
            className="look-opt pic on"
            disabled={disabled}
          >
            <img src={pictureSrc(look.picture)} alt="" />
          </button>
        )}
        <button
          className="look-upload"
          aria-expanded={pics}
          disabled={disabled}
          onClick={() => setPics(!pics)}
        >
          <Icon name="plus" size={16} /> Upload a picture
        </button>
      </div>
      {pics && (
        <div className="look-samples">
          <span className="muted small">Sample pictures</span>
          <div className="look-grid" role="radiogroup" aria-label="Pictures">
            {PICTURES.filter(
              (p) => look.picture === p.id || free({ ...look, picture: p.id }),
            ).map((p) => (
              <button
                key={p.id}
                role="radio"
                aria-checked={look.picture === p.id}
                aria-label={p.label}
                className={
                  "look-opt pic" + (look.picture === p.id ? " on" : "")
                }
                onClick={() => onPick({ ...look, picture: p.id })}
              >
                <img src={p.src} alt="" />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// "See every difference": each row has a plain label, then for each option
// a small Discord-style example and one clear sentence.
function MiniAuthor({
  own,
  Name,
  look,
}: {
  own: boolean;
  Name: string;
  look: Look;
}) {
  return (
    <span className="mini-author">
      {own ? <BotAvatar bot={look} size={24} /> : <CamelMark size={24} />}
      <strong>{own ? Name : SHARED_NAME}</strong>
      <AppTag />
      <span className="peek-time">12:27</span>
    </span>
  );
}
function MiniRow({
  own,
  Name,
  look,
  extra,
}: {
  own: boolean;
  Name: string;
  look: Look;
  extra?: ReactNode;
}) {
  return (
    <span className="mini-row">
      {own ? <BotAvatar bot={look} size={24} /> : <CamelMark size={24} />}
      <span>{own ? Name : SHARED_NAME}</span>
      <AppTag />
      {extra}
    </span>
  );
}
function MiniProfile({
  own,
  Name,
  look,
  behavior,
}: {
  own: boolean;
  Name: string;
  look: Look;
  behavior: Behavior;
}) {
  return (
    <span className="mini-profile">
      <span
        className="mp-banner"
        style={{ background: own ? look.color : "#5865f2" }}
      />
      <span className="mp-avatar">
        {own ? <BotAvatar bot={look} size={32} /> : <CamelMark size={32} />}
      </span>
      <span className="mp-name">
        {own ? Name : SHARED_NAME} <AppTag />
      </span>
      <span className="mp-status">
        {own ? PROFILE[behavior].status : "Camel's shared bot"}
      </span>
    </span>
  );
}
function IdentityCompare() {
  const { s, draft: patch, modal } = useApp();
  const [more, setMore] = useState(false);
  const d = s.view.kind === "new" ? s.view.draft : undefined;
  const sug = d ? suggestBot(s, d.words) : undefined;
  // The cleaned command name, whatever was typed ("Dicey Bot" →
  // "dicey-bot"), and the own app's current name.
  const name = slugName(d?.camel.name || "") || sug?.name || "mochi";
  const behavior = sug?.behavior ?? "dice";
  const f = d?.found;
  const Name = d?.own.name ?? f?.name ?? cap(name);
  const look = d?.own.look ?? f?.look ?? sug?.look ?? ICONS[0];
  const cmd = COMMANDS[behavior][0]?.name ?? "help";
  const rows: {
    label: string;
    camel: [ReactNode, string];
    own: [ReactNode, string];
  }[] = [
    {
      label: "Who replies",
      camel: [
        <MiniAuthor own={false} Name={Name} look={look} />,
        "Every reply comes from camel, Camel's shared bot.",
      ],
      own: [
        <MiniAuthor own Name={Name} look={look} />,
        `Replies come from ${Name}, with its own name and picture.`,
      ],
    },
    {
      label: "Slash commands",
      camel: [
        <Pill>{`/${name} ${cmd}`}</Pill>,
        "Commands start with your bot's name, so several Camel bots can share a server.",
      ],
      own: [
        <Pill>/{cmd}</Pill>,
        "Commands are just the command, like any other Discord bot.",
      ],
    },
    {
      label: "Talking to it",
      camel: [
        <span className="mini-text">
          <span className="mini-hi">{name},</span> {cmd}
        </span>,
        "People start a message with its name, or reply to one of its messages.",
      ],
      own: [
        <span className="mini-text">
          <Pill>@{Name}</Pill> {cmd}
        </span>,
        "People @mention it or reply to one of its messages.",
      ],
    },
    {
      label: "Setup and upkeep",
      camel: [
        <span className="mini-tag ok">
          <Icon name="check" size={14} /> Ready now
        </span>,
        "Nothing to set up or look after.",
      ],
      own: [
        <span className="mini-tag">
          <Icon name="key" size={14} /> Bot token
        </span>,
        "Create it on Discord's developer site and paste its token (about 5 minutes). If you reset the token there, paste the new one here.",
      ],
    },
    {
      label: "Its profile",
      camel: [
        <MiniProfile own={false} Name={Name} look={look} behavior={behavior} />,
        "Clicking it shows camel's profile, the same for every Camel bot.",
      ],
      own: [
        <MiniProfile own Name={Name} look={look} behavior={behavior} />,
        "It has its own profile: picture, About me and status.",
      ],
    },
    {
      label: "Direct messages",
      camel: [
        <span className="mini-dm">
          <span className="mini-dm-head">Direct Messages</span>
          <MiniRow own={false} Name={Name} look={look} />
        </span>,
        "People can message camel, which passes the message to the Camel bot they used last.",
      ],
      own: [
        <span className="mini-dm">
          <span className="mini-dm-head">Direct Messages</span>
          <MiniRow own Name={Name} look={look} />
        </span>,
        `People message ${Name} directly, and only ${Name} answers.`,
      ],
    },
    {
      label: "Adding it to a server",
      camel: [
        <span className="mini-text">
          <MiniRow own={false} Name={Name} look={look} /> <Pill>#games</Pill>
        </span>,
        "camel joins a server once. After that, you pick a channel for each bot.",
      ],
      own: [
        <span className="mini-text">
          <MiniRow own Name={Name} look={look} /> <Pill>#games</Pill>
        </span>,
        `${Name} joins each server you add it to, with your approval.`,
      ],
    },
    {
      label: "Sharing a server with other Camel bots",
      camel: [
        <span className="mini-text">
          <Pill>{`/${name}`}</Pill> <Pill>/mochi</Pill> <Pill>/penny</Pill>
        </span>,
        "Camel bots in one server all reply as camel, so each needs a different name there.",
      ],
      own: [
        <MiniRow own Name={Name} look={look} />,
        `${Name} is its own member, so its name and commands never clash with Camel bots.`,
      ],
    },
  ];
  // The four that matter most first; the rest one click away.
  const shown = more ? rows : rows.slice(0, 4);
  return (
    <div className="compare">
      <div className="cmp-head" aria-hidden="true">
        <span />
        <span>
          Camel's app <span className="rec">Recommended</span>
        </span>
        <span>Your own app</span>
      </div>
      {shown.map((r) => (
        <section key={r.label} className="cmp-row">
          <h3>{r.label}</h3>
          {(["camel", "own"] as const).map((k) => (
            <div key={k} className="cmp-cell">
              <span className="cmp-option">
                {k === "camel" ? "Camel's app" : "Your own app"}
              </span>
              <div className="cmp-example">{r[k][0]}</div>
              <p>{r[k][1]}</p>
            </div>
          ))}
        </section>
      ))}
      {!more && (
        <button className="link-btn cmp-more" onClick={() => setMore(true)}>
          More differences ({rows.length - 4})
          <Icon name="chevron" size={14} />
        </button>
      )}
      {d && (
        // Choosing here picks it on step 2 and closes the dialog.
        <div className="cmp-choose">
          <span />
          {(["camel", "own"] as const).map((k) => (
            <Btn
              key={k}
              small
              className={d.app === k ? "picked" : undefined}
              onClick={() => {
                patch({ app: k });
                modal(null);
              }}
            >
              {d.app === k && <Icon name="check" size={14} />}
              {k === "camel" ? "Use Camel's app" : "Use your own app"}
            </Btn>
          ))}
        </div>
      )}
      <p className="muted small">What the bot can do is the same either way.</p>
    </div>
  );
}

/* ---------- signed out ---------- */

function SignedOut() {
  const { set } = useApp();
  return (
    <main className="signed-out">
      <BuilderAvatar size={72} />
      <h1>camel bots</h1>
      <p className="muted">You're signed out.</p>
      <Btn
        kind="primary"
        onClick={() =>
          set((st) => ({
            ...st,
            signedOut: false,
            toast: { id: uid(), text: `Signed in as ${USER.name}` },
          }))
        }
      >
        Sign in with Discord
      </Btn>
    </main>
  );
}

/* ---------- modals ---------- */

function useEscape(onClose: () => void) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);
}
function ModalFrame({
  title,
  icon,
  small,
  wide,
  pinned,
  onClose,
  children,
  foot,
}: {
  title: string;
  icon?: ReactNode;
  small?: boolean;
  wide?: boolean;
  // Its top edge stays put while its content grows (rows that open), and
  // only the middle scrolls: the title and the buttons stay in view.
  pinned?: boolean;
  onClose: () => void;
  children: ReactNode;
  foot?: ReactNode;
}) {
  useEscape(onClose);
  return (
    <div
      className={"overlay" + (pinned ? " pinned" : "")}
      onMouseDown={onClose}
    >
      <div
        className={
          "modal" +
          (small ? " small" : "") +
          (wide ? " wide" : "") +
          (pinned ? " pinned" : "")
        }
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          {icon}
          <h2 id="modal-title">{title}</h2>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="x" size={20} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {foot && <div className="modal-foot">{foot}</div>}
      </div>
    </div>
  );
}
function DiscordConsent({
  avatar,
  children,
  perms,
}: {
  avatar: ReactNode;
  children: ReactNode;
  perms: string[];
}) {
  return (
    <div className="discord-auth">
      <div className="da-note">This step happens on discord.com</div>
      <div className="da-head">
        {avatar}
        <div>{children}</div>
      </div>
      <ul className="da-perms">
        {perms.map((p) => (
          <li key={p}>
            <Icon name="check" size={14} /> {p}
          </li>
        ))}
      </ul>
    </div>
  );
}

const NEW_OWN = "new";
// Adding a bot to Discord, like the real dialog: pick a server you manage,
// add the camel app there with one Discord authorization if it isn't yet
// (bot and commands together), pick a channel. The first time, that also
// publishes it. Switching: first pick the app it runs on (one app runs one
// bot) and confirm what changes; it keeps its channels, and the new app is
// added to their servers.
function ConnectModal({
  bot,
  start,
  switching,
  onClose,
  onDone,
  onNewOwn,
  onSwitch,
}: {
  bot: Bot;
  start: "app" | "pick";
  switching?: boolean;
  onClose: () => void;
  onDone: (app: string, guild: string, channel: string) => void;
  onNewOwn: () => void;
  onSwitch: (app: string) => void;
}) {
  const { s, set, openBot } = useApp();
  const full = s.discordBots.length >= MAX_DISCORD_BOTS;
  const [step, setStep] = useState<
    "app" | "confirm" | "pick" | "install" | "servers" | "done"
  >(start);
  // Switching starts on the app it uses now: nothing changes until you pick
  // another one.
  const [choice, setChoice] = useState<string | undefined>(
    switching ? (bot.app ?? SHARED) : SHARED,
  );
  // An unused app's Disconnect asks in its row; the footer waits meanwhile.
  const [confirming, setConfirming] = useState<string | null>(null);
  // The app and name it had before switching ("so it's called Pebble",
  // "Its old Discord app is free now").
  const [from] = useState(bot.app);
  const [fromName] = useState(bot.name);
  const [app, setApp] = useState<string>(bot.app ?? SHARED);
  const [guild, setGuild] = useState<string | undefined>();
  const [channel, setChannel] = useState<string | undefined>();
  const [installedNow, setInstalledNow] = useState(false);
  const [done, setDone] = useState<{ guild: string; channel: string } | null>(
    null,
  );
  const own = s.discordBots.find((d) => d.id === app);
  const appName = own ? own.name : SHARED_NAME;
  const installed = s.installed[app] ?? [];
  const taken = new Set(bot.channels.map((b) => b.guild + "#" + b.channel));
  const clash =
    guild &&
    s.bots.find(
      (b) =>
        b.id !== bot.id &&
        b.name === bot.name &&
        b.channels.some((c) => c.guild === guild),
    );
  const title =
    step === "done"
      ? ""
      : switching &&
          (step === "app" || step === "confirm" || step === "servers")
        ? `Switch ${bot.name}'s app`
        : step === "install" && guild
          ? `Add ${appName} to ${guild}`
          : bot.channels.length
            ? `Add ${bot.name} to another channel`
            : `Add ${bot.name} to Discord`;

  if (step === "done" && done) {
    const live = findBot(s, bot.id);
    return (
      <ModalFrame title="" onClose={onClose} small>
        <div className="success-box">
          <div className="success-emoji" aria-hidden="true">
            🎉
          </div>
          <h2>
            {bot.picture ? "" : bot.emoji + " "}
            {bot.name}{" "}
            {live?.status === "paused"
              ? `is in #${done.channel}`
              : `is live in #${done.channel}`}
          </h2>
          <p className="muted">
            On {done.guild}.{" "}
            {live?.status === "paused"
              ? "It answers there once you resume it."
              : "Go say hi: talk to it there, or type / to use its commands."}
          </p>
          <LinkBtn href={channelLink(done)} kind="primary">
            Open in Discord
          </LinkBtn>
          <Btn onClick={onClose}>Done</Btn>
          <Btn
            kind="link"
            onClick={() => {
              onClose();
              openBot(bot.id);
            }}
          >
            See its dashboard
          </Btn>
          <DemoNote>Demo mode: nothing was added for real.</DemoNote>
        </div>
      </ModalFrame>
    );
  }

  let body: ReactNode;
  let next: ReactNode = null;
  if (step === "app") {
    const picked = s.discordBots.find((d) => d.id === choice);
    body = (
      <>
        <p>Which Discord app should {bot.name} use?</p>
        <AppChoices
          bot={bot}
          choice={choice}
          onChoose={setChoice}
          confirming={confirming}
          onConfirming={setConfirming}
        />
      </>
    );
    next = (
      <Btn
        kind="primary"
        disabled={
          !!confirming ||
          !choice ||
          choice === (bot.app ?? SHARED) ||
          (!!picked && picked.status !== "ready") ||
          (choice === NEW_OWN && full)
        }
        onClick={() => {
          if (!choice) return;
          if (choice === NEW_OWN) return onNewOwn();
          if (switching) return setStep("confirm");
          setApp(choice);
          setStep("pick");
        }}
      >
        Continue
      </Btn>
    );
  } else if (step === "confirm" && choice) {
    const to = s.discordBots.find((d) => d.id === choice);
    body = <SwitchSummary bot={bot} to={to} />;
    next = (
      <Btn
        kind="primary"
        onClick={() => {
          onSwitch(choice);
          setApp(choice);
          setStep(bot.channels.length ? "servers" : "pick");
        }}
      >
        Switch to {to ? to.name : "Camel's app"}
      </Btn>
    );
  } else if (step === "servers") {
    const moved = findBot(s, bot.id) ?? bot;
    const was =
      from && from !== app
        ? s.discordBots.find((d) => d.id === from)
        : undefined;
    const freed = was && !usedBy(s, was) ? was : undefined;
    const renamed = moved.name !== fromName;
    body = (
      <>
        <p className="ok-note">
          Done. It now uses {own ? "its own Discord app" : "Camel's app"}
          {renamed ? `, so it's called ${moved.name}` : ""}. It keeps its
          channels.
        </p>
        {missingServers(s, moved).length ? (
          <AppServers bot={moved} always />
        ) : (
          <p className="muted">
            {own ? "Its own Discord app" : SHARED_NAME} is already in all its
            servers.
          </p>
        )}
        {freed && <FreedApp d={freed} />}
        <DemoNote>Demo mode: nothing is changed for real.</DemoNote>
      </>
    );
    next = (
      <Btn kind="primary" onClick={onClose}>
        Done
      </Btn>
    );
  } else if (step === "install" && guild) {
    body = (
      <DiscordConsent
        avatar={
          own ? <BotAvatar bot={own} size={48} /> : <CamelMark size={48} />
        }
        perms={[
          "Join the server as a bot: see channels, read and send messages, embed links, add reactions",
          "Add its commands to the server",
        ]}
      >
        <strong>{appName}</strong> wants to join <strong>{guild}</strong>
      </DiscordConsent>
    );
    next = (
      <Btn
        kind="primary"
        onClick={() => {
          set((st) => ({
            ...st,
            installed: {
              ...st.installed,
              [app]: [...(st.installed[app] ?? []), guild],
            },
          }));
          setInstalledNow(true);
          setStep("pick");
        }}
      >
        Authorize
      </Btn>
    );
  } else {
    const ready = guild && installed.includes(guild);
    const servers = Object.entries(SERVERS).filter(
      ([name]) => !guild || name === guild,
    );
    body = (
      <>
        <p className="muted">
          Pick where it should live. You can add more channels later.
        </p>
        <div className="field">
          <span>Server</span>
          <div className="server-list">
            {servers.map(([name, info]) => (
              <button
                key={name}
                className={"server-btn" + (guild === name ? " on" : "")}
                disabled={!info.manage}
                onClick={() => {
                  setGuild(name);
                  setChannel(undefined);
                  setInstalledNow(false);
                }}
              >
                <ServerIcon name={name} />
                <span className="choice-text">
                  <span className="choice-name">{name}</span>
                  {!info.manage && (
                    <span className="choice-sub">Needs Manage Server</span>
                  )}
                </span>
                {info.manage && installed.includes(name) && (
                  <span className="chip ready">
                    {installedNow && guild === name ? "Approved" : "Ready"}
                  </span>
                )}
              </button>
            ))}
          </div>
          {guild && (
            <button
              className="link-btn change-link"
              onClick={() => {
                setGuild(undefined);
                setChannel(undefined);
                setInstalledNow(false);
              }}
            >
              Change
            </button>
          )}
        </div>
        {guild && !ready && (
          <p className="field-note">
            {appName} isn't in {guild} yet. Discord asks you to approve it once,
            then brings you right back.
          </p>
        )}
        {ready && (
          <div className="field">
            <span>Channel</span>
            <div className="channel-list">
              {SERVERS[guild].channels.map((c) => {
                const here = taken.has(guild + "#" + c);
                return (
                  <label
                    key={c}
                    className={
                      "channel-row" +
                      (channel === c ? " on" : "") +
                      (here ? " off" : "")
                    }
                  >
                    <input
                      type="radio"
                      name="channel"
                      checked={channel === c}
                      disabled={here}
                      onChange={() => setChannel(c)}
                    />
                    <span className="ch">#{c}</span>
                    {here && <span className="muted small">already here</span>}
                  </label>
                );
              })}
            </div>
          </div>
        )}
        {clash && (
          <p className="field-error">
            Another bot in {guild} is already called {bot.name}. Rename one of
            them first.
          </p>
        )}
      </>
    );
    next =
      guild && !ready ? (
        <Btn kind="primary" onClick={() => setStep("install")}>
          Approve in Discord
          <Icon name="external" size={14} />
        </Btn>
      ) : (
        <Btn
          kind="primary"
          disabled={!ready || !channel || !!clash}
          onClick={() => {
            if (!guild || !channel) return;
            onDone(app, guild, channel);
            setDone({ guild, channel });
            setStep("done");
          }}
        >
          {channel ? `Add ${bot.name} to #${channel}` : `Add ${bot.name}`}
        </Btn>
      );
  }
  const back =
    step === "install"
      ? "pick"
      : step === "confirm" || (step === "pick" && start === "app" && !switching)
        ? "app"
        : null;
  return (
    <ModalFrame
      title={title}
      icon={<BotAvatar bot={bot} size={40} />}
      pinned
      onClose={onClose}
      foot={
        <>
          {step !== "servers" && (
            <Btn
              kind="link"
              disabled={!!confirming}
              onClick={back ? () => setStep(back) : onClose}
            >
              {back ? "Back" : "Cancel"}
            </Btn>
          )}
          {next}
        </>
      }
    >
      {body}
    </ModalFrame>
  );
}

// The Switch app picker's choices: Camel's app and every app you connected,
// starting on the one it uses now. One app runs one bot, so an app another
// bot uses can't be picked. A picked unused app shows a small Disconnect
// under it (DELETE /api/apps/{id}), confirmed in place; one whose token
// stopped working takes a new one there too. No ⋯ menus: a dialog would cut
// them off.
function AppChoices({
  bot,
  choice,
  onChoose,
  confirming,
  onConfirming,
}: {
  bot: Bot;
  choice?: string;
  onChoose: (id: string | undefined) => void;
  confirming: string | null;
  onConfirming: (id: string | null) => void;
}) {
  const { s, set } = useApp();
  const current = bot.app ?? SHARED;
  // A token only for an app you're switching to; the one it uses now is
  // fixed from the bot's page.
  const fixing = s.discordBots.find(
    (d) => d.id === choice && d.id !== current && d.status === "needs_token",
  );
  const replace = useReplaceToken(fixing);
  const full = s.discordBots.length >= MAX_DISCORD_BOTS;
  const cmd = COMMANDS[bot.behavior][0]?.name ?? "help";
  const onCamel = commandText({ name: bot.name, app: undefined }, cmd);
  const rows: {
    id: string;
    avatar: ReactNode;
    name: ReactNode;
    sub: string;
    chip?: DiscordBot["status"];
    pickable: boolean;
    d?: DiscordBot;
  }[] = [
    {
      id: SHARED,
      avatar: <CamelMark size={40} />,
      name: "Camel's app",
      sub: `Replies as ${SHARED_NAME}, with ${onCamel}.`,
      pickable: true,
    },
    ...s.discordBots.map((d) => {
      const user = usedBy(s, d);
      return {
        id: d.id,
        avatar: <BotAvatar bot={d} size={40} />,
        name: (
          <>
            {d.name} <AppTag />
          </>
        ),
        sub:
          user?.id === bot.id
            ? `This bot's own app. Replies as ${d.name}, with /${cmd}.`
            : user
              ? `Used by your ${user.name} bot. One app runs one bot.`
              : d.status === "needs_token"
                ? "Not used by a bot. Discord stopped accepting its token: paste a new token to use it."
                : d.status === "disabled"
                  ? "Not used by a bot. It's turned off right now."
                  : `Not used by a bot. Replies as ${d.name}, with /${cmd}.`,
        chip: d.status !== "ready" ? d.status : undefined,
        pickable: user?.id === bot.id || (!user && d.status !== "disabled"),
        d,
      };
    }),
    {
      id: NEW_OWN,
      avatar: (
        <span className="avatar plus-avatar" style={{ width: 40, height: 40 }}>
          <Icon name="plus" size={20} />
        </span>
      ),
      name: "Connect another app",
      sub: !full
        ? "Its own name, picture and commands. You make it in Discord (about 5 minutes)."
        : s.discordBots.some((d) => !usedBy(s, d))
          ? `You have ${MAX_DISCORD_BOTS} apps, the most one account can have. Disconnect one you don't use first.`
          : `You have ${MAX_DISCORD_BOTS} apps, the most one account can have.`,
      pickable: !full,
    },
  ];
  return (
    <div className="choice-list" role="radiogroup" aria-label="Discord app">
      {rows.map((r) => {
        const now = r.id === current;
        const picked = choice === r.id;
        const unused = r.d && !usedBy(s, r.d) ? r.d : undefined;
        return (
          <div key={r.id} className="app-choice">
            <button
              role="radio"
              aria-checked={picked}
              disabled={!r.pickable || !!confirming}
              className={
                "choice" + (picked ? " on" : "") + (!r.pickable ? " off" : "")
              }
              onClick={() => onChoose(r.id)}
            >
              {r.avatar}
              <span className="choice-text">
                <span className="choice-name">
                  {r.name}
                  {now && <span className="tag">Now</span>}
                  {r.chip && (
                    <span className={"chip " + r.chip}>
                      {STATUS_LABEL[r.chip]}
                    </span>
                  )}
                </span>
                <span className="choice-sub">{r.sub}</span>
              </span>
            </button>
            {picked && fixing?.id === r.id && replace.field}
            {picked && unused && confirming !== r.id && (
              <div className="choice-extra">
                <Btn small onClick={() => onConfirming(r.id)}>
                  Disconnect {unused.name}…
                </Btn>
              </div>
            )}
            {unused && confirming === r.id && (
              <div className="confirm-box">
                <p>
                  <strong>Disconnect {unused.name} from Camel?</strong> Its
                  commands are cleared. You can connect it again with its token.
                </p>
                <div className="ov-actions-row">
                  <Btn
                    small
                    kind="danger"
                    onClick={() => {
                      const id = unused.id;
                      onConfirming(null);
                      onChoose(current);
                      set((st) => disconnectApp(st, id));
                    }}
                  >
                    Disconnect
                  </Btn>
                  <Btn small kind="link" onClick={() => onConfirming(null)}>
                    Keep it
                  </Btn>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
// What switching changes, in plain words, before it happens: the rename
// first, then the rest.
function SwitchSummary({ bot, to }: { bot: Bot; to?: DiscordBot }) {
  const { s } = useApp();
  const was = ownBot(s, bot);
  const cmd = COMMANDS[bot.behavior][0]?.name ?? "help";
  const after = to
    ? { name: to.name, app: to.id }
    : { name: slugName(bot.name) || bot.name, app: undefined };
  const have = s.installed[to?.id ?? SHARED] ?? [];
  const missing = [...new Set(bot.channels.map((c) => c.guild))].filter(
    (g) => !have.includes(g),
  );
  return (
    <>
      <p>
        <strong>
          Switch {bot.name} to {to ? to.name : "Camel's app"}?
        </strong>
      </p>
      <ul className="switch-list">
        {after.name !== bot.name && (
          <li>
            {to ? (
              <>
                {bot.name} will be renamed <strong>{to.name}</strong>, its
                Discord app's name.
              </>
            ) : (
              <>
                {bot.name} will be renamed <strong>{after.name}</strong>: on
                Camel's app the name is also the command, so it's lowercase.
              </>
            )}{" "}
            You can rename it later in Settings.
          </li>
        )}
        <li>
          Replies come from {to ? to.name : SHARED_NAME} instead of{" "}
          {was ? "its own Discord app" : SHARED_NAME}.
        </li>
        <li>
          Commands change from <code>{commandText(bot, cmd)}</code> to{" "}
          <code>{commandText(after, cmd)}</code>.
        </li>
        {bot.channels.length > 0 && (
          <li>
            It keeps its channels.
            {missing.length > 0 &&
              ` ${to ? to.name : SHARED_NAME} isn't in ${missing.join(" or ")} yet: you'll add it next.`}
          </li>
        )}
        {was && (
          <li>Its old Discord app stays connected, free for another bot.</li>
        )}
      </ul>
    </>
  );
}
// After a bot moves off one of your apps: that app is free now, and can be
// disconnected right here.
function FreedApp({ d }: { d: DiscordBot }) {
  const { set } = useApp();
  const [sure, setSure] = useState(false);
  if (!sure)
    return (
      <div className="freed">
        <span className="muted small">
          Its old Discord app, {d.name}, is free now.
        </span>
        <Btn small onClick={() => setSure(true)}>
          Disconnect {d.name}…
        </Btn>
      </div>
    );
  return (
    <div className="confirm-box">
      <p>
        <strong>Disconnect {d.name} from Camel?</strong> Its commands are
        cleared. You can connect it again with its token.
      </p>
      <div className="ov-actions-row">
        <Btn
          small
          kind="danger"
          onClick={() => set((st) => disconnectApp(st, d.id))}
        >
          Disconnect
        </Btn>
        <Btn small kind="link" onClick={() => setSure(false)}>
          Keep it
        </Btn>
      </div>
    </div>
  );
}

function DeleteModal({
  bot,
  onClose,
  onDelete,
}: {
  bot: Bot;
  onClose: () => void;
  onDelete: () => void;
}) {
  const { toast } = useApp();
  const [typed, setTyped] = useState("");
  return (
    <ModalFrame
      title={`Delete ${bot.name}?`}
      small
      onClose={onClose}
      foot={
        <>
          <Btn kind="link" onClick={onClose}>
            Cancel
          </Btn>
          <Btn kind="danger" disabled={typed !== bot.name} onClick={onDelete}>
            Delete {bot.name}
          </Btn>
        </>
      }
    >
      <p>
        {bot.channels.length
          ? `${bot.name} leaves every server it's in, and its`
          : `${bot.name}'s`}{" "}
        versions and saved data are gone for good. This can't be undone.
      </p>
      <div className="download-row">
        <span className="muted small">Want to keep its data?</span>
        <Btn
          small
          onClick={() => toast("Demo mode: there's no real data to download.")}
        >
          Download a copy first
        </Btn>
      </div>
      <label className="field">
        <span>
          Type <span className="keep-case">{bot.name}</span> to confirm
        </span>
        <input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
          autoFocus
        />
      </label>
      <DemoNote>Demo mode: nothing is really deleted.</DemoNote>
    </ModalFrame>
  );
}

/* ---------- your own Discord apps ---------- */

const STATUS_LABEL: Record<DiscordBot["status"], string> = {
  ready: "Ready",
  needs_token: "Needs a new token",
  disabled: "Turned off",
};
function useFakeCheck() {
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (ms: number, then: () => void) => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(then, ms);
  };
}

// Reuse the root when the dev server reloads this module.
const container = document.getElementById("root") as HTMLElement & {
  root?: Root;
};
container.root ??= createRoot(container);
container.root.render(
  <StrictMode>
    <App />
  </StrictMode>,
);
