// Camel can refuse a DM while the app is paused or when it contains an invite. Skip that line; other errors still
// fail the event. Channel replies keep their usual behaviour. The AI's streamed answers are sent by camel itself.
import { errorText } from "../core/index.ts";

/** False means a DM line was refused. Callers opening a DM can answer the click privately instead. */
export async function sendLine(guild: string, send: () => Promise<unknown>): Promise<boolean> {
  try {
    await send();
    return true;
  } catch (error) {
    const words = errorText(error);
    if (guild !== "" || !words.startsWith("Not sent: ")) throw error;
    console.log("[character] a DM line wasn't sent: " + words);
    return false;
  }
}
