// @crud-api/http/client: HTTP client (design 9), published as a subpath of the HTTP package (D110). It imports only the
// header codecs and the conformance declaration of the package, never the Server modules.
export { conformance } from "../conformance.ts";
export { createHttpClient } from "./client.ts";
export type { CallOptions, ClientPatch, ClientResult, HttpClient, HttpClientOptions, ListOptions, ReplaceByIdOptions, SearchQuery, StrictOption } from "./client.ts";
