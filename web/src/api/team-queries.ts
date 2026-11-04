import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { api } from "./index";
import { keys } from "./queries";

export const teamKeys = { all: ["teams"] as const, detail: (id: string) => ["teams", id] as const, credits: (id: string) => ["teams", id, "credits"] as const, audit: (id: string) => ["bots", id, "audit"] as const, visibility: (id: string) => ["bots", id, "visibility"] as const };
export const useTeams = () => useQuery({ queryKey: teamKeys.all, queryFn: () => api.teams() });
export const useTeam = (id?: string | null) => useQuery({ queryKey: teamKeys.detail(id ?? ""), queryFn: () => api.team(id!), enabled: !!id });
export const useTeamCredits = (id: string) => useQuery({ queryKey: teamKeys.credits(id), queryFn: () => api.teamCredits(id) });
export function useRefreshTeams() {
  const client = useQueryClient();
  return async () => { await Promise.all([client.invalidateQueries({ queryKey: teamKeys.all }), client.invalidateQueries({ queryKey: keys.bots }), client.invalidateQueries({ queryKey: keys.me })]); };
}

const listeners = new Set<() => void>();
const read = () => { try { return sessionStorage.getItem("camel-bots:team") || null; } catch { return null; } };
/** A navigation filter only. The API checks membership independently for every read and write. */
export function selectTeam(id: string | null) {
  try { if (id) sessionStorage.setItem("camel-bots:team", id); else sessionStorage.removeItem("camel-bots:team"); } catch { /* The filter still changes on the next navigation when storage is unavailable. */ }
  for (const listener of listeners) listener();
}
export const useSelectedTeam = () => useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, read, () => null);
