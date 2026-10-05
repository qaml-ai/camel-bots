import { createApp } from "./app.ts";
const { app } = await createApp();
await app.listen({
  port: Number(process.env.PORT || 4310),
  host: process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1",
});
console.log(
  "Camel Bots ready at " +
    (process.env.PUBLIC_ORIGIN || "http://127.0.0.1:4310"),
);
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => void app.close().then(() => process.exit(0)));
