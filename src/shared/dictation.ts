/**
 * Dictation in the web app (web/src/lib/dictation.ts, POST /api/dictation): what a recording is. Plain WAV in every
 * browser, so there is no format for camelRun to refuse (it won't take audio whose container doesn't say how long it is).
 * `seconds` keeps a recording inside what the server takes: camelRun's and OpenAI's limit is 25 MB.
 */
export const DICTATION_LIMITS = { seconds: 600, rate: 16_000, get bytes() { return this.seconds * this.rate * 2 + 44; } };
