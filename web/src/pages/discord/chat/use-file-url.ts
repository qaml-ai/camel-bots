import { useEffect, useState } from "react";
import type { BuilderChat } from "@/api";
import { linkGone } from "@/lib/file-link";

/**
 * A link to one of camel-builder's files (an image it showed): the message's own while it has one, else one signed for
 * it (after a reload; or once the first stopped working, asked for once by `broken`). `state`: "gone" only when the
 * chat's route says it can't be had (403 or 404, linkGone); "failed" when it didn't load otherwise (a 5xx, the
 * network, the image itself), which `again` tries anew. `fresh` asks for a link now (to open it full size).
 */
export function useFileUrl(chat: Pick<BuilderChat, "fileUrl">, path: string | null, given?: string) {
  const [signed, setSigned] = useState<string | null>(null);
  const [state, setState] = useState<"ok" | "gone" | "failed">("ok");
  const [renewed, setRenewed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const ask = !!path && (!given || renewed);
  useEffect(() => {
    if (!ask || !path) return;
    let live = true;
    chat.fileUrl(path).then(
      (url) => live && setSigned(url),
      (error) => live && setState(linkGone(error) ? "gone" : "failed"),
    );
    return () => {
      live = false;
    };
  }, [chat, path, ask, attempt]);
  /** The image didn't load from its link: a new one, once; then it didn't load. */
  const broken = () => {
    if (renewed) return setState("failed");
    setSigned(null);
    setRenewed(true);
    setAttempt((n) => n + 1);
  };
  const again = () => {
    setSigned(null);
    setState("ok");
    setRenewed(true);
    setAttempt((n) => n + 1);
  };
  const fresh = () => (path ? chat.fileUrl(path) : Promise.reject(new Error("No file")));
  return { url: state === "ok" ? (given && !renewed ? given : signed) : null, state, broken, again, fresh };
}
