-- The name a page call carries for an Activity session's person (call.user.name), as /users/@me said at sign-in: their
-- display name, else their username. A web viewer's comes from users.name; most people in an Activity have no camel
-- account. Never shown to anyone but the bots' pages they open.
alter table activity_sessions add column user_name text not null default '';
-- The page authorizer finds a queued call's session among its person's live ones (Activities.viewerFromHash).
create index activity_sessions_user on activity_sessions (user_id);
