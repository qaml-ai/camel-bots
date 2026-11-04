import type { TeamRole } from "@/api/team-types";

/** Controls for changing a member's role or removing them; everyone may separately leave their own team. */
export function teamCanEditMember(viewer: TeamRole, member: TeamRole, self: boolean): boolean {
  return viewer === "owner" || (viewer === "admin" && (member === "member" || (self && member === "admin")));
}
