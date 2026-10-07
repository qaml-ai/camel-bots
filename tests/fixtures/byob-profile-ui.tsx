import { createRoot } from "react-dom/client";
import { ByobProfile } from "../../web/ByobProfile.tsx";
import { byobApi } from "../../web/byob-api.ts";
const api = byobApi("00000000-0000-4000-8000-000000000001", "a".repeat(48));
createRoot(document.getElementById("root")!).render(
  <ByobProfile
    identity={{
      identityId: "00000000-0000-4000-8000-000000000002",
      kind: "byob",
      status: "ready",
      applicationId: "1550000000000000002",
      botUserId: "1550000000000000003",
      credentialGeneration: 7,
      displayName: "Fixture",
      applicationName: "Fixture app",
      avatarUrl: null,
    }}
    disabled={false}
    update={(input) =>
      api.profile("00000000-0000-4000-8000-000000000002", input)
    }
    refresh={async () => {}}
  />,
);
