// The Discord Activity's entry (activity.html). Its Content-Security-Policy has no 'unsafe-eval', and zod decides
// whether it may compile code as each schema is made, at module load: so zod is told first (jitless.ts), and the
// shell, whose modules make schemas, loads after (boot.tsx).
import "@/lib/dom-translate-guard";
import "./jitless";
// The app's look and the shell's own (activity.css imports index.css itself).
import "./activity.css";

void import("./boot");
