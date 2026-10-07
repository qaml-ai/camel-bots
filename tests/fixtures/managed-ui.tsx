import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ManagedBindings,
  type ManagedBindingView,
} from "../../web/ManagedBindings.tsx";
const requests: unknown[] = [];
(window as unknown as { managedRequests: unknown[] }).managedRequests =
  requests;
function Fixture() {
  const [bindings, setBindings] = useState<ManagedBindingView[]>([
    {
      bindingId: "fixture-binding",
      guildId: "1556799757756661770",
      channelIds: ["1556799758314635327"],
      selector: "p-0123456789abcdef0123",
      defaultMessages: true,
      expiresAt: null,
      usable: true,
      state: "active",
      commandRoot: "camel-0123456789abcdef0123",
    },
  ]);
  return (
    <ManagedBindings
      projectId="00000000-0000-4000-8000-000000000001"
      csrf="fixture-csrf"
      bindings={bindings}
      capabilities={{
        buttons: { available: true, reason: "Authorized response buttons" },
        reactions: {
          available: true,
          reason: "New reactions in authorized channels",
        },
        memberJoins: {
          available: false,
          reason: "Requires Discord approval for Guild Members intent",
        },
        directMessages: {
          available: false,
          reason: "Shared bot DMs are not supported initially",
        },
        nonMentionMessages: {
          available: false,
          reason: "Requires Discord approval for Message Content intent",
        },
      }}
      onAuthorize={async (selection) => {
        requests.push(selection);
      }}
      onDisconnect={async (id) => {
        requests.push({ disconnect: id });
        setBindings((old) =>
          old.map((b) => (b.bindingId === id ? { ...b, state: "revoked" } : b)),
        );
      }}
    />
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
