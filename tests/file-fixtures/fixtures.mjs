export const PREFIX = "projects/synthetic-transfer";
export const fixture = [
  {
    path: "package.json",
    contentType: "application/json",
    data: '{"type":"module","name":"synthetic-transfer"}\n',
  },
  {
    path: "src/index.js",
    contentType: "text/javascript",
    data: 'import { greeting } from "./nested/greeting.js";\nexport const message = greeting("fixture");\n',
  },
  {
    path: "src/nested/greeting.js",
    contentType: "text/javascript",
    data: "export const greeting = name => `Hello ${name}`;\n",
  },
  {
    path: "src/types/model.ts",
    contentType: "text/plain",
    data: 'import type { Name } from "./name.ts";\nexport interface Model { name: Name }\n',
  },
  {
    path: "src/types/name.ts",
    contentType: "text/plain",
    data: "export type Name = string;\n",
  },
  {
    path: "migrations/001_init.sql",
    contentType: "text/plain",
    data: "CREATE TABLE synthetic_items (id INTEGER PRIMARY KEY, label TEXT);\n",
  },
  {
    path: "README.txt",
    contentType: "text/plain",
    data: "Synthetic fixture only. No credentials or customer data.\n",
  },
  {
    path: "assets/pixel.bin",
    contentType: "application/octet-stream",
    data: Buffer.from([0, 255, 128, 1, 2, 3, 0, 254]),
  },
].map((e) => ({ ...e, type: "file", data: Buffer.from(e.data) }));
export async function seed(volume) {
  for (const e of fixture)
    await volume.write(PREFIX + "/" + e.path, e.data, {
      contentType: e.contentType,
      version: 0,
    });
  await volume.write(
    "projects/outside/DO_NOT_EXPORT.txt",
    "synthetic sibling sentinel",
    { contentType: "text/plain", version: 0 },
  );
}
