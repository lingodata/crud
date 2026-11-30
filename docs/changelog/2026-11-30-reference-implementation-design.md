# 2026-11-30: reference implementation design

Session that wrote the design of the CRUD API reference implementation, without code.

- Output: `docs/superpowers/specs/2026-11-30-crud-reference-implementation-design.md`.
- Inputs read: the 310 rules of the eight specs in `specs/`; the implementation designs, decision logs, conformance format and release tooling of ECSON, ESType and UnQuery; npm registry versions and the MCP TypeScript SDK repository, checked on this date.
- Main decisions taken from the specs and family principles: core composes the eleven operations from provider primitives with a pure `prepare` phase, so every failure and Warning that depends on the input is known before any write; providers receive the UnQuery model, never text; projection always re-applied by the core; writes by query act on the exact matched set; one strict policy for all Warnings; HTTP adapter on the Web Fetch API; MCP split into a pure tool layer and a binding; conformance in the common vector format (version 1) with CRUD additions (`error.code`, `fixtures`, matchers) and a provider conformance kit.
- Constraint kept: no data-source provider in this phase.
- Open decisions for the author: D1 to D9 (names, granularity, in-memory provider, MCP binding, JSON Schema validator, system store, clients, Structured Fields and semver, first release scope).
- Spec gaps found: S1 to S16, listed in section 16 of the design.
- Facts verified: MCP `2026-07-28` is the current revision; `@modelcontextprotocol/server` 2.4.0 supports it but has no built-in Tasks extension; family packages at `@ecson/*` 0.1.1, `@estype/*` 0.1.2, `@unquery/*` 0.1.1; none on JSR.
- Next step: the author answers D1 to D9; then an implementation plan for phases 1 and 2.

## Revision with the author's decisions

- D1 to D9 decided by the author and recorded in section 15: npm scope `@crud-api` from `0.1.0` (versions `1.0.0` to `1.5.0` of `@crud-api/core` can never be reused), one package per extension, `@crud-api/memory` published for tests only, own MCP tool layer plus SDK v2 binding, `ajv` with `@estype/ajv` behind an interface, only the HTTP client, `semver` and `structured-headers` with the httpwg suite, first release with Base, HTTP, MCP, kit and memory provider.
- D6 changed the architecture: there is no separate system store; schemas, Views and operation states are Resources of system Collections (`@schema`, `<slug>/@views`, `@operations`) served through the provider contract, by the data provider or by another configured provider; without either the server does not start. Across two providers, schema writes for Collections whose data source has its own schema fail with `UNSUPPORTED` (`SCHEMA_SOURCE_APPLY`).
- Phases reordered: first release after phase 6, then Metadata, Relationships, Schema, Views, Async.
