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
