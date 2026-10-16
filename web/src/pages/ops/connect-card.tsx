import { Check, Copy, ExternalLink } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  CHATGPT_PLUGINS_URL, CLAUDE_CONNECTORS_URL, CLAUDE_ORG_CONNECTORS_URL, claudeCodeCommand, cursorInstallLink, opsMcpUrl, vscodeInstallLink,
} from "@/lib/ops-mcp";
import { Card } from "./parts";

/**
 * "Use with your AI": the team's read-only ops MCP server (/ops/mcp at this page's origin) with each AI client's
 * quickest way to add it: a one-click install where the client has one, else its settings page or a command to copy
 * (src/lib/ops-mcp.ts has each flow's source).
 */
export function ConnectCard({ origin = window.location.origin }: { origin?: string }) {
  const url = opsMcpUrl(origin);
  const command = claudeCodeCommand(origin);
  return (
    <Card
      title="Use with your AI"
      className="mt-6"
      note="Ask ChatGPT, Claude or your editor about camelBots with the same data as this page. Read-only; it signs in with Discord and only works for people on the ops team."
    >
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 rounded bg-dc-field px-2 py-1 font-mono text-[13px] break-all text-dc-strong">{url}</code>
        <CopyButton text={url} label="Copy URL" />
      </div>
      <ul className="mt-3 divide-y border-t">
        <Client name="ChatGPT" action={<Open href={CHATGPT_PLUGINS_URL}>Open Plugins</Open>}>
          Click <b className="text-foreground">+</b>, then <b className="text-foreground">Add custom MCP server</b>, paste the URL and choose OAuth. A Business or Enterprise workspace's admin may need to allow custom MCP servers first.
        </Client>
        <Client name="Claude" action={<Open href={CLAUDE_CONNECTORS_URL}>Open Connectors</Open>}>
          Web and desktop: <b className="text-foreground">Add</b>, then <b className="text-foreground">Add custom connector</b>, paste the URL. On Team or Enterprise, an owner can add it for everyone in{" "}
          <a className="text-dc-link hover:underline" href={CLAUDE_ORG_CONNECTORS_URL} target="_blank" rel="noreferrer">
            Organization settings<span className="sr-only"> (opens in a new tab)</span>
          </a>
          ; members then click Connect.
        </Client>
        <Client name="Claude Code" action={<CopyButton text={command} label="Copy command" />}>
          Run <code className="font-mono text-[12px] break-all text-foreground">{command}</code>, then <code className="font-mono text-[12px] text-foreground">/mcp</code> in Claude Code to sign in.
        </Client>
        <Client name="Cursor" action={<Install href={cursorInstallLink(origin)}>Add to Cursor</Install>}>
          Opens Cursor to install it; then sign in from Settings → MCP.
        </Client>
        <Client name="VS Code" action={<Install href={vscodeInstallLink(origin)}>Add to VS Code</Install>}>
          Opens VS Code to install it for Copilot's agent mode; it asks you to sign in on first use.
        </Client>
      </ul>
    </Card>
  );
}

function Client({ name, action, children }: { name: string; action: ReactNode; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2.5">
      <div className="min-w-0 flex-1 basis-80">
        <div className="text-sm font-medium text-dc-strong">{name}</div>
        <p className="text-[13px] text-muted-foreground">{children}</p>
      </div>
      {action}
    </li>
  );
}

/** A client's web settings, in a new tab. */
function Open({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild variant="grey" size="sm">
      <a href={href} target="_blank" rel="noreferrer">
        {children}
        <ExternalLink />
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    </Button>
  );
}

/** A desktop app's install link (its own scheme: the browser hands it to the app). */
function Install({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild variant="grey" size="sm">
      <a href={href}>{children}</a>
    </Button>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="grey"
      size="sm"
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          },
          () => toast.error("Couldn't copy: select it and copy it instead"),
        )
      }
    >
      {copied ? <Check /> : <Copy />}
      {copied ? "Copied" : label}
    </Button>
  );
}
