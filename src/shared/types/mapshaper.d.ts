declare module 'mapshaper' {
  import type { ArcCollection, MapshaperLayer, MapshaperDataset } from './mapshaper-types';

  type MapshaperCommandRuntime = import('./mapshaper-commands').MapshaperCommandRuntime;

  interface MapshaperBounds {
    xmin: number;
    ymin: number;
    xmax: number;
    ymax: number;
  }

  /**
   * Subset of mapshaper.internal that emap consumes.
   *
   * IMPORTANT: These are mapshaper's INTERNAL APIs (not stable across versions).
   * Pinned to mapshaper 0.6.x; verify on every dependency upgrade.
   */
  interface MapshaperInternal extends MapshaperCommandRuntime {
    getDatasetBounds(dataset: MapshaperDataset): MapshaperBounds;
    layerHasGeometry(layer: MapshaperLayer): boolean;
    getLayerBounds(layer: MapshaperLayer, arcs: ArcCollection | undefined): MapshaperBounds | null;
    copyDataset(dataset: MapshaperDataset): MapshaperDataset;

    addIntersectionCuts(
      dataset: MapshaperDataset,
      opts?: {
        snap_interval?: number;
        no_snap?: boolean;
        rebuild_topology?: boolean;
        [k: string]: unknown;
      },
    ): unknown;

    findSegmentIntersections(
      arcs: ArcCollection,
      opts?: { tolerance?: number; stripes?: number; [k: string]: unknown },
    ): Array<{ x: number; y: number; [k: string]: unknown }>;

    getIntersectionLayer(
      intersections: ReadonlyArray<{ x: number; y: number; [k: string]: unknown }>,
      lyr: MapshaperLayer,
      arcs: ArcCollection,
    ): { geometry_type: 'point'; shapes: number[][][] };

    exportFileContent(
      dataset: MapshaperDataset,
      opts: { format: string; [k: string]: unknown },
    ): Array<{ filename: string; content: string | Uint8Array | ArrayBuffer }>;

    exportPackedDatasets(
      datasets: MapshaperDataset[],
      opts: { compact?: boolean; file?: string; [k: string]: unknown },
    ): Promise<Array<{ filename: string; content: Uint8Array }>>;

    pack(obj: unknown): Uint8Array;

    /** Restore a session object from msgpack bytes. Datasets are rebuilt into
     *  proper Mapshaper Dataset instances; non-standard fields (e.g. emap)
     *  are preserved on the returned object. */
    unpackSessionData(buf: Uint8Array): Promise<{
      version?: number;
      created?: string;
      datasets: MapshaperDataset[];
      [k: string]: unknown;
    }>;

    getAvgSegment(arcs: ArcCollection): number;
    simplifyArcsFast(arcs: ArcCollection, segLen: number): ArcCollection;

    findNearestVertices(point: [number, number], shape: number[][], arcs: ArcCollection): number[];
    snapVerticesToPoint(vertexIds: number[], point: [number, number], arcs: ArcCollection): void;

    insertVertex(arcs: ArcCollection, vertexId: number, point: [number, number]): void;
    deleteVertex(arcs: ArcCollection, vertexId: number): void;
    appendEmptyArc(arcs: ArcCollection): void;
    appendVertex(arcs: ArcCollection, point: [number, number]): void;
    deleteLastArc(arcs: ArcCollection): void;
    findArcIdFromVertexId(vertexId: number, ii: Int32Array | Uint32Array): number;

    insertCutPoints(
      points: Array<{ x: number; y: number; i: number }>,
      arcs: ArcCollection,
    ): unknown;
    remapDividedArcs(dataset: MapshaperDataset, map: unknown): void;
    NodeCollection: new (
      arcs: ArcCollection,
    ) => {
      setArcFilter(filter: (arcId: number) => boolean): void;
    };
    buildPolygonMosaic(nodes: { setArcFilter(filter: (arcId: number) => boolean): void }): {
      mosaic: number[][][];
    };
    getSelfIntersectionSplitter(nodes: {
      setArcFilter(filter: (arcId: number) => boolean): void;
    }): (ring: number[]) => number[][];
    findAnchorPoint(
      shape: number[][],
      arcs: ArcCollection,
    ): { x: number; y: number; distance?: number } | null;

    ArcCollection: new (nn: Int32Array, xx: Float64Array, yy: Float64Array) => ArcCollection;
    PathImporter: new (
      opts: Record<string, unknown>,
    ) => {
      startShape(properties?: Record<string, unknown>): void;
      importRing(points: Array<[number, number]>, isHole?: boolean): void;
      importLine(points: Array<[number, number]>): void;
      importPoints(points: Array<[number, number]>): void;
      done(): MapshaperDataset;
    };
    cleanPathsAfterImport(dataset: MapshaperDataset, opts: Record<string, unknown>): void;
    buildTopology(dataset: MapshaperDataset): void;
    ShapefileTable: new (
      content: ArrayBuffer | Uint8Array,
    ) => import('./mapshaper-types').ShapefileDataTable;
    exportPathData(
      shape: number[][] | null,
      arcs: ArcCollection,
      type: 'polygon' | 'polyline',
    ): {
      pathData: Array<{
        points: Array<[number, number]>;
        pointCount: number;
        area?: number;
        ids?: number[];
        bounds?: { xmin: number; ymin: number; xmax: number; ymax: number };
      }>;
      pointCount: number;
    };

    forEachSegmentInShape(
      shape: number[][],
      arcs: ArcCollection,
      cb: (i: number, j: number, xx: Float64Array, yy: Float64Array) => void,
    ): void;
    findClosestPointOnSeg(
      px: number,
      py: number,
      ax: number,
      ay: number,
      bx: number,
      by: number,
      snapArg: number,
    ): [number, number];
  }

  interface MapshaperGeom {
    distance2D(x1: number, y1: number, x2: number, y2: number): number;
    getPointToShapeInfo(
      x: number,
      y: number,
      shape: number[][],
      arcs: ArcCollection,
    ): { distance: number };
    testPointInPolygon(x: number, y: number, shape: number[][], arcs: ArcCollection): boolean;
    testPointInRing(x: number, y: number, ids: number[], arcs: ArcCollection): number;
    getShapeArea(shape: number[][], arcs: ArcCollection): number;
    getShapePerimeter(shape: number[][], arcs: ArcCollection): number;
  }

  const mapshaper: {
    internal: MapshaperInternal;
    geom: MapshaperGeom;
    utils: { trimQuotes(value: string): string };
    applyCommands: (cmd: string, input: any, callback: (err: any, output: any) => void) => void;
  };
  export default mapshaper;
}
