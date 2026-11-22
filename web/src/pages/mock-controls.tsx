import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Play } from "lucide-react";
import { TIME_ZONE_OPTIONS, canonicalTimeZone } from "@shared/bot-config";
import { Checkbox, CheckboxGroup, Combobox, RadioGroup, SearchField, Select, SelectField, SelectList, SelectOption, SelectRoot, SelectSeparator, Switch, type ComboboxOption } from "@/components/discord/controls";
import { ConfirmDialog, useConfirm } from "@/components/discord/confirm";
import { PresenceIcon } from "@/components/discord/presence-icon";
import { DashSelect } from "@/pages/discord/bot/page/dash-select";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Mock mode only (/mock-discord/controls): every Discord control of components/discord/controls.tsx and confirm.tsx
 * in every state, for the design critics and the screenshot script. `?theme=light`, `dark` or `discord` (the default)
 * picks the theme. On a phone (a finger, 640px wide or less) every Select and Combobox here opens as the sheet
 * (components/discord/sheet.tsx). Its words are samples, not the app's, so they are not translated.
 */

const THEMES = { light: [], dark: ["dark"], discord: ["dark", "discord"] } as const;
type Theme = keyof typeof THEMES;

const TONES = [{ value: "friendly", label: "Friendly" }, { value: "formal", label: "Formal" }, { value: "playful", label: "Playful" }];
const STATUSES = [
  { value: "online", label: "Online", description: "Shows a green dot." },
  { value: "idle", label: "Idle", description: "Shows a yellow moon." },
  { value: "dnd", label: "Do Not Disturb", description: "Shows a red sign. Notifications stay quiet." },
  { value: "invisible", label: "Invisible", description: "Looks offline, still answers.", disabled: true },
];
/** The bot's Status select: Discord's status marks before each. */
const PRESENCES = (["online", "idle", "dnd", "invisible"] as const).map(value => ({ value, label: { online: "Online", idle: "Idle", dnd: "Do Not Disturb", invisible: "Invisible" }[value], icon: <PresenceIcon status={value} /> }));
const GAMES = [{ value: "gamer", label: "Gamer" }, { value: "reader", label: "Reader" }, { value: "artist", label: "Artist", description: "Draws for the server." }, { value: "mod", label: "Moderator", disabled: true }];
const DAYS = [{ value: "mornings", label: "Mornings" }, { value: "evenings", label: "Evenings", description: "After 6pm, your time." }, { value: "weekends", label: "Weekends" }];
const ROOMS = Array.from({ length: 30 }, (_, index) => ({ value: `room-${index + 1}`, label: `#game-night-${String(index + 1).padStart(2, "0")}` }));
const LONG = [
  { value: "short", label: "Short" },
  { value: "long", label: "A choice whose name is long enough to need more than one line in a narrow list, as some bots' are" },
];
const ZONES = TIME_ZONE_OPTIONS;
/** A server's roles, each with its colour's dot, for the several-picks sample. */
const dot = (color?: string) => <span aria-hidden="true" className="dc-dot" style={color ? { "--dot": color } as CSSProperties : undefined} />;
const ROLES: ComboboxOption[] = [
  { value: "mods", label: "@Mods", icon: dot("#3498db") }, { value: "regulars", label: "@Regulars", icon: dot("#2ecc71") },
  { value: "dm", label: "@Dungeon Master", icon: dot("#9b59b6") }, { value: "players", label: "@Players", icon: dot() },
  { value: "artists", label: "@Artists of the long-running campaign channel", icon: dot("#e67e22") }, { value: "bots", label: "@Bots", icon: dot("#95a5a6") },
];
const CHANNELS: ComboboxOption[] = ["general", "dice-tower", "memes", "announcements", "game-night", "art", "off-topic", "rules"].map(name => ({ value: name, label: `#${name}`, detail: name === "announcements" ? "Info" : "Text channels" }));
const timeIn = (zone: string) => new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(Date.now());
const ALL_ZONES: ComboboxOption[] = (typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : ZONES.map(zone => zone.value))
  .map(zone => ({ value: zone, label: zone.replaceAll("_", " ") }));

function Card({ title, children, id }: { title: string; children: ReactNode; id: string }) {
  return <section id={id} aria-label={title} className="grid min-w-0 content-start gap-4 rounded-xl border bg-card p-5 max-sm:p-4">
    <h2 className="text-base font-semibold text-dc-strong">{title}</h2>
    {children}
  </section>;
}

/** A labelled field, as forms in the app lay one out: the label over it, a note or a problem under it. */
function Field({ label, id, note, problem, children }: { label: string; id: string; note?: string; problem?: string; children: ReactNode }) {
  return <div className="grid min-w-0 gap-1.5">
    <label htmlFor={id} className="text-sm font-medium text-dc-strong">{label}</label>
    {children}
    {problem ? <p id={`${id}-problem`} className="text-xs text-dc-red-soft">{problem}</p> : note ? <p id={`${id}-note`} className="text-xs text-muted-foreground">{note}</p> : null}
  </div>;
}

export function MockControls() {
  const theme: Theme = (() => {
    const asked = new URLSearchParams(window.location.search).get("theme");
    return asked === "light" || asked === "dark" ? asked : "discord";
  })();
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("dark", "discord");
    root.classList.add(...THEMES[theme]);
  }, [theme]);

  const [tone, setTone] = useState("friendly");
  const [channel, setChannel] = useState("");
  const [room, setRoom] = useState("room-12");
  const [status, setStatus] = useState("dnd");
  const [long, setLong] = useState("long");
  const [small, setSmall] = useState("formal");
  const [big, setBig] = useState("playful");
  const [dash, setDash] = useState("friendly");
  const [zone, setZone] = useState("Europe/London");
  const [smallZone, setSmallZone] = useState("America/Chicago");
  const [anyZone, setAnyZone] = useState("America/New_York");
  const [badZone, setBadZone] = useState("Atlantis/Lost");
  const [liveZone, setLiveZone] = useState("Asia/Kathmandu");
  const [roles, setRoles] = useState<string[]>(["mods", "artists"]);
  const [channels, setChannels] = useState<string[]>([]);
  const [fewRoles, setFewRoles] = useState<string[]>(["mods", "regulars", "dm"]);
  const [checks, setChecks] = useState({ terms: false, news: true, notes: true, wrap: false, alone: true });
  const [voice, setVoice] = useState("cozy");
  const [presence, setPresence] = useState("idle");
  const [games, setGames] = useState<string[]>(["gamer"]);
  const [fewGames, setFewGames] = useState<string[]>(["gamer", "artist"]);
  const [noGames, setNoGames] = useState<string[]>([]);
  const [helper, setHelper] = useState("mochi");
  const [speaker, setSpeaker] = useState("rachel");
  const [days, setDays] = useState("evenings");
  const [ticks, setTicks] = useState<string[]>(["evenings"]);
  const [compact, setCompact] = useState("week");
  const [switches, setSwitches] = useState({ welcome: true, logs: false, bare: true });
  const [search, setSearch] = useState("");
  const [typed, setTyped] = useState("mochi");
  const [confirm, confirmDialog] = useConfirm();
  const [answer, setAnswer] = useState("");
  const [busyOpen, setBusyOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const check = (key: keyof typeof checks) => (on: boolean) => setChecks(old => ({ ...old, [key]: on }));
  const flip = (key: keyof typeof switches) => (on: boolean) => setSwitches(old => ({ ...old, [key]: on }));

  return <main className="min-h-dvh bg-background px-6 py-6 text-foreground max-sm:px-4">
    <header className="mx-auto mb-6 flex max-w-[1120px] flex-wrap items-center justify-between gap-3">
      <h1 className="text-xl font-semibold text-dc-strong">Discord controls</h1>
      <nav aria-label="Theme" className="flex gap-1 text-sm">
        {(Object.keys(THEMES) as Theme[]).map(name => <a key={name} href={`?theme=${name}`} aria-current={name === theme ? "page" : undefined}
          className={cn("rounded-md px-2.5 py-1 text-muted-foreground hover:bg-accent hover:text-dc-strong", name === theme && "bg-accent text-dc-strong")}>{name}</a>)}
      </nav>
    </header>
    <div className="mx-auto grid max-w-[1120px] grid-cols-1 gap-5 md:grid-cols-2">
      <Card title="Select" id="select">
        <Field label="Tone" id="sel-tone" note="Chosen, the default size (40px).">
          <Select id="sel-tone" value={tone} choices={TONES} onChange={setTone} describedBy="sel-tone-note" />
        </Field>
        <Field label="Channel" id="sel-empty" note="Nothing chosen yet: the placeholder.">
          <Select id="sel-empty" value={channel} choices={ROOMS.slice(0, 5)} placeholder="Pick a channel" onChange={setChannel} describedBy="sel-empty-note" />
        </Field>
        <Field label="Room (a long list)" id="sel-long-list" note="30 choices: the list scrolls inside.">
          <Select id="sel-long-list" value={room} choices={ROOMS} onChange={setRoom} describedBy="sel-long-list-note" />
        </Field>
        <Field label="Status (with descriptions)" id="sel-notes" note="Each choice has a grey line; one is off.">
          <Select id="sel-notes" value={status} choices={STATUSES} onChange={setStatus} describedBy="sel-notes-note" />
        </Field>
        <Field label="A long name" id="sel-long" note="The field cuts it with an ellipsis; the list wraps it.">
          <Select id="sel-long" value={long} choices={LONG} onChange={setLong} describedBy="sel-long-note" />
        </Field>
        <Field label="Off" id="sel-off">
          <Select id="sel-off" value="friendly" choices={TONES} onChange={() => {}} disabled />
        </Field>
        <Field label="With a problem" id="sel-bad" problem="Choose a tone the bot knows.">
          <Select id="sel-bad" value="formal" choices={TONES} onChange={() => {}} invalid describedBy="sel-bad-problem" />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Small (32px)" id="sel-sm"><Select id="sel-sm" size="sm" value={small} choices={TONES} onChange={setSmall} /></Field>
          <Field label="Large lines (a window's)" id="sel-lg"><Select id="sel-lg" size="lg" value={big} choices={TONES} onChange={setBig} /></Field>
        </div>
        <Field label="The dashboard's DashSelect" id="sel-dash" note="The same Select, with the dashboard's rules.">
          <DashSelect id="sel-dash" value={dash} choices={TONES} onChange={setDash} describedBy="sel-dash-note" />
        </Field>
        <Field label="Status (with icons)" id="sel-icons" note="Discord's status marks, in the field and the list.">
          <Select id="sel-icons" size="sm" value={presence} choices={PRESENCES} onChange={setPresence} describedBy="sel-icons-note" />
        </Field>
        <Field label="Which bot? (the parts, with a separator)" id="sel-parts">
          <SelectRoot value={helper} onChange={setHelper}>
            <SelectField id="sel-parts" size="lg">{helper === "none" ? "Not about a specific bot" : helper}</SelectField>
            <SelectList size="lg">
              {["mochi", "quizzy", "penny"].map(name => <SelectOption key={name} value={name} size="lg">{name}</SelectOption>)}
              <SelectSeparator />
              <SelectOption value="none" size="lg">Not about a specific bot</SelectOption>
            </SelectList>
          </SelectRoot>
        </Field>
      </Card>

      <Card title="Select of several" id="select-several">
        <Field label="Pick your roles" id="many-roles" note="Each line ends on a check box; the list stays open.">
          <Select multiple id="many-roles" value={games} choices={GAMES} onChange={setGames} placeholder="Make a selection" describedBy="many-roles-note" />
        </Field>
        <Field label="Up to 2, both taken" id="many-full" note="Up to 2: the others can't be ticked.">
          <Select multiple id="many-full" size="lg" value={fewGames} choices={GAMES} max={2} onChange={setFewGames} placeholder="Make a selection" describedBy="many-full-note" />
        </Field>
        <Field label="None yet" id="many-none">
          <Select multiple id="many-none" value={noGames} choices={GAMES} onChange={setNoGames} placeholder="Make a selection" />
        </Field>
        <Field label="Off" id="many-off">
          <Select multiple id="many-off" value={["reader"]} choices={GAMES} onChange={() => {}} placeholder="Make a selection" disabled />
        </Field>
      </Card>

      <Card title="Combobox" id="combobox">
        <Field label="Time zone" id="combo-zone" note="Free: type any zone or city; the list suggests.">
          <Combobox free id="combo-zone" value={zone} options={ZONES} onChange={setZone} placeholder="Like Europe/London" describedBy="combo-zone-note" />
        </Field>
        <Field label="Any time zone (a long list)" id="combo-all" note={`${ALL_ZONES.length} choices; only one of them can be chosen.`}>
          <Combobox id="combo-all" value={anyZone} options={ALL_ZONES} onChange={setAnyZone} placeholder="Search time zones" describedBy="combo-all-note" />
        </Field>
        <Field label="Small" id="combo-sm"><Combobox free id="combo-sm" size="sm" value={smallZone} options={ZONES} onChange={setSmallZone} /></Field>
        <Field label="Off" id="combo-off"><Combobox free id="combo-off" value="UTC" options={ZONES} onChange={() => {}} disabled /></Field>
        <Field label="With a problem" id="combo-bad" problem="Not a time zone yet: type a name like Europe/London.">
          <Combobox free id="combo-bad" value={badZone} options={ZONES} onChange={setBadZone} invalid describedBy="combo-bad-problem" />
        </Field>
        <Field label="A zone the list doesn't have" id="combo-live" note="Open it: the list says the typed zone works.">
          <Combobox free id="combo-live" value={liveZone} options={ZONES} onChange={setLiveZone} describedBy="combo-live-note"
            emptyText={canonicalTimeZone(liveZone) ? `${canonicalTimeZone(liveZone)} works. ${timeIn(canonicalTimeZone(liveZone)!)} there now.` : "Not a time zone yet: type a name like Europe/London."} />
        </Field>
        <Field label="Roles to ping (several)" id="combo-roles" note="Chips in the field; Backspace takes the last one off.">
          <Combobox multiple id="combo-roles" value={roles} options={ROLES} onChange={setRoles} placeholder="Pick roles" listLabel="Choices for Roles to ping"
            chosenLabel="Chosen for Roles to ping" describedBy="combo-roles-note" />
        </Field>
        <Field label="Watched channels (several, none yet)" id="combo-channels">
          <Combobox multiple id="combo-channels" size="sm" value={channels} options={CHANNELS} onChange={setChannels} placeholder="Pick channels" />
        </Field>
        <Field label="Up to 3, all taken" id="combo-full" note="Up to 3.">
          <Combobox multiple id="combo-full" value={fewRoles} options={ROLES} onChange={setFewRoles} max={3} placeholder="Pick roles" describedBy="combo-full-note" />
        </Field>
      </Card>

      <Card title="Checkbox" id="checkbox">
        <div className="grid gap-3 text-sm">
          <Checkbox label="I agree to the Terms and the Privacy Policy" checked={checks.terms} onCheckedChange={check("terms")} />
          <Checkbox label="Send me news about camelBot" checked={checks.news} onCheckedChange={check("news")} />
          <Checkbox label="Allow in the request body" description="Some services want the key in what is sent, not in its headers." checked={checks.notes} onCheckedChange={check("notes")} />
          <Checkbox label="A long label that has to wrap onto a second line at a phone's width, with its box staying on the first line" checked={checks.wrap} onCheckedChange={check("wrap")} />
          <Checkbox label="Off, not ticked" checked={false} disabled />
          <Checkbox label="Off, ticked" checked disabled />
          <Checkbox label="Must be ticked to go on" checked={false} aria-invalid onCheckedChange={() => {}} />
          <div className="flex items-center gap-2"><Checkbox aria-label="A box alone" checked={checks.alone} onCheckedChange={check("alone")} /><span className="text-muted-foreground">A box alone, named by aria-label</span></div>
        </div>
      </Card>

      <Card title="Radio group" id="radio">
        <RadioGroup aria-label="Voice" value={voice} onChange={setVoice} choices={[
          { value: "cozy", label: "Cozy", description: "Pictures and names beside every message." },
          { value: "compact", label: "Compact", description: "More messages on the screen at once." },
          { value: "off", label: "Turned off for this server", description: "The server's owner turned this one off.", disabled: true },
        ]} />
        <p className="text-sm text-muted-foreground">Compact, for dense places:</p>
        <RadioGroup aria-label="How often" variant="compact" className="text-sm" value={compact} onChange={setCompact} choices={[
          { value: "day", label: "Every day" },
          { value: "week", label: "Every week" },
          { value: "month", label: "Every month, on the first day, unless that day falls on a weekend, which is a long label" },
        ]} />
        <p className="text-sm text-muted-foreground">With something at the end (pressing it doesn't pick):</p>
        <RadioGroup aria-label="Voice" className="grid gap-2 sm:grid-cols-2" value={speaker} onChange={setSpeaker} choices={[
          { value: "rachel", label: "Rachel", description: "Calm and clear" },
          { value: "george", label: "George", description: "Warm, a narrator" },
        ].map(choice => ({ ...choice, end: <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={`Play ${choice.label}`}><Play className="fill-current" /></Button> }))} />
      </Card>

      <Card title="A modal's choices (boxed)" id="boxed">
        <div className="grid gap-2 rounded-xl bg-popover p-4">
          <p className="text-base font-semibold text-dc-strong">When are you around?</p>
          <RadioGroup aria-label="When are you around?" variant="boxed" value={days} onChange={setDays} choices={[...DAYS, { value: "never", label: "Never (off)", disabled: true }]} />
          <p className="mt-2 text-base font-semibold text-dc-strong">Pick any</p>
          <CheckboxGroup aria-label="Pick any" variant="boxed" value={ticks} onChange={setTicks} choices={DAYS} />
        </div>
        <p className="text-sm text-muted-foreground">A plain group of check boxes:</p>
        <CheckboxGroup aria-label="Pick any, plain" className="text-sm" value={ticks} onChange={setTicks} choices={DAYS} />
      </Card>

      <Card title="Switch" id="switch">
        <div className="grid gap-4">
          <Switch label="Welcome new members" description="Sends a hello in the welcome channel." checked={switches.welcome} onCheckedChange={flip("welcome")} />
          <Switch label="Keep a log" checked={switches.logs} onCheckedChange={flip("logs")} />
          <Switch label="Off, on" checked disabled />
          <Switch label="Off, off" checked={false} disabled />
          <div className="flex items-center gap-3 text-sm"><Switch aria-label="A switch alone" checked={switches.bare} onCheckedChange={flip("bare")} /><span className="text-muted-foreground">A switch alone</span></div>
        </div>
      </Card>

      <Card title="Search field" id="search">
        <SearchField aria-label="Search members" placeholder="Search members" value={search} onChange={setSearch} />
        <SearchField aria-label="Search bots" placeholder="Search bots" value={typed} onChange={setTyped} />
        <SearchField aria-label="Search channels" placeholder="Search channels" size="sm" value="" onChange={() => {}} />
        <SearchField aria-label="Search, off" placeholder="Search (off)" value="" onChange={() => {}} disabled />
      </Card>

      <Card title="Confirm" id="confirm">
        <div className="flex flex-wrap gap-2">
          <Button variant="grey" onClick={async () => setAnswer((await confirm({ title: "Discard unsaved settings?", text: "Your changes have not been saved. Discard them to switch settings.", cancel: "Keep editing", action: "Discard changes", tone: "danger" })) ? "Discarded" : "Kept")}>Discard…</Button>
          <Button variant="grey" onClick={async () => setAnswer((await confirm({ title: "Turn on voice for mochi?", text: "It joins voice channels when someone asks it to.", action: "Turn on" })) ? "Turned on" : "Left off")}>Turn on voice…</Button>
          <Button variant="grey" onClick={() => setBusyOpen(true)}>Delete (busy)…</Button>
        </div>
        <p role="status" className="text-sm text-muted-foreground">{answer ? `Answer: ${answer}` : "No answer yet."}</p>
        {confirmDialog}
        <ConfirmDialog open={busyOpen} busy={busy} title="Delete mochi?" text="Removes it from Discord and erases its versions and data for good." action="Delete" tone="danger"
          onCancel={() => setBusyOpen(false)} onConfirm={() => { setBusy(true); setTimeout(() => { setBusy(false); setBusyOpen(false); setAnswer("Deleted"); }, 2500); }} />
      </Card>

      <Card title="Folds, numbers, scroll bars" id="global">
        <details className="text-sm text-muted-foreground">
          <summary className="w-fit rounded text-foreground hover:text-dc-strong">What these figures mean</summary>
          <p className="mt-1.5">A fold has Discord's chevron, never the browser's triangle.</p>
        </details>
        <details open className="text-sm text-muted-foreground">
          <summary className="w-fit rounded text-foreground hover:text-dc-strong">An open fold</summary>
          <p className="mt-1.5">Its chevron points down.</p>
        </details>
        <label className="grid gap-1.5 text-sm font-medium text-dc-strong">Cooldown (seconds), a number
          <input type="number" defaultValue={30} className="h-10 rounded-[8px] border border-input bg-dc-field px-3 text-base font-normal text-foreground outline-none focus:border-brand" />
        </label>
        <label className="grid gap-1.5 text-sm font-medium text-dc-strong">Email (autofilled keeps the field's colours)
          <input type="email" name="email" autoComplete="email" defaultValue="rowan@example.com" className="h-10 rounded-[8px] border border-input bg-dc-field px-3 text-base font-normal text-foreground outline-none focus:border-brand" />
        </label>
        <label className="grid gap-1.5 text-sm font-medium text-dc-strong">A plain search box (no browser cross)
          <input type="search" defaultValue="typed words" className="h-10 rounded-[8px] border border-input bg-dc-field px-3 text-base font-normal text-foreground outline-none focus:border-brand" />
        </label>
        <div className="h-32 overflow-y-auto rounded-lg border p-3 text-sm text-muted-foreground" tabIndex={0} aria-label="A box that scrolls">
          {Array.from({ length: 14 }, (_, index) => <p key={index}>Line {index + 1} of a box that scrolls, with a thin dark scroll bar.</p>)}
        </div>
      </Card>
    </div>
  </main>;
}
