# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories:
https://github.com/qaml-ai/camel-bots/security/advisories/new

Do not open a public issue, pull request or discussion for a vulnerability, and do not post details in Discord.

Please include what you found, where (a path in this repository, or a URL on bots.camelai.com), the steps to
reproduce it, and what an attacker could do with it. We will acknowledge the report, keep you updated while we work
on it, and credit you in the advisory if you want.

## Scope

In scope:

- The code in this repository: the control plane (`src/`, `cloudflare-worker/`), the bot runtime (`workerd/`), the
  voice worker (`voice-worker/`), the web app (`web/`), the Node image and its launcher (`Dockerfile`, `sandbox/`), and
  the deploy workflows (`.github/`).
- The hosted service at https://bots.camelai.com and the camelBots Discord application, for issues in this code.
- In particular: bot code escaping the QuickJS-NG/workerd sandbox or reaching another bot's data; a bot acting beyond
  its manifest or a server's settings; access to another person's bots, servers, secrets or bring-your-own Discord
  tokens; authentication, OAuth and session flaws in the web app, `/mcp` and the builder's tools; leaks of platform
  secrets.

Out of scope:

- camelRun itself: report those to [qaml-ai/run](https://github.com/qaml-ai/run).
- Vulnerabilities in Discord, Cloudflare or other third parties, unless this code uses them unsafely.
- What a bot's owner deliberately built into their own bot.
- Denial of service by volume, spam, social engineering, and physical attacks.
- Reports from automated scanners without a demonstrated impact.

When testing against the hosted service, use your own accounts, bots and servers, don't access other people's data,
and stop and report as soon as you have shown the issue.
