// @crud-api/http: the HTTP Protocol adapter (design 8.1). The header codecs are also published alone, as
// `@crud-api/http/headers`, for HTTP clients.
export { conformance } from "./conformance.ts";
export {
  correlationIdOf,
  decodeSpecs,
  decodeWarnings,
  encodeSpecs,
  encodeWarnings,
  formatLinks,
  formatPreferenceApplied,
  parseAccept,
  parseLinks,
  parsePrefer,
  representationWeights,
} from "./headers.ts";
export type { Preferences } from "./headers.ts";
export { createFetchHandler } from "./handler.ts";
export { HTTP_PROTOCOL, toOperationRequest } from "./request.ts";
export type { HttpOptions, HttpRequestMapping } from "./request.ts";
export type { Route } from "./route.ts";
export { toResponse } from "./response.ts";
export { errorStatus } from "./status.ts";
export type { ErrorStatusContext } from "./status.ts";
