import { createRoot } from "react-dom/client";
import { useState } from "react";
import {
  DiscordEventSettings,
  emptyEventSubscriptions,
} from "../../web/DiscordEventSettings.tsx";
function Fixture() {
  const [selection, setSelection] = useState({
    alias: "",
    events: emptyEventSubscriptions,
  });
  return (
    <>
      <DiscordEventSettings
        identityKind="managed"
        alias={selection.alias}
        value={selection.events}
        capabilities={{
          buttons: { available: true, reason: "Authorized response buttons" },
          memberJoins: {
            available: false,
            reason: "Requires Discord approval for Guild Members intent",
          },
          directMessages: {
            available: false,
            reason: "Shared bot DMs are not supported initially",
          },
          reactions: {
            available: true,
            reason: "New reactions in authorized channels",
          },
          nonMentionMessages: {
            available: false,
            reason: "Requires Discord approval for Message Content intent",
          },
        }}
        onChange={setSelection}
      />
      <output>{JSON.stringify(selection)}</output>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
