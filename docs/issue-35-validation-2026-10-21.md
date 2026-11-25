# Polygon winding repair for issue #35

Issue [emap#35](https://github.com/mapseekai/emap/issues/35) was resolved on branch `zwishing/fix-35-polygon-winding`, based on `32e08d1f`, in a worktree isolated from the concurrent issue #34 checkout.

The drawing handler now imports each new polygon as an explicit shell on a detached dataset, validates it, and uses its normalized coordinates for both the initial arc and the redo snapshot. Invalid drafts emit a validation error, clear the sketch, and leave geometry, records, and history untouched.

Arrow native and WKB conversion reject unassigned nonzero-area rings instead of silently discarding an entire polygon or one of its parts. The diagnostic identifies the layer and zero-based feature index. DuckDB retains that diagnostic in its existing error cause chain and fails before executing overlay SQL. Null, empty, and zero-area export semantics remain unchanged, and this guard does not act as a general polygon validity checker.

Callers can repair existing wrong-direction polygons explicitly with:

```ts
const result = await map.ops.cleanLayer({
  source: sourceId,
  target: layerId,
  rewind: true,
  onlyArcs: true,
  noArcDissolve: true,
  allowEmpty: true,
  noSnap: true,
});
```

This limited mode validates the repaired copy before commit and preserves feature ids, records, selection, other layers, shared arc coordinates, holes, and islands. It rejects ambiguous, self-intersecting, or degenerate geometry atomically. The repair retains the existing dataset-replacement history barrier, so the user can undo or redo the repair, while earlier captured-object edits become stale. The engine does not migrate user projects automatically, and ordinary clean modes keep their existing behavior.

We completed two sequential adversarial reviews:

1. Geometry and history review. This review checked both drawing directions and closure gestures, repeated undo and redo operations, nonfinite and degenerate coordinates, self-intersections, multiple shells, holes, islands, shared boundaries, and failed-repair atomicity. All added counterexamples passed.
2. Conversion and caller review. This review checked native and WKB partial and complete orphan-ring loss, legitimate empty geometries, DuckDB error causes and SQL suppression, preservation of other layers, and Canvas2D and WebGL2 pointer interaction. Passing an explicit `allowOverlaps: false` previously selected the ordinary clean path and cleared selection; a failing regression test exposed that bug, and we fixed the condition.

Checks in the isolated worktree produced the following results:

- In the drawing, ring operations, and Arrow suites, 196 tests passed before we added the two counterexamples from the first review, and those counterexamples passed as well.
- In the final drawing, legacy-repair, and DuckDB-Wasm overlay suites, 20 tests passed, covering clipping in both freshly drawn directions before and after redo and reading persisted TopoJSON results back as one expected feature with attributes.
- Among existing `cleanLayer` tests, 12 passed after filtering out unrelated map tests.
- In Chrome Canvas2D and WebGL2, 4 pointer-interaction tests passed, covering close-click, double-click, undo and redo, adding holes, filling holes, deleting holes, and keeping neighbors unchanged.
- Source and test typechecks, production and example builds, Biome, ESLint, architecture checks, and test-layout checks all passed. GitNexus change analysis reported the expected shared Arrow and DuckDB impact, and we inspected source and callers directly where the graph could not resolve calls.

This run did not test the hosted Loom save, exit, or project-reopen UI, real user projects, Firefox, Safari, WebGPU, large-data load or soak scenarios, or the complete release gate. Loom-specific error presentation and fill-tool copy lie outside this engine issue. We published no package and changed no remote branch or issue state.
