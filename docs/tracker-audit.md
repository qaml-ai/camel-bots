# Tracking audit — 19 October 2026

This audit inspected the current default-branch code for bots and sales, Run entry sources, organization code-search results, and unauthenticated live entry responses. It does not certify authenticated screens, every lazy-loaded chunk, browser network activity, or remotely configured tag-manager rules.

| Tool | Evidence | Action |
| --- | --- | --- |
| Octolane | `cdn.octolane.com` and `enrich.octolane.com` remain in the Content Security Policy in `qaml-ai/camel-app` and `qaml-ai/camel-api`, both in `camel_app/middleware.py`. These are permissions, not script loaders. | Remove both stale allowances in separate cleanup changes. |
| Octolane on Run | No matching default-branch code-search result. No matching script reference or vendor string in the live `/console/` HTML or its entry bundle. | No active Run tag was identified to remove. |
| RB2B / reb2b / getreb2b / r2b2 | No matches in the organization searches or the checked current product entry responses/bundles. | Nothing identified to remove. |
| Google Analytics | Both older Django repositories contain `camel_app/templates/camel_app/google-tags.html`. The live `app.camelai.com` login includes Google's tag for `G-F0EMHR80LE`. | Leave intact. Do not assume this is the desired property for the new bot campaign. |
| Cloudflare Zaraz / Google tag hooks | Sales has optional calls to an already-present `zaraz.track`, `gtag` or `dataLayer` for its legacy Stream handoff. These hooks do not install a vendor tag. | Leave in place; deployed Cloudflare/Zaraz settings need a separate settings audit if used. |
| Microsoft Bing / Cloudflare Insights | Domains are permitted by older Django CSP policies. A policy allowance alone does not demonstrate active measurement. | No removal without evidence and instruction. |
| Hotjar, Microsoft Clarity, Segment browser SDK, PostHog, Mixpanel, LinkedIn Insight, Meta Pixel | No loaders/vendor strings in the checked Run and bots entry HTML/bundles; focused organization searches for several vendor initialization/loader strings also returned no match. Sales has content pages about analytics products; those are not installed trackers. | No active instance identified by this audit. |

Live checks:

- `https://run.camelai.com/console/`: HTTP 200, entry bundle `/console/assets/main-DKpyW862.js`; no checked vendor strings.
- `https://bots.camelai.com/`: HTTP 200, entry bundle `/assets/index-CZHGTMos.js`; no checked vendor strings.
- `https://camelai.com/`: HTTP 200; no checked vendor strings in the returned HTML.
- `https://camelai.dev/`: redirected to login; no checked vendor strings in returned HTML.
- `https://stream.camelai.com/`: redirected to login; no checked vendor strings in returned HTML.
- `https://app.camelai.com/`: redirected to login; the Google Analytics loader above was present.

Deployment or browser-specific injection can change this inventory. The Google-connected project should inspect its actual tag configuration before adding a new Google tag, and avoid enabling visitor-identification vendors as part of conversion setup. No vendor accounts or remote tag-manager settings were changed here.
