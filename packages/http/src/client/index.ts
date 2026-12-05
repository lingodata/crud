// @crud-api/http/client: HTTP client (design 9), published as a subpath of the HTTP package (D110). It imports only the
// header codecs and the conformance declaration of the package, never the Server modules.
export { conformance } from "../conformance.ts";
export { createHttpClient } from "./client.ts";
export { ECSON_JSON_PATCH_TYPE, ECSON_MERGE_PATCH_TYPE, JSON_PATCH_TYPE, MERGE_PATCH_TYPE } from "../headers.ts";
export type { CallOptions, ClientPatch, ConditionalOptions, ClientResult, HttpClient, HttpClientOptions, ListByViewOptions, ListOptions, PatchRepresentation, ReplaceByIdOptions, SearchQuery, StrictOption } from "./client.ts";
export { WebhookVerificationError, verifyWebhook } from "../webhooks.ts";
export type { VerifyWebhookOptions } from "../webhooks.ts";
