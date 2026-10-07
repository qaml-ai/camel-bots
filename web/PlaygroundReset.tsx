import React, { useState } from "react";
export function PlaygroundReset({
  name,
  busy,
  reset,
}: {
  name: string;
  busy: boolean;
  reset: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false),
    [confirmation, setConfirmation] = useState("");
  return (
    <>
      <button
        className="secondary full"
        disabled={busy}
        onClick={() => {
          setConfirmation("");
          setOpen(true);
        }}
      >
        Reset test data
      </button>
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Reset test data"
          className="test-box"
        >
          <p>
            Start a fresh playground for {name}. Live bot data stays unchanged.
            Previous test data is retained for recovery; up to three resets are
            available before retention review.
          </p>
          <label>
            Type the bot name to confirm
            <input
              aria-label="Reset bot name confirmation"
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
            />
          </label>
          <button
            className="secondary"
            disabled={busy}
            onClick={() => setOpen(false)}
          >
            Cancel reset
          </button>
          <button
            disabled={busy || confirmation !== name}
            onClick={() => {
              void reset().then((success) => {
                if (success) setOpen(false);
              });
            }}
          >
            Confirm reset
          </button>
        </div>
      )}
    </>
  );
}
