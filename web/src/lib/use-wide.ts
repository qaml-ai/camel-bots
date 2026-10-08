import { useEffect, useState } from "react";

/** Tablet and up: the builder's two panes side by side. */
export function useWide(query = "(min-width: 768px)") {
  const [wide, setWide] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const change = () => setWide(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, [query]);
  return wide;
}
