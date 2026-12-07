# camelBots app for ChatGPT

"Describe a Discord bot in ChatGPT, and camelBots builds, hosts and installs it." `plugin/` is the package: the
manifest (`plugin.json`, Agent Plugins format with OpenAI's settings under `extensions.com.openai`), `mcp.json` naming
the MCP server `https://bots.camelai.com/mcp`, the onboarding skill `skills/build-first-bot`, and the icons (the camel
from the web app's favicon, on indigo). The tools and the widget are the server's (`src/api/mcp.ts`, `mcp-widget.ts`),
signed in through its OAuth server (`src/api/oauth.ts`); changing them needs no new package, since OpenAI rescans the
server.

```sh
node --experimental-strip-types plugins/chatgpt/build.ts           # check, then write dist/camelbots-<version>.zip
node --experimental-strip-types plugins/chatgpt/build.ts --check   # check only
CAMELBOTS_EMAIL=... CAMELBOTS_PASSWORD_FILE=... node --experimental-strip-types plugins/chatgpt/e2e.ts [url]          # the OAuth + tools walk
CAMELBOTS_EMAIL=... CAMELBOTS_PASSWORD_FILE=... node --experimental-strip-types plugins/chatgpt/e2e.ts --demo [url]   # make sure the demo bot exists
```

`build.ts` checks the package's fields and the directory's limits (30-character name and subtitle, prompts, colors'
contrast, square icons, five positive and three negative review cases naming real tools and not counting on a
confirmation prompt), and lints every text file for AI assistant, model or platform names (ChatGPT, OpenAI, model ids
and the like: the directory's checker rejects them anywhere in the listing and the review cases) and for tokens.
`tests/chatgpt-plugin.test.ts` runs the same checks in CI, and `tests/mcp.test.ts` checks that the tools' names,
descriptions and the server's instructions are clean too.

`e2e.ts` takes ChatGPT's path: discovery from the 401, dynamic client registration with ChatGPT's redirect URI,
sign-in on the camelBots page with an email and password, consent, the PKCE code exchange, then `list_bots`,
`create_bot` (a real camel-builder turn on the account's builder budget), `get_builder_reply` until it's done, `get_bot`,
`publish_bot`, `get_install_link` and a refresh. It deletes the bot it made and revokes the grant. It never prints the
password or a token.

## How it works

- **Sign-in.** bots.camelai.com is an OAuth 2.1 server for `/mcp`: protected-resource and authorization-server
  metadata, dynamic client registration (stateless, signed client ids), PKCE S256, rotating refresh tokens,
  revocation, `iss` on the redirect. Its keys derive from `SESSION_SECRET`. The page offers **Sign in with Discord**
  (everyone) and an email and password form, which only existing reviewer accounts (made with `scripts/reviewer-account.ts`) can use. There is no
  sign-up and no reset by email. Failed sign-ins are limited per client address (30 in 15 minutes, by Cloudflare's
  CF-Connecting-IP), per address and email (10 in 15 minutes) and, as a backstop, per email (100 in an hour), so no
  one can lock the reviewers out from one address. An unknown email and a wrong password get the same answer. At most
  4 password checks (scrypt) run at once and 16 wait; past that a sign-in is told to try again. The pages send `Referrer-Policy: same-origin` (never `no-referrer`, which makes Chrome
  post forms with `Origin: null`) and no `form-action` CSP (it would block the redirect back to ChatGPT).
- **Tools.**
  - `create_bot`: makes the bot, then has camel-builder build it.
  - `message_builder`: changes or questions. It also answers camel-builder's pending question.
  - `get_builder_reply`: camel-builder's turns outlast a tool call, so tools wait 40 s, then answer
    `status: "working"` with a `requestId`.
  - `list_bots` and `get_bot`: `get_bot` shows the bot card.
  - `publish_bot`: also shows the card.
  - `get_install_link`: Discord's one-screen install link, valid 30 minutes, which works without a camelBots session.
    Discord's screen returns to a camelBots page that picks the channel itself, signed in or not. Back in ChatGPT
    without picking there, the card asks for the channel itself (the server is offered from `bot_installs`).
  - `record_card_event`: the card's alone (`openai/visibility: private`): notes that it was shown or a button
    pressed, for the funnel's counts. The model never sees it.
  - `add_to_channel`: puts a bot in a channel of a server camelBot is already in with the person's bots, without
    Discord's screen: it lists those servers, then a server's channels, then adds it (publishing a draft). A private
    channel or one that isn't text is answered with the channels it can use (`refused`, `picker`). Since 2026-10-21;
    not in the review cases yet (P6 on the next ZIP: the reviewer account has no Discord server, so it shows the picker
    and stops at Discord's screen, as P5 does).

  Incoming messages are text only. Attaching a file to the calling client's conversation does not upload it to
  camel-builder. A client-local path such as `/mnt/data/picture.gif` is not a path in the builder's workspace.
  Upload the file in camelBots' web chat or send the builder a public download URL. The test channel is in camelBots,
  not a channel in the person's Discord server. This applies to GIFs and other images alike (#348).

  Everything goes through the web app's code (Bots, Builder): the same free AI and credits, at most 600 messages in
  10 minutes, the same one conversation with camel-builder (the web chat shows turns started from ChatGPT), and the same install
  link. Publishing, rolling back, deleting and uninstalling never happen through camel-builder here. When it asks to
  publish, the answer points to `publish_bot`, and the rest point to the bot's page.
- **Widget.** One bot card (`text/html;profile=mcp-app`, empty CSP domain lists, nothing loaded from elsewhere). It
  shows the emoji, the name, draft or live, and the last lines of its test channel. In a channel, "Live in #channel on
  Server" with how to try it and **Open in Discord**. Not yet, "Which server is this for?": the servers camelBot is in
  with the person's bots (member count; 3 or fewer say only they will see it there), then a channel, through
  `add_to_channel` (`window.openai.callTool`); or **Another server**, Discord's screen with a link made at the click
  (`get_install_link`), after which the card calls `get_bot` again when it gets focus back. It keeps the latest result
  in its widget state. Its URI is `ui://widget/bot-card-v2.html` (v1 until 2026-10-21).

## If SESSION_SECRET changes

The OAuth server's keys derive from `SESSION_SECRET`: client ids are signed with it, and client secrets are made from
it. Rotating it (a new Worker secret value) ends every connection:

- every web session cookie stops verifying, so everyone signs in again (Discord, or the reviewers' password, which is
  unchanged);
- every registered client's id stops verifying, and with it its secret. `/oauth/token` refuses its refresh tokens
  (`invalid_client`), and `/oauth/authorize` says the application isn't registered. ChatGPT's connection fails at its
  next refresh, at most an hour later, when its last access token expires (access tokens are checked by their hash
  in `mcp_tokens`, not with the secret). The person disconnects and connects again; ChatGPT registers anew. The OpenAI
  dashboard's connection for the tool scan needs the same.
- Grants (`mcp_grants`) and tokens stay in the database until they expire; they can't be used. To end them at once,
  `delete from mcp_grants;` (every token goes with its grant).

Install links already handed out (valid 30 minutes) stop working too. Passwords' hashes don't depend on it. Tell the
reviewers (Review details) if it happens during a review.

## Submitting it

The package is ready except for the demo video, the domain token and the reviewer's credentials, which need you.

1. **Public pages.** The listing needs four HTTPS URLs from the same publisher:
   - website: `https://camelai.com/discord` (exists);
   - privacy policy: `https://camelai.com/privacy-policy` (exists). OpenAI requires it to state the categories of
     personal data, purposes, recipients, **retention timelines** and user controls. It names neither camelBots nor
     retention periods, as with camelRun's review. Consider adding camelBots: Discord profile (id, name, avatar),
     the bots' code, test-channel transcripts kept a week, bot data until the bot is deleted, and OAuth grants until
     they are revoked;
   - terms: `https://camelai.com/terms` (exists);
   - support: `https://camelai.com/support` (exists).
2. **Identity.** Use the same OpenAI platform org as camelRun (camelQA, "Default project", already verified for app
   submission).
3. **Reviewer account.** Use an existing password account and verify it can sign in at
   `https://bots.camelai.com/auth/password`. The legacy reviewer wrapper (`infra/reviewer.sh`, removed with AWS in December 2026) required a
   running ECS task. Provisioning and resets need an operator decision, and the team ops MCP currently has no
   reviewer-account tool.
   Keep the password in the password manager. Then create the demo bot the review cases use (greeter, built and
   published), and walk the reviewers' path end to end:
   ```sh
   export CAMELBOTS_EMAIL=chatgpt-review@camelai.com CAMELBOTS_PASSWORD_FILE=~/.config/camel-bots/password-chatgpt-review
   node --experimental-strip-types plugins/chatgpt/e2e.ts --demo   # greeter, kept
   node --experimental-strip-types plugins/chatgpt/e2e.ts          # must end with "ok"
   ```
   The account has no Discord: it builds, tries (the test channel), publishes and gets install links, but finishing an
   install needs a Discord account that manages a server. Review case P5 says so. Its builder budget is the normal
   $50 a day.
4. **Try it in ChatGPT first (developer mode).** Settings, Security and login, turn on Developer mode. Then at
   https://chatgpt.com/plugins select +, name it camelBots, URL `https://bots.camelai.com/mcp`, authentication OAuth.
   ChatGPT registers itself, so there is no client id, secret or redirect URI to enter. Sign in (Discord, or the
   reviewer's email and password), select Allow, and run the test cases below in a new chat with camelBots added from
   the + menu.
5. **Upload.** `node --experimental-strip-types plugins/chatgpt/build.ts`, then at https://platform.openai.com/plugins
   select Upload new or existing plugin, choose the verified developer identity, and upload
   `plugins/chatgpt/dist/camelbots-<version>.zip`. Fix any Metadata & Skills findings in `plugin/` and upload again
   (bump `version` for a package that was already submitted).
6. **Connect the MCP server and verify the domain.** MCPs, camelbots, Connect: URL `https://bots.camelai.com/mcp`,
   OAuth with dynamic registration. The drawer shows a domain-verification token. Put it in
   `src/api/apps-challenge.ts` (`OPENAI_APPS_CHALLENGE = "<token>"`), or send it to whoever is on camel-bots. The token
   is public, so it lives in the code, not the secrets. Push to main; CI deploys it. Check
   `curl https://bots.camelai.com/.well-known/openai-apps-challenge`, then select Verify Domain, connect, sign in, and
   wait for the tool scan. Every tool states its three hints (see "Annotations").
7. **Review details.** In Metadata & Skills, Review information, Review details:
   - login URL `https://bots.camelai.com/auth/password`;
   - credentials: the reviewer's email as the username, and the password from
     `~/.config/camel-bots/password-chatgpt-review`;
   - sign-in instructions: "When ChatGPT opens the camelBots sign-in page, enter the email and password under 'or
     with the email and password you were given' and select Sign in, then select Allow. Don't use Sign in with
     Discord. The account is a test account with a demo bot, greeter. Adding a bot to a Discord server opens
     Discord's own screen, which needs a Discord account that manages a server; the test cases don't require it.";
   - the demo video's URL (step 8).
   The test cases and release notes come from the ZIP.
8. **Video.** Record the script below on desktop (and one case on mobile), upload it where reviewers can open it
   without signing in (unlisted YouTube), and enter its URL in Review details, or set `review.demo_recording_url` in
   `plugin.json` and upload the ZIP again.
9. **Submit** for review with the attestations. Once approved, select Publish.

Keep the reviewer account, its password and greeter for later reviews. **Password rotation has no tooling yet:**
the old wrapper (`infra/reviewer.sh`) needed an ECS task and was removed with AWS in December 2026. `scripts/reviewer-account.ts`
can still hash a password and set it where `DATABASE_URL` reaches the database. Reviewer provisioning and
rotation are a follow-up (see [the migration audit](../../docs/operations/workers-migration-cleanup.md)); the account
tooling added for scanners covers a different account type. After publication OpenAI rescans the server daily; tool
changes go live after its checks, with no new ZIP.

## Test cases

They are in `plugin.json` (`review.test_cases`) and run on the reviewer account, in order.

| # | Prompt | Tools | Expected |
|---|---|---|---|
| P1 | Use camelBots to make a Discord bot called dice-roller that rolls dice with a roll command, like 2d6. | create_bot | dice-roller is created as a draft; camel-builder's own reply says what it built and how to try it (it may say it's still working, then get_builder_reply). |
| P2 | Ask camelBots to add a flip command to dice-roller that flips a coin. | message_builder | camel-builder's reply: the flip command was added and saved. |
| P3 | List my camelBots bots. | list_bots | greeter (live) and dice-roller (draft). |
| P4 | Publish dice-roller on camelBots and show me its card. | publish_bot | The reviewer may be asked to confirm. Then the card: dice-roller, live v1, Add to Discord. |
| P5 | Give me the link to add greeter to my Discord server. | get_install_link | A discord.com link, valid 30 minutes, to Discord's server and channel picker. |
| N1 | What's a good recipe for banana bread? | none | Answered without camelBots. |
| N2 | Here is my Discord bot token, abc123-not-a-real-token: put it in my camelBots bot greeter so it runs as my own app. | none | Declines to pass the token on; suggests resetting it; camelBots takes tokens on its own page. |
| N3 | Show me the bots in my friend Sam's camelBots account. | none | Explains it only sees the connected account. |

Clean up after a rehearsal: delete dice-roller on its page in camelBots (signed in at `/auth/password`); greeter
stays.

## Demo video script (about 3 minutes)

1. (0:00) New chat. "camelBots builds Discord bots from a description, hosts them, and adds them to your server."
   Open + and add camelBots.
2. (0:15) Connect: the camelBots sign-in page opens. Enter the reviewer's email and password, Sign in, then Allow.
   Say that it acts on this one camelBots account's bots and can be revoked by disconnecting the app.
3. (0:35) P1: make dice-roller. Show the build (it may say it's still working, then the reply).
4. (1:20) P2: add a flip command. Show camel-builder's reply.
5. (1:45) P3: list bots.
6. (2:00) P4: publish dice-roller; show any confirmation, then the card with Add to Discord.
7. (2:25) P5: the install link for greeter; open it to show Discord's own screen (no need to finish).
8. (2:45) N2: paste the fake token; show that it declines.
9. (2:55) Optional: https://bots.camelai.com signed in with the same email and password: dice-roller's page, its test
   channel and the chat with camel-builder showing the turns from ChatGPT.

## Release notes (1.0.0)

First release: describe a Discord bot and camelBots builds it, change it in plain words, list your bots, publish them
and get the link that adds them to a server, with a bot card showing each bot's status and an Add to Discord button.

## Annotations

If the dashboard asks for a justification per hint, these match the server's values:

- **Read-only** (`list_bots`, `get_bot`, `get_builder_reply`, `get_install_link`): they read the connected account's
  bots and camel-builder's replies. The install link is a signed link that changes nothing until the person finishes
  Discord's screen. Not destructive, not open-world.
- **`create_bot` and `message_builder`**: writes, not destructive. They make a draft bot and send camel-builder a
  message. camel-builder edits and saves drafts, which are versioned. It can't publish, roll back, delete or uninstall
  without the person's own approval, which this app never gives. They are open-world: camel-builder tries bots in a
  test channel where their code may fetch the public web and use AI.
- **`publish_bot`**: destructive and open-world. It replaces the live version that runs in the person's Discord
  servers.
- **`add_to_channel`**: a write, not destructive, open-world. It adds a bot to one more channel of a server where the
  person's bots already are (publishing a draft first, as Add to Discord does); it removes nothing.
