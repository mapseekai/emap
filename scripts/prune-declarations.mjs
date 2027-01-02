import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const dist = resolve(root, 'dist');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const files = new Set();

function inventory(folder) {
  for (const child of readdirSync(folder, { withFileTypes: true })) {
    const file = join(folder, child.name);
    if (child.isDirectory()) inventory(file);
    else if (child.isFile() && /\.d\.(?:ts|mts|cts)$/.test(file)) files.add(file);
  }
}
inventory(dist);

const retain = new Set();
function keep(file, reason) {
  if (!files.has(file))
    throw new Error('Missing package declaration ' + relative(root, file) + ' from ' + reason);
  retain.add(file);
}

function entry(value, reason) {
  if (typeof value === 'string') {
    const file = resolve(root, value);
    if (!file.startsWith(dist + sep)) return;
    if (/\.d\.(?:ts|mts|cts)$/.test(file)) {
      keep(file, reason);
    } else {
      // Include companions for untyped JS workers and CSS/asset entries when present.
      for (const candidate of [
        file + '.d.ts',
        file.replace(/\.(?:c|m)?js$/, '.d.ts'),
        file.replace(/\.([cm])js$/, '.d.$1ts'),
      ]) {
        if (files.has(candidate)) keep(candidate, reason);
      }
    }
    return;
  }
  if (value && typeof value === 'object')
    for (const child of Object.values(value)) entry(child, reason);
}

for (const key of [
  'exports',
  'types',
  'typings',
  'typesVersions',
  'main',
  'module',
  'browser',
  'bin',
])
  entry(manifest[key], key);
if (!retain.size) throw new Error('No package entry declarations found');

// Keep augmentations, globals and ambient modules even without an inbound import.
// Side-effect imports alone are ordinary edges and do not create additional roots.
const references = new Map();
for (const file of files) {
  const body = readFileSync(file, 'utf8');
  const ast = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, false);
  if (
    !ts.isExternalModule(ast) ||
    ast.statements.some(
      (node) =>
        ts.isModuleDeclaration(node) &&
        (ts.isStringLiteral(node.name) || (node.flags & ts.NodeFlags.GlobalAugmentation) !== 0),
    )
  )
    retain.add(file);
  references.set(file, ts.preProcessFile(body, true, true));
}
const compilerOptions = {
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  module: ts.ModuleKind.ESNext,
};
const cache = ts.createModuleResolutionCache(root, (name) => name, compilerOptions);
for (const file of retain) {
  const info = references.get(file);
  for (const { fileName } of info.referencedFiles) keep(resolve(dirname(file), fileName), file);
  for (const { fileName } of [...info.importedFiles, ...info.typeReferenceDirectives]) {
    if (!fileName.startsWith('.') && !fileName.startsWith('/')) continue;
    const dependency = ts.resolveModuleName(
      fileName,
      file,
      compilerOptions,
      ts.sys,
      cache,
    ).resolvedModule;
    if (!dependency)
      throw new Error(
        'Unresolved declaration import ' + fileName + ' from ' + relative(root, file),
      );
    keep(resolve(dependency.resolvedFileName), file);
  }
}

// Validate the entire graph before removing a single declaration, never JavaScript or assets.
for (const file of files) {
  if (retain.has(file)) continue;
  unlinkSync(file);
  if (existsSync(file + '.map')) unlinkSync(file + '.map');
}
console.log(
  'Published ' +
    retain.size +
    ' declarations; removed ' +
    (files.size - retain.size) +
    ' unreachable declarations.',
);
