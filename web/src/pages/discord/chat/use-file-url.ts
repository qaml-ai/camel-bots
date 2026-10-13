import { useEffect, useState } from "react";
import type { BuilderChat } from "@/api";

/**
 * A link to one of camel-builder's files (an image it showed, or one a card sets): the message's own while it has one,
 * else one signed for it (after a reload; or once the first stopped working: `retry` asks again, once). Null until
 * known; `gone` when it can't be had (the file is gone, or not one the chat may link).
 */
export function useFileUrl(chat: Pick<BuilderChat, "fileUrl">, path: string | null, given?: string): { url: string | null; gone: boolean; retry: () => void } {
  const [signed, setSigned] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [renewed, setRenewed] = useState(false);
  const ask = !!path && (!given || renewed);
  useEffect(() => {
    if (!ask || !path) return;
    let live = true;
    chat.fileUrl(path).then(
      (url) => live && setSigned(url),
      () => live && setGone(true),
    );
    return () => {
      live = false;
    };
  }, [chat, path, ask, renewed]);
  const retry = () => {
    if (renewed) return setGone(true);
    setSigned(null);
    setRenewed(true);
  };
  return { url: given && !renewed ? given : signed, gone, retry };
}
