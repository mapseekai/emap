# Agent tools

Use this reference only for code intelligence or skill maintenance. [AGENTS.md](../AGENTS.md) defines repository behavior and safety boundaries.

## Code intelligence

For structural navigation, use an available GitNexus or CodeGraph integration first. CodeGraph provides focused symbol reads and flows. GitNexus provides five main tools:

- `query` finds unfamiliar execution flows.
- `context` lists a symbol's callers, callees, and processes.
- `impact({target: "symbolName", direction: "upstream"})` checks blast radius before you change a function, class, or method. Report material risk, warn before edits rated HIGH or CRITICAL, and choose verification for affected callers and processes.
- `rename` performs symbol-aware renames. Review the resulting diff afterward.
- `detect_changes()` identifies affected symbols and flows before you commit code. For a branch review, use compare scope against the target branch.

Check index freshness when graph results matter. If the local runner exists, run `rtk node .gitnexus/run.cjs status`, and refresh stale data with `rtk node .gitnexus/run.cjs analyze`. After analysis, review any generated instruction-file changes. Keep maintained rules in `AGENTS.md`, and avoid committing duplicate generated policies or index statistics.

If the graph or runner is unavailable, or if a refresh fails, report the limitation. Use targeted `rg` searches and source reads to inspect callers, imports, and tests. Review the diff and run relevant checks before proceeding. Use a language server rename when available; otherwise, review every rename reference explicitly. Continue routine edits with the verified local fallback. For documentation-only edits, check prose and links instead of querying a graph. Treat current source code as authoritative and generated indexes as navigation aids.

## Skills

Select a skill based on its purpose, trigger, and relevance to the task. Read its entrypoint first, then load only the references the task requires. Keep the user's scope and existing authorization intact when following its workflow.

When adding or editing a repository-owned skill:

- Limit its description to its purpose, exact trigger, and any required exclusions.
- Keep the entrypoint focused on essential constraints and the next reference, and leave short skills self-contained. Move large conditional workflows, examples, and scripts into linked references or resources.
- Check positive and negative trigger examples, reference paths, and any changed executable helpers. Use behavioral scenarios when changing behavioral guidance.
- Keep security and irreversible-action boundaries explicit. Avoid blanket rules that require planning, delegating, reading every document, or stopping for confirmation.

`skills-lock.json` records external skill provenance and hashes, while skill entrypoints hold the instructions. Personal skills and installed plugin caches keep their own locations and ownership. Maintain repository-owned skill sources in this repository, and update lock hashes together with their associated dependency.
