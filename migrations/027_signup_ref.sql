-- users.signup_ref: where the link that made the account came from (`ref` of /new?ref=<source>, ideas.ts), set only when
-- that sign-in made the account. First-party product data: no cookie, nothing sent elsewhere.

alter table users add column signup_ref text;
