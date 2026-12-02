# Agent tools

Reference for code intelligence and skill maintenance in `emap`. Repository-wide rules and safety boundaries live in [AGENTS.md](../AGENTS.md).

## Code intelligence

Use GitNexus or CodeGraph before changing symbols or tracing unfamiliar flows. CodeGraph handles focused symbol reads and call flows; GitNexus provides five commands:

- `query`: locate unfamiliar execution flows.
- `context`: list callers, callees, and processes for a symbol.
- `impact({target: "symbolName", direction: "upstream"})`: measure blast radius before edits. Warn on `HIGH` or `CRITICAL` impact and test affected callers.
- `rename`: perform symbol-aware renames and review the diff.
- `detect_changes()`: inspect affected symbols and flows before committing (compare against target branch for reviews).

Check index freshness when graph accuracy matters:

```bash
rtk node .gitnexus/run.cjs status
rtk node .gitnexus/run.cjs analyze
```

After refreshing, review any generated instruction files; keep maintained rules in `AGENTS.md` and do not commit duplicate generated policies or index stats.

**Fallback:** If graph tools are unavailable or refresh fails, report the limitation, use `rg` and direct source reads to verify callers/imports/tests, and use LSP rename when available. Skip graph queries for prose-only documentation edits. Current source code always overrides generated indexes.

## Skills

Pick a skill by purpose, trigger, and scope. Read its entrypoint first, then load only needed references. Preserve the user's scope and existing authorization.

Rules for adding or editing repository-owned skills:

- State purpose, exact trigger, and explicit exclusions in the description.
- Keep the entrypoint short and focused on constraints; move large conditional workflows, examples, and scripts into linked references.
- Verify positive/negative triggers, reference paths, and changed helper scripts.
- State security and irreversible-action boundaries explicitly; avoid blanket rules forcing plans, delegation, or extra confirmations.

`skills-lock.json` tracks external skill provenance and hashes. Update lock hashes whenever updating an external skill dependency.
