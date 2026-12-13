# 2026-12-13: spec versions after the triages

## Summary

The CRUD spec versions had not moved since the squash of 2026-11-30, although the four triages (S01 to S112) added and changed rules. Every spec now has a new minor version, a "Changes" section with the change list by rule code, and `since` on its new rules; the implementations declare the new versions. Done on behalf of the author's coordinator, branch `spec/versions`, not pushed.

## Decisions (D257 to D259)

1. **D257** Versioning reading for `0.x`: new, removed or changed requirements and behavior changes raise the minor version; notes and wording, the patch. Change record: a last "Changes" section per spec, by rule code, plus `since` on new rules.
2. **D258** Base, HTTP and MCP 0.3.0; Async, Metadata, Relationships, Schema and Views 0.2.0. Ranges: Base `^0.3.0`, extensions `^0.2.0`; ECSON, ESType and UnQuery ranges unchanged.
3. **D259** The packages and the vectors declare the new spec versions, through a uniform one-minor shift of every CRUD spec version literal; package versions are not raised here (the next release must, since `^0.2.0` Clients no longer match).

## Classification method

For each spec, the sorted `code:` lists and the requirement keyword of each rule were compared between the initial commit (`967148e`) and `main`, and the word diff of every rule whose text changed was read: 38 new rules, 2 removed, 1 requirement keyword changed and 89 rules with changed text, of which 4 only clarify (listed as such in the Changes sections). Every spec had at least one normative change, so every one takes a minor version.

## Files

- `specs/*/spec.yaml`, the sections that cite versions or ranges (Async, Schema and Views requirements, HTTP and MCP overviews and examples, Base negotiation examples), `since` on the 38 new rules, and new Changes sections (`specs/base/sections/06-changes.md`, `http/09`, `mcp/08`, `async/02`, `metadata/02`, `relationships/02`, `schema/03`, `views/03`).
- `packages/*/src` (version constants and `conformance` objects), `packages/*/test`, `packages/*/README.md`, `conformance/README.md`, `conformance/vectors/**`, `conformance/runner/**`; regenerated `packages/conformance/src/vectors.generated.ts` and the HTTP notebooks.

## Verification

- `bun install --frozen-lockfile && bun run verify`: passed (Node 8628 tests passed, 0 failed, 156 skipped; Deno 4392 passed, 0 failed).
- `coverage:check`, `notebooks:check`, `vectors:check`: up to date.
- Site built in local mode against these worktrees (`LINGODATA_SOURCE_ROOT`): no diagnostics, 0 broken links; versions, the Changes pages and 38 `since` badges render.

## Next steps

- Raise the package versions at the next release (D259).
- Merge note: `fix/provider-cleanup` changes `packages/**` and vectors in parallel; on conflict in a file, take its side and rerun the shift script on that file only (`crud-spec-version-shift.py <checkout> --apply <file>...`; running it on the whole tree again would shift twice), then `bun run vectors && bun run notebooks`.
