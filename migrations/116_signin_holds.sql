-- A sign-in with Discord that came back to another browser than the one it started in (src/api/auth.ts). Its start
-- cookie didn't come back, so the callback signs nobody in. It keeps who signed in here until the person presses
-- "Finish signing in" on the page it shows, for ten minutes at most, then it is deleted.
--   id: the SHA-256 (hex) of the hold's token, which only that browser has (its cookie, and the page's form).
--   data: who signed in (Discord's answer: id, names, avatar, email), their Discord tokens and the sign-in's own row
--     (where it goes next, the idea, the Terms agreed to), encrypted with the key sessions' tokens use.
create table signin_holds (
  id text primary key,
  data text not null,
  created_at timestamptz not null default now()
);
