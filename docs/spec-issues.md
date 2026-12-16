# Problems found in the specifications

Ambiguities, contradictions and gaps found in the specifications (`specs/`, Base 0.2.0 and the extensions and Protocols listed in the design) while building the reference implementation. The specifications are not changed here; each item says, in its status, how it was resolved in the specifications or that it is still open. In each case the implementation follows the most conservative reading, marked in code with the rule code and the `Snn` code. The design's own list (section 16, S1 to S16) is numbered separately; open items of that list are repeated here when the implementation depends on them.

Format: rule, problem, interpretation adopted, proposal.

## S01 Wrong example of a base64url Resource ID

- **Rule:** `ID_SLUG`, `ID_UUID_BASE64URL` (Base 3.1.3, the "Valid Resource IDs" tip).
- **Problem:** the tip presents `0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90` and `AZCl8nw-exqfTi2MaxXkqQ` as the same UUID. They are not: the base64url form of that UUID is `AZCl8nw-exqfTi2Max5KkA`, and `AZCl8nw-exqfTi2MaxXkqQ` decodes to `0190a5f2-7c3e-7b1a-9f4e-2d8c6b15e4a9` (checked with an independent encoder).
- **Interpretation:** the tests use the correct pairs.
- **Proposal:** replace the base64url text with `AZCl8nw-exqfTi2Max5KkA`.
- **Status:** resolved in the specs on 2026-12-02 (5003635): the tip pairs the UUID with `AZCl8nw-exqfTi2Max5KkA`.

## S02 Invalid or repeated version ranges

- **Rule:** `META_CRUD_REQUIRE`, `META_CRUD_RANGE_MATCH` (Base 3.4.2).
- **Problem:** the rules cover a required specification that is not supported or whose range no supported version satisfies, but not a range that is not valid node-semver syntax, nor a specification required twice (`base@^0.2.0, base@>=0.2.1`). They also do not say how a Client reads a declaration listing several versions of one specification.
- **Interpretation:** a malformed range or a repeated name is malformed Metadata: `INVALID_INPUT` (rule META_CRUD_REQUIRE). `parseSpecList` reads one range per name; only `formatSpecList` writes several versions of one specification.
- **Proposal:** state that malformed declarations fail with `INVALID_INPUT`, and whether a name may repeat (intersection of ranges).
- **Status:** resolved in the specs on 2026-12-02 (3f6413a): `META_CRUD_RANGE_MATCH` fails a range that is not node-semver syntax with `INVALID_INPUT`. A name cannot repeat in the Protocol forms (HTTP Structured Field Dictionary, MCP object), so no rule is needed for it.

## S03 Patches that produce something other than an object

- **Rule:** `SUB_JSON_PATCH`, `SUB_MERGE_PATCH` (Base 4.4.1).
- **Problem:** a JSON Patch on the empty pointer, or a Merge Patch that is not an object (`["c"]`), replaces the whole document with a value that may not be an object; the rules do not say whether the result must still be a Resource.
- **Interpretation:** a Resource is an object (section 2.5), so such a patch "cannot be applied": `INVALID_PATCH`.
- **Proposal:** say that the result of a patch must be an object.
- **Status:** resolved in the specs on 2026-12-02 (6f7f6d0): `PATCH_RESULT`, the result of a patch must be an object, otherwise `INVALID_PATCH`.

## S04 `test` of JSON Patch on ECSON values

- **Rule:** `SUB_JSON_PATCH`.
- **Problem:** RFC 6902 4.6 defines equality for JSON values only; the rule does not say how `test` compares ECSON values (dates, big integers, maps).
- **Interpretation:** the equality of UnQuery (`valuesEqual`), with no coercion between types (`1` and `1n` differ).
- **Proposal:** refer to UnQuery equality (`NO_COERCION`) for `test`.
- **Status:** resolved in the specs on 2026-12-02 (6f7f6d0): `SUB_JSON_PATCH`, `test` uses UnQuery equality (`EQUALITY_VALUES`, `NO_COERCION`).

## S05 Removing and re-adding the Resource ID in a patch

- **Rule:** `PATCH_NO_ID`.
- **Problem:** "A patch MUST NOT change the Resource ID": a JSON Patch that removes `_id` and adds the same value back does not change it in the result, but its operations touch it.
- **Interpretation:** only the values before and after are compared, so that patch is accepted.
- **Proposal:** say that the check is on the result.
- **Status:** resolved in the specs on 2026-12-02 (6f7f6d0): `PATCH_NO_ID` compares the Resource before and after the patch.

## S06 Pagination values the Base table does not name

- **Rule:** `PAGINATION_PAGE`, `PAGINATION_LIMIT_MAX`, Base error table (`INVALID_INPUT` row).
- **Problem:** the rules do not say what `page` means without `limit`, whether `limit` 0 is valid, whether a maximum applies when the Client sends no `limit` and the Server has no default, nor which error malformed values (`page` 0, negative `offset`, empty `cursor`) give; the error table names only "combined pagination Parameters".
- **Interpretation:** malformed values are `INVALID_INPUT`, citing the rule of the Parameter; `limit` 0 is malformed; `page` needs a limit (sent, default or maximum), otherwise `INVALID_INPUT`; the maximum bounds the default and applies when nothing is sent, without a Warning.
- **Proposal:** add "malformed Pagination Parameters" to the `INVALID_INPUT` row and define `page` without `limit`.
- **Status:** resolved in the specs on 2026-12-02 (3f6413a): `PAGINATION_VALUES` (new) for the values and `page` without a limit; `PAGINATION_LIMIT_MAX` for the cap on the default and on a request without `limit`; the `INVALID_INPUT` row names malformed pagination Parameters.

## S07 Unknown representation values

- **Rule:** `META_RES_PREFERENCE`.
- **Problem:** the rule does not say what to do with representation names the Server does not know, or with preference weights outside 0 to 1 (Protocol-independent part).
- **Interpretation:** unknown names are not acceptable; weights are compared as given.
- **Proposal:** none needed for the Base (Protocols parse their own syntax); noted for the HTTP phase (`HTTP_ACCEPT_WEIGHT`).
- **Status:** resolved on 2026-12-02 without a change: a name the Server does not know is not one it can use (`META_RES_PREFERENCE`), and HTTP compares weights by `HTTP_ACCEPT_WEIGHT` (RFC 9110 section 12.5.1).

## S08 Sorting by a path that crosses an array

- **Rule:** `SORTING_FIELD_LIST`, `SORTING_TYPES` (Base 4.2.3).
- **Problem:** under UnQuery `PATH_ARRAYS` a path through an array has several candidates; the Base does not say which one sorts (MongoDB uses the lowest or the highest element).
- **Interpretation:** such a path gives a missing value, which sorts as `null`.
- **Proposal:** define it (for example, as missing, or as the MongoDB minimum and maximum).
- **Status:** resolved in the specs on 2026-12-02 by the author's choice (7df0af6, 15e7484): new Base `SORTING_ARRAY_PATH`. A path with an index (UnQuery `PATH_INDEX`, such as `items[0].price`) sorts by the selected element, so `FIELD_LIST_NO_INDEX` now allows indexes in the Sorting Parameter only; a path that crosses an array without an index gives a missing value (sorted as in `SORTING_NULLS`, never a minimum or maximum) and the new `SORT_ARRAY_PATH` Warning, with `field`, once per operation for each path, counting every matched Resource (D112).

## S09 Types SORTING_TYPES does not place

- **Rule:** `SORTING_TYPES`.
- **Problem:** `$undefined` is neither listed nor clearly "missing"; the Rationale says the order follows BSON for "binary data", but only `$bytes` is listed, so BSON `$binary` falls under "other types by tag"; "compared by numeric value" does not say whether a double counts by its exact binary value or by its shortest decimal text.
- **Interpretation:** `$undefined` sorts as missing (UnQuery NULL_UNDEFINED); `$binary` is another type, ordered by tag; numbers compare by exact value (as MongoDB), so the double `0.1` is greater than the decimal `0.1`.
- **Proposal:** list `$undefined` with `null`, say whether `$binary` ranks with `$bytes`, and state the exact-value comparison.
- **Status:** resolved in the specs on 2026-12-02 (3f6413a): `SORTING_NULLS` and `SORTING_TYPES` place `undefined` with `null` (UnQuery `NULL_UNDEFINED`), compare numbers by exact value and name the BSON `$binary` among the other types, ordered by tag, as the rule already said.

## S10 Canonical order of objects

- **Rule:** `SORTING_SAME_TYPE`.
- **Problem (observation):** comparing canonical texts by code point puts `{}` after every non-empty object and `{"a":1,"b":0}` before `{"a":1}`, and numbers inside objects and sets follow text order (`{"$set":[10]}` before `{"$set":[2]}`). It is well defined but surprising.
- **Interpretation:** the literal rule.
- **Proposal:** an example in the spec.
- **Status:** resolved in the specs on 2026-12-02 (5003635): an example after `SORTING_SAME_TYPE`.

## S11 Quoting in other forms of field lists

- **Rule:** `FIELD_LIST_TEXT`.
- **Problem:** "Protocols MAY use other forms, such as JSON arrays, with the same meaning" does not say whether the quoting rules apply inside each element.
- **Interpretation:** the `-` modifier and the quoting of a leading `-` apply; an unquoted `,` is allowed inside an element.
- **Proposal:** say so.
- **Status:** resolved in the specs on 2026-12-02 (3f6413a): `FIELD_LIST_TEXT` says how each element of another form is read.

## S12 RES_NO_IDS against ID_SLUG

- **Rule:** `RES_NO_IDS`, `ID_SLUG`, Base error table.
- **Problem:** a Client `_id` that is not a string or not a Slug fits both the `NEGOTIATION` row ("Resource ID type") and the `INVALID_INPUT` row ("Subject malformed").
- **Interpretation:** `create` uses `NEGOTIATION` (RES_NO_IDS); `replaceById` uses `INVALID_INPUT` (ID_SLUG).
- **Proposal:** say which error applies.
- **Status:** resolved in the specs on 2026-12-02 by the author's choice (7df0af6, 30537ad): a simple Resource ID is any non-empty string without control characters (new `ID_STRING`), and `ID_SLUG` becomes SHOULD, so IDs such as `São Paulo` are valid. An invalid ID (empty, with a control character, not a string) is `INVALID_INPUT` in every operation (new `ID_INVALID`); a valid ID the Server cannot give to a new Resource is `NEGOTIATION` (`RES_NO_IDS`). New `ID_COMP_KEY_TEXT`: the Collection's key alone decides whether an ID text is composite. HTTP `HTTP_PATH_ID_ENCODING` spells out percent-encoding, with a leading `@` as `%40`. `ID_UUID_BASE64URL`: a Collection represents its UUIDs in one format, and the other format is a different Resource ID (D113).

## S13 When a clone patch sets the ID

- **Rule:** `SUB_CLONE`, `RES_CLONE`.
- **Problem:** the rule does not say how to recognize a patch that "sets" the ID of the copy.
- **Interpretation:** compared with the source: a patch that leaves `_id` equal to the source's has not set it. A composite key cannot be generated, so a copy without a new key fails with `CONFLICT`.
- **Proposal:** define it.
- **Status:** resolved in the specs on 2026-12-02 (6f7f6d0): `RES_CLONE` says when a patch sets the Resource ID of the copy, and that a composite key copy without a new key fails with `CONFLICT`.

## S14 Projection on deletes

- **Rule:** `RES_EMPTY`, `PARAM_PROJECTION_WRITE`.
- **Problem:** deletes define no Projection Parameter, yet return the deleted Resources with `representation`.
- **Interpretation:** `fields` on a delete is ignored with `PARAM_IGNORED`.
- **Proposal:** say whether PARAM_PROJECTION_WRITE applies to deletes.
- **Status:** resolved in the specs on 2026-12-02 (3f6413a): `RES_EMPTY`, deletes take no Projection Parameter; one sent is `PARAM_IGNORED`.

## S15 WRITE_ATOMIC_STRICT on writes by query

- **Rule:** `WRITE_ATOMIC_STRICT`.
- **Problem:** whether a write by query touches "several Resources" is known only after matching.
- **Interpretation:** decided after the `find`, which writes nothing: under strict without atomicity, a query matching one Resource succeeds and one matching several fails with `UNSUPPORTED`.
- **Proposal:** state it.
- **Status:** resolved in the specs on 2026-12-02 (0bae480): `WRITE_ATOMIC_STRICT` says a write is on several Resources when a `create` has more than one or a Search Query matched more than one.

## S16 A patch by query that applies to some Resources only

- **Rule:** `SUB_JSON_PATCH`, `WRITE_PARTIAL`.
- **Problem:** the rules do not say whether the operation fails with `INVALID_PATCH` or each Resource the patch cannot apply to becomes `WRITE_FAILED`.
- **Interpretation:** the whole operation fails before writing.
- **Proposal:** state it.
- **Status:** resolved in the specs on 2026-12-02 (6f7f6d0): `PATCH_QUERY_ALL` (new), the operation fails with `INVALID_PATCH` before writing.

## S17 `upserted` when nothing was created

- **Rule:** `META_UPSERTED`.
- **Problem:** the rule requires the Metadata only when the Resource was created.
- **Interpretation:** `upserted: false` is sent on a plain replace.
- **Proposal:** say whether it is always present.
- **Status:** resolved in the specs on 2026-12-02 (0bae480, e0cfe38): `META_UPSERTED` and the MCP `upserted` key allow `false` on a replace.

## S18 Invalid Field names produced by a patch

- **Rule:** `FIELDS_NAMES`, `FIELDS_NO_PREFIXES`, `SUB_JSON_PATCH`.
- **Problem:** no error code is named for a patch whose result has an invalid Field name.
- **Interpretation:** `INVALID_PATCH` (the patch "cannot be applied").
- **Proposal:** state it.
- **Status:** resolved in the specs on 2026-12-02 (6f7f6d0): `PATCH_RESULT`, a result with a Field name that `FIELDS_NAMES` or `FIELDS_NO_PREFIXES` forbids fails with `INVALID_PATCH`.

## S19 Upsert with an unacceptable Client ID

- **Rule:** `RES_NO_IDS`, `META_UPSERTED`.
- **Problem:** RES_NO_IDS is stated for `create` only, but the upsert of `replaceById` also creates a Resource with a Client ID.
- **Interpretation:** it also applies to the upsert.
- **Proposal:** reference RES_NO_IDS under `replaceById`.
- **Status:** resolved in the specs on 2026-12-02 (0bae480): `RES_NO_IDS` is referenced under `replaceById`.

## S20 How often ID_IGNORED is reported

- **Rule:** `SUB_NO_ID`.
- **Problem:** once, or once per matched Resource? And when nothing matches?
- **Interpretation:** once, always.
- **Proposal:** state it.
- **Status:** resolved in the specs on 2026-12-02 (0bae480): `SUB_NO_ID`, `ID_IGNORED` once, whether or not anything matched.

## S21 WRITE_STRICT_LATE_WARNINGS with an allow list

- **Rule:** `WRITE_STRICT_LATE_WARNINGS`, `META_WARN_PREFERENCE_EXCEPT`.
- **Problem:** a Server cannot know in advance whether a late Warning will have an allowed code.
- **Interpretation:** any strict preference fails without a transaction, whatever the allow list.
- **Proposal:** say whether a late Warning with an allowed code needs no undo.
- **Status:** resolved in the specs on 2026-12-02 (0bae480): `WRITE_STRICT_LATE_WARNINGS` does not apply to listed codes; a Server that cannot tell the code of a late Warning before writing applies it to every late Warning, which is what the implementation does.

## S22 Key of an implicitly created Collection

- **Rule:** `COLLECTION_CREATE_IMPLICIT`.
- **Problem:** the rule does not say which key such a Collection has.
- **Interpretation:** `_id` (ID_KEY).
- **Proposal:** state it.
- **Status:** resolved in the specs on 2026-12-02 (0bae480): `COLLECTION_CREATE_IMPLICIT`, the Collection is keyed by `_id`.

## S23 A patch that changes a stored reserved Field

- **Rule:** `FIELDS_RESERVED_UNSUPPORTED`.
- **Problem:** the rule names only "a received value"; it does not say what happens when a patch changes or removes a reserved Field already stored (for example `_meta` stored before the Metadata extension was disabled).
- **Interpretation:** the change is undone, the stored value kept, and `FIELD_IGNORED` reported (D76).
- **Proposal:** extend the rule to patches.
- **Status:** resolved in the specs on 2026-12-02 (6f7f6d0): `FIELDS_RESERVED_UNSUPPORTED` covers patches that set, change or remove a stored reserved Field.

## S24 Implicit creation by a create that writes nothing

- **Rule:** `COLLECTION_CREATE_IMPLICIT`.
- **Problem:** the rule does not say whether a partial `create` in which every write failed (a success with nothing written) creates the Collection.
- **Interpretation:** it does not (D78).
- **Proposal:** state that only a written Resource creates the Collection.
- **Status:** resolved in the specs on 2026-12-02 (0bae480): `COLLECTION_CREATE_IMPLICIT`, only a `create` that writes a Resource creates the Collection.

## S25 `QUERY` with a native Search Query format and query string conditions

- **Rule:** `HTTP_QUERY_METHOD`, `SEARCH_QUERY_FORMATS`.
- **Problem:** conditions in the query string "are combined with the body with `and`", but a body in a native format declared by the Server (`SEARCH_QUERY_FORMATS`) is not an UnQuery model, so it cannot be combined exactly with UnQuery conditions.
- **Interpretation:** the request fails with `UNSUPPORTED` (principle 5, D87).
- **Proposal:** state that conditions in the query string are allowed only with UnQuery bodies, or say how a native format combines them.
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): `HTTP_QUERY_METHOD`, conditions in the query string with another Search Query format fail with `UNSUPPORTED`.

## S26 Warnings whose text or member names Structured Fields cannot carry

- **Rule:** `HTTP_WARNING`, `HTTP_WARNING_DATA`.
- **Problem:** the `Warning` field is a List of Strings with String parameters, but a Structured Field String holds printable ASCII only (RFC 9651 section 3.3.3), while a Warning `message`, a `field` path or another member may hold any text (a message in another language, a Field name with accents, a line break). Parameter names must also be Structured Field keys (lowercase letters, digits, `_`, `-`, `.`, `*`, starting with a lowercase letter or `*`), while `WARN_DATA` allows "other members" with any name (`docUrl`).
- **Interpretation:** text outside printable ASCII is sent as a Display String (RFC 9651 section 3.3.8, made for this), and Clients read Strings and Display Strings alike; a member whose name is not a key is left out of the field (D93).
- **Proposal:** allow Display Strings for values with characters outside printable ASCII, and either restrict Warning member names to Structured Field keys or define how other names are carried.
- **Status:** resolved in the specs on 2026-12-02: `HTTP_WARNING` and `HTTP_WARNING_DATA` send text outside printable ASCII as Display Strings (RFC 9651 section 3.3.8; 7c585b2); by the author's choice, new Base `WARN_MEMBER_NAMES` restricts member names to lowercase ASCII letters, digits, `_` and `-`, starting with a letter, the same in every Protocol; Servers and extensions never produce other names and Clients ignore them (7df0af6; D114).

## S27 `HEAD` and `OPTIONS` on the endpoints

- **Rule:** `HTTP_ENDPOINTS`, `HTTP_ERROR_STATUS`.
- **Problem:** the endpoint table lists only the methods of the operations, and `UNSUPPORTED` maps to `405` for "a method not supported on the endpoint"; but RFC 9110 section 9.1 requires general-purpose servers to support `HEAD` wherever they support `GET`, and `OPTIONS` (and CORS preflight) are common on any API.
- **Interpretation:** the adapter routes only the methods of the table; `HEAD` and `OPTIONS` are `405` with `Allow` (D94). A host that needs them handles them before the fetch handler.
- **Proposal:** state whether `HEAD` is required on the `GET` endpoints (same headers as `GET`, no body) and whether `OPTIONS` answers with `Allow`.
- **Status:** resolved in the specs on 2026-12-02 (6da0b2f): `HTTP_HEAD` (new), as RFC 9110 sections 9.1 and 9.3.2 ask; other methods outside the table fail with `UNSUPPORTED` unless the Server defines them. The adapter now answers `HEAD` and lists it in `Allow` (D94).

## S28 Conditions and `@q` on operations without a Search Query

- **Rule:** `HTTP_CONDITIONS_BY_ID`, `HTTP_CONTROL_PARAMS`.
- **Problem:** conditions are ignored with `CONDITION_IGNORED` only on `/:collection/:id` endpoints, but `POST /:collection` (`create`) and `POST /:collection/:id/clone` have no Search Query either, so the rules do not say what a condition there means; nor what `@q` means on any operation without a Search Query.
- **Interpretation:** on every operation without a Search Query, conditions are `CONDITION_IGNORED` and `@q` is `PARAM_IGNORED`, neither parsed (D95).
- **Proposal:** extend `HTTP_CONDITIONS_BY_ID` to every operation without a Search Query, and say that `@q` there is an ignored Parameter.
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): `HTTP_CONDITIONS_BY_ID` covers every operation without a Search Query, and `@q` there is `PARAM_IGNORED`.

## S29 A control parameter given more than once

- **Rule:** `HTTP_CONTROL_PARAMS`, `HTTP_PARAM_VALUES`.
- **Problem:** a query string may repeat a key (`@limit=10&@limit=20`); UnQuery combines repeated conditions with `and`, but the rules do not say which value of a repeated control parameter counts.
- **Interpretation:** a control parameter or Custom Parameter given twice fails with `INVALID_INPUT` (there is no single value); `@q` given twice is combined with `and`, like conditions (D95).
- **Proposal:** state that a control parameter appears at most once, or which occurrence counts.
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): `HTTP_PARAM_VALUES`, a repeated control or Custom Parameter fails with `INVALID_INPUT`; `@q` values are combined with `and`.

## S30 `NEGOTIATION` for a Resource ID the Data source cannot store

- **Rule:** `HTTP_ERROR_STATUS`, `RES_NO_IDS`.
- **Problem:** the table maps `NEGOTIATION` to `406` for response formats, `415` for request formats and `400` for specification versions, but `RES_NO_IDS` also fails with `NEGOTIATION` when a Resource ID cannot be used, which is none of the three.
- **Interpretation:** every `NEGOTIATION` that is not about a response or request format is `400 Bad Request` (D96).
- **Proposal:** add a catch-all row (`400` for other negotiations) or name the status of `RES_NO_IDS`.
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): the `NEGOTIATION` row maps other negotiations, such as a Resource ID type, to `400`.

## S31 `401 Unauthorized` needs knowledge the adapter does not have

- **Rule:** `HTTP_ERROR_STATUS`.
- **Problem:** `ACCESS_DENIED` is `403`, "or `401` when the Client is not authenticated", but authentication happens in the host (the `authorize` hook sees an opaque `principal`) and `ACCESS_DENIED` carries no member that says whether the Client was authenticated; a `401` also needs a `WWW-Authenticate` field the adapter cannot build.
- **Interpretation:** the adapter answers `403`; a host that authenticates answers `401` itself before the fetch handler (D96).
- **Proposal:** define an error data member (for example `authenticated: false`) or leave `401` to the host explicitly.
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): the rule binds the Server as a whole; the `ACCESS_DENIED` row now names the `WWW-Authenticate` field a `401` needs (RFC 9110 section 15.5.2), which only the part that authenticates can send.

## S32 Extension and custom error codes without a row

- **Rule:** `HTTP_ERROR_STATUS`, `ERROR_PROTOCOL_MAPPING`, `ERROR_CUSTOM_CODES`.
- **Problem:** the Protocol must map every error code of the Base and of the extensions it supports, but namespaced custom codes (`acme.QUOTA_EXCEEDED`) and codes of future extensions have no row, so a Server cannot choose their status.
- **Interpretation:** they are `500 Internal Server Error`, with the code in the Problem Details (D96).
- **Proposal:** say which status unmapped codes take, or let a custom code declare its status.
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): a row for codes a Server defines: the status it chooses for each, or `500`. The adapter chooses none, so it sends `500`.

## S33 Parameter names in Warnings

- **Rule:** `HTTP_WARNING_DATA`, `WARN_DATA`, `HTTP_CONTROL_PARAMS`.
- **Problem:** `PARAM_IGNORED` and `LIMIT_REDUCED` carry the Parameter in `parameter`; the Base names Parameters `limit`, `expectMatch` or `denyUpsert`, while the HTTP Client wrote `@limit`, `Expect-Match` or `If-Match`. The example of section 4.7.2 shows `parameter="@limit"`, but no rule says that `parameter` holds the Protocol's name.
- **Interpretation:** `parameter` holds the name as the Client wrote it in HTTP: `@` plus the name for control and Custom Parameters, the header field name for `Expect-Match` and `If-Match`; a condition key of `CONDITION_IGNORED` stays as written (D98).
- **Proposal:** state in `HTTP_WARNING_DATA` that `parameter` is the HTTP name of the Parameter (query string key or header field name).
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): `HTTP_WARNING_DATA`, `parameter` holds the HTTP name.

## S34 `Location` of a `deleteById`

- **Rule:** `HTTP_LOCATION`.
- **Problem:** "a write operation that targets a single Resource" sends its URL in `Content-Location` or `Location`; read literally, this includes `deleteById`, whose URL names a Resource that no longer exists, and `Location` on a `204` or `200` is not what RFC 9110 section 10.2.2 describes (a redirect target or a created resource).
- **Interpretation:** the literal reading: `deleteById` sends `Location` (`return=minimal`, the default for deletes) or `Content-Location` (`return=representation`, the body being the deleted Resource) (D98).
- **Proposal:** say whether `HTTP_LOCATION` applies to deletes, or limit it to writes that leave the Resource in place.
- **Status:** resolved in the specs on 2026-12-02 (6da0b2f): `HTTP_LOCATION`, deletes send neither field; the adapter, its tests and the vectors follow (D98).

## S35 `Location` and `Content-Location` of `clone` and `create`

- **Rule:** `HTTP_CLONE`, `HTTP_LOCATION`, `HTTP_SUCCESS_STATUS`.
- **Problem:** `HTTP_CLONE` requires `201 Created` "and a `Location` header with the URL of the copy" with no exception, while `HTTP_LOCATION` sends the URL of a single-Resource write in `Content-Location` when the response carries the Resource and in `Location` only otherwise; for a clone with `return=representation` (the default) the two rules disagree. A single-object `create` is also `201 Created`, where RFC 9110 section 15.3.2 expects `Location` for the created resource, but `HTTP_LOCATION` puts its URL in `Content-Location` when the body carries it.
- **Interpretation:** `clone` always sends `Location`, plus `Content-Location` when the body carries the copy (both rules hold); a single-object `create` follows `HTTP_LOCATION` literally: `Content-Location` with the body, `Location` without (D98).
- **Proposal:** state that `201 Created` responses always carry `Location`, and `Content-Location` too when the body is the created Resource, for both `create` and `clone`.
- **Status:** resolved in the specs on 2026-12-02 (6da0b2f): `HTTP_LOCATION`, every `201 Created` carries `Location` (RFC 9110 section 15.3.2), plus `Content-Location` with the body; a single-object `create` now sends both (D98).

## S36 Plain JSON bodies with `$` members

- **Rule:** `HTTP_PLAIN_JSON`, `REPR_PLAIN_JSON`, `REPR_NO_CONVERSION`, `FIELDS_NO_PREFIXES`.
- **Problem:** the caution of HTTP section 4.1 says that in a body labeled `application/json`, objects such as `{ "$date": "..." }` "are plain objects, not dates", which reads as if they were stored as plain objects; but `FIELDS_NO_PREFIXES` forbids Field names starting with `$` (at every depth, D47), so such an object can never be stored by a Base Server: the Client gets `INVALID_INPUT`, not a Resource with a plain object.
- **Interpretation:** the body is read as plain JSON and never decoded (`REPR_PLAIN_JSON`), then the Field `$date` fails `FIELDS_NO_PREFIXES` with `400 INVALID_INPUT`; a Merge Patch introducing it fails with `INVALID_PATCH` (D54). The HTTP vectors (`representation.json`) expect exactly this (D100).
- **Proposal:** say in the caution that such objects are not dates and, being Fields named with `$`, are refused (`FIELDS_NO_PREFIXES`) unless an extension converts them (Schema `SCHEMA_VALUE_CONVERSION`).
- **Status:** resolved in the specs on 2026-12-02: the HTTP caution now follows `FIELDS_NO_PREFIXES` (`$` members of a plain JSON body are refused, except in Fields with `estype`).

## S37 The Client cannot tell the last cursor page from a page without pagination

- **Rule:** `HTTP_PAGINATION_LINKS`, `PAGINATION_CURSOR`.
- **Problem:** "its absence means there is no next page" (cursor `next` link): a Client reads the end of a cursor sequence from a missing `next` link. But the Server sends no `Link` for a page without `@limit` either, and the first request of a cursor sequence has no `@cursor` to tell the Client it is paginating by cursor. A Client that sent neither cannot tell "last page" from "this Server does not paginate by cursor" from the response alone; the Base `nextCursor` (`null` on the last page) has no HTTP header of its own.
- **Interpretation:** the Client reports `meta.nextCursor` as the cursor of the `next` link; `null` when its request carried `@cursor` and the response has no `next` link; absent in any other case (D101).
- **Proposal:** have the Server send a `Link` header with `rel="first"` (or a `Pagination` field) on every paginated page, so absence of `next` is distinguishable, or define a response header that carries Base `META_NEXT_CURSOR` (`null` included).
- **Status:** resolved on 2026-12-02 without a change: a last cursor page and an unpaginated response both have no next page, and the missing `next` link says exactly that (`HTTP_PAGINATION_LINKS`).

## S38 JSON5 in patch bodies

- **Rule:** `HTTP_JSON5_INPUT`, `REPR_JSON`, `HTTP_CONTENT_TYPE`.
- **Problem:** `HTTP_JSON5_INPUT` lets a Server read bodies labeled `application/json` or `application/vnd.ecson+json` as JSON5 and says that "no other media type identifies JSON5", while Base `REPR_JSON` recommends accepting JSON5 input without naming media types. Patches are labeled `application/json-patch+json` or `application/merge-patch+json`, so read literally a JSON5 patch must be refused, although it is JSON input of the same Client and the patch is plain JSON either way.
- **Interpretation:** a Server that accepts JSON5 (`json5`, the default) reads patch bodies of both patch media types as JSON5 too, never decoding typed values (D95, D84); with `json5: false` they are strict JSON. The sentence is read as "no media type of its own identifies JSON5" (there is no `application/json5` label to use). The vector "a JSON5 patch" (`representation.json`) pins it.
- **Proposal:** state whether `HTTP_JSON5_INPUT` covers the `+json` patch media types, or limit JSON5 to Resource bodies explicitly.
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): `HTTP_JSON5_INPUT` lists the two patch media types.

## S39 A write by query that matches nothing

- **Rule:** `HTTP_SUCCESS_STATUS`, `RES_RESOURCES_WRITTEN`, `META_PREFER_STATUS`.
- **Problem:** `HTTP_SUCCESS_STATUS` says a write responds `200 OK` when the response carries Resources and `204 No Content` when it carries none; a `patchByQuery`, `replaceByQuery` or `deleteByQuery` that matches nothing with the `representation` preference returns an empty list, which carries no Resource but is a result, unlike `return=minimal` (no result at all).
- **Interpretation:** "carries none" means no Resources returned at all (`return=minimal`, or deletes without `representation`, `RES_EMPTY`): the empty list of a write by query with `representation` is `200 OK` with `[]`, so the Client reads the same body shape whatever matched (D98). The vectors "a write by query matching nothing ... 200 with []" (`endpoints.json`) pin it.
- **Proposal:** say whether an empty list of written Resources is `200` with `[]` or `204`.
- **Status:** resolved in the specs on 2026-12-02 (7c585b2): `HTTP_SUCCESS_STATUS`, an empty list is `200 OK` with `[]`.

## S40 Returning a generated Correlation ID over MCP

- **Rule:** `MCP_META_TRACEPARENT`, `META_CORRELATION_ID`.
- **Problem:** Base `META_CORRELATION_ID` says that when the Client sends no Correlation ID the Server SHOULD generate one and return it. MCP carries the Correlation ID only as the trace-id of `traceparent`, and a `traceparent` also needs a parent-id (a span ID of the sender) and trace flags, which the CRUD Server does not have. The MCP table of `_meta` keys has no result key for the Correlation ID.
- **Interpretation:** a valid `traceparent` of the request gives the Correlation ID and is echoed in the result `_meta`; without one the Server generates a Correlation ID for its own logs (the engine always has one) but returns none (D103).
- **Proposal:** add a result key `dev.lingodata/crud.correlationId`, or say that the Server returns a `traceparent` of its own span whose trace-id is the generated Correlation ID.
- **Status:** resolved in the specs on 2026-12-02 (e0cfe38): `MCP_META_TRACEPARENT`, without a valid `traceparent` the Server returns its own, with the generated Correlation ID; the adapter does so for every result of the engine (D103).

## S41 MCP results of a Server without ECSON

- **Rule:** `MCP_RESULT_STRUCTURED`, `MCP_ARGS_ECSON`, `META_RES_FALLBACK`.
- **Problem:** the note of MCP section 2.1 says that results are sent in ECSON, citing Base `META_RES_FALLBACK`, but that rule picks ECSON only when the Server supports it and plain JSON otherwise. `MCP_RESULT_STRUCTURED` says the text item holds the value "serialized as ECSON", which a Server whose only Resource Representation is plain JSON does not produce.
- **Interpretation:** MCP has no negotiation, so the result follows `META_RES_FALLBACK`: ECSON when the Server supports it, the plain JSON form (ECSON section 5.3) in `structuredContent` and in the text item otherwise. Arguments are still read as ECSON (`MCP_ARGS_ECSON` has no such condition) (D103).
- **Proposal:** say in `MCP_RESULT_STRUCTURED` that the value is in the Representation `META_RES_FALLBACK` chooses, or require ECSON output from Servers that implement the MCP specification.
- **Status:** resolved in the specs on 2026-12-02 (e0cfe38): `MCP_RESULT_STRUCTURED` and the note of section 2.1 follow `META_RES_FALLBACK`.

## S42 Typed values in patches: MCP decodes them, HTTP does not

- **Rule:** `MCP_ARGS_ECSON`, `HTTP_CONTENT_TYPE`, `SUB_JSON_PATCH`, `SUB_MERGE_PATCH`.
- **Problem:** `MCP_ARGS_ECSON` reads patches as ECSON, so `{ "at": { "$date": "2026-11-06T12:00:00.000Z" } }` as a Merge Patch writes a date. Over HTTP a patch is labeled `application/merge-patch+json` or `application/json-patch+json`, plain JSON media types, so the same document writes an object with a `$date` member (D95, D84). The same operation stores different values depending on the Protocol, and an HTTP Client has no way to write a typed value with a patch.
- **Interpretation:** each Protocol as written: MCP decodes the Merge Patch document and the `value` members of JSON Patch operations with the Server's codec; HTTP never decodes patches (D103).
- **Proposal:** define an ECSON flavour of the patch media types for HTTP (for example a `profile` or an ECSON-labeled patch type), or state in Base section 4.4 whether patch values are read in the Representation of the Input, so both Protocols agree.
- **Status:** resolved in the specs on 2026-12-02 by the author's choice (7df0af6, 5431347): new HTTP `HTTP_PATCH_ECSON`, two optional media types, `application/vnd.ecson.json-patch+json` and `application/vnd.ecson.merge-patch+json`, read as ECSON as in MCP; the plain patch types stay plain JSON and MCP is unchanged (`MCP_ARGS_ECSON`). The HTTP adapter and client support them (D115).

## S43 The Base example of an MCP error contradicts the MCP specification

- **Rule:** `ERROR_PROTOCOL_MAPPING`, `MCP_ERROR_TOOL_RESULT`, `MCP_ERROR_PROTOCOL`.
- **Problem:** the example after the error rules of Base section 3.4.4 says a missing Resource is reported over MCP "with a JSON-RPC error whose data carries the same object, without `status`". The MCP specification says the opposite: a failed CRUD operation is a tool execution error (a tool result with `isError: true` and the Problem Details object in `structuredContent`, `MCP_ERROR_TOOL_RESULT`), and JSON-RPC errors are used only for errors MCP itself defines (`MCP_ERROR_PROTOCOL`).
- **Interpretation:** the MCP specification decides, since `ERROR_PROTOCOL_MAPPING` leaves the mapping to each Protocol specification: every Base error code is a tool result with `isError: true` (D103, vectors `vectors/mcp/errors.json`).
- **Proposal:** change the Base example to "over MCP, with a tool result whose `isError` is true and whose `structuredContent` carries the same object, without `status`".
- **Status:** resolved in the specs on 2026-12-02 (5003635): the Base example now describes the tool result.

## S44 The client side of the MCP extension

- **Rule:** `MCP_EXTENSION_ID`, `MCP_META_KEYS`.
- **Problem:** MCP `2026-07-28` negotiates extensions through capabilities on both sides: the server lists them in `server/discover`, the client in `io.modelcontextprotocol/clientCapabilities` on each request, and "if one party supports an extension but the other does not, the supporting party MUST either revert to core protocol behavior or reject the request". `MCP_EXTENSION_ID` says only what the Server advertises; it does not say whether a Client should declare `dev.lingodata/crud`, nor what a Server does with `dev.lingodata/crud.*` request keys or with the tools when the Client does not declare it.
- **Interpretation:** the Server never requires the Client to declare the extension: the tools and the `dev.lingodata/crud.*` request keys work for every MCP client, as the rationale of section 2.2 wants ("usable by any MCP client"), and the result keys are sent to every Client (D105, D103).
- **Proposal:** state in section 1.3 that Clients MAY declare `dev.lingodata/crud` (with `{}`) in their capabilities, that Servers MUST NOT require it, and that its fallback is the same behaviour, since the core protocol already carries everything the mapping needs.
- **Status:** resolved in the specs on 2026-12-02 (e0cfe38): `MCP_EXTENSION_ID`, Clients MAY declare the extension and Servers MUST NOT require it.

## S45 No nesting limit for Resources

- **Rule:** `REPR_JSON`, `REPR_ECSON`, `SUB_RESOURCES_CREATE`, `SUB_RESOURCE_REPLACE`, `SUB_JSON_PATCH`, `SUB_MERGE_PATCH`.
- **Problem:** ECSON limits the nesting of a tree (`DEPTH_LIMIT`, 1000 levels by default), but the Base says nothing about how deep a Resource may nest. A Server can read a Resource (or produce one with a patch) that it cannot send back: the list a `list` operation answers adds one level, so a Resource of 1000 levels is read but every unfiltered `list` of its Collection fails afterwards. No rule names the error for a Resource that is valid input but cannot be represented.
- **Interpretation:** the Server refuses, before any write, a Resource it could not represent inside a list (999 levels with the default ECSON limit), with `INVALID_INPUT` and rule `REPR_JSON`, plus `ecsonCode: "DEPTH_LIMIT"`; bodies and patches deeper than the ECSON limit are refused while they are read (D108).
- **Proposal:** add to section 3.1.4 that a Server MAY limit the nesting depth of Resources, MUST refuse a write whose Resource exceeds it with `INVALID_INPUT` before writing, and MUST NOT store a Resource it cannot return in every Output that may carry it.
- **Status:** resolved in the specs on 2026-12-02: `REPR_DEPTH_LIMIT` (a Server MAY limit nesting, as ECSON `DEPTH_LIMIT`; writes over the limit fail with `INVALID_INPUT` before writing).

## S46 Status values that collide with event names

- **Rule:** `META_STATUS`, `META_STATUS_EVENT`, `META_EVENT_CREATED`, `META_EVENT_UPDATED`.
- **Problem:** a status change records "an event named after the new status, replacing any previous event of that name". Nothing restricts the status values: a status `created` or `updated` would replace events that META_EVENT_CREATED says "MUST NOT change afterwards", and a status that is not a valid Field name (`""`, `$x`, `@x`) would create a member `_meta.events` cannot hold under FIELDS_NAMES and FIELDS_NO_PREFIXES.
- **Interpretation:** a status must be a valid Field name other than `created` and `updated`, else `INVALID_INPUT` (`INVALID_PATCH` from a patch), rule META_STATUS (D123).
- **Proposal:** add to META_STATUS that a status is a valid Field name and is neither `created` nor `updated`, failing with `INVALID_INPUT` otherwise.
- **Status:** resolved in the specs on 2026-12-06 (3a44ec8): `META_STATUS`, a status is a valid Field name other than `created` and `updated` (`INVALID_INPUT`, `INVALID_PATCH` from a patch), set on every write that carries a Resource or a patch.

## S47 One strong `ETag` for every Representation and Projection

- **Rule:** `HTTP_META_ETAG`, `META_DOC_HASH`, `HTTP_VARY_ACCEPT`.
- **Problem:** HTTP_META_ETAG makes `ETag` the strong entity tag of `_meta.hash`, which is computed over the ECSON canonical form whatever the negotiated Representation. RFC 9110 section 8.8.1 says a strong validator changes with any change to the selected representation's data, and different representations of one resource (ECSON and plain JSON, or a response with `@fields`) are different data with the same tag. Caches that compare strong tags across `Accept` values or byte ranges could mix them up.
- **Interpretation:** as written: the strong tag of the hash for every Representation and Projection of a single-Resource response, with `Vary: Accept` (D125). `If-None-Match` uses the weak comparison, which RFC 9110 allows for it.
- **Proposal:** either say the tag identifies the Resource content and not the representation bytes (a weak tag, `W/"<hash>"`, would be the HTTP way), or keep it strong and state the deviation in a note.
- **Status:** resolved in the specs on 2026-12-07 (5dfac48), author's choice: `HTTP_META_ETAG`, one strong entity tag per representation, `"<hash>.<suffix>"` (`e`, `j` or `s`, plus the CRC-32 of `@fields`), none with `@expand`; `HTTP_META_IF_MATCH` and `HTTP_META_IF_NONE_MATCH` ignore the suffix (D180).

## S48 `If-Match` with entity tags on a Server without Metadata

- **Rule:** `HTTP_META_IF_MATCH`, `HTTP_IF_MATCH_MISSING`, `HTTP_DENY_UPSERT`.
- **Problem:** without the Metadata extension a Server has no entity tags, but a Client may still send `If-Match: "abc"`. RFC 9110 section 13.1.1 says an origin server MUST NOT perform the method when no current representation matches; HTTP section 4.6 only applies with Metadata, so the specification does not say whether such a Server ignores the field (and writes) or fails with 412.
- **Interpretation:** ignored, as before (D95): section 4.6 applies only with Metadata, and the Base defines no condition on entity tags. HTTP_IF_MATCH_MISSING ("an `If-Match` with an entity tag on a Resource that does not exist") is applied only with Metadata too.
- **Proposal:** state in section 4.8 what a Server without Metadata does with `If-Match` other than `*`; failing with 412 is the RFC 9110 reading and safer for Clients that expect the condition to hold.
- **Status:** resolved in the specs on 2026-12-06 (5314656): `HTTP_IF_MATCH_NO_TAGS` (new), without entity tags a write whose `If-Match` is not `*` fails with `412` `PRECONDITION_FAILED` (RFC 9110 sections 13.1.1 and 13.2.2); the adapter changed: the tag was ignored before.

## S49 Which `_meta` members each operation may write

- **Rule:** `META_SERVER_MANAGED`, `META_EVENT_COMMENTS`, `META_STATUS`, `META_ANCESTOR`, `META_ORIGIN`.
- **Problem:** META_SERVER_MANAGED lists the writable members (`status`, `ancestor`, `origin`, and `reason` and `comments` "of the current event") but other rules narrow them per operation: META_STATUS says set on `create`, change with `patch` (not `replace`); META_ANCESTOR and META_ORIGIN say "on `create`". "The current event" is not defined (for a status change two events are recorded), nor where the Client sends `reason` and `comments`, nor whether a Client that sends back the stored `_meta` (a read followed by a replacement) "sent values".
- **Interpretation:** D118: a member is sent when it differs from the stored (or source) value; `status` writable on every write with a Resource or patch, `replace` included; provenance on `create` and upserts; `reason` and `comments` in `_meta.events.<name>` of each event the write records.
- **Proposal:** define "sent" (a value different from the stored one), name the place of `reason` and `comments` (`_meta.events.<name>`), and list per operation the writable members.
- **Status:** resolved in the specs on 2026-12-06 (3a44ec8): `META_SERVER_MANAGED` defines a sent member and lists the writable ones (`status` on every write with a Resource or a patch, `ancestor` and `origin` on `create` and upserts, `reason` and `comments` in `_meta.events.<name>`); `META_STATUS`, `META_ANCESTOR` and `META_ORIGIN` follow.

## S50 An expected hash on writes by query

- **Rule:** `META_DOC_CONDITIONAL`, `HTTP_META_IF_MATCH`, `MCP_ARGS_PRECONDITIONS`.
- **Problem:** META_DOC_CONDITIONAL speaks of "the current Resource"; HTTP_META_IF_MATCH says "write operations" and MCP declares `ifMatch` on `crud.patch`, `crud.replace` and `crud.delete`, which also take a `query`. Nothing says what an expected hash means for a write that matches several Resources, nor whether a missing Resource fails outside HTTP.
- **Interpretation:** every matched Resource must have the expected hash (or one of a list), checked before any write; nothing matched writes nothing; a missing Resource fails with `PRECONDITION_FAILED` in every Protocol (D120).
- **Proposal:** state the ByQuery meaning in META_DOC_CONDITIONAL, or restrict the expected hash to operations by ID.
- **Status:** resolved in the specs on 2026-12-06 (3a44ec8): `META_DOC_CONDITIONAL`, in a write by query every matched Resource must have the expected hash, checked before any write; a missing Resource fails with `PRECONDITION_FAILED` in every Protocol.

## S51 What a write that changes the Resource is, and the `_meta` of a clone

- **Rule:** `META_DOC_VERSION`, `META_EVENT_UPDATED`, `META_ANCESTOR`, Base `RES_CLONE`.
- **Problem:** the version and the `updated` event follow "every write that changes the Resource", but a patch or replacement may leave the content as it was (Base counts it as modified, D74 d), and a status change changes only `_meta`. For `clone`, Base copies the Resource and META_ANCESTOR sets `ancestor`, but nothing says whether the copy keeps the source's version, events, status and origin.
- **Interpretation:** a change is a different content (without `_id` and `_meta`) or status; an unchanged write keeps `_meta` (D121). A clone gets a new `_meta`: version 1, a `created` event, `ancestor`, nothing else of the source's (D122).
- **Proposal:** define the change in META_DOC_VERSION and list what the copy's `_meta` holds in META_ANCESTOR.
- **Status:** resolved in the specs on 2026-12-06 (3a44ec8): `META_DOC_VERSION` defines a change, `META_EVENT_UPDATED` keeps `_meta` on an unchanged write, `META_ANCESTOR` lists what the `_meta` of a clone holds.

## S52 An Expand Parameter item that names no relationship

- **Rule:** `REL_EXPAND`, `REL_EXPAND_EXTERNAL`.
- **Problem:** REL_EXPAND speaks of "a field list of relationship Fields", and REL_EXPAND_EXTERNAL gives a Warning for external relationships, but nothing says what a listed Field that is absent, or that holds something other than a reference (a string, a plain object), means. Without a schema a Field can be a relationship in one Resource and not in another (Base section 2.5), so the Server cannot know it in advance.
- **Interpretation:** such an item expands nothing and raises nothing, Resource by Resource (D132). A path through plain objects (`shipping.address`) and arrays of objects (`lines.product`) reaches the references inside them.
- **Proposal:** say it in REL_EXPAND, or define a Warning (`EXPAND_IGNORED` with a reason) for items that reach no relationship in any Resource of the Result.
- **Status:** resolved in the specs on 2026-12-06 (fff42cc): `REL_EXPAND_REACH` (new), an item that reaches no reference in a Resource expands nothing and raises nothing, Resource by Resource.

## S53 Expansion of an array with internal and external references

- **Rule:** `REL_EXPAND`, `REL_EXPAND_EXTERNAL`, `REL_EXTERNAL`.
- **Problem:** REL_EXTERNAL allows arrays that combine forms, and the specification's example has one (`related`). REL_EXPAND expands internal relationships and REL_EXPAND_EXTERNAL forbids expanding external ones, but a Field that holds both is neither.
- **Interpretation:** the collection objects of the array are expanded, the other items are left as they are, and the Field is reported once with `EXPAND_IGNORED` (D132).
- **Proposal:** state the per-item reading in REL_EXPAND_EXTERNAL.
- **Status:** resolved in the specs on 2026-12-06 (fff42cc): `REL_EXPAND_EXTERNAL`, arrays that mix forms are read item by item and the Field is reported once.

## S54 The `-` modifier in the Expand Parameter

- **Rule:** `REL_EXPAND`, Base `FIELD_LIST_TEXT`.
- **Problem:** the Expand Parameter is a field list (Base section 3.3.1), whose items may carry the `-` modifier (omit, for projection; descending, for sorting). Nothing gives it a meaning for expansion.
- **Interpretation:** an item with the modifier fails with `INVALID_INPUT`, rule REL_EXPAND, before anything is read (principle 5: fail rather than guess; D130).
- **Proposal:** say in REL_EXPAND that items have no modifier and that one fails with `INVALID_INPUT`.
- **Status:** resolved in the specs on 2026-12-06 (fff42cc): `REL_EXPAND`, an item with the `-` modifier fails with `INVALID_INPUT` before anything is read.

## S55 Access to the Collections read by expansion and validation

- **Rule:** `REL_EXPAND`, `REL_VALIDATE`.
- **Problem:** expanding a relationship, or validating one on a write, reads Resources of another Collection that the Client did not ask for. Nothing says whether the Server must check that the Client may read them, nor what happens when it may not; a `data` filled anyway would leak them, and a `null` would claim they do not exist.
- **Interpretation:** each referenced Resource is authorized as a `get` of the Client; a refusal fails the whole operation with `ACCESS_DENIED` (D129).
- **Proposal:** require in REL_EXPAND and REL_VALIDATE that referenced Resources be read with the Client's permissions, and choose the outcome of a refusal (failure, or `data: null` with a dedicated Warning).
- **Status:** resolved in the specs on 2026-12-06 (fff42cc): `REL_EXPAND` and `REL_VALIDATE`, referenced Resources are read with the Client's permissions, as a `get`; a refusal fails the whole operation with `ACCESS_DENIED`.

## S56 Expansion and the Projection Parameter

- **Rule:** `REL_EXPAND`, Base `PARAM_PROJECTION`.
- **Problem:** nothing says how the Expand Parameter and the Projection Parameter combine: whether a Projection path can reach into `data` (`author.name`), whether expanded Resources are projected, and what happens to a listed relationship the Projection leaves out.
- **Interpretation:** the Projection applies to the outer Resource, after expansion; a reference is a value, so it is kept or dropped whole (a path into it, `author.name`, drops it), and expanded Resources are not projected; a relationship the Projection leaves out is neither expanded nor reported (D132).
- **Proposal:** state the order and say whether Projection paths reach into `data`.
- **Status:** resolved in the specs on 2026-12-06 (fff42cc): `REL_EXPAND_PROJECTION` (new), Projection applies to the outer Resource after expansion, a reference is kept or dropped whole, expanded Resources are not projected.

## S57 What the integrity check covers

- **Rule:** `REL_VALIDATE`, `REL_INTERNAL`.
- **Problem:** REL_VALIDATE lets the Server check "that internal relationships refer to existing Resources" on writes, but a patch or a clone carries every relationship of the stored Resource, some of which may point to Resources deleted since (the extension defines nothing on deletion). Checking them all would make unrelated writes fail. REL_INTERNAL also leaves open what the Server checks of a collection object besides its form.
- **Interpretation:** only the collection objects a write introduces (absent from the previous state and from the clone source, compared without `data`) are checked: their `collection` must be a Collection Slug and their IDs valid string Resource IDs (Base `ID_STRING`), and, with the check on, the Resources must exist. Resources of the same `create` do not see each other (D131).
- **Proposal:** say in REL_VALIDATE that it applies to the relationships a write introduces, and in REL_INTERNAL what makes a collection object invalid.
- **Status:** resolved in the specs on 2026-12-06 (fff42cc): `REL_INTERNAL` (a collection object a write introduces must name a Collection Slug with valid string IDs) and `REL_VALIDATE` (only introduced references are checked; Resources of one `create` do not see each other).

## S58 A size limit for nested expansion

- **Rule:** `REL_EXPAND_NESTED`.
- **Problem:** REL_EXPAND_NESTED lets the Server limit the depth of nested expansion, but depth alone does not bound the Result: each expanded Resource can hold many references (`ids`), so a few levels multiply (a list of 80 IDs expanded three levels deep places 512000 Resources). Nothing lets the Server bound the size, nor says how to report it.
- **Interpretation:** the Server bounds the Resources nested expansion places in one Result (`maxExpanded`); a level that would go beyond is not expanded and is reported with `EXPAND_DEPTH_LIMITED`, `field` (D137).
- **Proposal:** let REL_EXPAND_NESTED limit the size too, with the same Warning or a dedicated code (`EXPAND_SIZE_LIMITED`).
- **Status:** resolved in the specs on 2026-12-06 (fff42cc): `REL_EXPAND_NESTED` and the `EXPAND_DEPTH_LIMITED` row, a Server may also bound the Resources of a nested expansion; a level beyond a depth or size limit is reported with `EXPAND_DEPTH_LIMITED`.

## S59 Boolean schemas and SCHEMA_ID_FIELD

- **Rule:** Schema `SCHEMA_RESOURCE_FIELDS`, `SCHEMA_ID_FIELD`.
- **Problem:** SCHEMA_RESOURCE_FIELDS lets `schema` be "an object or a boolean", but SCHEMA_ID_FIELD requires every written schema to describe `_id` with an explicit type and to fail with `INVALID_INPUT` when it does not. A boolean schema (`true`, `false`) describes no Field, so it can never be written.
- **Interpretation:** a boolean schema is refused with `INVALID_INPUT`, rule SCHEMA_ID_FIELD (D142); `schema: null` stays the Server's placeholder, never a written value (D141).
- **Proposal:** remove the boolean from SCHEMA_RESOURCE_FIELDS, or exempt boolean schemas from SCHEMA_ID_FIELD and say what `true` and `false` mean for the Collection (`false` would refuse every write).
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_RESOURCE_FIELDS`, `schema` is an object, since `SCHEMA_ID_FIELD` makes a boolean schema impossible to write; `null` is only the `SCHEMA_NULL` placeholder.

## S60 What "describe `_id` with an explicit type" checks

- **Rule:** Schema `SCHEMA_ID_FIELD`.
- **Problem:** JSON Schema can describe `_id` in many places (`properties`, `patternProperties`, `allOf`, `$ref`, `if`/`then`) and constrain it without `type` (`const`, `enum`, `estype`). The rule does not say where the description must be, nor which keywords count as an explicit type, so two Servers can accept different schemas.
- **Interpretation:** the top-level `properties._id` must be an object with a `type` keyword; nothing else is followed (D142).
- **Proposal:** state the check in the rule: for example "the top-level `properties` MUST describe `_id` with `type`".
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_ID_FIELD`, the top-level `properties._id` must be an object with `type`; nothing else is followed.

## S61 Operations on a SCHEMA_NULL Resource

- **Rule:** Schema `SCHEMA_NULL`, `SCHEMA_CREATE_NULL`, `SCHEMA_DELETE`, `SCHEMA_VERSION`; Base `RES_CONFLICT`, `UPSERT_RESULT`, Metadata `META_EVENT_CREATED`.
- **Problem:** the placeholder `{ _id, schema: null }` is a Resource the Client reads but the Server stores nothing for. SCHEMA_CREATE_NULL says only that `create` over it is accepted. Nothing says whether `clone` onto it is a conflict, whether `replace` and `patch` of it are upserts (`upserted`) and which version and events the first stored schema gets, nor whether deleting it succeeds (it exists for the Client) or is `NOT_FOUND` (nothing is stored).
- **Interpretation:** `create` and `clone` onto a placeholder are not conflicts; `replaceById` and `patchById` of it write the first version, `upserted` false, `_meta.version` 1 and the `created` event; `deleteById` of it succeeds, stores nothing and counts one removal; it still reads as the placeholder afterwards (D138, D145).
- **Proposal:** state in SCHEMA_NULL that the placeholder behaves as a Resource for reads, `replace`, `patch` and `delete`, and that writing over it creates the first version.
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_NULL`, the placeholder behaves as a Resource for reads, `create`, `clone`, `replace`, `patch` and `delete`; writing over it creates the first version.

## S62 Which Collections `list` on `@schema` returns

- **Rule:** Schema `SCHEMA_LIST_ALL`, `SCHEMA_COLLECTION`; Base `COLLECTION_SLUG`.
- **Problem:** SCHEMA_LIST_ALL asks for a schema Resource "for every Collection of the API". A Data source also holds Collections that are not Collections of the API (system Collections such as `@schema` itself, when it is the system storage), and a stored schema can outlive its Collection when the Collection is dropped outside the API. Nothing says whether either is listed.
- **Interpretation:** names of the Data source that are not Slugs are left out, so `@schema` never lists itself; a stored schema is listed even when its Collection no longer exists, since it is a stored Resource (D140, D150).
- **Proposal:** say that only Slugs are listed, and either list stored schemas of missing Collections or require that they be removed with the Collection.
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_LIST_ALL`, only Slugs are listed, and stored schemas of missing Collections are listed.

## S63 The "Derive" Parameter on another Collection in HTTP

- **Rule:** HTTP `HTTP_SCHEMA_DERIVE`; MCP `MCP_SCHEMA_DERIVE`; Base `PARAM_IGNORED`.
- **Problem:** MCP_SCHEMA_DERIVE requires `INVALID_INPUT` when `derive` is sent with a Collection other than `@schema`. HTTP_SCHEMA_DERIVE says only how `@derive` is sent, so on another Collection the Base rule for an unknown Parameter applies (`PARAM_IGNORED`). The same request fails over MCP and succeeds with a Warning over HTTP.
- **Interpretation:** the engine and HTTP report `PARAM_IGNORED` (named `@derive` in HTTP); MCP fails with `INVALID_INPUT`, also for `derive: false`, since the rule says "sent" (D146, D151, D152).
- **Proposal:** choose one behaviour for both Protocols, in the Schema extension (for example in SCHEMA_DERIVE).
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_DERIVE_COLLECTION` (new), `derive` with another Collection fails with `INVALID_INPUT` in every Protocol, `false` included; `HTTP_SCHEMA_DERIVE` and `MCP_SCHEMA_DERIVE` refer to it; the engine changed: HTTP reported `PARAM_IGNORED` before.

## S64 What a lenient write stores for a value it cannot convert

- **Rule:** Schema `SCHEMA_LENIENT`, `SCHEMA_VALUE_CONVERSION`.
- **Problem:** SCHEMA_VALUE_CONVERSION treats a value that cannot be converted as not conforming, and SCHEMA_LENIENT writes a non-conforming Resource. Nothing says what is stored for that value (as received, `null`, or nothing), nor whether the other values of the Resource are still converted.
- **Interpretation:** each value that cannot be converted is stored as received, the others converted (D147); the Field names of what is stored are then checked as usual, so an unconverted `{ "$date": "bad" }` from a plain JSON body is still `FIELDS_NO_PREFIXES`.
- **Proposal:** state it in SCHEMA_LENIENT.
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_LENIENT`, a value that cannot be converted is stored as received, the others converted.

## S65 `refCollection` and the ECSON form of a reference

- **Rule:** Schema `SCHEMA_REF_COLLECTION`, `SCHEMA_ESTYPE_VALIDATE`; ESType `COMPILE_PLAIN_BRANCH`.
- **Problem:** SCHEMA_REF_COLLECTION requires that every internal reference in the Field point to the Collection of `refCollection`. Validation runs on the compiled schema, where the declared keywords, `refCollection` among them, sit in the plain branch only; a reference sent in ECSON form (`{ "$rel": ... }`) matches the ECSON branch, so the validator never checks its Collection.
- **Interpretation:** after conversion, a second pass validates the plain form of every reference against the compiled schema and adds the `refCollection` units the first pass missed (D147).
- **Proposal:** say in SCHEMA_REF_COLLECTION that the check applies to the converted value, or have ESType compile `refCollection` into both branches.
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_REF_COLLECTION` and `SCHEMA_ESTYPE_VALIDATE`, a reference in either form must point to `refCollection`.

## S66 `keywordLocation` of a conversion failure

- **Rule:** Schema `SCHEMA_VIOLATION_DETAILS`, `SCHEMA_VALUE_CONVERSION`, `SCHEMA_VALUE_NO_ESTYPE`.
- **Problem:** SCHEMA_VIOLATION_DETAILS describes violations as output units whose `keywordLocation` refers to the compiled schema. A value that passes validation but cannot be converted fails no keyword of the compiled schema, so it has no natural `keywordLocation`.
- **Interpretation:** the location of the subschema with `estype` reached from the instance path, plus `/estype` (`/dbType` for a `dbType` conversion); when the path goes through `$ref` or `anyOf`, the last subschema reached (D147).
- **Proposal:** define the `keywordLocation` of a conversion failure in SCHEMA_VIOLATION_DETAILS.
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_VIOLATION_DETAILS`, the `keywordLocation` of a conversion failure.

## S67 What "each violation" counts

- **Rule:** Schema `SCHEMA_LENIENT`, `SCHEMA_VIOLATION_DETAILS`.
- **Problem:** SCHEMA_LENIENT asks for a `SCHEMA_VIOLATION` Warning "for each violation", and SCHEMA_VIOLATION_DETAILS describes violations as units of the `basic` output format. That format also lists the units of applicators (`/oneOf`, `/allOf`) above the failing keyword, and the compiled form of a Field with `estype` adds the units of both of its branches, so one wrong value gives several units. Nothing says whether each unit is a violation.
- **Interpretation:** one Warning per unit, as the validator reports it, duplicates removed (D143, D147).
- **Proposal:** say which units are violations (all of them, or the leaf units only).
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_VIOLATION_DETAILS` and `SCHEMA_LENIENT`, each `basic` output unit is a violation, one Warning per unit, duplicates removed.

## S68 SCHEMA_ESTYPE_TYPE's rationale and SCHEMA_VALUE_CONVERSION

- **Rule:** Schema `SCHEMA_ESTYPE_TYPE`, `SCHEMA_VALUE_CONVERSION`.
- **Problem:** the rationale of SCHEMA_ESTYPE_TYPE says that `{ "estype": "rel", "refCollection": "companies" }` without `type` "accepts any plain JSON value, such as `123`". The validator does accept it, but SCHEMA_VALUE_CONVERSION then requires converting the value to a reference and treating a value that cannot be converted as not conforming; `123` cannot be converted, so the Field does not accept it after all.
- **Interpretation:** `123` passes validation and fails conversion: a violation at `.../estype`, refused by a strict schema and reported by a lenient one (D147, D150).
- **Proposal:** reword the rationale: without `type`, any plain JSON value passes validation, and the values that cannot be converted are caught only by the conversion.
- **Status:** resolved in the specs on 2026-12-06 (61d083f): the rationale of `SCHEMA_ESTYPE_TYPE` now agrees with `SCHEMA_VALUE_CONVERSION`.

## S69 `-0`, `NaN` and `Infinity` against `type: "number"`

- **Rule:** Schema `SCHEMA_ESTYPE_VALIDATE`, `SCHEMA_VALIDATE_WRITES`; ECSON number forms.
- **Problem:** values are validated "as received" in their JSON form. `NaN`, `Infinity` and `-Infinity` have no JSON number, and ECSON writes them, and `-0`, as `{ "$number": ... }`, an object. A schema with `type: "number"` therefore refuses them, although they are JavaScript numbers; nothing says whether that is intended.
- **Interpretation:** they are validated in their ECSON form, so they fail `type: "number"`; a `-0` in a plain JSON body, read as the number `-0`, is validated in its ECSON form too (D147).
- **Proposal:** say how numbers without a JSON form are validated (in ESType or in SCHEMA_ESTYPE_VALIDATE).
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_ESTYPE_VALIDATE`, values are validated in their ECSON form, so `NaN`, `Infinity`, `-Infinity` and `-0` fail `type: "number"`.

## S70 JSON Schema keywords that start with `$` in ECSON

- **Rule:** Schema `SCHEMA_RESOURCE_FIELDS`, `SCHEMA_DERIVE_EXPLICIT`; Base `FIELDS_NO_PREFIXES`; ECSON escape convention.
- **Problem:** the keywords `$schema`, `$id`, `$ref`, `$defs`, `$anchor` and `$dynamicRef` start with `$`. In an ECSON body such keys must be escaped (`$$ref`), and an unescaped single-member object such as `{ "$ref": "#/x" }` or `{ "$defs": { ... } }` decodes to an unknown tag, not to an object; a schema read as ECSON comes back with `$$` keys. Base FIELDS_NO_PREFIXES would also refuse those names inside a Resource. Nothing in the Schema extension says how the `schema` Field travels in ECSON, so a schema written as ECSON may not be "stored as sent".
- **Interpretation:** the `schema` value is exempt from FIELDS_NO_PREFIXES and normalized to a JSON tree: an unknown tag becomes its single-member object, plain objects keep their keys, and ECSON responses escape them as ECSON requires; a schema sent as plain JSON or as ECSON is stored and returned as sent (D141).
- **Proposal:** state that `schema` holds a JSON value whose keys follow the ECSON escape convention in ECSON bodies, and that FIELDS_NO_PREFIXES does not apply inside it.
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_JSON_TREE` (new), the `schema` value is a JSON tree exempt from `FIELDS_NO_PREFIXES`, stored and returned as sent.

## S71 SCHEMA_COLLECTION_MISSING for `patch` and `delete`

- **Rule:** Schema `SCHEMA_COLLECTION_MISSING`; Base `RES_MATCHING_REQUIRED`.
- **Problem:** SCHEMA_COLLECTION_MISSING requires `NOT_FOUND` with target `collection` for any schema write for a Collection that does not exist. `patchById` and `deleteById` of `@schema/<x>` need an existing Resource (RES_MATCHING_REQUIRED), and for a Collection that does not exist there is none, not even the SCHEMA_NULL placeholder, so they fail as for any missing Resource, with target `resource`.
- **Interpretation:** `create`, `clone` and `replace` fail with target `collection` (SCHEMA_COLLECTION_MISSING); `patchById` and `deleteById` with target `resource` (RES_MATCHING_REQUIRED) (D145).
- **Proposal:** say which operations SCHEMA_COLLECTION_MISSING covers, or which target `patch` and `delete` give.
- **Status:** resolved in the specs on 2026-12-06 (61d083f): `SCHEMA_COLLECTION_MISSING` covers `create`, `clone` and `replace`; `patchById` and `deleteById` fail as for any missing Resource.

## S72 VIEW_TEMPLATE_OBJECT with a parameter that has no value

- **Rule:** Views `VIEW_TEMPLATE_OBJECT`, `VIEW_PARAMS`.
- **Problem:** VIEW_TEMPLATE_OBJECT replaces each string that is exactly an interpolation tag with "the parameter value with its type". An optional parameter without `default` that the Client omits has no value, and an object query has no sections to leave the member out, so nothing says what replaces the tag: the string itself, `null`, a missing member, or a failure.
- **Interpretation:** a tag whose value is missing fails the execution with `INVALID_INPUT`, rule VIEW_TEMPLATE_OBJECT, `data.parameter`; a `null` value is inserted as JSON `null`, since it is a value with a type (D159).
- **Proposal:** say in VIEW_TEMPLATE_OBJECT what a tag without a value gives (for example, the member is removed, or the execution fails), or require a `default` for every optional parameter used in an object query.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_TEMPLATE_OBJECT`, a tag without a value fails with `INVALID_INPUT`; `null` is inserted as JSON `null`.

## S73 `null` and missing values in interpolations

- **Rule:** Views `VIEW_TEMPLATE`, `VIEW_TEMPLATE_ENCODING`.
- **Problem:** VIEW_TEMPLATE_ENCODING requires every interpolation tag to insert the value encoded for the query format, and `null` has an encoding in every format (`null` in JSON, `NULL` in SQL). Mustache inserts nothing for a missing or `null` value. The two readings give different queries (`year = ` against `year = NULL`), and the rule does not say which applies.
- **Interpretation:** as Mustache: a missing or `null` value interpolates nothing, and the encoder is never called with it (D158); a template that needs the value guards it with a section.
- **Proposal:** say in VIEW_TEMPLATE that a missing or `null` value inserts nothing, as the Mustache specification defines, or that `null` is encoded like any value.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_TEMPLATE`, a missing or `null` value interpolates nothing, as Mustache defines.

## S74 Object queries in a native format

- **Rule:** Views `VIEW_TEMPLATE_OBJECT`, `VIEW_QUERY`, `VIEW_TEMPLATE_ENCODING`.
- **Problem:** VIEW_QUERY lets `query` be a native query of the Data source, and a native format can be JSON (a MongoDB aggregation pipeline), so `query` can be an object in a native format. VIEW_TEMPLATE_OBJECT is written for the UnQuery JSON syntax only, and VIEW_TEMPLATE applies only to strings, so nothing says how parameters reach an object query in a native format.
- **Interpretation:** the exact-tag rule of VIEW_TEMPLATE_OBJECT applies to object queries in any format: each string that is exactly a tag is replaced by the value with its type, which the Data source receives as a value, never as text (D159).
- **Proposal:** extend VIEW_TEMPLATE_OBJECT to object queries in any format.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_TEMPLATE_OBJECT` applies to object queries in any format.

## S75 The View's own `sort` over a native query the Data source cannot sort

- **Rule:** Views `VIEW_SORT_FIELDS`, `VIEW_COMBO_SORT`, `VIEW_COMBO_UNSUPPORTED`.
- **Problem:** VIEW_COMBO_UNSUPPORTED covers a Sorting Parameter the Client sends that the Server cannot combine with the View. A View may have its own `sort` over a native query whose items the Data source cannot sort (the native query fixes its own order). That is not a combination with a Client Parameter, and VIEW_SORT_FIELDS only says `sort` is applied as the Sorting Parameter of `list`.
- **Interpretation:** the execution fails with `UNSUPPORTED`, rule VIEW_SORT_FIELDS (the Client's keys in the same situation are VIEW_COMBO_UNSUPPORTED); a View without `sort` and a Client without keys keep the native order (D155).
- **Proposal:** say in VIEW_SORT_FIELDS that a `sort` the Server cannot apply to the items of the query fails with `UNSUPPORTED`.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_SORT_FIELDS`, a `sort` the Server cannot apply to the items of the query fails with `UNSUPPORTED`.

## S76 `queryFormat` without `query`

- **Rule:** Views `VIEW_QUERY_FORMAT`, `VIEW_QUERY`.
- **Problem:** VIEW_QUERY_FORMAT says `queryFormat` is the media type of the format of `query`, required with a string `query` and defaulting for an object one. A View without `query` (it matches every Resource, VIEW_QUERY) may still carry `queryFormat`; nothing says whether that is invalid or ignored.
- **Interpretation:** `queryFormat` without `query` is `INVALID_INPUT`, rule VIEW_QUERY_FORMAT: it describes nothing, and a View that keeps it would be read as having a query (D160).
- **Proposal:** say in VIEW_QUERY_FORMAT that `queryFormat` MUST NOT be present without `query`, or that it is then ignored.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_QUERY_FORMAT`, `queryFormat` must not be present without `query`.

## S77 Name and argument collisions of MCP_VIEW_TOOLS

- **Rule:** MCP `MCP_VIEW_TOOLS`, `MCP_COLLECTION_TOOLS`, `MCP_TOOLS`.
- **Problem:** MCP_VIEW_TOOLS gives an example tool name `<collection>.<view>` and an `inputSchema` with the View parameters besides the optional arguments of `crud.list`. A View named like a Collection tool suffix (`orders.list`, `orders.delete`) takes the name of that tool, a parameter named like a `crud.list` argument (`limit`, `query`, `fields`) cannot be told from it, and a long View name can exceed the 128 characters MCP allows for tool names. Nothing says what the Server does then.
- **Interpretation:** no tool for such a View: a name equal to a Collection tool suffix (`get`, `list`, `listByView`, `create`, `clone`, `patch`, `replace`, `delete`), a parameter named like an argument of `crud.list` or like `expand`, `ifMatch` or `derive` (whatever the enabled extensions), or a tool name over 128 characters; the View stays reachable through `crud.listByView` (D164).
- **Proposal:** say in MCP_VIEW_TOOLS how such Views are named or left out, or forbid the colliding names in VIEW_PARAMS and VIEW_SLUG.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `MCP_VIEW_TOOLS`, no tool for a View whose name or parameters collide or whose tool name exceeds 128 characters; it stays reachable through `crud.listByView`.

## S78 Section truthiness of `0`, `""` and `null`

- **Rule:** Views `VIEW_TEMPLATE` (the note of section 1.3); Mustache specification.
- **Problem:** the note says a section includes its content "only when the parameter is set and not false", and Views follow the Mustache specification, which leaves falsy values to the host language: in JavaScript `0` and `""` are falsy, in other languages they are not. The same View would then render differently across implementations, for example `{{#max}} AND total <= {{max}}{{/max}}` with `max: 0`.
- **Interpretation:** "set and not false" is read literally: missing, `null`, `false` and the empty list are false; `0` and `""` are set and render the section (D158).
- **Proposal:** list the false values in the note (or in VIEW_TEMPLATE), independently of the host language.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): the note of section 1.3 lists the false values (missing, `null`, `false`, the empty list), whatever the host language.

## S79 `listByView` on reserved Collections

- **Rule:** Views `VIEW_COLLECTION`, `SUB_VIEW`; Base `COLLECTION_SLUG`, `COLLECTION_NOT_FOUND`.
- **Problem:** `listByView` runs a View of a Collection, and Views exist only for Collections whose names are Slugs. Nothing says what `listByView` on a reserved or system Collection (`orders/@views`, `@schema`) gives: `UNSUPPORTED` (the operation does not apply), `NOT_FOUND` for the View, or `NOT_FOUND` for the Collection.
- **Interpretation:** `NOT_FOUND`, target `collection`, rule VIEW_COLLECTION: such a name is not a Collection that can have Views (D155).
- **Proposal:** say in VIEW_COLLECTION or SUB_VIEW which Collections `listByView` accepts and what it gives for the others.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_COLLECTION`, `listByView` on a reserved or system Collection fails with `NOT_FOUND`, target `collection`.

## S80 A View parameter repeated in the HTTP query string

- **Rule:** HTTP `HTTP_VIEW_PARAMS`, `HTTP_VIEW_PARAM_VALUES`, `HTTP_PARAM_VALUES`.
- **Problem:** HTTP_VIEW_PARAMS makes keys equal to declared parameters View parameters, and HTTP_VIEW_PARAM_VALUES reads each value as an UnQuery value. A key repeated in the query string (`?year=2025&year=2026`) gives two values; UnQuery reads repeated condition keys as a conjunction, which has no meaning for a parameter, and nothing says which value applies or whether the request fails.
- **Interpretation:** 400 `INVALID_INPUT`, rule HTTP_VIEW_PARAM_VALUES, like a repeated control parameter (HTTP_PARAM_VALUES); the client refuses to send a parameter also given among the conditions (D163).
- **Proposal:** say in HTTP_VIEW_PARAM_VALUES that a View parameter given more than once is invalid.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `HTTP_VIEW_PARAM_VALUES`, a repeated View parameter is `400` `INVALID_INPUT`.

## S81 Parameters of extensions on `listByView`

- **Rule:** Views section 1.4 (the paragraph after VIEW_PARAMS_CONVERT); Base `PARAM_CUSTOM_UNKNOWN`; Relationships `REL_EXPAND`.
- **Problem:** the Result of `listByView` "accepts the pagination, projection, sorting and custom Parameters of `list`". Extensions add Parameters to `list` by name (Relationships `expand` on `get` and `list`); nothing says whether those count among the Parameters of `list` that `listByView` accepts, so `expand` on a View may be ignored with `PARAM_IGNORED` or applied.
- **Interpretation:** a Parameter an extension declares for `list` is recognized by `listByView` too, and its hooks receive it as for `list` (D155).
- **Proposal:** say that `listByView` accepts every Parameter of `list`, those of extensions included.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): section 1.4, `listByView` accepts every Parameter of `list`, those of extensions included.

## S82 A parameter value with no encoding for the query format

- **Rule:** Views `VIEW_TEMPLATE_ENCODING`; section 1.6.
- **Problem:** VIEW_TEMPLATE_ENCODING requires every value to be inserted encoded for the query format and forbids raw text, but some values have no encoding in some formats: an object has no UnQuery SQL literal, nor has a non-finite number or a string with control characters. In a JSON query (UnQuery JSON, or a native JSON format), an object has a JSON encoding, but not as one value: UnQuery JSON reads an object whose keys start with `@` as operators (`{"status": {"@ne": "x"}}`), and a native JSON query reads any object as its own structure, so an object given as a parameter changes the query, which the rule's caution says encoding must prevent. The rule names no error for them.
- **Interpretation:** such a value fails the execution with `INVALID_INPUT`, rule VIEW_TEMPLATE_ENCODING (section 1.6 reports invalid parameters with `INVALID_INPUT`), before the query runs (D159). In JSON queries this covers every plain object, also inside a list, whether the template is a string or an object and whatever the format (UnQuery JSON, and native JSON queries such as the memory pipeline, D162); typed values (a date) stay values. Wrapping an object as `{"@eq": object}` was not chosen: it does not work at operand positions (`{"@in": "{{s}}"}`) nor in native formats.
- **Proposal:** say in VIEW_TEMPLATE_ENCODING that a value with no encoding for the format fails with `INVALID_INPUT`, and that in JSON formats an object or a list holding one is such a value (or define an escape for literal objects).
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_TEMPLATE_ENCODING`, a value with no encoding for the format fails with `INVALID_INPUT` before the query runs; in JSON formats every plain object is such a value (lists in UnQuery SQL stay with S84).

## S83 Matched Count of `listByView`

- **Rule:** Base `META_MATCHED_COUNT`; Views `VIEW_COMBO_QUERY`, `VIEW_AGGREGATED` (and the note "Pagination applies to the items after the combination").
- **Problem:** META_MATCHED_COUNT counts "the Resources matched by the Search Query". For `listByView` the items are those of the View combined with the Client's Search Query, and an aggregated View returns rows that are not Resources (VIEW_AGGREGATED). Nothing says whether the Matched Count counts the View's items, the combination, or only Resources.
- **Interpretation:** the Matched Count counts the items of the combination, after the Client's Search Query and before pagination, aggregated rows included, as pagination does (D155).
- **Proposal:** say in section 1.4 that the Matched Count of `listByView` counts the items after the combination.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): section 1.4, the Matched Count of `listByView` counts the items after the combination.

## S84 A list in an UnQuery SQL template

- **Rule:** Views `VIEW_TEMPLATE_ENCODING`; UnQuery SQL `literal`.
- **Problem:** VIEW_TEMPLATE_ENCODING inserts a value "as a literal for the UnQuery SQL syntax". A list parameter (`statuses: ["paid", "sent"]`) used as `status IN {{statuses}}` is not a literal of the grammar, and Mustache's own way (a section over the list) cannot place the commas between items without a trailing one. Nothing says whether a list can be inserted at all.
- **Interpretation:** a non-empty list of scalars is written as a parenthesized list of literals, `('paid', 'sent')`, so `IN {{statuses}}` works; an empty list or a list inside a list has no encoding (S82) (D159).
- **Proposal:** say how a list is encoded for UnQuery SQL, or that lists have no encoding there.
- **Status:** resolved in the specs on 2026-12-07 (a6637a6), author's choice: `VIEW_TEMPLATE_ENCODING`, a non-empty list of scalars is a parenthesized list of literals only as the operand of `IN` and `NOT IN`; elsewhere, empty or nested it fails with `INVALID_INPUT` (D181).

## S85 Client filters and sort keys on Fields the View hides

- **Rule:** Views `VIEW_COMBO_QUERY`, `VIEW_COMBO_SORT`, `VIEW_COMBO_FIELDS`, `VIEW_COMBO_UNSUPPORTED`.
- **Problem:** VIEW_COMBO_QUERY applies the Client's Search Query "to the items the View returns", and VIEW_COMBO_SORT orders "the items the View considers equal". A View with `fields` returns items without the Fields it leaves out, but the combination can be built over whole Resources (a filter and-ed with the View's, as the reference does for UnQuery Views) or over native rows before the projection. Then a Client filtering or sorting by a hidden Field (`secret >= x`) learns its values or their order, through a View whose purpose may be to hide them. Nothing says whether such a filter applies to the hidden values, sees them as missing, or fails.
- **Interpretation:** a Client filter or sort path the View's `fields` do not keep (an include list that lists neither the path nor an ancestor of it; an exclude list that omits the path, an ancestor or a descendant of it) is `UNSUPPORTED`, rule VIEW_COMBO_UNSUPPORTED, before reading, with UnQuery and native Views alike; the View's own filter and sort may use any Field (D155). Rewriting the filter so hidden paths read as missing was not chosen: more code for no use to the Client, who cannot see those Fields anyway.
- **Proposal:** say in VIEW_COMBO_QUERY and VIEW_COMBO_SORT that the Client's Search Query and Sorting Parameter see only the Fields of the View's items, and whether a path outside them is missing or a failure.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_COMBO_QUERY`, `VIEW_COMBO_SORT` and `VIEW_COMBO_UNSUPPORTED`, the Client sees only the Fields the View keeps; a path outside them fails with `UNSUPPORTED`.

## S86 Limits of template rendering

- **Rule:** Views `VIEW_TEMPLATE`, `VIEW_DEFINITION_VALIDATE`; UnQuery `SEC_LIMITS_FAIL` (Search Query limits); the Mustache specification (sections over lists).
- **Problem:** Mustache sections repeat their content once per list item, and a section nested in a section over the same list finds that list again, so a short template and a short list multiply the rendered query without bound (`{{#l}}{{#l}}{{#l}}{{#l}}{{.}}{{/l}}{{/l}}{{/l}}{{/l}}` with 60 items gives 12,960,000 values); sections can also nest without bound. The Search Query limits apply to the parsed filter, after rendering, so they never stop it, and nothing in the specification bounds a template or its rendering. In the reference a 500-byte request crashed the process with an out-of-memory error.
- **Interpretation:** sections nest at most 64 deep (deeper is `INVALID_INPUT`, rule VIEW_TEMPLATE, at write), and one rendering is bounded to 1 MiB of text and 1,048,576 visited template nodes, every inserted or bound value counting its size against the text budget (characters of strings and keys, one per other scalar, element or member), also the exact-tag values of object queries; past them `listByView` fails with `INVALID_INPUT`, rule VIEW_TEMPLATE, `data.view`, before any query runs (D158, D159). The core has no error of its own for exceeded Search Query limits (UnQuery limit errors map to SUB_SEARCH_QUERY, which names the Client's Search Query), so VIEW_TEMPLATE is cited.
- **Proposal:** say in VIEW_TEMPLATE that a Server MAY limit template nesting and the size of a rendered query, and which error it reports when a rendering exceeds them.
- **Status:** resolved in the specs on 2026-12-06 (83f329b): `VIEW_TEMPLATE`, a Server MAY limit section nesting and the size of a rendering, refusing a template at write or failing `listByView` with `INVALID_INPUT`.

## S87 Failures of an operation the Client asked to run asynchronously

- **Rule:** Async `ASYNC_SERVER_MATRIX`, `ASYNC_OPERATION_ID`, `ASYNC_POLL_FAILURE`; HTTP `HTTP_ASYNC_202`; MCP `MCP_ASYNC_CREATE_TASK`.
- **Problem:** ASYNC_OPERATION_ID makes the Server answer "immediately" with an Operation ID when it runs an operation asynchronously, and ASYNC_POLL_FAILURE puts the error of a failed operation in its state. Nothing says which failures may still be reported synchronously: a request that names an unknown Collection, has a malformed Subject or Search Query, or is refused by authorization could be accepted and fail in its state, or fail at once. Accepting everything delays obvious errors and stores a state for each of them; refusing some at once makes the same request answer `202` or `400` depending on the kind of error.
- **Interpretation:** the steps that validate the request (versions and representation, the execution mode, authorization, the Collection, the operation, Parameters, the Subject and the Search Query, steps 1 to 8 of the design) run before the accept and their failures are synchronous, as for a synchronous call; only the execution (hooks, the write policy, the primitives) runs in the state, whose failures follow ASYNC_POLL_FAILURE. Under the strict preference, Warnings found before the accept travel in the accepted response and the final state fails `STRICT_WARNINGS` as the synchronous run does, while Warnings a Protocol adapter passes in fail synchronously (D167).
- **Proposal:** say in section 1.2 that a Server MAY report failures it detects before accepting synchronously, as for a synchronous call, and that a state holds only failures of the execution.
- **Status:** resolved in the specs on 2026-12-06 (2009a14): `ASYNC_OPERATION_ID` (failures found before accepting are synchronous) and `ASYNC_POLL_FAILURE` (the state holds only failures of the execution).

## S88 Standard Webhooks replaced `v1a` by `v2a`

- **Rule:** HTTP `HTTP_ASYNC_STANDARD_WEBHOOKS`; Async `ASYNC_CALLBACK_SIGNATURE`.
- **Problem:** HTTP_ASYNC_STANDARD_WEBHOOKS names Standard Webhooks 1.0 and its asymmetric scheme `v1a` (Ed25519). The Standard Webhooks specification replaced `v1a` by `v2a` on 2026-11-18, so a receiver built on the current libraries may not verify `v1a`, and the rule's "as that specification defines" now points at a text without the scheme it names.
- **Interpretation:** `v1a` (Ed25519, `whsk_` and `whpk_` keys) and `v1` (HMAC-SHA256, `whsec_`) as the rule names them, verified against the revision of the Standard Webhooks specification that defines `v1a` (commit `ab68441`); `v2a` is not implemented (D171).
- **Proposal:** pin the Standard Webhooks revision in the rule, or move to `v2a` and say which schemes a Server sends.
- **Status:** resolved in the specs on 2026-12-07 (4781dec), author's choice: `HTTP_ASYNC_STANDARD_WEBHOOKS` cites the Standard Webhooks revision 3d65b18, signs with `v2a` (one endpoint ID per callback URL) and optionally `v1`, never `v1a` (D182).

## S89 Progress over MCP: notifications forbidden for tasks

- **Rule:** MCP `MCP_ASYNC_PROGRESS`; Async `ASYNC_PROGRESS`; MCP Tasks (`io.modelcontextprotocol/tasks`, `2026-07-28`).
- **Problem:** MCP_ASYNC_PROGRESS lets the Server report progress "with MCP progress notifications, when the request carries a `progressToken`, and in the `statusMessage` of the task". MCP Tasks forbids `notifications/progress` for a request answered with a task, so the first channel cannot be used when the operation runs as a task, which is the only case with progress.
- **Interpretation:** progress goes only in the `statusMessage` of a working task (`"<done> of <total> items done"`, or `"<done> items done"` without a total); no progress notification is sent (D175).
- **Proposal:** drop progress notifications from MCP_ASYNC_PROGRESS, or limit them to what MCP Tasks allows.
- **Status:** resolved in the specs on 2026-12-06 (2009a14): `MCP_ASYNC_PROGRESS`, progress goes only in the `statusMessage` of the working task, since MCP Tasks does not support progress notifications on tasks.

## S90 Partial declarations of asynchronous processing over MCP, and HTTP_ASYNC_417 without a declaration

- **Rule:** MCP `MCP_ASYNC_TASKS`, `MCP_ASYNC_NEGOTIATION`; HTTP `HTTP_ASYNC_417`; Async `ASYNC_SERVER_MATRIX`, `ASYNC_CLIENT_DEFAULT`.
- **Problem:** MCP_ASYNC_TASKS makes a Client that prefers or requires asynchronous processing declare both the MCP Tasks capability and the `dev.lingodata/crud.async` key. Nothing says what a request with only one of them means: the capability without the key (MCP Tasks lets a Server create a task for any Client that declared the capability), or the key without the capability (the Server cannot return a task to that Client). MCP_ASYNC_NEGOTIATION gives `-32021` when "the Server can only run the operation asynchronously and the Client did not declare the MCP Tasks extension", which also covers a `require` without the capability. Over HTTP, ASYNC_SERVER_MATRIX makes an async-only operation with nothing declared a failed negotiation, and HTTP_ASYNC_417 answers `417 Expectation Failed` although the request sent no expectation.
- **Interpretation:** over MCP, the key counts only with the capability on the same request. Without the capability, `prefer` is synchronous, `require` is the tool execution error `NEGOTIATION` (rule MCP_ASYNC_NEGOTIATION), and an async-only operation is `-32021` whatever the key says. With the capability and no key, an async-only operation runs as a task and the others run synchronously. Over HTTP, the failed negotiation is `417` whether or not the Client sent `Expect` (D172, D175).
- **Proposal:** say in MCP_ASYNC_TASKS how a request with only the capability or only the key is read, and in HTTP_ASYNC_417 whether a failed negotiation without `Expect` is `417` or another status.
- **Status:** resolved in the specs on 2026-12-06 (2009a14) and 2026-12-07 (e7ffb1f): `MCP_ASYNC_TASKS`, the key counts only with the MCP Tasks capability on the same request; over HTTP, by the author's choice with S96, a failed negotiation is `417` only when the request sent `Expect: 202-accepted`, else `400` (`HTTP_ASYNC_417`, D183).

## S91 Case of the header field names in a callback

- **Rule:** HTTP `HTTP_ASYNC_CALLBACK_PAYLOAD`.
- **Problem:** the callback's `data.headers` holds "the relevant `headers`" of the response the operation URL returns, as a JSON object. HTTP field names are case-insensitive, but JSON member names are not, so a receiver cannot read `data.headers["Location"]` reliably unless the case is fixed; "relevant" does not say which fields either.
- **Interpretation:** every field of the completed response the operation URL returns (`Expires` included), with lowercase names, as the Fetch API's `Headers` gives them (D173).
- **Proposal:** say that `data.headers` names are lowercase, and which fields are relevant (or all of them).
- **Status:** resolved in the specs on 2026-12-06 (2009a14): `HTTP_ASYNC_CALLBACK_PAYLOAD`, `data.headers` holds every field of the completed response, with lowercase names.

## S92 Refused callback URLs, Servers without callbacks and synchronous runs

- **Rule:** Async `ASYNC_CALLBACK_URL`, `ASYNC_CALLBACK_ERROR_URL`, section 1.4 (Security); HTTP `HTTP_ASYNC_CALLBACK_HEADERS`.
- **Problem:** the Security caution lets Servers restrict the hosts accepted as callback URLs, but names no error for a refused URL nor says when it is refused (before accepting, or by not sending the callback). Nothing says what a Server that does not send callbacks does with a callback URL (ASYNC_CALLBACK_URL makes sending a MUST once the Client sent one), nor what happens to a callback URL on an operation that runs synchronously.
- **Interpretation:** a callback URL that is not an absolute `http` or `https` URL, or whose host is not allowed, fails the request with `INVALID_INPUT`, rule ASYNC_CALLBACK_URL, before anything runs (HTTP `400`); a Server without callbacks configured ignores the fields as any unknown header field; with callbacks configured they are checked whenever the request asks for asynchronous processing, even when the operation then runs synchronously (the mode is known only once it runs), and a run that turns out synchronous sends no callback, the response itself being the outcome (D173); a request that asks for nothing has them ignored.
- **Proposal:** say which error refuses a callback URL and that it is reported before accepting; say that a Server MAY ignore callback URLs when it does not support callbacks, and that they are ignored when the operation runs synchronously.
- **Status:** resolved in the specs on 2026-12-06 (2009a14): `ASYNC_CALLBACK_URL` and `ASYNC_CALLBACK_ERROR_URL`, a refused callback URL is `INVALID_INPUT` before anything runs; Servers without callbacks ignore the fields; no callback on a synchronous run.

## S93 An expired or unknown operation over MCP

- **Rule:** Async `ASYNC_RETENTION`, `ASYNC_PROTOCOL_LOOKUP`; MCP `MCP_ASYNC_RESULT`; MCP Tasks `tasks/get`.
- **Problem:** ASYNC_RETENTION makes the lookup of an expired state fail with `NOT_FOUND`, target `operation`, a CRUD error. MCP Tasks answers `tasks/get` for an unknown or expired task with the JSON-RPC error `-32602`, and a JSON-RPC error is not a tool result, so the CRUD error has no place to travel as Base section 3.4.4 describes it.
- **Interpretation:** `-32602` (MCP Tasks) with the CRUD error as Problem Details, without `status`, in `data` (`code: "NOT_FOUND"`, `target: "operation"`), for unknown, foreign, malformed and expired task IDs alike; the message follows the MCP Tasks examples (`Task not found`, `Task has expired`) (D175).
- **Proposal:** say in MCP section 5 that a failed `tasks/get` is `-32602` with the CRUD error data in `data`.
- **Status:** resolved in the specs on 2026-12-06 (2009a14): `MCP_ASYNC_TASKS_GET_ERROR` (new), a failed `tasks/get` is `-32602` with the CRUD error in `data`.

## S94 `tasks/cancel` and `tasks/update` without CRUD counterparts

- **Rule:** MCP section 5; MCP Tasks `tasks/cancel`, `tasks/update`; Async section 1.3.
- **Problem:** MCP Tasks defines `tasks/cancel` (cooperative cancellation) and `tasks/update` (input to a task that waits for it). The Async extension has no cancellation and no operation that waits for input, and MCP section 5 does not mention either method, so a Server must choose between refusing them and acknowledging them.
- **Interpretation:** both are checked as `tasks/get` (capability, task ID, lookup) and acknowledged with an empty result, changing nothing: MCP Tasks makes cancellation cooperative and lets the task reach another terminal status, which here is the operation's own completion (D175).
- **Proposal:** say in MCP section 5 how a Server answers `tasks/cancel` and `tasks/update`, or add cancellation to the Async extension.
- **Status:** resolved in the specs on 2026-12-06 (2009a14): `MCP_ASYNC_TASKS_CANCEL_UPDATE` (new), `tasks/cancel` and `tasks/update` are checked as `tasks/get` and acknowledged with an empty result.

## S95 Correlation ID of a completed operation

- **Rule:** HTTP `HTTP_ASYNC_POLL_DONE`, `HTTP_CORRELATION_ID`; Base `META_CORRELATION_ID`.
- **Problem:** HTTP_ASYNC_POLL_DONE makes the operation URL answer a completed operation with "the status code, header fields and body that the synchronous response would have had", whose `Correlation-ID` is the original request's. META_CORRELATION_ID says that if the Client sends a Correlation ID, the Server MUST return the same value; a poll that sends its own ID would then get two different required answers. The rules also do not say which ID a pending state's response or a failed lookup carries when the poll sent none.
- **Interpretation:** a completed replay (and the SSE `done` event) carries the poll's own Correlation ID when the poll sends one, else the original request's; the `425`, the SSE response and lookup failures carry the poll's when sent, else the original request's when that request sent one, else none; a callback carries the original request's (D172).
- **Proposal:** say in HTTP_ASYNC_POLL_DONE that `Correlation-ID` follows META_CORRELATION_ID for the poll, or name it as the exception.
- **Status:** resolved in the specs on 2026-12-06 (2009a14): `HTTP_ASYNC_POLL_DONE`, `Correlation-ID` follows `META_CORRELATION_ID` for the poll; a lookup failure carries the original request's only when the state is known.

## S96 `Expect: 202-accepted` in common runtimes

- **Rule:** HTTP `HTTP_ASYNC_EXPECT`, `HTTP_ASYNC_417`; Async `ASYNC_CLIENT_REQUIRE`.
- **Problem:** HTTP_ASYNC_EXPECT makes a Client that requires asynchronous processing send `Expect: 202-accepted`. Node's built-in `fetch` (undici) refuses to send any `Expect` header field ("expect header not supported"), and `node:http` servers answer any expectation other than `100-continue` with `417` before the application sees the request (the `checkExpectation` event), so on the most common JavaScript runtime neither side can use the field without extra code; other servers and proxies may behave the same (RFC 9110 lets a server answer an unknown expectation with `417`).
- **Interpretation:** implemented as specified. The HTTP client sends `Expect` with `async: "require"` and documents that Node needs another `fetch` (or `async: "prefer"`); the README of `@crud-api/http` tells `node:http` hosts to handle `checkExpectation` and pass the request to the handler (D172, D174).
- **Proposal:** allow a `Prefer`-based requirement (for example a preference parameter) besides `Expect`, or document the limitation in HTTP section 6.
- **Status:** resolved in the specs on 2026-12-07 (e7ffb1f), author's choice: `HTTP_ASYNC_EXPECT`, a Client requires asynchronous processing with `Prefer: respond-async; async=require` (recommended) or `Expect: 202-accepted`, and Servers accept both; `HTTP_ASYNC_417`, `417` only when the request sent `Expect`, else `400` (D183).

## S97 An operation that outlives its retention

- **Rule:** Async `ASYNC_RETENTION`, `ASYNC_CALLBACK_URL`; HTTP `HTTP_ASYNC_CALLBACK_PAYLOAD`; MCP `MCP_ASYNC_EXPIRES`.
- **Problem:** ASYNC_RETENTION says the state is kept until `expiresAt`, that "after that instant, retrieving the state MUST fail with the `NOT_FOUND` error", and that the Server MAY extend the instant while the operation runs. It does not say whether a Server must keep the state of an operation that is still running, or extend it. An operation that runs past `expiresAt` then either comes back after a Client was told it no longer exists, which breaks the MUST, or completes with no state to store. ASYNC_CALLBACK_URL makes the Server send the final state when the operation completes, but that state no longer exists.
- **Interpretation:** every progress write extends `expiresAt` to `updatedAt + retention`. When an operation completes after `expiresAt`, its final state is not stored (the expired document is removed), the state stays `NOT_FOUND`, and no callback is sent, since the state it would carry no longer exists. Hosts set a retention above the longest run of an operation without progress reports (D169).
- **Proposal:** say in ASYNC_RETENTION whether a Server must keep a running operation's state until it completes, or extend `expiresAt` while it runs, and what a callback carries for an operation that completes after its state expired.
- **Status:** resolved in the specs on 2026-12-07 (2abe274), author's choice: `ASYNC_RETENTION`, a running state never expires and the retention counts from the completion; `ASYNC_STALLED` (new), an operation without updates for a limit is ended as failed with `INTERNAL`, its callback sent and a later outcome discarded (D184).

## S98 A value whose plain JSON form the Data source cannot hold either

- **Rule:** `REPR_DOWNGRADE`, `REPR_NATIVE_STORAGE` (Base 3); UnQuery `PROVIDER_EXACT_OR_FAIL`.
- **Problem:** REPR_DOWNGRADE stores a value without a native type in its plain JSON form, which assumes the plain JSON form is always storable. A `bigint` beyond the integers of the Data source (MongoDB: int64) has no native type, and its plain JSON form, a JSON number (ECSON 5.3), is not exact either: MongoDB would store it as a double. Neither rule says what the Provider does then. The vectors used `12345678901234567890` for a native `bigint` and for its downgrade, which only a source with unbounded integers can pass.
- **Interpretation:** the Provider fails with `UNSUPPORTED` (rule REPR_NATIVE_STORAGE) before writing, never an approximation (D192). The vectors that test the native type and the downgrade of a `bigint` now use 9007199254740993, above 2^53 and within int64 (D214).
- **Proposal:** state in REPR_DOWNGRADE that a Provider fails with the `UNSUPPORTED` error when neither a native type nor the plain JSON form holds the value exactly, and add a vector for it.
- **Status:** resolved in the specs on 2026-12-09 (653a1ef): `REPR_DOWNGRADE`, a value that neither a native type nor its plain JSON form holds exactly fails with `UNSUPPORTED` before anything is written, never an approximation; three vectors run with the new memory option `integers: "int64"` (D218).

## S99 References in a Data source without a reference type

- **Rule:** `REL_FIELD` (Relationships 1), `REPR_NATIVE_STORAGE` (Base 3).
- **Problem:** REL_FIELD requires references in "the native form of the Data source". MongoDB's own convention, the DBRef `{ $ref, $id }`, holds only a collection reference with one ID (and an optional database); the other forms of an ECSON `$rel` (several IDs, `data`, URIs, link objects) have no native form, and storing their ECSON serialization is what REPR_NATIVE_STORAGE forbids. The rule does not say what a Data source without a reference type for a form stores.
- **Interpretation:** a collection reference with one `id`, no `data` and a collection name without a dot is a DBRef; every other form is the one-member document `{ $rel: <payload> }`, whose nested values are native BSON values, and member names starting with `$` inside it are escaped (D193, D204). Field names never start with `$` (FIELDS_NO_PREFIXES), so the form cannot collide with data, and filters compare references in the same form.
- **Proposal:** say that a Data source without a native form for a reference stores it in a form of its own that is read back as the same reference and cannot be confused with other values, and that this is not the ECSON serialization REPR_NATIVE_STORAGE forbids.
- **Status:** resolved in the specs on 2026-12-09 (653a1ef): `REL_FIELD`, a reference without a native form is stored in a form of the Provider's own, made of native values, read back as the same reference and never confused with other values, which is not the ECSON serialization `REPR_NATIVE_STORAGE` forbids; a tip gives the MongoDB example.

## S100 Schema changes a Data source cannot make inside a transaction

- **Rule:** `SCHEMA_SOURCE_APPLY` (Schema 1.5).
- **Problem:** SCHEMA_SOURCE_APPLY requires the schema write (the `@schema` Resource) and the change of the Data source's own schema to happen both or neither, and names non-transactional schema changes as a reason to fail. MongoDB changes a `$jsonSchema` validator with `collMod`, which cannot run inside a transaction, while the `@schema` Resource is a document; the rule does not say whether a Server may still guarantee both by other means, nor which races remain acceptable.
- **Interpretation:** the `@schema` Resource of a Collection with its own schema is kept in the validator itself (its `$comment`), so one command changes both and is atomic by itself. It runs after the transaction's callback, when the transaction holds nothing else; a schema change with other writes, of two Collections, or outside a transaction fails with `UNSUPPORTED` before anything changes (D199, D213). Remaining races: a document inserted between the data check and the command (the validator, `validationLevel: "strict"`, still checks every later write), two concurrent schema writes on one Collection (the last command wins), and a command whose outcome is unknown (the Client gets an error for a change that may have happened, the pair still consistent).
- **Proposal:** state that keeping both changes in one operation of the Data source meets the rule, and whether a concurrent write between the compatibility check (SCHEMA_SOURCE_INCOMPATIBLE) and the change is acceptable when the Data source enforces the new schema from then on.
- **Status:** resolved in the specs on 2026-12-09 (653a1ef): `SCHEMA_SOURCE_APPLY`, making both changes in one operation of the Data source meets the rule, and a write between the compatibility check (`SCHEMA_SOURCE_INCOMPATIBLE`) and the change does not make it fail when the Data source enforces the new schema on every later write; a note gives the MongoDB example.

## S101 Object queries in native formats whose strings are code

- **Rule:** `VIEW_TEMPLATE_OBJECT`, `VIEW_TEMPLATE_ENCODING`, `VIEW_QUERY_FORMAT` (Views 1).
- **Problem:** VIEW_TEMPLATE_OBJECT replaces each string that is exactly a tag with the value, "which the Data source receives as a value", in any native JSON format. In a MongoDB aggregation pipeline a string is code in many places (`"$field"` is a field path, `"$$var"` a variable): after the replacement, a bound string such as `"$secret"` in an expression would read another Field, and the Provider cannot tell a bound string from the author's own text. The rule also speaks of `query` as an object, while a pipeline is an array (the Views extension accepts only a string or a plain object).
- **Interpretation:** in `application/vnd.mongodb.pipeline+json` an object query is refused with `UNSUPPORTED` (rule VIEW_TEMPLATE_ENCODING); Views write the pipeline as a text template, whose value segments the Provider binds by position: a value where MongoDB reads a value, `{ $literal: v }` in expressions, `INVALID_INPUT` anywhere else (D200, D209).
- **Proposal:** let a native format declare that its object queries are not supported, or require that the values of an object query reach the Data source marked as values (not in place of the tags); and say whether an object query may be a JSON array.
- **Status:** resolved in the specs on 2026-12-09 (653a1ef): `VIEW_TEMPLATE_ENCODING`, the definition of a native format may exclude object queries, whose execution then fails with `UNSUPPORTED` before the query runs (`VIEW_TEMPLATE_OBJECT` names the exception); `VIEW_QUERY`, `query` is a string or an object, and an array is `INVALID_INPUT` (D200), with a note on pipelines written as string templates.

## S102 One list of native formats for Search Queries and Views

- **Rule:** `SEARCH_QUERY_FORMATS` (Base 3), `VIEW_QUERY_FORMAT` (Views 1); HTTP `Accept-Query`.
- **Problem:** a native format may serve Views without being a Search Query format: a MongoDB pipeline aggregates and reshapes rows, which a Search Query (a filter over Resources) cannot. The specs know one list of supported formats: a Server that lists the pipeline format advertises it in `Accept-Query` and in the `415` `Accept` of a `QUERY`, and then refuses it as a Search Query; a Server that does not list it cannot accept Views in it.
- **Interpretation:** the provider declares Search Query formats (`queryFormats`, negotiated and advertised) and View-only formats (`viewFormats`) apart; a View may use either list, a Search Query only the first (D203). The MongoDB provider declares its pipeline format as a View format only.
- **Proposal:** say in VIEW_QUERY_FORMAT that a Server may support native formats for Views only, which `Accept-Query` and the `Accept` of a `415` do not list.
- **Status:** resolved in the specs on 2026-12-09 (653a1ef): `VIEW_QUERY_FORMAT`, a Server may support native formats for Views only, which are not Search Query formats (`VIEW_QUERY` accepts them); HTTP `HTTP_ACCEPT_QUERY`, they are listed neither in `Accept-Query` nor in the `Accept` of a `415` to a `QUERY` request (D203).

## S103 A Resource above a limit of the Data source

- **Rule:** `REPR_NATIVE_STORAGE`, `REPR_DEPTH_LIMIT` (Base 3).
- **Problem:** REPR_DEPTH_LIMIT covers the Server's own depth limit (`INVALID_INPUT` before writing). A Data source has limits of its own, often lower: MongoDB stores documents of at most 16 MiB of BSON and documents 100 levels of nesting. No rule names the error for a valid Resource the Data source cannot store, nor says that it fails before anything is written.
- **Interpretation:** the Provider checks both limits in `prepare` (the size again once it set `_id`) and fails with `UNSUPPORTED` (rule REPR_NATIVE_STORAGE), before any write; the Server's limit (999 levels, D108) is checked first and stays `INVALID_INPUT` (D192).
- **Proposal:** say that a write whose Resources exceed a limit of the Data source (size, depth, number of Fields) fails before anything is written, and with which error: `UNSUPPORTED`, the Server's capability, or `INVALID_INPUT`, as REPR_DEPTH_LIMIT.
- **Status:** resolved in the specs on 2026-12-09 (653a1ef): `REPR_NATIVE_STORAGE`, a write whose Resources exceed a limit of the Data source (size, depth, number of Fields) fails with `UNSUPPORTED` before anything is written; the Server's own depth limit is checked first and stays `INVALID_INPUT` (`REPR_DEPTH_LIMIT`, D192).

## S104 Filters whose exactness depends on the stored data

- **Rule:** `SEARCH_QUERY_UNQUERY` (Base 3); UnQuery `PROVIDER_EXACT_OR_FAIL`, `NO_COERCION`.
- **Problem:** PROVIDER_EXACT_OR_FAIL lets a Provider fail a filter it cannot evaluate exactly, which reads as a property of the filter. In MongoDB it also depends on the data: int32, int64, double and Decimal128 compare as one family (`5` matches `5n` and a decimal `5.0`), and `$regex` also matches a stored regular expression with the same pattern and options, so the same filter is exact on a Field holding one numeric type, or only strings, and approximate on another. The specs do not say whether a Provider may refuse at execution, after looking at the data, nor with which error.
- **Interpretation:** the Provider runs one guard query before reading (does any document hold, where the filter compares, a value MongoDB would match across types?) and fails with `UNSUPPORTED` (rule SEARCH_QUERY_UNQUERY, `data.field`, `data.unqueryCode: "PROVIDER_EXACT_OR_FAIL"`) when one does; Fields with one numeric type run natively (D208). Cost: a scan of the Collection without an index on the path.
- **Proposal:** state in UnQuery PROVIDER_EXACT_OR_FAIL that the refusal may depend on the stored data and happens before any result is returned, with the same error; and, for `@unquery/mongodb`, emit the type guards in the translation itself.
- **Status:** resolved on 2026-12-09 without spec change: the refusal never depends on stored data; a Provider makes the translation exact by construction. `@unquery/mongodb` 0.3.0 (its D53) restricts each numeric, `like` and `regex` comparison to the operand's BSON types for the same value it compares, so one query returns what the model would match and the guard query is gone (D224, D225); forms without an exact single query fail `UNSUPPORTED` at translation.

## S105 NULL and missing in Data sources that read every column

- **Rule:** `SORTING_NULLS`, `SUB_MERGE_PATCH`, `SUB_JSON_PATCH`, `SCHEMA_STRICT` (Base 4, Schema 1); UnQuery `NULL_UNDEFINED` and `exists`.
- **Problem:** the model tells a `null` Field from a missing one: `{}` and `{ "a": null }` are different Resources, `exists` tells them apart, a Merge Patch `null` removes the member, and the vectors expect a Field never written to be absent. A table has a column for every Field of every row, and SQL has one `NULL` for both; a Data source that reads every column (PostgreSQL, MySQL, a spreadsheet) cannot give back the difference without a second column per Field or a document column, which REPR_NATIVE_STORAGE excludes. No rule says which reading such a Provider gives.
- **Interpretation:** the author's ruling (Q1 (b), D231): SQL `NULL` reads as `null`, and every Resource carries every column of its table. Consequences: Resources gain `null` Fields other providers leave absent (a Resource created as `{ "_id": "a" }` reads back as `{ "_id": "a", "name": null, ... }`); `exists` is always true on a column and false on a Field without one; a Merge Patch removal reads back as `null`; a JSON Patch `remove` of a column holding `NULL` succeeds where the model would fail (the member does not exist there); a strict schema that refuses `null` refuses a Resource whose column is `NULL`, where memory leaves the Field absent and accepts it; vectors expecting absence fail, so the kit and the notebooks compare a top-level `null` as absent (D248, D249) and skip the three cases whose operation depends on the absence (`nullIsPresent`).
- **Proposal:** state in Base (section 3, Resources) that on a Data source whose Collections have a fixed set of Fields, a Field without a value MAY read as `null` instead of missing, consistently for every Resource of the Collection, and that `exists`, Merge Patch removal, JSON Patch `remove` and strict schemas then see it as `null`; say how a Client learns it (a capability, or the Collection's schema listing every Field), and give the vectors a way to express it.
- **Status:** resolved in the specs on 2026-12-11: `FIELDS_MISSING_AS_NULL` (new, MAY), on a Data source whose Collections have a fixed set of Fields a Field without a value may read as `null` instead of missing, consistently for every Resource of the Collection, and every operation then sees it as `null` (`exists`, Merge Patch removal, JSON Patch `remove`, strict schemas); a Client tells such a Collection by its Resources and its schema, without a capability declaration (HATEOAS); vectors run with a fixed-fields simulation of `@crud-api/memory` (D251, D253).

## S106 A Field or value an own-schema Data source has no place for

- **Rule:** `REPR_NATIVE_STORAGE`, `REPR_DOWNGRADE` (Base 3); `SCHEMA_SOURCE_APPLY` (Schema 1.5).
- **Problem:** a Data source with its own schema (a table, a Notion database, an Airtable table) has a fixed set of fields, each of one type. A write naming a Field without a column, or a value its column cannot hold exactly (a string into a number column, `"ab "` into `varchar(2)`), is neither a downgrade (REPR_DOWNGRADE stores the plain JSON form somewhere) nor a limit of the Data source (REPR_NATIVE_STORAGE), and a database constraint violation (`NOT NULL`, `CHECK`, a foreign key, a unique index) is not named either. The rules do not say which error the Client gets: `UNSUPPORTED` (the Server cannot store it), `INVALID_INPUT` (the Resource is wrong for this Collection) or `SCHEMA_INCOMPATIBLE`.
- **Interpretation:** the author's ruling (Q2 (a), D232): a Field without a column, or a value its column cannot hold exactly, fails with `UNSUPPORTED` (rule REPR_NATIVE_STORAGE, `data.field`) before anything is written; a constraint violation of the Data source is `INVALID_INPUT` with `data.id`, and a duplicate key `CONFLICT`.
- **Proposal:** add to REPR_NATIVE_STORAGE: "On a Data source with its own schema, a write naming a Field the Data source has no place for, or a value its place cannot hold exactly, MUST fail with the `UNSUPPORTED` error before anything is written. A write the Data source refuses by a constraint of its own (required fields, checks, references, unique values) MUST fail with the `INVALID_INPUT` error, naming the Resource."
- **Status:** resolved in the specs on 2026-12-11: `REPR_NATIVE_STORAGE`, on a Data source with its own schema a Field without a place, or a value its place cannot hold exactly, fails with `UNSUPPORTED` before anything is written, and a constraint of the Data source (required fields, checks, references, unique values) fails with `INVALID_INPUT` naming the Resource, a Resource ID that already exists staying `CONFLICT` (`RES_CONFLICT`); an example gives both on PostgreSQL (D251, D253).

## S107 Downgrade per position: a typed column or a container

- **Rule:** `REPR_DOWNGRADE`, `REPR_NATIVE_STORAGE` (Base 3).
- **Problem:** REPR_DOWNGRADE stores the plain JSON form of a value "when the Data source has no native type for it", and its example stores a `$set` sent to a Notion number property in its plain JSON form. In a Data source with typed fields the native type available depends on the position: PostgreSQL has a column type for dates, but a date inside a `jsonb` column has none, and a typed column (`int8`) has no place for another value's plain JSON form (a JSON number from a JSON5 patch, an array from a `$set`). Read literally, the example asks a typed field to receive a value of another type, which its type then coerces or refuses.
- **Interpretation:** the downgrade happens only where a container holds any plain JSON value (`jsonb`): a value inside `jsonb` without a native form there is stored in its plain JSON form with `TYPE_DOWNGRADED` (D233); a typed column receives only values of its own model type, and anything else, including the plain JSON form of another type, fails `UNSUPPORTED` (D230, S106). One notebook case (`base_269`, a JSON5 patch writing a number into an `int8` column) is skipped on PostgreSQL for this reason (D250).
- **Proposal:** say in REPR_DOWNGRADE that "native type" is the one available at the value's position (a typed field or the members of a container), that the plain JSON form is stored only where the Data source can hold it as it is, and otherwise the write fails as S106 says; change the Notion example to a property that holds text or JSON.
- **Status:** resolved in the specs on 2026-12-11: `REPR_DOWNGRADE`, the native type is the one available at the value's position (the type of a field, or what a container such as a JSON column holds), the plain JSON form is stored only where the Data source can hold any plain JSON value, and a field of another type fails as `REPR_NATIVE_STORAGE` says; the Notion example now downgrades inside `jsonb` and refuses a `$set` in a number property or an `integer` column (D251).

## S108 Removing a property from an own schema

- **Rule:** `SCHEMA_SOURCE_APPLY`, `SCHEMA_NO_REVALIDATION`, `SCHEMA_SOURCE_INCOMPATIBLE` (Schema 1.5, 1.6).
- **Problem:** SCHEMA_SOURCE_APPLY changes the Data source's schema "accordingly", and SCHEMA_NO_REVALIDATION forbids validating or changing existing Resources except for the changes SCHEMA_SOURCE_APPLY requires. When a written schema drops a property whose column holds values, "accordingly" would drop the column and its data; keeping the column leaves the Data source's schema different from the one written; refusing reads as a revalidation. Fields the API cannot read (columns of unsupported types, computed columns) have no property at all.
- **Interpretation (author ruling, 2026-12-11):** a removed property drops its native field, as the Data source's own schema change does (PostgreSQL: `ALTER TABLE ... DROP COLUMN`), even when stored Resources hold values in it. The data loss follows the Data source's default behaviour and is the user's responsibility, not the API's: the CRUD API passes on what the Client asks (SCHEMA_NO_REVALIDATION). Fields the API cannot read and `_meta` are left unchanged (D242). An earlier interpretation (drop only empty columns, else `SCHEMA_INCOMPATIBLE`) was replaced by the ruling.
- **Proposal:** add a note to SCHEMA_SOURCE_APPLY: "On a Data source with its own schema, removing a property removes its native field as the Data source does, values included; Fields the API cannot read (unsupported native types, computed fields) are left unchanged."
- **Status:** resolved in the specs on 2026-12-11: `SCHEMA_SOURCE_APPLY`, removing a property removes its native field as the Data source does, values included, and native fields the API cannot read are left unchanged; a note gives PostgreSQL's `DROP COLUMN` and says the loss is the Data source's behaviour and the user's responsibility (`SCHEMA_NO_REVALIDATION`) (D251).

## S109 `_meta` storage where users cannot declare it

- **Rule:** `SCHEMA_NO_META_FIELD` (Schema 1.3); `META_FIELD`, `META_EVENT_CREATED` (Metadata 1).
- **Problem:** a schema must not describe `_meta`, so on a Data source with its own schema the user cannot give it a place through the Schema extension, and the Data source refuses a Field it has no place for (S106). A generic JSON column would not hold an event's `timestamp` as a native date. The specs do not say who provides the storage of `_meta` there, nor what a Collection without it does with Metadata.
- **Interpretation:** the Provider owns that storage: on PostgreSQL a composite type `crud_meta` (with `crud_meta_event` for events) in its schema, a nullable `_meta` column on the tables it creates, and an `ALTER TABLE ... ADD COLUMN _meta` line in its README for other tables; a `_meta` write to a table without the column fails `UNSUPPORTED` like any Field without a place (D235). Author ruling (2026-12-11): the spec will say that the Provider stores `_meta` outside the user's schema, wherever and however it can; what the Data source provides natively (for example Notion's created and last edited times) is mapped from it; a Data source without a place for what the Metadata extension requires does not offer the extension. PostgreSQL keeps D235. Every provider documents explicitly where `_meta` lives and the permissions it needs (the provider guide, 4.10 and 4.14; `@crud-api/postgres` README, "Where `_meta` lives" and "Database privileges").
- **Proposal:** add a note to SCHEMA_NO_META_FIELD: on a Data source with its own schema, the Provider provides the storage of `_meta` outside the written schema (a field or structure it manages), and a Collection without it fails the writes of `_meta` with the `UNSUPPORTED` error.
- **Status:** resolved in the specs on 2026-12-11: Metadata `META_FIELD`, the Provider stores `_meta` outside the schema of the Collection, wherever and however the Data source allows, may map members the Data source keeps natively (creation and last edit times), and a Server whose Data source has no place for what the extension requires does not offer it; a note says each Provider documents where `_meta` lives and the permissions it needs, and that a Collection without the place fails `_meta` writes with `UNSUPPORTED`; a note under Schema `SCHEMA_NO_META_FIELD` (D251).

## S110 Native View formats: read-only, deterministic, and who may read what

- **Rule:** `VIEW_QUERY`, `VIEW_QUERY_FORMAT` (Views 1.2); Base authorization (the Server's `authorize`).
- **Problem:** a native View format runs the author's query on the Data source. Only implementation decisions say that it must not write (`$out`, `$merge`, `INSERT`, `SELECT ... FOR UPDATE`, `nextval`) and must give the same items to every read of one operation (`$$NOW`, `now()`, `random()`; D209, D211, D243), so that pages and Matched Count agree. A SQL View may also join tables other than its Collection's, which the Server's per-Collection authorization never checks.
- **Interpretation:** on access, the author's ruling (Q3 (b), D243): a SQL View may read any relation the View role may read, joins included; access control is the Data source's (GRANTs, row-level security), a refusal is `ACCESS_DENIED`, and the host runs Views with a role that has `SELECT` only on what may be exposed, while the Server's `authorize` still checks the View's Collection per user. On the rest, the Provider accepts only read-only statements from closed allow-lists and pins the clock to one instant per operation. Author ruling (2026-12-11): the spec rule is one sentence, "a View query in a native format must not change data; the Server refuses with `UNSUPPORTED`, when the View is written, what it cannot guarantee to be read-only"; determinism stays an implementation concern (D209, D211, D243). Gap for the triage: `@crud-api/postgres` (and `@crud-api/mongodb`) refuse such a query when the View is listed (`prepare` of `find`), not when it is written, because the Views extension has no provider hook to check a native query at write time (`writes.ts` checks only the format); meeting "when the View is written" needs that hook in the provider contract (a core minor version), for example `Provider.checkViewQuery?(format, template)`, run with every value segment as a placeholder.
- **Proposal:** add a Views rule: "A View query in a native format MUST NOT change data and MUST return the same items to every read of one operation; a Server MUST refuse at definition what it cannot guarantee to be read-only, with the `UNSUPPORTED` error", and a note that what a native View reads beyond its Collection is governed by the Data source's own access control.
- **Status:** resolved in the specs on 2026-12-11: `VIEW_QUERY_READ_ONLY` (new), a View query in a native format must not change data, and the Server refuses with `UNSUPPORTED`, when the View is written, a query it cannot guarantee to be read-only; a note says what a native View reads beyond its Collection is governed by the Data source's access control. Determinism stays out of the specs (D209, D211, D243). The provider contract gains `checkViewQuery`, which the Views extension calls when a View is written, implemented by `@crud-api/mongodb` and `@crud-api/postgres` (D252).

## S111 The Metadata hash over the Resource as stored

- **Rule:** `META_DOC_HASH`, `META_DOC_CONDITIONAL` (Metadata 1).
- **Problem:** `_meta.hash` is computed over "the Resource", without saying which form: the one the Client sent or the one the Server stores and returns. When the Data source changes the form without changing the content the Client cares about (a column read as `null`, D231; a decimal kept in its stored text, D230), a hash of the sent form never equals the hash of the Resource a later read returns, so conditional writes on the hash fail. In the notebooks, the runtime replays a fixture's `_meta.version` through the marker Field `crudConformanceSeed`; on PostgreSQL its column then reads `null` in every Resource, and the hash covers it.
- **Interpretation:** the hash covers the Resource as the Provider stores and returns it, nulls included; six Metadata notebook cases whose expected hash was computed without those `null` Fields fail on PostgreSQL by design (D250).
- **Proposal:** say in META_DOC_HASH that the hash is computed over the Resource as a read returns it (after the Data source's representation), and make the notebook runtime's seed marker not a Field of the Resource (or compute expected hashes from the read Resource).
- **Status:** resolved in the specs on 2026-12-11: `META_DOC_HASH`, the hash is computed over the Resource a read returns, after the representation of the Data source, not the one the Client sent; the notebook runtime's seed marker is no longer a Field of the Resource (D254).

## S112 Vectors cannot state the Data source they assume

- **Rule:** conformance kit (design 10.4); `SCHEMA_SOURCE_APPLY`, `WRITE_ATOMIC_STRICT`, `WRITE_PARTIAL` (Base 4, Schema 1.5).
- **Problem:** some vectors assume a Data source without its own schema (memory's default: a schema is stored as written, may be deleted, needs no `dbType`), or a Collection whose writes on several Resources are not atomic (to test partial writes). Their options cannot say so, and a Provider whose every Collection has its own schema, or is atomic, cannot run them; the PostgreSQL kit infers it from the case content (47 `ownSchema` and 7 `atomicCollection` skips, D244).
- **Interpretation:** the factory skips them by name or content with a reason, and the report test fails on any other skip.
- **Proposal:** add vector options for both assumptions (for example `ownSchema: false` and `atomic: false` on a Collection), so a Provider declares what it cannot honour instead of inferring it.
- **Status:** resolved on 2026-12-11 in the vector format, without spec change: `options.provider.ownSchema: false` (no Collection of the case has a schema of its own) and `collections.<slug>.atomic: false` (writes on several Resources of that Collection are not atomic) state the two assumptions; 72 vectors declare the first and 7 the second, and the PostgreSQL factory skips on them instead of its content heuristic and by-name list (D255).

## S113 Metadata events from native times

- **Rule:** `META_FIELD`, `META_EVENT_AUTHOR` (Metadata 2, 3).
- **Problem:** Notion keeps `created_time` and `last_edited_time` to the minute and records the Notion user or integration as the author. `@crud-api/notion` maps them to `_meta.events.created` and `updated` (D288), so the mapped events differ from what the extension records on other providers: milliseconds, and the Client identity of `META_EVENT_AUTHOR` (a SHOULD).
- **Interpretation:** accepted by the author (ruling 3 of 2026-12-14) when documented; the README says so.
- **Proposal:** a note under `META_FIELD`: members mapped onto the Data source's own times and identities carry its precision and identity.
- **Status:** open.

## S114 Throttled or unavailable Data source

- **Rule:** error codes (Base 8).
- **Problem:** Base has no code for a Data source that throttles (Notion's 429 with `Retry-After`) or is briefly unavailable (529); after retrying, `@crud-api/notion` reports `INTERNAL` (D280), which hides a condition the Client could act on.
- **Interpretation:** `INTERNAL` after `maxRetries`.
- **Proposal:** a Base code for it (for example `UNAVAILABLE`, HTTP 503 with `Retry-After`).
- **Status:** open.

## S115 Text Fields that cannot be missing

- **Rule:** `FIELDS_MISSING_AS_NULL` (Base 2), `REPR_NATIVE_STORAGE`.
- **Problem:** a Notion text property cannot tell an empty value from `""` (nor multi_select from `[]`, checkbox from `false`, status from its default option). `FIELDS_MISSING_AS_NULL` lets a missing Field read as `null` on a Data source with a fixed set of Fields; Notion cannot even read `null` there.
- **Interpretation:** `@crud-api/notion` reads the type's empty value (D285) and refuses `null` on those types; a Resource written without the Field reads back with `""`. Open question 2 of the plan recorded the alternative: refusing the write as `INVALID_INPUT`.
- **Proposal:** extend `FIELDS_MISSING_AS_NULL` to "the Data source's empty value of the type", documented per provider.
- **Status:** ruled by the author: a missing Field reads as the empty value of its type, a declared deviation of `@crud-api/notion` (README); the kit skips the two cases that depend on the Field being absent as `emptyIsPresent` (D307). The proposal stays open for the specs.

## S116 Edits made outside the API and `_meta`

- **Rule:** `META_DOC_HASH`, `META_VERSION` (Metadata 2).
- **Problem:** on a Data source whose native times feed `_meta.events.updated` (D288), a user editing a page in Notion moves `updated` but not `_meta.version` or `_meta.hash`, so the stored hash no longer covers the Resource read.
- **Interpretation:** `_meta` reads as stored; the README states the limitation.
- **Proposal:** either the provider recomputes `_meta.hash` on read when the native time is later than the time it wrote (kept in a `_meta.written` property) and increments `_meta.version` on the next write, or the extension allows a stale hash on Data sources edited outside the API, with a Warning.
- **Status:** open (open question 3 of the plan).
