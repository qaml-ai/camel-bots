import ts from "typescript";
import type { BotManifest } from "../types.ts";

/**
 * Where a bot still picks a model, which camel now does for it (src/app/models.ts): a manifest agent's `model`, and
 * `model` in an object literal passed to `ctx.ai(...)` (any `<x>.ai({ model })`). Both still run, with the model
 * ignored; these are warnings for the builder and the release, never problems. At most `limit`.
 */
export function modelWarnings(manifest: BotManifest | undefined, sources: Record<string, string>, limit = 10): string[] {
  const warnings: string[] = [];
  for (const [name, agent] of Object.entries(manifest?.agents ?? {})) {
    if ((agent as { model?: unknown }).model !== undefined) {
      warnings.push(`manifest.agents.${name}.model is ignored: camel picks the model for agents (remove it)`);
    }
  }
  for (const [path, text] of Object.entries(sources)) {
    if (!/\.(m?[jt]s)$/.test(path) || !/\bmodel\b/.test(text) || !/\.ai\s*\(/.test(text)) continue;
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.ES2023, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "ai") {
        const [request] = node.arguments;
        const model = request && ts.isObjectLiteralExpression(request)
          && request.properties.find(property => property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === "model");
        if (model) {
          const line = file.getLineAndCharacterOfPosition(model.getStart(file)).line + 1;
          warnings.push(`${path}:${line}: ctx.ai's model is ignored: camel picks the model (remove it)`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return warnings.slice(0, limit);
}
