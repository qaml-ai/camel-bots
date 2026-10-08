import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

/** Dark by default (Discord people live there); the choice is remembered per browser. */
export type Theme = "dark" | "light";
const KEY = "camel-bots:theme";

type ThemeState = { theme: Theme; setTheme: (theme: Theme) => void; forced: boolean };
const ThemeContext = createContext<ThemeState>({ theme: "dark", setTheme: () => {}, forced: false });

function initial(): Theme {
  try {
    return window.localStorage.getItem(KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/** `forced` fixes the theme (the Discord-style UI is dark only): there's no choice to make, and the saved one is kept. */
export function ThemeProvider({ forced, children }: { forced?: Theme; children: ReactNode }) {
  const [theme, set] = useState<Theme>(initial);
  const setTheme = useCallback((next: Theme) => {
    set(next);
    document.documentElement.classList.toggle("dark", next === "dark");
    try {
      window.localStorage.setItem(KEY, next);
    } catch {
      // Not remembered this time.
    }
  }, []);
  const value: ThemeState = forced ? { theme: forced, setTheme: () => {}, forced: true } : { theme, setTheme, forced: false };
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);
