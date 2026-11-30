// A type query mentions a value without reading it at runtime.
const typeParents = new Set([
  'TSTypeReference',
  'TSInterfaceHeritage',
  'TSClassImplements',
  'TSTypeQuery',
  'TSQualifiedName',
]);

const noNodeGlobals = {
  meta: { schema: { type: 'array', items: { type: 'string' } } },
  create(context) {
    const restricted = new Set(context.options);

    function checkReference({ identifier }) {
      if (restricted.has(identifier.name) && !typeParents.has(identifier.parent.type)) {
        context.report({
          node: identifier,
          message: `Unexpected Node global '${identifier.name}'.`,
        });
      }
    }

    return {
      Program(node) {
        const scope = context.sourceCode.getScope(node);
        for (const reference of scope.through) checkReference(reference);
        for (const variable of scope.variables) {
          if (variable.defs.length === 0 && restricted.has(variable.name)) {
            for (const reference of variable.references) checkReference(reference);
          }
        }
      },
    };
  },
};

const noUnusedImports = {
  create(context) {
    const { sourceCode } = context;
    let documentedTypes;

    return {
      ImportDeclaration(node) {
        const [first] = node.specifiers;
        const emptyNamedClause = first
          ? node.specifiers.length === 1 &&
            first.type === 'ImportDefaultSpecifier' &&
            sourceCode.getTokenAfter(first)?.value === ','
          : sourceCode.getFirstToken(node, { skip: 1 })?.value === '{';
        if (emptyNamedClause) {
          context.report({ node, message: 'Empty named import.' });
        }

        for (const variable of sourceCode.getDeclaredVariables(node)) {
          if (variable.references.length > 0) continue;
          documentedTypes ??= getDocumentedTypes(sourceCode);
          if (documentedTypes.has(variable.name)) continue;
          context.report({
            node: variable.identifiers[0],
            message: `Unused import '${variable.name}'.`,
          });
        }
      },
    };
  },
};

function getDocumentedTypes(sourceCode) {
  const names = new Set();
  for (const comment of sourceCode.getAllComments()) {
    const { type, value } = comment;
    if (type !== 'Block' || !value.startsWith('*')) continue;
    const previous = sourceCode.getTokenBefore(comment);
    if (previous?.loc.end.line === comment.loc.start.line || !sourceCode.getTokenAfter(comment)) {
      continue;
    }
    for (const [, name] of value.matchAll(/\{@(?:link|linkcode|linkplain|see)\s+([\w$]+)/g)) {
      names.add(name);
    }
    for (const [, annotation] of value.matchAll(/@(?:param|returns|type|typedef)\s*\{([^}]+)\}/g)) {
      for (const [name] of annotation.matchAll(/[\w$]+/g)) names.add(name);
    }
  }
  return names;
}

export default {
  meta: { name: 'emap' },
  rules: {
    'no-node-globals': noNodeGlobals,
    'no-unused-imports': noUnusedImports,
  },
};
