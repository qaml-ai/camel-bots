import { useEffect, useRef } from "react";
import { toast } from "sonner";

/** A message the server sent back in the URL (a failed sign-in or install), shown once as a toast. */
export function useNotice(message: string | null) {
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!message || shown.current === message) return;
    shown.current = message;
    toast.error(message);
  }, [message]);
}
