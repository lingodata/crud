# @crud-api/metadata

The [Metadata extension](https://lingodata.3gr.am/crud/metadata/metadata/) (`metadata 0.1.0`) of the CRUD API reference implementation: every Resource gets a reserved Field `_meta` with its version, a content hash, the events that happened to it (`created`, `updated`, status events), an optional status and its provenance (`ancestor`, `origin`), all managed by the Server; writes can be made conditional on the expected hash.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

## Usage

```ts
import { createCrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";

const server = createCrudServer({ provider: createMemoryProvider({ collections: { customers: {} } }), extensions: [metadata()] });

const created = await server.execute({
  operation: "create",
  collection: "customers",
  resources: { name: "Ana", total: 10, _meta: { status: "draft" } },
  meta: { principal: "gustavo@example.com" },
});
// created.resources._meta:
// { version: 1, hash: "5fWJ6A", status: "draft",
//   events: { created: { timestamp: Date, author: "gustavo@example.com" },
//             draft: { timestamp: Date, author: "gustavo@example.com" } } }

// Fails with PRECONDITION_FAILED, writing nothing, when someone changed the Resource meanwhile.
await server.execute({ operation: "patchById", collection: "customers", id, patch, params: { ifMatch: "5fWJ6A" } });
```

The HTTP adapter (`@crud-api/http`) mirrors `_meta` in `ETag` and `Last-Modified` and reads `If-Match` and `If-None-Match`; the MCP adapter (`@crud-api/mcp`) reads the `ifMatch` argument. Both turn these on when `metadata` is among the Server's specifications.

## API

- `metadata(options?)`: the extension, for `createCrudServer({ extensions })`. `options.author(principal)` gives the `author` of the events a write records from `request.meta.principal`; by default the principal when it is a non-empty string, otherwise no `author` (META_EVENT_AUTHOR is a SHOULD).
- `metaHash(resource, codec?)`: the content hash of META_DOC_HASH. `contentOf` and `canonicalContent` give the content it is computed from; `crc32` and `base64url` are the two steps.
- `METADATA_VERSION`: `"0.1.0"`.

It reads the stored form of a Resource through the hook context (`stored`, D128) and the Client's patch through `beforeWrite`, both from `@crud-api/core` 0.3.0. The extension declares the error code `PRECONDITION_FAILED`, the Warning code `META_IGNORED` and the Parameter `ifMatch` (`patchById`, `patchByQuery`, `replaceById`, `replaceByQuery`, `deleteById`, `deleteByQuery`). Put it last in `extensions` when other extensions change Resources in `beforeWrite` (such as `relationships()`, which drops the `data` of references, `schema()`, which converts values, and `views()`, which normalizes View Resources), so the hash covers their changes; those extensions declare it (`before`), and the other order fails when the server is built.

## Behaviour

Decisions D116 to D128 of `docs/decisions.md` record each reading; in short:

- **Version** (META_DOC_VERSION): `1` on creation (`create`, an upsert, `clone`), plus one on every write that changes the Resource: its content (every Field but `_id` and `_meta`, compared in canonical ECSON) or its status. A write that changes nothing keeps `_meta` as stored, while the Modified Count still counts it (D121). A Resource stored without `_meta` counts as version 0.
- **Hash** (META_DOC_HASH): CRC-32 (ISO-HDLC) of the ECSON canonical serialization of the content as the provider stores it (a value of a type the provider does not store natively hashes in its plain JSON form, as it is stored and read back), 4 bytes big-endian, base64url without padding. It never depends on the negotiated Representation. `{ "name": "Ana", "total": 10 }` gives `5fWJ6A`. CRC-32 detects changes; it does not protect against deliberate tampering.
- **Events** (META_EVENT_CREATED, META_EVENT_UPDATED, META_STATUS_EVENT): `timestamp` from the Server clock, `author` as above, and the `reason` and `comments` the Client sends in `_meta.events.<name>` for the events the write records: `created` on creation, `updated` on a change, the new status's event on a status change.
- **Status** (META_STATUS): set on creation, changed by `patch` or `replace`; a valid Field name other than `created` and `updated`, since it names an event (D123). Removing it records no event.
- **Provenance**: `clone` sets `ancestor` to a collection reference to the source (META_ANCESTOR); `create` and upserts accept `ancestor` (a collection reference) and `origin` (any `$rel`) from the Client (META_ORIGIN). A clone starts a new `_meta`: status, origin and the source's events are not copied (D122).
- **Ignored members** (META_SERVER_MANAGED): a member the Client sent that it may not write is ignored, the stored value kept, and reported once per operation with `META_IGNORED` and its field path (`_meta.version`, `_meta.events.created.timestamp`). In a Resource sent whole (`create`, `replace`) a value equal to the stored one is not "sent", so a Client may send a Resource back as it read it; a patch sends what it touches, equal or not (D118, D128).
- **Conditional writes** (META_DOC_CONDITIONAL): `ifMatch` is one expected hash or a list of them; the current hash is computed from the current Resource; a missing Resource fails too. With a write by query, every matched Resource must match, checked before any write (D120). The check and the write run in one transaction when the provider has transactions; without them a concurrent write between the read and the write is not detected (the cost of design 6.7).
