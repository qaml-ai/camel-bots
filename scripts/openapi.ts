// openapi.json from the API's zod schemas (src/api/schemas.ts) and routes (API_ROUTES in src/api/api.ts):
// `npm run openapi` writes it; tests/api.test.ts fails when it is out of date.
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { API_ROUTES } from "../src/api/api.ts";
import "../src/api/schemas.ts";

const ref = (id: string) => `#/components/schemas/${id}`;

export function openapi() {
  // Every schema with an id (`.meta({ id })`) is a component.
  const { schemas } = z.toJSONSchema(z.globalRegistry, { target: "openapi-3.0", io: "input", unrepresentable: "any", uri: ref });
  const components = Object.fromEntries(Object.entries(schemas).map(([id, { $id: _, ...schema }]) => [id, schema]));
  // A route's schema is a component, or an array of one.
  const toSchema = (schema: z.ZodType): unknown => {
    if (schema instanceof z.ZodArray) return { type: "array", items: toSchema(schema.element as z.ZodType) };
    const id = z.globalRegistry.get(schema)?.id;
    if (!id) throw new Error("API_ROUTES schemas are components (`.meta({ id })`) or arrays of them");
    return { $ref: ref(id) };
  };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of API_ROUTES) {
    const operation: Record<string, unknown> = { summary: route.summary, operationId: `${route.method.toLowerCase()}${route.path.replace(/\{(\w+)\}/g, "By_$1").split("/").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("").replace(/[^A-Za-z0-9_]/g, "")}` };
    const parameters = [...route.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: "path", required: true, schema: { type: "string" } }));
    for (const [name, description] of Object.entries(route.query ?? {})) parameters.push({ name, in: "query", required: route.requiredQuery?.includes(name) ?? false, schema: { type: "string" }, description } as (typeof parameters)[number]);
    if (parameters.length) operation.parameters = parameters;
    if (route.body) operation.requestBody = { required: true, content: { "application/json": { schema: toSchema(route.body) } } };
    const status = String(route.status ?? 200);
    operation.responses = {
      [status]: status === "204" ? { description: "Done" }
        : route.produces ? { description: "OK", content: Object.fromEntries([route.produces].flat().map(type => [type, { schema: { type: "string", format: type === "text/event-stream" ? undefined : "binary" } }])) }
        : { description: "OK", content: { "application/json": { schema: route.response ? toSchema(route.response) : {} } } },
      default: { description: "An error", content: { "application/json": { schema: { $ref: ref("Error") } } } },
    };
    (paths[route.path] ??= {})[route.method.toLowerCase()] = operation;
  }
  return {
    openapi: "3.0.3",
    info: { title: "camel-bots API", version: "1.0.0", description: "Signed in with a session cookie (GET /auth/discord). Mutations need an X-Requested-With header. Errors are { error: { code, message } }." },
    paths,
    components: { schemas: components },
  };
}

export const OPENAPI_PATH = new URL("../openapi.json", import.meta.url);

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(OPENAPI_PATH, `${JSON.stringify(openapi(), null, 2)}\n`);
  console.log(`wrote ${OPENAPI_PATH.pathname}`);
}
