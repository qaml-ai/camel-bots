# App languages

The customer-facing web app supports English, Spanish, Brazilian Portuguese,
French, German, Japanese and Hindi. The language picker is on the sign-in screen
and the create flow, and signed in it is Settings, Language. The first visit uses `?lang=`, then the saved
browser preference, then the first supported browser language. Changing language
keeps the current page and saves the choice in localStorage. Hindi is `hi`;
Portuguese variants use `pt-BR`.

The marketing site's localized Discord pages pass `lang` in their signup links,
along with the existing bot type, prompt and attribution. The app uses one set of
routes; its authenticated screens are not search landing pages.

`web/src/i18n/en.json` contains the English messages. The other catalogs have the
same keys. `useI18n().t` translates component copy; `translate` handles display
helpers and event-time notices. `T` is for static JSX text. Catalogs load one
language at a time. On the first visit the app waits for the catalog before
initializing forms, so suggested prompts start in the selected language.

Named placeholders let each translation reorder a sentence. Pass names and
numbers as values, rather than joining translated sentence fragments. Preserve
slash commands, identifiers, code, paths and product names. User-written messages,
bot code, generated replies and operational protocol messages are not translated.
Dates and numbers use the chosen locale. The internal operations pages remain in
English.

## Changing messages

Add the English source and all six translations together. Keep placeholder names
unchanged. `npm run check:i18n` in `web/` checks source calls, catalog keys, empty
values and placeholders; the normal build runs it first. Missing messages fall
back to English at runtime, but incomplete catalogs cannot pass the build.

Run targeted web tests while editing. Before merging a change across the app,
commit the worktree and run `scripts/sprite-test`, including the web checks, following `docs/ci.md`.
Check a narrow viewport and a non-Latin language as well as catalog validation.
A matching key set does not establish translation quality.
