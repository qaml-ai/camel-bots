import { z } from "zod";

/**
 * The Activity's Content-Security-Policy has no 'unsafe-eval', so zod reads answers without compiling code instead of
 * trying `new Function` and being refused (a CSP error in Discord's console on every load). zod asks when a schema is
 * made, at module load, so main.tsx imports this before anything that makes one.
 */
z.config({ jitless: true });
