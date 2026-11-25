import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const zones = {
  shared: ['shared'],
  domain: ['domain', 'shared'],
  engine: ['engine', 'domain', 'shared'],
  integrations: ['integrations', 'domain', 'shared'],
  runtime: ['runtime', 'domain', 'shared', 'engine', 'integrations', 'ui'],
  ui: ['ui', 'domain', 'shared', 'engine'],
};

const bridges = [
  // Domain operations that call native topology or projection algorithms.
  [[
    'src/domain/edit/commands/arc-topology-patch.ts',
    'src/domain/edit/commands/feature-create.ts',
    'src/domain/edit/commands/vertex-delete.ts',
    'src/domain/edit/commands/vertex-insert.ts',
    'src/domain/edit/commands/vertex-move.ts',
    'src/domain/geo/crs-resolver.ts',
    'src/domain/geo/measurement.ts',
    'src/domain/geo/projection.ts',
    'src/domain/geo/scale-calculator.ts',
    'src/domain/source/create-layer.ts',
    'src/domain/source/display-arcs.ts',
    'src/domain/source/topology-source.ts',
  ], ['src/integrations/mapshaper/adapter.ts']],
  [['src/domain/edit/commands/split-shared-arcs.ts'], ['src/integrations/mapshaper/adapter.ts'], 'type'],
  [['src/domain/source/display-arcs.ts'], ['src/integrations/mapshaper/display-lod.ts']],
  // Edit commands share selection types. The workspace transaction also uses the engine host.
  [['src/domain/edit/commands/'], ['src/engine/map/selection.ts', 'src/engine/map/types.ts'], 'type'],
  [
    ['src/domain/edit/transaction.ts'],
    ['src/engine/map/emap-host.ts', 'src/engine/map/selection.ts'],
    'type',
  ],
  [['src/domain/edit/transaction.ts'], ['src/engine/map/op-result.ts']],
  [
    ['src/engine/'],
    [
      'src/integrations/mapshaper/adapter.ts',
      'src/integrations/mapshaper/binary.ts',
      'src/integrations/tasklane/runtime.ts',
    ],
  ],
  [
    ['src/engine/worker/mapshaper-worker.ts'],
    ['src/integrations/mapshaper/browser-shim.ts', 'src/integrations/mapshaper/command-pipeline.ts'],
  ],
  [
    ['src/engine/rendering/luma/'],
    ['src/integrations/luma/polygon-tessellation.ts', 'src/integrations/luma/types.ts'],
  ],
  [['src/engine/providers/workspace/renderer-plugin.ts'], ['src/integrations/luma/painter.ts']],
  // Backends use the geometry, raster and draw contracts they implement.
  [
    ['src/integrations/luma/'],
    ['src/engine/rendering/', 'src/engine/map/renderer.ts', 'src/engine/worker/transferables.ts'],
  ],
  [
    ['src/integrations/geotiff/'],
    ['src/engine/rendering/raster/tile.ts', 'src/engine/rendering/raster/warp.ts'],
  ],
  [['src/integrations/geotiff/'], ['src/engine/rendering/raster/service.ts'], 'type'],
  [['src/integrations/msdf/'], ['src/engine/rendering/labels/']],
  [['src/integrations/msdf/'], ['src/engine/map/label.ts'], 'type'],
  [
    ['src/integrations/arrow/', 'src/integrations/duckdb/'],
    ['src/engine/map/layer-registry.ts'],
  ],
  [['src/integrations/duckdb/'], ['src/engine/map/op-result.ts']],
  [
    ['src/integrations/mapshaper/plugin.ts'],
    ['src/engine/map/mapshaper-ops.ts', 'src/engine/map/operation-scope.ts'],
  ],
  [
    ['src/engine/', 'src/ui/'],
    ['src/integrations/maplibre/maplibre-service.ts'],
    'type',
  ],
  // The public facade composes presets. Provider plugins own their Cordis lifetime.
  [
    ['src/engine/map/map.ts'],
    ['src/runtime/presets/index.ts', 'src/runtime/context/', 'src/runtime/services/context.ts'],
  ],
  [
    [
      'src/engine/providers/',
      'src/integrations/duckdb/plugin.ts',
      'src/integrations/geotiff/plugin.ts',
      'src/integrations/mapshaper/plugin.ts',
    ],
    ['src/runtime/context/cancellation.ts'],
  ],
  [
    ['src/integrations/geotiff/index.ts', 'src/integrations/geotiff/plugin.ts'],
    ['src/runtime/plugins/raster/plugin.ts'],
  ],
  [
    ['src/engine/', 'src/integrations/'],
    [
      'src/runtime/services/contracts/',
      'src/runtime/services/capabilities.ts',
      'src/runtime/services/controls.ts',
      'src/runtime/services/formats.ts',
      'src/runtime/services/options.ts',
      'src/runtime/services/source-factory.ts',
    ],
    'type',
  ],
  [['src/ui/'], ['src/runtime/services/controls.ts'], 'type'],
  [['src/engine/'], ['src/ui/control.ts'], 'type'],
];

const mapshaperEntryFiles = new Set([
  'src/engine/worker/mapshaper-worker.ts',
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

function onlyTypeBindings(bindings) {
  return bindings?.elements?.length > 0 && bindings.elements.every((item) => item.isTypeOnly);
}

function moduleReference(node) {
  let argument;
  let typeOnly = false;
  if (ts.isImportDeclaration(node)) {
    argument = node.moduleSpecifier;
    const clause = node.importClause;
    typeOnly = clause?.isTypeOnly || (!clause?.name && onlyTypeBindings(clause?.namedBindings));
  } else if (ts.isExportDeclaration(node)) {
    argument = node.moduleSpecifier;
    typeOnly = node.isTypeOnly || onlyTypeBindings(node.exportClause);
  } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    argument = node.argument.literal;
    typeOnly = true;
  } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    argument = node.moduleReference.expression;
    typeOnly = node.isTypeOnly;
  } else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
    argument = node.name;
    typeOnly = true;
  } else if (ts.isCallExpression(node) && (
    node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === 'require')
  )) {
    argument = node.arguments[0];
  }
  if (argument && ts.isStringLiteralLike(argument)) {
    return { specifier: argument.text, typeOnly };
  }
}

function matchesFile(file, patterns) {
  return patterns.some((pattern) => file === pattern || (pattern.endsWith('/') && file.startsWith(pattern)));
}

function canImport(file, target, typeOnly) {
  const from = file.split('/')[1];
  const to = target.split('/')[1];
  if (!Object.hasOwn(zones, from)) return true;
  if (
    from === 'ui' &&
    (target.startsWith('src/engine/providers/') || target === 'src/engine/map/map.ts')
  ) return false;
  if (zones[from].includes(to)) return true;
  return bridges.some(([sources, targets, mode]) =>
    (mode !== 'type' || typeOnly) && matchesFile(file, sources) && matchesFile(target, targets));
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
    symbol.declarations?.some((declaration) =>
      repositoryPath(declaration.getSourceFile().fileName) === 'src/shared/types/mapshaper-types.ts')
  ) return true;
  return type.getBaseTypes()?.some(isDatasetLayerType) ?? false;
}

function isInlineDatasetLayerLookup(node, checker) {
  if (!ts.isCallExpression(node) || propertyName(node.expression) !== 'find') return false;
  const receiver = checker.getTypeAtLocation(node.expression.expression);
  const element = checker.getIndexTypeOfType(checker.getNonNullableType(receiver), ts.IndexKind.Number);
  return element !== undefined && isDatasetLayerType(element);
}

function usesDom(node, checker) {
  if (!ts.isIdentifier(node) || !/^(?:window|document|Window|Document|Element|Node|(?:HTML|SVG)\w*Element|CanvasRenderingContext2D)$/.test(node.text)) {
    return false;
  }
  return checker.getSymbolAtLocation(node)?.declarations?.some((declaration) =>
    path.basename(declaration.getSourceFile().fileName) === 'lib.dom.d.ts') ?? false;
}

const violations = [];
const config = ts.getParsedCommandLineOfConfigFile('tsconfig.json', {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(diagnostic) {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  },
});
if (config.errors.length) {
  throw new Error(config.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n')).join('\n'));
}
const sourceFiles = files(path.resolve('src')).filter((file) =>
  /\.[cm]?tsx?$/.test(file) && !/\.test(?:-d)?\.[cm]?tsx?$/.test(file));
const program = ts.createProgram(sourceFiles, config.options);
const checker = program.getTypeChecker();
const resolutionCache = ts.createModuleResolutionCache(process.cwd(), (file) => file, config.options);
const graph = new Map();

for (const filename of sourceFiles) {
  const file = repositoryPath(filename);
  const source = program.getSourceFile(filename);
  const report = (node, message) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push(`${file}:${line + 1}: ${message}`);
  };
  const resolve = (specifier) => ts.resolveModuleName(
    specifier, filename, config.options, ts.sys, resolutionCache,
  ).resolvedModule;

  visitNodes(source, (node) => {
    const reference = moduleReference(node);
    if (reference) {
      const { specifier } = reference;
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
      if (file.startsWith('src/domain/') || file.startsWith('src/shared/')) {
        if (isPackage(specifier, 'cordis') || resolved?.packageId?.name === 'cordis') {
          report(node, `Cordis dependency ${specifier}`);
        }
      }
      if (target?.startsWith('src/')) {
        if (file.startsWith('src/runtime/plugins/') && target === 'src/engine/map/map.ts') {
          report(node, 'feature depends on Emap');
        } else if (
          file.startsWith('src/runtime/services/') &&
          matchesFile(target, ['src/runtime/providers/', 'src/engine/providers/'])
        ) {
          report(node, `contract imports provider implementation ${target}`);
        } else if (!canImport(file, target, typeOnly)) {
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
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  if (/\b(class (PluginRuntime|ServiceRegistry|EffectScope)|serviceKey\s*\(|ctx\.scope|ctx\.defer|ctx\.optional)\b/.test(output)) {
    violations.push(`${file}: custom plugin runtime was reintroduced`);
  }
  if (/\b(?:PluginRuntime|EffectScope|ServiceRegistry|ServiceKey|ServiceResolver|serviceKey)\b/.test(output)) {
    violations.push(`${file}: removed custom runtime API`);
  }
  if (
    matchesFile(file, ['src/runtime/providers/', 'src/engine/providers/', 'src/runtime/plugins/', 'src/integrations/']) &&
    /\bsetup\s*\(ctx/.test(source.text)
  ) {
    violations.push(`${file}: legacy plugin entry point`);
  }

  const dependencies = new Set();
  const emitted = ts.createSourceFile(filename, output, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  visitNodes(emitted, (node) => {
    const reference = moduleReference(node);
    if (!reference || reference.typeOnly) return;
    const resolved = resolve(reference.specifier);
    if (resolved) {
      const target = repositoryPath(resolved.resolvedFileName);
      if (target.startsWith('src/')) dependencies.add(target);
    }
  });
  graph.set(file, dependencies);
}

const visited = new Set();
const visiting = new Set();
function walk(file, stack) {
  if (visiting.has(file)) {
    violations.push(`Runtime import cycle: ${[...stack.slice(stack.indexOf(file)), file].join(' -> ')}`);
    return;
  }
  if (visited.has(file)) return;
  visiting.add(file);
  for (const target of graph.get(file) ?? []) walk(target, [...stack, file]);
  visiting.delete(file);
  visited.add(file);
}
for (const file of graph.keys()) walk(file, []);

const directories = fs.readdirSync('src', { withFileTypes: true }).filter((entry) => entry.isDirectory());
const actualZones = new Set(directories.map((entry) => entry.name));
for (const zone of actualZones) {
  if (!Object.hasOwn(zones, zone)) violations.push(`Unexpected src top-level directory: ${zone}`);
}
for (const zone of Object.keys(zones)) {
  if (!actualZones.has(zone)) violations.push(`Missing src top-level directory: ${zone}`);
}
if (fs.existsSync('src/kernel')) violations.push('The custom kernel directory must be removed');

const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (manifest.dependencies?.cordis !== '4.0.0-rc.10') violations.push('Cordis must remain pinned to the validated upstream version');
const formatSource = fs.readFileSync('src/domain/source/format-registry.ts', 'utf8');
if (formatSource.includes("Symbol.for('emap.formatRegistry')")) violations.push('Format registry still has process-global mutable state');
if (/\b(setDuckDbRuntime|getDuckDbRuntime|injectedRuntime)\b/.test(fs.readFileSync('src/integrations/duckdb/runtime.ts', 'utf8'))) {
  violations.push('DuckDB still has a global runtime');
}

const reachable = new Set();
function visitEntry(file) {
  if (reachable.has(file)) return;
  reachable.add(file);
  for (const dependency of graph.get(file) ?? []) visitEntry(dependency);
}
visitEntry('src/index.ts');
for (const forbidden of ['src/integrations/maplibre/plugin.ts', 'src/integrations/arrow/index.ts', 'src/integrations/duckdb/index.ts', 'src/integrations/geopackage/index.ts', 'src/integrations/geotiff/index.ts']) {
  if (reachable.has(forbidden)) violations.push(`Default entry eagerly imports optional provider: ${forbidden}`);
}
if (violations.length) throw new Error(violations.join('\n'));
console.log(`Architecture verified: ${graph.size} production modules across six zones, no runtime cycles.`);
