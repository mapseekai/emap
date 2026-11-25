import ts from 'typescript';

/**
 * @param {string} source
 * @param {string} filename
 * @returns {{ kind: 'import' | 'require', specifier: string }[]}
 */
export function browserRuntimeImports(source, filename) {
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  /** @type {{ kind: 'import' | 'require', specifier: string }[]} */
  const imports = [];
  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier && ts.isStringLiteralLike(specifier)) {
        imports.push({ kind: 'import', specifier: specifier.text });
      }
    } else if (ts.isCallExpression(node)) {
      const specifier = node.arguments[0];
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const callee = node.expression;
        if (callee.kind === ts.SyntaxKind.ImportKeyword) {
          imports.push({ kind: 'import', specifier: specifier.text });
        } else if (ts.isIdentifier(callee) && /^require\$?1?$/.test(callee.text)) {
          imports.push({ kind: 'require', specifier: specifier.text });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return imports;
}
