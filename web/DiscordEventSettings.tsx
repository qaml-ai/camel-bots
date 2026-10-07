import type { EventSubscriptions } from "../server/discord-capabilities.ts";
import type { EventCapabilityView } from "../server/discord-event-support.ts";

export const emptyEventSubscriptions: EventSubscriptions = {
  buttons: false,
  memberJoins: false,
  directMessages: false,
  reactions: false,
  nonMentionMessages: false,
};
const choices: [keyof EventSubscriptions, string][] = [
  ["buttons", "Buttons"],
  ["memberJoins", "Member joins"],
  ["directMessages", "Direct messages"],
  ["reactions", "Reactions"],
  ["nonMentionMessages", "Messages without mentions"],
];
export function DiscordEventSettings({
  identityKind,
  alias,
  value,
  capabilities,
  onChange,
  disabled = false,
}: {
  identityKind: "managed" | "byob";
  alias: string;
  value: EventSubscriptions;
  capabilities?: EventCapabilityView;
  onChange: (selection: { alias: string; events: EventSubscriptions }) => void;
  disabled?: boolean;
}) {
  const validAlias =
    !alias ||
    (/^[a-z][a-z0-9-]{1,23}$/.test(alias) &&
      !/^(?:camel|everyone|here|p-[a-f0-9]{20})$/.test(alias));
  return (
    <fieldset disabled={disabled} aria-label="Discord event settings">
      <legend>Bot routing and events</legend>
      {identityKind === "managed" ? (
        <>
          <label>
            Bot alias{" "}
            <input
              aria-describedby="bot-alias-help"
              value={alias}
              maxLength={24}
              aria-invalid={!validAlias}
              placeholder="helper"
              onChange={(e) =>
                onChange({ alias: e.target.value, events: value })
              }
            />
          </label>
          <p id="bot-alias-help">
            Use 2–24 lowercase letters, numbers or hyphens, starting with a
            letter. Aliases must be unique in each server. Route a mention with{" "}
            <code>@bot /{alias || "helper"}</code>; shared slash commands use{" "}
            <code>/{alias || "helper"} command</code>.
          </p>
          {!validAlias && (
            <p role="alert">Choose a valid, unreserved bot alias.</p>
          )}
        </>
      ) : (
        <p>
          Your private bot uses top-level slash commands such as{" "}
          <code>/count</code>. Direct messages require exactly one subscribed
          project.
        </p>
      )}
      <p>
        Each event needs your opt-in. Approval and connected intents are checked
        by the platform.
      </p>
      {choices.map(([key, label]) => {
        const capability = capabilities?.[key],
          unavailable = !capability?.available;
        return (
          <div key={key}>
            <label>
              <input
                type="checkbox"
                checked={value[key]}
                disabled={disabled || unavailable}
                aria-describedby={`discord-event-${key}`}
                onChange={(e) =>
                  onChange({
                    alias,
                    events: { ...value, [key]: e.target.checked },
                  })
                }
              />{" "}
              {label}
            </label>
            <p id={`discord-event-${key}`}>
              {capability?.reason ??
                "Capability status is unavailable. Refresh the connection."}
            </p>
          </div>
        );
      })}
      <p>
        Member joins fan out only to subscribed projects. Other events require
        one unambiguous route. Shared bot direct messages are unavailable
        initially.
      </p>
    </fieldset>
  );
}
