# Security

`emap` enforces explicit expression policies, validated operation inputs, upload budgets, and source-version checks. Configure these controls to match your threat model and deployment limits.

## Expression evaluation policy

The following mapshaper-backed operations accept JavaScript expression strings:

- `applyExpression({ expression })`
- `filterFeatures({ expression })`
- `sortFeatures({ expression })`
- `splitLayer({ expression })`
- `joinTable({ where, calc })`
- `mosaicLayer({ calc })`
- Any operation forwarding `where=` or `calc=` to mapshaper.

These expressions execute with full JavaScript runtime privileges. Pass only reviewed, application-owned expressions, and keep untrusted user input in data fields.

### Default: `'disabled'`

`Emap` defaults to `expressionPolicy: 'disabled'`. Any operation with a non-empty JavaScript expression fails before execution with `OpResult { ok: false, error: { kind: 'expression-disabled' } }` and emits an `error` event containing `"<op>: expression evaluation is disabled"`.

### Application-owned expressions: `'trusted'`

Enable `'trusted'` only when the application owns and reviews every expression:

```ts
const map = await Emap.create({ container: 'map', expressionPolicy: 'trusted' });

// Policy can also be switched at runtime.
map.setExpressionPolicy('trusted');
```

Switch back to `'disabled'` before processing external configuration. For attribute-driven styling without JavaScript evaluation, use the validated style expression operators documented in the [styling guide](https://mapseekai.github.io/mapseekai/emap/guides/styling).

### Upgrading from older releases

Earlier versions defaulted to `'trusted'`. When upgrading:

1. Set `expressionPolicy: 'trusted'` for reviewed, first-party workflows.
2. Keep `'disabled'` for externally supplied configurations and pass user values through typed parameters and data fields.

## Uploads and asynchronous work

Set explicit `resourceLimits` and `zipLimits` for untrusted uploads (see the [file upload guide](https://mapseekai.github.io/mapseekai/emap/recipes/file-upload)). Archive entries must have unique basenames. Worker results commit only when source identity and geometry/attribute versions still match the active editing state.

## Reporting a vulnerability

Use this repository's GitHub **Report a vulnerability** flow. Keep reports private while maintainers investigate and coordinate disclosure after a fix is ready.
