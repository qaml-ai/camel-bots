// Accounts that sign in with an email and password (src/api/passwords.ts), such as the app directory's reviewers', who
// have no Discord account of ours. Only this script makes them: there is no sign-up and no reset by email.
//
//   node --experimental-strip-types scripts/reviewer-account.ts hash < password-file   # prints the hash (base64url), never the password
//   DATABASE_URL=… node --experimental-strip-types scripts/reviewer-account.ts set <email> <hash> [name]
//   DATABASE_URL=… node --experimental-strip-types scripts/reviewer-account.ts remove <email>
//   DATABASE_URL=… node --experimental-strip-types scripts/reviewer-account.ts list
//
// `hash` runs where the password is (infra/reviewer.sh keeps it in a 0600 file); `set` runs next to the database (in a
// nodes task, through ECS Exec), and gets only the hash. The account is a user of its own (`pw_` and 16 hex digits of
// its email's sha256), named `name` (default "camelBots reviewer"). Setting a new password signs its password sessions
// out; removing it deletes the user, with its bots' rows and grants (bots made by it should be deleted first, in the app).
import { createHash } from "node:crypto";
import { createPool, migrate } from "../src/db.ts";
import { hashPassword, MIN_PASSWORD, normalizeEmail } from "../src/api/passwords.ts";

const [command, ...args] = process.argv.slice(2);
const fail = (message: string): never => { console.error(message); process.exit(2); };

if (command === "hash") {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (password.length < MIN_PASSWORD) fail(`The password must be at least ${MIN_PASSWORD} characters`);
  console.log(Buffer.from(await hashPassword(password)).toString("base64url"));
  process.exit(0);
}

const db = createPool(process.env.DATABASE_URL ?? fail("Set DATABASE_URL"));
await migrate(db);
const userOf = (email: string) => `pw_${createHash("sha256").update(email).digest("hex").slice(0, 16)}`;
try {
  if (command === "set") {
    const email = normalizeEmail(args[0]) ?? fail("Usage: set <email> <hash> [name]");
    const hash = Buffer.from(args[1] ?? "", "base64url").toString("utf8");
    if (!/^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/.test(hash)) fail("The hash must be what `hash` printed");
    const name = args[2] ?? "camelBots reviewer";
    const user = userOf(email);
    await db.query("insert into users (id, name) values ($1, $2) on conflict (id) do update set name = excluded.name, updated_at = now()", [user, name]);
    await db.query(`
      insert into user_passwords (user_id, email, hash) values ($1, $2, $3)
      on conflict (user_id) do update set hash = excluded.hash, updated_at = now()`, [user, email, hash]);
    const { rowCount } = await db.query("delete from sessions where user_id = $1 and discord_tokens is null", [user]);
    await db.query("delete from password_failures where key = $1 or key like '% ' || $1", [email]);
    console.log(`${email} (user ${user}) signs in with the new password; ${rowCount} password session(s) ended.`);
  } else if (command === "remove") {
    const email = normalizeEmail(args[0]) ?? fail("Usage: remove <email>");
    const { rows } = await db.query("select count(*)::int as n from app_bots where owner = $1", [userOf(email)]);
    if (rows[0].n) fail(`${email} still owns ${rows[0].n} bot(s): delete them in the app first`);
    const { rowCount } = await db.query("delete from users where id = $1 and exists (select 1 from user_passwords where user_id = $1)", [userOf(email)]);
    console.log(rowCount ? `Removed ${email}.` : `No password account for ${email}.`);
  } else if (command === "list") {
    const { rows } = await db.query(`
      select p.email, p.user_id, u.name, p.updated_at, (select count(*)::int from app_bots b where b.owner = p.user_id) as bots
      from user_passwords p join users u on u.id = p.user_id order by p.email`);
    for (const row of rows) console.log(`${row.email}\t${row.user_id}\t${row.name}\t${row.bots} bot(s)\tpassword set ${row.updated_at.toISOString()}`);
    if (!rows.length) console.log("No password accounts.");
  } else fail("Usage: reviewer-account.ts hash | set <email> <hash> [name] | remove <email> | list");
} finally {
  await db.end();
}
