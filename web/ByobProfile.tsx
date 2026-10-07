import { useEffect, useRef, useState } from "react";
import type { PublicBotIdentity } from "../server/bot-identity.ts";
import type {
  ByobProfileInput,
  ByobProfileResult,
} from "../server/byob-profile.ts";
const AVATAR_LIMIT = 256 * 1024;
const messages: Record<
  Exclude<ByobProfileResult["status"], "updated" | "rate-limited">,
  string
> = {
  unsupported:
    "Profile editing is unavailable here. Use Edit in Discord, then refresh your identity.",
  invalid:
    "Discord rejected this name or image. Choose another or use Edit in Discord.",
  revoked:
    "Discord ownership or credential access changed. Reconnect your application.",
  unavailable:
    "Discord is unavailable. Try again later or use Edit in Discord.",
  uncertain:
    "Discord may have saved the change. Refresh your identity in Discord before trying again.",
  changed: "Your identity changed. Refresh it before editing.",
  busy: "A profile change is already in progress. Wait before trying again.",
};
export function ByobProfile({
  identity,
  disabled,
  update,
  refresh,
}: {
  identity: PublicBotIdentity;
  disabled: boolean;
  update(input: ByobProfileInput): Promise<ByobProfileResult>;
  refresh(): Promise<void>;
}) {
  const [username, setUsername] = useState(identity.displayName),
    [avatar, setAvatar] = useState<string | null | undefined>(),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [confirmed, setConfirmed] = useState(false),
    [until, setUntil] = useState(0),
    [blocked, setBlocked] = useState(false),
    [reading, setReading] = useState(false);
  const uploadVersion = useRef(0);
  useEffect(() => {
    if (!until) return;
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      const remaining = until - Date.now();
      if (remaining <= 0) setUntil(0);
      else timer = setTimeout(arm, Math.min(remaining, 2147483647));
    };
    arm();
    return () => clearTimeout(timer);
  }, [until]);
  if (identity.kind !== "byob" || identity.status !== "ready") return null;
  async function upload(file?: File) {
    const version = ++uploadVersion.current;
    setReading(false);
    setAvatar(undefined);
    if (!file) return;
    if (
      file.size === 0 ||
      file.size > AVATAR_LIMIT ||
      !["image/png", "image/jpeg", "image/gif"].includes(file.type)
    ) {
      setMessage("Choose a PNG, JPEG or GIF up to 256 KiB.");
      return;
    }
    const reader = new FileReader();
    setReading(true);
    reader.onload = () => {
      if (version !== uploadVersion.current) return;
      setReading(false);
      setAvatar(String(reader.result));
      setMessage("");
    };
    reader.onerror = () => {
      if (version !== uploadVersion.current) return;
      setReading(false);
      setMessage("Image could not be read. Choose another file.");
    };
    reader.readAsDataURL(file);
  }
  async function save() {
    if (
      disabled ||
      busy ||
      reading ||
      blocked ||
      Date.now() < until ||
      !confirmed
    )
      return;
    setBusy(true);
    setMessage("");
    try {
      const result = await update({
        credentialGeneration: identity.credentialGeneration,
        confirm: true,
        ...(username !== identity.displayName ? { username } : {}),
        ...(avatar !== undefined ? { avatar } : {}),
      });
      if (result.status === "updated") {
        setAvatar(undefined);
        setConfirmed(false);
        setMessage("Discord profile saved.");
        await refresh();
      } else if (result.status === "rate-limited") {
        setUntil(Date.now() + result.retryAfterSeconds * 1000);
        setMessage(
          `Discord rate limit: wait at least ${Math.ceil(result.retryAfterSeconds)} seconds before trying again.`,
        );
      } else {
        setMessage(messages[result.status]);
        if (
          ["uncertain", "changed", "revoked", "unsupported"].includes(
            result.status,
          )
        )
          setBlocked(true);
      }
    } catch {
      setBlocked(true);
      setMessage(
        "The result is unknown. Check your profile in Discord and refresh before trying again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <details>
      <summary>Edit bot name and avatar</summary>
      <p>
        Changes apply to this Discord bot in every server. Your Camel project
        name stays separate.
      </p>
      <label>
        Discord bot name{" "}
        <input
          value={username}
          minLength={2}
          maxLength={32}
          disabled={disabled || busy || blocked}
          onChange={(event) => setUsername(event.target.value)}
        />
      </label>
      <label>
        Bot avatar (PNG, JPEG or GIF, up to 256 KiB){" "}
        <input
          type="file"
          accept="image/png,image/jpeg,image/gif"
          disabled={disabled || busy || blocked}
          onChange={(event) => void upload(event.target.files?.[0])}
        />
      </label>
      <button
        disabled={disabled || busy || blocked}
        onClick={() => {
          uploadVersion.current++;
          setReading(false);
          setAvatar(null);
        }}
      >
        Remove avatar
      </button>
      <label>
        <input
          type="checkbox"
          checked={confirmed}
          disabled={disabled || busy || blocked}
          onChange={(event) => setConfirmed(event.target.checked)}
        />{" "}
        I want to change this bot’s profile across all Discord servers.
      </label>
      <button
        disabled={
          disabled ||
          busy ||
          reading ||
          blocked ||
          until > 0 ||
          !confirmed ||
          (username === identity.displayName && avatar === undefined)
        }
        onClick={() => void save()}
      >
        Save Discord profile
      </button>
      <a
        href={`https://discord.com/developers/applications/${identity.applicationId}/bot`}
        target="_blank"
        rel="noreferrer"
      >
        Edit in Discord
      </a>
      {message && <p role="status">{message}</p>}
    </details>
  );
}
