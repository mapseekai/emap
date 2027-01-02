import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import ts from 'typescript';

const zones = {
  shared: ['shared'],
  domain: ['domain', 'shared'],
  engine: ['engine', 'domain', 'shared'],
  integrations: ['integrations', 'domain', 'shared'],
  runtime: ['runtime', 'domain', 'shared', 'engine', 'integrations', 'ui'],
  ui: ['ui', 'domain', 'shared', 'engine'],
};

const mapshaperEntryFiles = new Set([
  'src/integrations/mapshaper/adapter.ts',
  'src/integrations/mapshaper/vendor.ts',
  'src/integrations/mapshaper/vendor-esm.ts',
]);
const layerTypes = new Set(['MapshaperLayer', 'ReadonlyMapshaperLayer']);

function repositoryPath(filename) {
  return path.relative(process.cwd(), filename).split(path.sep).join('/');
}

function files(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? files(file) : [file];
  });
}

function visitNodes(node, visitor) {
  visitor(node);
  ts.forEachChild(node, (child) => visitNodes(child, visitor));
}

function moduleReference(node) {
  let argument;
  let typeOnly = false;
  if (ts.isImportDeclaration(node)) {
    argument = node.moduleSpecifier;
    typeOnly = node.importClause?.isTypeOnly === true;
  } else if (ts.isExportDeclaration(node)) {
    argument = node.moduleSpecifier;
    typeOnly = node.isTypeOnly;
  } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    argument = node.argument.literal;
    typeOnly = true;
  } else if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference)
  ) {
    argument = node.moduleReference.expression;
    typeOnly = node.isTypeOnly;
  } else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
    argument = node.name;
    typeOnly = true;
  } else if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
  ) {
    argument = node.arguments[0];
    if (!argument || !ts.isStringLiteralLike(argument)) return { specifier: undefined };
  }
  if (argument && ts.isStringLiteralLike(argument)) {
    return { specifier: argument.text, typeOnly };
  }
}

function matchesFile(file, patterns) {
  return patterns.some(
    (pattern) => file === pattern || (pattern.endsWith('/') && file.startsWith(pattern)),
  );
}

function canImport(file, target) {
  const from = file.split('/')[1];
  const to = target.split('/')[1];
  return !Object.hasOwn(zones, from) || zones[from].includes(to);
}

function isPackage(specifier, packageName) {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

function propertyName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
}

function isDatasetLayerType(type) {
  if (type.isUnionOrIntersection()) return type.types.some(isDatasetLayerType);
  const symbol = type.getSymbol();
  if (
    layerTypes.has(symbol?.getName()) &&
    symbol.declarations?.some(
      (declaration) =>
        repositoryPath(declaration.getSourceFile().fileName) ===
        'src/shared/types/mapshaper-types.ts',
    )
  )
    return true;
  return type.getBaseTypes()?.some(isDatasetLayerType) ?? false;
}

function isInlineDatasetLayerLookup(node, checker) {
  if (!ts.isCallExpression(node) || propertyName(node.expression) !== 'find') return false;
  const receiver = checker.getTypeAtLocation(node.expression.expression);
  const element = checker.getIndexTypeOfType(
    checker.getNonNullableType(receiver),
    ts.IndexKind.Number,
  );
  return element !== undefined && isDatasetLayerType(element);
}

function usesDom(node, checker) {
  if (
    !ts.isIdentifier(node) ||
    !/^(?:window|document|location|Window|Document|Location|Element|Node|(?:HTML|SVG)\w*Element|CanvasRenderingContext2D)$/.test(
      node.text,
    )
  ) {
    return false;
  }
  return (
    checker
      .getSymbolAtLocation(node)
      ?.declarations?.some(
        (declaration) => path.basename(declaration.getSourceFile().fileName) === 'lib.dom.d.ts',
      ) ?? false
  );
}

const violations = [];
const config = ts.getParsedCommandLineOfConfigFile(
  'tsconfig.browser.json',
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  },
);
if (config.errors.length) {
  throw new Error(
    config.errors
      .map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n'))
      .join('\n'),
  );
}
const sourceFiles = files(path.resolve('src')).filter(
  (file) => /\.[cm]?tsx?$/.test(file) && !/\.test(?:-d)?\.[cm]?tsx?$/.test(file),
);
const program = ts.createProgram(sourceFiles, config.options);
const checker = program.getTypeChecker();
const resolutionCache = ts.createModuleResolutionCache(
  process.cwd(),
  (file) => file,
  config.options,
);
const graph = new Map();
const staticGraph = new Map();

for (const filename of sourceFiles) {
  const file = repositoryPath(filename);
  const source = program.getSourceFile(filename);
  if (/Symbol\.for\(\s*['"]emap\.formatRegistry['"]\s*\)/.test(source.text)) {
    violations.push(file + ': format registry uses process-global mutable state');
  }
  const report = (node, message) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push(`${file}:${line + 1}: ${message}`);
  };
  const resolve = (specifier) =>
    ts.resolveModuleName(specifier, filename, config.options, ts.sys, resolutionCache)
      .resolvedModule;

  visitNodes(source, (node) => {
    const reference = moduleReference(node);
    if (reference) {
      const { specifier } = reference;
      if (specifier === undefined)
        return report(node, 'dynamic module loading requires a string literal');
      const typeOnly = source.isDeclarationFile || reference.typeOnly;
      const resolved = resolve(specifier);
      const target = resolved && repositoryPath(resolved.resolvedFileName);
      if (specifier.includes('/kernel/') || specifier.endsWith('/kernel')) {
        report(node, `deleted custom kernel import ${specifier}`);
      }
      if (isPackage(specifier, 'mapshaper') || resolved?.packageId?.name === 'mapshaper') {
        if (!mapshaperEntryFiles.has(file) && !(typeOnly && file.startsWith('src/shared/types/'))) {
          report(node, `direct Mapshaper import ${specifier}; use the Mapshaper adapter`);
        }
      }
      if (matchesFile(file, ['src/domain/', 'src/shared/', 'src/runtime/contracts/'])) {
        if (isPackage(specifier, 'flatbush') || /^@(?:luma|loaders)\.gl\//.test(specifier)) {
          report(node, `private backend exposed by contract ${specifier}`);
        }
      }
      if (file.startsWith('src/domain/') || file.startsWith('src/shared/')) {
        if (isPackage(specifier, 'cordis') || resolved?.packageId?.name === 'cordis') {
          report(node, `Cordis dependency ${specifier}`);
        }
      }
      if (target?.startsWith('test/')) {
        report(node, 'production module imports test code ' + target);
      }
      if (target?.startsWith('src/')) {
        if (
          file.startsWith('src/runtime/plugins/') &&
          matchesFile(target, [
            'src/index.ts',
            'src/runtime/presets/',
            'src/runtime/sdk/',
          ])
        ) {
          report(node, `plugin loads SDK or preset ${target}`);
        } else if (
          matchesFile(file, ['src/runtime/services/', 'src/runtime/contracts/']) &&
          matchesFile(target, ['src/runtime/plugins/', 'src/runtime/sdk/', 'src/runtime/presets/'])
        ) {
          report(node, `contract imports plugin implementation ${target}`);
        } else if (
          file.startsWith('src/runtime/contracts/') &&
          !matchesFile(target, ['src/domain/', 'src/shared/', 'src/runtime/contracts/'])
        ) {
          report(node, `public contract imports implementation ${target}`);
        } else if (!canImport(file, target)) {
          report(node, `disallowed ${typeOnly ? 'type' : 'runtime'} dependency on ${target}`);
        }
      }
    }
    if (file.startsWith('src/domain/') && usesDom(node, checker)) {
      report(node, `domain depends on DOM global ${node.text}`);
    }
    if (isInlineDatasetLayerLookup(node, checker)) {
      report(node, 'resolve dataset layers via LayerRegistry.resolve or resolveLayerInList');
    }
  });

  if (source.isDeclarationFile) continue;
  const output = ts.transpileModule(source.text, {
    fileName: filename,
    compilerOptions: { ...config.options, noEmit: false },
  }).outputText;
  if (
    /\b(class (PluginRuntime|ServiceRegistry|EffectScope)|serviceKey\s*\(|ctx\.scope|ctx\.defer|ctx\.optional)\b/.test(
      output,
    )
  ) {
    violations.push(`${file}: custom plugin runtime was reintroduced`);
  }
  if (
    /\b(?:PluginRuntime|EffectScope|ServiceRegistry|ServiceKey|ServiceResolver|serviceKey)\b/.test(
      output,
    )
  ) {
    violations.push(`${file}: removed custom runtime API`);
  }
  if (
    matchesFile(file, ['src/runtime/plugins/', 'src/integrations/']) &&
    /\bsetup\s*\(ctx/.test(source.text)
  ) {
    violations.push(`${file}: legacy plugin entry point`);
  }

  const dependencies = new Set();
  const eager = new Set();
  const emitted = ts.createSourceFile(
    filename,
    output,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  visitNodes(emitted, (node) => {
    const reference = moduleReference(node);
    if (reference?.specifier === undefined || reference.typeOnly) return;
    const resolved = resolve(reference.specifier);
    if (resolved) {
      const target = repositoryPath(resolved.resolvedFileName);
      if (target.startsWith('src/')) {
        dependencies.add(target);
        if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) {
          eager.add(target);
        }
      }
    }
  });
  graph.set(file, dependencies);
  staticGraph.set(file, eager);
}

const visited = new Set();
const visiting = new Set();
function walk(file, stack) {
  if (visiting.has(file)) {
    violations.push(
      `Runtime import cycle: ${[...stack.slice(stack.indexOf(file)), file].join(' -> ')}`,
    );
    return;
  }
  if (visited.has(file)) return;
  visiting.add(file);
  for (const target of graph.get(file) ?? []) walk(target, [...stack, file]);
  visiting.delete(file);
  visited.add(file);
}
for (const file of graph.keys()) walk(file, []);

const directories = fs
  .readdirSync('src', { withFileTypes: true })
  .filter((entry) => entry.isDirectory());
const actualZones = new Set(directories.map((entry) => entry.name));
for (const zone of actualZones) {
  if (!Object.hasOwn(zones, zone)) violations.push(`Unexpected src top-level directory: ${zone}`);
}
for (const zone of Object.keys(zones)) {
  if (!actualZones.has(zone)) violations.push(`Missing src top-level directory: ${zone}`);
}
if (fs.existsSync('src/kernel')) violations.push('The custom kernel directory must be removed');

for (const retired of [
  'src/engine/providers',
  'src/runtime/providers',
  'src/engine/map/map.ts',
  'src/runtime/sdk/workbench.ts',
  'src/runtime/sdk/map.ts',
  'src/runtime/services/index.ts',
  'src/runtime/plugins/index.ts',
  'src/domain/source/format-registry.ts',
]) {
  if (fs.existsSync(retired)) violations.push(`Removed provider path reintroduced: ${retired}`);
}

const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (manifest.dependencies?.cordis !== '4.0.0-rc.15')
  violations.push('Cordis must remain pinned to the validated upstream version');
if (
  /\b(setDuckDbRuntime|getDuckDbRuntime|injectedRuntime)\b/.test(
    fs.readFileSync('src/integrations/duckdb/runtime.ts', 'utf8'),
  )
) {
  violations.push('DuckDB still has a global runtime');
}

function checkEntry(entry, forbidden) {
  const reachable = new Set([entry]);
  const pending = [[entry]];
  for (const chain of pending) {
    const file = chain[chain.length - 1];
    if (matchesFile(file, forbidden))
      violations.push(`${entry} eagerly imports ${file}: ${chain.join(' -> ')}`);
    for (const dependency of staticGraph.get(file) ?? []) {
      if (!reachable.has(dependency)) {
        reachable.add(dependency);
        pending.push([...chain, dependency]);
      }
    }
  }
}

const optional = [
  'src/integrations/maplibre/plugin.ts',
  'src/runtime/plugins/basemap/plugin.ts',
  'src/integrations/arrow/index.ts',
  'src/integrations/duckdb/index.ts',
  'src/integrations/geopackage/index.ts',
  'src/integrations/geotiff/index.ts',
  'src/runtime/sdk/workbench.ts',
  'src/runtime/sdk/map.ts',
  'src/runtime/presets/index.ts',
];
checkEntry('src/index.ts', optional);
for (const preset of ['viewer', 'headless']) {
  checkEntry(`src/runtime/presets/${preset}.ts`, [
    ...optional,
    'src/runtime/presets/editor.ts',
    'src/runtime/plugins/editing/',
    'src/runtime/plugins/analysis/',
    'src/runtime/plugins/compute/',
    'src/integrations/mapshaper/',
  ]);
}
checkEntry('src/runtime/plugins/compute/index.ts', [
  'src/integrations/mapshaper/adapter.ts',
  'src/integrations/mapshaper/vendor-esm.ts',
  'src/integrations/mapshaper/binary.ts',
]);
checkEntry('src/runtime/sdk/runtime.ts', [
  'src/engine/',
  'src/domain/',
  'src/integrations/',
  'src/ui/',
  'src/runtime/plugins/',
  'src/runtime/presets/',
  'src/runtime/sdk/map.ts',
  'src/runtime/sdk/emap.ts',
]);
// Follow emitted type re-exports too. stripInternal can change the reachable declaration graph.
if (process.argv.includes('--declarations')) {
  const declarations = new Set();
  function checkDeclaration(file, contracts) {
    if (declarations.has(file)) return;
    declarations.add(file);
    if (!fs.existsSync(file)) {
      violations.push(`Missing generated declaration: ${file}`);
      return;
    }
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    if (contracts && (source.libReferenceDirectives.length || source.typeReferenceDirectives.length))
      violations.push(`${file}: ambient library reference in a neutral contract`);
    visitNodes(source, (node) => {
      if (
        contracts &&
        ts.isClassDeclaration(node) &&
        node.name &&
        !node.heritageClauses?.some(
          (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword &&
            clause.types.some((type) => type.expression.getText() === 'Error'),
        )
      )
        violations.push(`${file}: implementation class in public contract: ${node.name.text}`);
      const specifier = moduleReference(node)?.specifier;
      if (!specifier) return;
      if (!specifier.startsWith('.')) {
        if (specifier !== 'geojson' && (contracts || specifier !== 'cordis'))
          violations.push(`${file}: backend in public declaration: ${specifier}`);
        return;
      }
      const resolved = ts.resolveModuleName(
        specifier,
        path.resolve(file),
        config.options,
        ts.sys,
      ).resolvedModule;
      const target = resolved && repositoryPath(resolved.resolvedFileName);
      if (
        !target ||
        !matchesFile(target, [
          'dist/domain/',
          'dist/shared/',
          'dist/runtime/contracts/',
          ...(contracts ? [] : ['dist/runtime/composition/']),
        ])
      ) {
        violations.push(`${file}: implementation in public declaration: ${specifier}`);
        return;
      }
      checkDeclaration(target, contracts);
    });
  }
  checkDeclaration('dist/runtime/contracts/index.d.ts', true);
  checkDeclaration('dist/runtime/sdk/runtime.d.ts', false);
}
if (violations.length) throw new Error(violations.join('\n'));
console.log(
  `Architecture verified: ${graph.size} production modules across six zones, no runtime cycles.`,
);
