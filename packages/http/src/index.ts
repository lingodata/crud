// @crud-api/http: the HTTP Protocol adapter (design 8.1). The header codecs are also published alone, as
// `@crud-api/http/headers`, for HTTP clients.
export { conformance } from "./conformance.ts";
export {
  correlationIdOf,
  decodeSpecs,
  decodeWarnings,
  ECSON_JSON_PATCH_TYPE,
  ECSON_MERGE_PATCH_TYPE,
  encodeSpecs,
  encodeWarnings,
  entityTagHashes,
  formatEntityTag,
  formatHttpDate,
  formatLinks,
  isEntityTagText,
  formatPreferenceApplied,
  JSON_PATCH_TYPE,
  MERGE_PATCH_TYPE,
  parseAccept,
  parseEntityTags,
  parseLinks,
  parsePrefer,
  representationTag,
  representationWeights,
} from "./headers.ts";
export type { EntityTag, EntityTagRepresentation, Preferences } from "./headers.ts";
export { createFetchHandler } from "./handler.ts";
export { HTTP_PROTOCOL, toOperationRequest } from "./request.ts";
export type { HttpCallbackOptions, HttpOptions, HttpRequestMapping } from "./request.ts";
export type { Route } from "./route.ts";
export { toResponse } from "./response.ts";
export { errorStatus } from "./status.ts";
export type { ErrorStatusContext } from "./status.ts";
