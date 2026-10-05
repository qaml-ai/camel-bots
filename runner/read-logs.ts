import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("/data/bot.sqlite", { readOnly: true });
console.log(
  JSON.stringify(
    db.prepare("SELECT at,text FROM logs ORDER BY rowid DESC LIMIT 100").all(),
  ),
);
db.close();
