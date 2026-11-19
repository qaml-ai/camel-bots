// Camel can refuse a DM while the app is paused or when it contains an invite. Skip that line; other errors still
// fail the event. Channel replies keep their usual behaviour. The AI's streamed answers are sent by camel itself.
import { errorText } from "../core/index.ts";

/** A refused DM's words let callers opening a DM explain the refusal in a private answer to the click. */
export async function sendLine(guild: string, send: () => Promise<unknown>): Promise<{ ok: true } | { ok: false; words: string }> {
  try {
    await send();
    return { ok: true };
  } catch (error) {
    const words = errorText(error);
    if (guild !== "" || !words.startsWith("Not sent: ")) throw error;
    console.log("[character] a DM line wasn't sent: " + words);
    return { ok: false, words };
  }
}
