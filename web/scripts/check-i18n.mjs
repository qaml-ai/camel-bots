import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sourceMessages } from "./i18n-source.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/i18n");
const locales = ["en", "es", "pt-BR", "fr", "de", "ja", "hi"];
const english = JSON.parse(fs.readFileSync(path.join(root, "en.json"), "utf8"));
const sourceKeys = new Set(Object.keys(english));
const placeholders = (text) => [...text.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map((match) => match[1]).sort();
let errors = 0;
for (const message of sourceMessages(path.join(root, ".."))) {
  if (!sourceKeys.has(message)) {
    console.error(`English catalog is missing source message: ${JSON.stringify(message)}`);
    errors++;
  }
}

for (const locale of locales.filter((code) => code !== "en")) {
  const file = path.join(root, `${locale}.json`);
  if (!fs.existsSync(file)) {
    console.error(`${locale}: catalog is missing`);
    errors++;
    continue;
  }
  let catalog;
  try {
    catalog = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`${locale}: invalid JSON (${error.message})`);
    errors++;
    continue;
  }
  for (const key of sourceKeys) {
    if (typeof catalog[key] !== "string" || !catalog[key].trim()) {
      console.error(`${locale}: missing string for ${JSON.stringify(key)}`);
      errors++;
    } else if (JSON.stringify(placeholders(catalog[key])) !== JSON.stringify(placeholders(key))) {
      console.error(`${locale}: placeholder mismatch for ${JSON.stringify(key)}`);
      errors++;
    }
  }
  for (const key of Object.keys(catalog)) {
    if (!sourceKeys.has(key)) {
      console.error(`${locale}: key is not in en.json: ${JSON.stringify(key)}`);
      errors++;
    }
  }
}

if (errors) process.exitCode = 1;
else console.log(`i18n catalogs match ${sourceKeys.size} English keys and their placeholders.`);
