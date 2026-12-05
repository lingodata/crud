# mustache-spec (vendored)

Language-agnostic test suite of the Mustache template language, vendored unchanged.

- Source: https://github.com/mustache/spec
- Version: tag `v1.4.2`
- Vendored on: 2026-12-04
- License: MIT (copyright Mustache Contributors), see `LICENSE`.
- Contents: `comments.json`, `delimiters.json`, `interpolation.json`, `inverted.json`, `partials.json` and `sections.json` from `specs/`, and `LICENSE`. The optional modules (`~lambdas.json`, `~inheritance.json`, `~dynamic-names.json`) were not copied: the Views renderer has no lambdas (D158), no template inheritance and no dynamic names.
- Use: the tests of the Views Mustache renderer (`packages/views/test/template.test.ts`, decision D158) render every case of these files through `renderText`, with an HTML-escaping encoder for `{{x}}` and the identity for `{{{x}}}` and `{{&x}}` (the encoding of the spec itself). The `partials` member of a case is the partials argument of `renderText`.

The vector loader (`conformance/runner/vectors.ts`) reads only `conformance/vectors/` and never this directory.
