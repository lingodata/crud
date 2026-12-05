export { parseTemplate, renderSegments, renderText, TemplateError } from "./template.ts";
export type { Template } from "./template.ts";
export { encodeJson, encodeSqlLiteral, exactTag } from "./encode.ts";
export { conformance } from "./conformance.ts";

/** The version of the Views specification this package implements. */
export const VIEWS_VERSION = "0.1.0";
