import { parseWhen } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59/templates/lib/core/when.ts";
import { nextRepeat } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59/templates/lib/core/time.ts";
const NY = "America/New_York";
const fmt = (ms: number, z = NY) => new Intl.DateTimeFormat("en-US", { timeZone: z, weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ms);
const show = (label: string, text: string, now: number, opts: any = {}, z = NY) => {
  const r: any = parseWhen(text, now, z, opts);
  if ("error" in r) { console.log(`${label.padEnd(10)} ${JSON.stringify(text).padEnd(38)} ERROR ${r.error}${r.suggest ? " suggest " + fmt(r.suggest, z) : ""}`); return r; }
  let extra = r.repeat ? ` repeat=${JSON.stringify(r.repeat.kind === "hours" || r.repeat.anchor ? { ...r.repeat, anchor: r.repeat.anchor && fmt(r.repeat.anchor, r.zone) } : r.repeat)}` : "";
  if (r.repeat) { const n2 = nextRepeat(r.repeat, r.at, r.zone); extra += ` then ${fmt(n2, r.zone)}`; }
  console.log(`${label.padEnd(10)} ${JSON.stringify(text).padEnd(38)} ${fmt(r.at, r.zone)} [${r.zone}]${r.ambiguous ? " AMBIG" : ""}${r.length ? " len=" + r.length / 60000 + "m" : ""}${extra}`);
  return r;
};
const now = Date.UTC(2026, 10, 4, 19, 20); // Wed Nov 4 2026 2:20 PM NY
const late = Date.UTC(2026, 10, 5, 4, 59); // Wed Nov 4 11:59 PM NY
const jan31 = Date.UTC(2027, 0, 31, 20, 0); // Sun Jan 31 3pm NY
const phrases = ["20h", "17h", "20h30", "8.30", "8.30pm", "9h", "21h00", "9am", "at 7", "7", "in 7", "everyday 9am", "every day 9am", "every hour", "hourly",
  "every other week", "every other friday 8pm", "biweekly", "mon and thu 7pm", "every mon and thu 7pm", "jan 5", "march 5", "the 31st", "tonight", "tonight 1", "tomorrow morning",
  "in 2 hours and 30 minutes", "2 hours", "every 2 days 9am", "every 2 days", "9am UTC+2", "9am UTC+3:30", "9am london", "9am new york", "9am in tokyo", "9am est",
  "12am", "12pm", "0:30", "24:00", "midnight", "noon", "11/12", "12/12", "13/11", "2026-11-15 18:00", "2026-02-30", "next friday", "this friday", "friday", "fri 2pm", "fri",
  "friday the 13th", "every friday", "weekly", "monthly", "every month on the 31st", "every 45th", "every 3 weeks", "every 1 hours", "every 30 minutes", "1h", "1d", "10m",
  "in an hour", "in half an hour", "in a day", "a week", "5 p.m.", "17:00 cet", "8pm-2am", "sat 2-5pm", "11-2pm", "fri 8pm for 3h", "8pm until 11pm", "for 3h fri 8pm", "<@1234> 5pm",
  "now", "", "   ", "999999999999", "in 1 year", "in 400 days", "in 0 minutes", "-5 min", "5pm tomorrow", "tomorrow at 5", "3 am", "3a", "3p", "at 3 pm", "sunday", "sundays 10am",
  "thurs 6pm", "tues 6pm", "wednesday", "weds 6pm", "every weekend", "mondays and fridays 9am", "every day at 9 and 9pm", "dec 25 9am", "25 dec", "25th december", "1st of december 10am",
  "the 4th", "the 4th 3pm", "the 4th 1pm", "in 2 weeks", "every week on friday", "every friday starting dec 4", "every monday starting feb 15 9am", "on the 5th", "1:30", "13:00", "1300",
  "8 pm pst", "8pm EDT", "9:00 utc", "9am gmt+1", "9am utc-5", "9 am aest", "9am ist", "6pm brasília", "6pm sao paulo", "6pm brt", "8pm moscow", "6pm amsterdam", "6pm berlin"];
for (const p of phrases) try { show("now", p, now); } catch (e: any) { console.log(`now        ${JSON.stringify(p).padEnd(38)} THROWS ${e.message}`); }
console.log("--- 11:59pm Wed");
for (const p of ["tomorrow 8pm", "tomorrow", "tonight", "8pm", "midnight", "11:59pm", "12:01am", "today 11pm", "in 1 minute", "fri 8pm", "wed 8pm", "at 12", "at 1"]) show("late", p, late);
console.log("--- Jan 31 3pm");
for (const p of ["the 31st 9am", "the 30th 9am", "the 29th", "the 45th 9am", "every month on the 31st", "feb 29", "feb 29 2028", "every monday starting feb 15 9am"]) try { show("jan31", p, jan31); } catch (e: any) { console.log(`jan31 ${p} THROWS ${e.message}`); }
console.log("--- ampm modes at 2:20pm");
for (const m of ["soon", "am", "pm"]) for (const p of ["at 7", "at 3", "at 2", "fri 8", "every day at 9", "every friday 8", "tomorrow 7"]) show(m, p, now, { ampm: m });
console.log("--- DST");
const oct31 = Date.UTC(2026, 9, 31, 12, 0); // Oct 31 8am EDT
let r: any = show("dst", "every day 9am", oct31); let t = r.at; for (let i = 0; i < 3; i++) { t = nextRepeat(r.repeat, t, NY); console.log("   ", new Date(t).toISOString(), fmt(t)); }
r = show("dst", "every 2 days 9am", oct31); t = r.at; for (let i = 0; i < 3; i++) { t = nextRepeat(r.repeat, t, NY); console.log("   ", new Date(t).toISOString(), fmt(t)); }
r = show("dst", "every 6 hours", oct31); t = r.at; for (let i = 0; i < 6; i++) { t = nextRepeat(r.repeat, t, NY); console.log("   ", fmt(t)); }
const mar13 = Date.UTC(2027, 2, 13, 17, 0);
r = show("spring", "every day 2:30am", mar13); t = r.at; for (let i = 0; i < 2; i++) { t = nextRepeat(r.repeat, t, NY); console.log("   ", fmt(t)); }
show("spring", "mar 14 2:30am", mar13); show("fall", "nov 1 1:30am", Date.UTC(2026, 9, 30, 12)); show("fall", "every day 1:30am", Date.UTC(2026, 9, 31, 12));
r = show("biweek", "every other friday 8pm", now); t = r.at; for (let i = 0; i < 3; i++) { t = nextRepeat(r.repeat, t, NY); console.log("   ", fmt(t)); }
// Perf: long garbage
const t0 = performance.now(); for (const s of ["9".repeat(5000), "a ".repeat(3000), "every ".repeat(1000), "1:".repeat(3000), "in " + "1h ".repeat(2000)]) { const a = performance.now(); try { parseWhen(s, now, NY); } catch (e: any) { console.log("throws", e.message.slice(0, 80)); } console.log("long input ms", (performance.now() - a).toFixed(1)); }
