import { Button } from "@/components/ui/button";
import { StepHead } from "./step-head";

/**
 * Step 3 on your own app, "Connect your Discord app". TODO: its checklist and the private token field (pasting the
 * token, reusing an app connected before, the 5-app limit) come with the shared token field; until then it points back
 * to Camel's app.
 */
export function ConnectStep({ onCamel }: { onCamel: () => void }) {
  return (
    <>
      <StepHead title="Connect your Discord app" focus>Connecting your own Discord app isn't ready here yet. Use Camel's app for now: you can switch later.</StepHead>
      <Button variant="text-link" className="h-auto justify-self-start p-0 text-sm" onClick={onCamel}>
        Use Camel's app instead
      </Button>
    </>
  );
}
