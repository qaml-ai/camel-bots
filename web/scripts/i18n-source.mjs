import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/** Literal messages passed to the UI translation functions. Data-driven catalogs also have reviewed entries. */
export function sourceMessages(root) {
  const messages = new Set();
  const walk = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(file) : [file];
  });
  function literal(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) { if (node.text.trim()) messages.add(node.text); }
    else if (ts.isConditionalExpression(node)) { literal(node.whenTrue); literal(node.whenFalse); }
  }
  for (const file of walk(root).filter(file => /\.(ts|tsx)$/.test(file) && !/(?:\.test\.|\/i18n\/)/.test(file))) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    function visit(node) {
      if (ts.isCallExpression(node) && /^(?:t|tr|translate|translateText|translateMessage)$/.test(node.expression.getText(source)) && node.arguments[0]) literal(node.arguments[0]);
      if (ts.isJsxAttribute(node) && node.name.getText(source) === "source" && node.initializer) {
        literal(ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return messages;
}
