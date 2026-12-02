# structured-field-tests (vendored)

Test suite for Structured Field Values for HTTP (RFC 9651), vendored unchanged.

- Source: https://github.com/httpwg/structured-field-tests
- Commit: `d2631437ac370a3a231be9f1d71aa8bfbf91a007`
- Vendored on: 2026-11-30
- License: see `LICENSE.md` (copyright IETF Trust). The file does not name the license; its text is the BSD 3-Clause (3-clause BSD) license.
- Contents: every `*.json` file of the repository (including `serialisation-tests/` and `schema/`) and `LICENSE.md`. Nothing else was copied (no `generate.py`, no `README.md` of the upstream repository).
- Use: the header conformance tests of the HTTP adapter (phase 4, decision D8) run the parser and serializer of `structured-headers` against these files: `packages/http/test/structured-field-tests.test.ts` (one test per entry; the entries the library is known to fail are listed there with the reason, D92).

The vector loader (`conformance/runner/vectors.ts`) reads only `conformance/vectors/` and never this directory.
