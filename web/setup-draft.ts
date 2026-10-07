const key = "camel-bots-setup-draft";
const lifetime = 10 * 60 * 1000;
export type SetupDraft = {
  projectId: string;
  owner: string;
  csrf: string;
  text: string;
  at: number;
  operationId: string;
  allowDeployment: boolean;
  authorized: boolean;
};
const credentialLike = (text: string) =>
  /(?:art_[A-Za-z0-9]{15,}|Bearer\s+[A-Za-z0-9._~-]{20,}|mfa\.[A-Za-z0-9_-]{20,}|[A-Za-z\d_-]{24,}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{25,})/.test(
    text,
  );
export function clearSetupDraft() {
  try {
    sessionStorage.removeItem(key);
  } catch {}
}
// One short-lived redirect handoff, scoped to the original authenticated owner
// and session. Consume before using stored data; never retain credential input.
export function saveSetupDraft(draft: SetupDraft) {
  clearSetupDraft();
  if (
    !draft.text.trim() ||
    draft.text.length > 4000 ||
    credentialLike(draft.text)
  )
    return;
  try {
    sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    /* A private browser may disable temporary storage. */
  }
}
export function takeSetupDraft(
  csrf: string,
  owner: string,
  projectId: string,
): SetupDraft | null {
  try {
    const raw = sessionStorage.getItem(key);
    clearSetupDraft();
    if (!raw || raw.length > 12000) return null;
    const draft = JSON.parse(raw);
    return draft.csrf === csrf &&
      draft.owner === owner &&
      draft.projectId === projectId &&
      typeof draft.text === "string" &&
      draft.text.trim() &&
      draft.text.length <= 4000 &&
      !credentialLike(draft.text) &&
      typeof draft.authorized === "boolean" &&
      typeof draft.allowDeployment === "boolean" &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
        draft.operationId || "",
      ) &&
      Number.isFinite(draft.at) &&
      draft.at <= Date.now() &&
      Date.now() - draft.at < lifetime
      ? draft
      : null;
  } catch {
    return null;
  }
}
