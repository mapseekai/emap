import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const temporaryDirectories: string[] = [];

function createConsumerPackage() {
  const directory = mkdtempSync(join(tmpdir(), 'emap-package-exports-'));
  const packageDirectory = join(directory, 'node_modules', '@mapseekai', 'emap');
  const declarationFile = join(packageDirectory, 'dist', 'style.css.d.ts');
  mkdirSync(join(packageDirectory, 'dist'), { recursive: true });
  writeFileSync(
    join(packageDirectory, 'package.json'),
    readFileSync(resolve(process.cwd(), 'package.json')),
  );
  copyFileSync(resolve('dist/style.css.d.ts'), declarationFile);

  temporaryDirectories.push(directory);
  return {
    consumerFile: join(directory, 'consumer.ts'),
    declarationFile: realpathSync(declarationFile),
    packageDirectory,
  };
}

function resolveStyleDeclaration(consumerFile: string, moduleResolution: ts.ModuleResolutionKind) {
  return ts.resolveModuleName(
    '@mapseekai/emap/style.css',
    consumerFile,
    { module: ts.ModuleKind.Node16, moduleResolution },
    ts.sys,
  ).resolvedModule?.resolvedFileName;
}

function consumerDiagnostics(consumerFile: string, source: string): string[] {
  writeFileSync(consumerFile, source);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noUncheckedSideEffectImports: true,
    types: [],
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => dirname(consumerFile);
  const program = ts.createProgram([consumerFile], options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .map(
      (diagnostic) =>
        `${diagnostic.file?.fileName ?? ''} TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`,
    );
}

function copyDeclarations(source: string, output: string): void {
  for (const file of readdirSync(source, { recursive: true, encoding: 'utf8' })) {
    if (!/\.d\.[cm]?ts$/.test(file)) continue;
    const target = join(output, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(source, file), target);
  }
}

function copyPackageDeclarations(installed: string, target: string): void {
  mkdirSync(target, { recursive: true });
  copyFileSync(join(installed, 'package.json'), join(target, 'package.json'));
  copyDeclarations(installed, target);
}

function installDeclarations(
  packageDirectory: string,
  optionalPeers: readonly string[] = [],
): void {
  copyDeclarations(resolve('dist'), join(packageDirectory, 'dist'));

  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  };
  const peers = Object.keys(manifest.peerDependencies).filter(
    (name) => !manifest.peerDependenciesMeta?.[name]?.optional || optionalPeers.includes(name),
  );
  const modules = join(packageDirectory, 'node_modules');
  for (const name of [...Object.keys(manifest.dependencies), ...peers]) {
    const target = join(modules, name);
    const installed = resolve('node_modules', name);
    if (name === '@duckdb/duckdb-wasm' || name === 'apache-arrow') {
      copyPackageDeclarations(installed, target);
    } else {
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(installed, target, 'dir');
    }
  }
  if (optionalPeers.includes('apache-arrow')) {
    // Keep Arrow's declared Node types isolated from this workspace's dev-only Node types.
    const arrow = realpathSync(resolve('node_modules/apache-arrow'));
    const node = realpathSync(resolve(arrow, '../@types/node'));
    const undici = realpathSync(resolve(node, '../../undici-types'));
    copyPackageDeclarations(node, join(modules, '@types/node'));
    copyPackageDeclarations(undici, join(modules, 'undici-types'));
    symlinkSync(resolve(arrow, '../flatbuffers'), join(modules, 'flatbuffers'), 'dir');
  }
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe('published plugin architecture subpaths', () => {
  it('ships bundled mapshaper and GeoPackage without installing their Node dependency trees', () => {
    const manifest = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
    const bundled = ['mapshaper', '@ngageoint/geopackage'];
    for (const name of bundled) {
      expect(manifest.dependencies).not.toHaveProperty(name);
      expect(manifest.devDependencies[name]).toEqual(expect.any(String));
    }
    const declarations = readdirSync(resolve('dist'), { recursive: true }).filter(
      (name): name is string => typeof name === 'string' && name.endsWith('.d.ts'),
    );
    expect(declarations.length).toBeGreaterThan(0);
    for (const name of declarations) {
      const imports = ts.preProcessFile(readFileSync(resolve('dist', name), 'utf8')).importedFiles;
      for (const { fileName } of imports) {
        expect(
          bundled.some((pkg) => fileName === pkg || fileName.startsWith(`${pkg}/`)),
          name,
        ).toBe(false);
      }
    }
  });

  it('checks the built root, context and MapLibre factory in a strict Bundler consumer', () => {
    const { consumerFile, packageDirectory } = createConsumerPackage();
    installDeclarations(packageDirectory);
    expect(
      consumerDiagnostics(
        consumerFile,
        `
      import type {
        DataTableRow,
        Emap,
        EventDispatcher,
        ITopologySource,
        MapshaperDataset,
        TopologySource,
      } from '@mapseekai/emap';
      import type { Context } from '@mapseekai/emap/context';
      import type {
        CacheContract,
        EditableTopologySource,
        SourceFactoryContract,
      } from '@mapseekai/emap/services';
      import {
        createMapLibreServiceManager,
        type MapLibreServiceHost,
        type StandaloneMapLibreServiceManager,
      } from '@mapseekai/emap/maplibre';
      type IsAny<T> = 0 extends (1 & T) ? true : false;
      const typed: IsAny<typeof createMapLibreServiceManager> = false;
      declare const host: MapLibreServiceHost;
      const manager: StandaloneMapLibreServiceManager = createMapLibreServiceManager(host);
      manager.setBasemap(null);
      manager.destroy();

      declare const observe: (dispatcher: EventDispatcher) => void;
      declare const topologySource: ITopologySource;
      declare const map: Emap;
      observe(topologySource);
      const mapSource = map.getSource('built-in');
      if (mapSource) observe(mapSource);

      declare const builtin: SourceFactoryContract;
      declare const detached: Omit<EditableTopologySource, 'on' | 'once' | 'off' | 'fire'>;
      const editable: EditableTopologySource = {
        ...detached,
        on() { return this; },
        once() { return this; },
        off() { return this; },
        fire() { return this; },
      };
      declare const incomplete: Omit<EditableTopologySource, 'setDatasetNormalizer'>;
      const builtinProvider: Context['sourceFactory'] = builtin;
      const source: TopologySource = builtin.fromDataset('built-in', { layers: [] });
      void source.setData('/data.geojson');
      const customProvider: Context['sourceFactory'] = {
        ...builtin,
        fromInput: async () => editable,
        fromDataset: () => editable,
      };
      declare const context: Context;
      declare const nullableDataset: MapshaperDataset<DataTableRow>;
      const factorySource = context.sourceFactory.fromDataset('custom', { layers: [] });
      await factorySource.replaceDataset(nullableDataset);
      const incompleteProvider: Context['sourceFactory'] = {
        ...builtin,
        // @ts-expect-error the published contract must retain the workspace's editing hooks
        fromDataset: () => incomplete,
      };

      const cache: CacheContract = {
        _featureQuery: {
          setFeatureMaskProvider() {},
          setPointLodProvider() {},
          prebuildForRendering() {},
          getRenderCandidates: () => null,
          query: () => [],
          clear() {},
        },
        _getLayerArcIds: () => null,
        prebuildSpatialIndex() {},
        clearSpatialIndex() {},
        _clearSpatialIndexesForSources() {},
        _invalidateShapeCachesForSources() {},
        _invalidateAllShapeCaches() {},
        dispose() {},
      };
      const replacementCache: Context['cache'] = cache;
      const narrowCache: Pick<CacheContract, 'prebuildSpatialIndex' | 'clearSpatialIndex' | 'dispose'> = cache;
      // @ts-expect-error a replacement must also support the workspace's query and render services
      const incompleteCache: Context['cache'] = narrowCache;
    `,
      ),
    ).toEqual([]);
  }, 30_000);

  it.each([
    false,
    true,
  ])('checks the strict DuckDB declaration with optional WASM installed: %s', (wasmInstalled) => {
    const { consumerFile, packageDirectory } = createConsumerPackage();
    installDeclarations(
      packageDirectory,
      wasmInstalled ? ['apache-arrow', '@duckdb/duckdb-wasm'] : ['apache-arrow'],
    );
    expect(
      consumerDiagnostics(
        consumerFile,
        `
      import { createDuckDbRuntimeFromJsDelivr } from '@mapseekai/emap/duckdb';
      const runtime = await createDuckDbRuntimeFromJsDelivr();
      await runtime.close?.();
    `,
      ),
    ).toEqual([]);
  }, 30_000);

  it('publishes every explicit architecture entry point', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      exports: Record<string, { types?: string; import?: string } | string>;
    };
    for (const name of [
      'context',
      'services',
      'providers',
      'plugins',
      'presets',
      'ai',
      'maplibre',
      'geopackage',
      'geotiff',
    ]) {
      expect(manifest.exports[`./${name}`]).toMatchObject({
        types: expect.stringContaining('.d.ts'),
        import: expect.stringContaining('.mjs'),
      });
    }
  });
});

describe('published CSS type declaration', () => {
  it('resolves for legacy Node10 and modern Node16 TypeScript consumers', () => {
    const { consumerFile, declarationFile } = createConsumerPackage();

    expect(resolveStyleDeclaration(consumerFile, ts.ModuleResolutionKind.Node10)).toBe(
      declarationFile,
    );
    expect(resolveStyleDeclaration(consumerFile, ts.ModuleResolutionKind.Node16)).toBe(
      declarationFile,
    );
  });

  it('accepts a stylesheet import and rejects a default CSS export in Bundler mode', () => {
    const { consumerFile } = createConsumerPackage();
    expect(consumerDiagnostics(consumerFile, "import '@mapseekai/emap/style.css';")).toEqual([]);
    expect(
      consumerDiagnostics(
        consumerFile,
        "import css from '@mapseekai/emap/style.css'; console.log(css);",
      ),
    ).toEqual([expect.stringMatching(/has no default export/)]);
  });

  it('includes the DuckDB module bundle in the publish whitelist', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      files: string[];
    };

    expect(manifest.files).toContain('dist/emap-duckdb.mjs');
  });

  it('keeps optional data peers opt-in and installs the peer required by public MapLibre types', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };

    for (const name of ['@duckdb/duckdb-wasm', 'apache-arrow', 'parquet-wasm']) {
      expect(manifest.dependencies).not.toHaveProperty(name);
      expect(manifest.peerDependencies?.[name]).toEqual(expect.any(String));
      expect(manifest.peerDependenciesMeta?.[name]?.optional).toBe(true);
    }
    expect(manifest.peerDependencies?.['maplibre-gl']).toEqual(expect.any(String));
    expect(manifest.peerDependenciesMeta?.['maplibre-gl']?.optional).not.toBe(true);
  });
});
