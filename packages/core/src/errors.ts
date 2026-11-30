// Errors of CRUD operations (Base section 3.4.4).

/** The Base error codes (table of section 3.4.4). */
export const BASE_ERROR_CODES: ReadonlySet<string> = new Set([
  "INVALID_INPUT",
  "INVALID_PATCH",
  "NOT_FOUND",
  "CONFLICT",
  "EXPECT_MISMATCH",
  "UPSERT_DENIED",
  "NEGOTIATION",
  "UNSUPPORTED",
  "STRICT_WARNINGS",
  "ACCESS_DENIED",
  "INTERNAL",
]);

const TITLES: Readonly<Record<string, string>> = {
  INVALID_INPUT: "Invalid input",
  INVALID_PATCH: "Invalid patch",
  NOT_FOUND: "Not found",
  CONFLICT: "Conflict",
  EXPECT_MISMATCH: "Expect mismatch",
  UPSERT_DENIED: "Upsert denied",
  NEGOTIATION: "Negotiation failed",
  UNSUPPORTED: "Unsupported",
  STRICT_WARNINGS: "Strict warnings",
  ACCESS_DENIED: "Access denied",
  INTERNAL: "Internal error",
};

/** Members a CrudError carries besides code, message and target (RES_ERROR_MORE_DATA). */
export type ErrorData = Readonly<Record<string, unknown>>;

export interface CrudErrorOptions {
  /** Code of the rule that requires the failure, for conformance vectors and logs (never sent as error data). */
  rule?: string;
  /** The kind of missing element of NOT_FOUND: `resource`, `collection` or an extension target (RES_ERROR_DATA). */
  target?: string;
  /** Extra members of the error data, such as `unqueryCode`, `supported` or `warnings` (RES_ERROR_MORE_DATA). */
  data?: Record<string, unknown>;
  cause?: unknown;
}

/** A failed operation: the error code of section 3.4.4 (or of an extension, or namespaced) and a human-readable message. */
export class CrudError extends Error {
  readonly code: string;
  readonly rule: string | undefined;
  readonly target: string | undefined;
  readonly data: ErrorData;

  constructor(code: string, message: string, options: CrudErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CrudError";
    this.code = code;
    this.rule = options.rule;
    this.target = options.target;
    this.data = Object.freeze({ ...options.data });
  }
}

/** RFC 9457 Problem Details object with the CRUD members (ERROR_PROBLEM_DETAILS). */
export interface ProblemDetails {
  type: string;
  title: string;
  detail: string;
  code: string;
  target?: string;
  status?: number;
  [member: string]: unknown;
}

/** Problem Details members that extra data never overwrites. */
const RESERVED_MEMBERS = new Set(["type", "title", "detail", "code", "target", "status"]);

/**
 * ERROR_PROBLEM_DETAILS: the error data of a CrudError. `status` only when the Protocol has numeric status codes
 * (it is passed by the adapter); extra data members are added unless they would replace a standard member.
 */
export function toProblemDetails(error: CrudError, options: { status?: number } = {}): ProblemDetails {
  const problem: ProblemDetails = {
    type: "about:blank",
    title: TITLES[error.code] ?? error.code,
    detail: error.message,
    code: error.code,
  };
  if (error.target !== undefined) problem.target = error.target;
  if (options.status !== undefined) problem.status = options.status;
  for (const [member, value] of Object.entries(error.data)) {
    // Own data property, so a member named `__proto__` is a member and never replaces the prototype.
    if (!RESERVED_MEMBERS.has(member)) Object.defineProperty(problem, member, { value, writable: true, enumerable: true, configurable: true });
  }
  return problem;
}

/** ERROR_CUSTOM_CODES, WARN_CUSTOM_CODES: a code prefixed with a namespace and a `.`, such as `acme.QUOTA_EXCEEDED`. */
export function isNamespacedCode(code: string): boolean {
  return /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.[A-Za-z0-9_]+$/.test(code);
}
