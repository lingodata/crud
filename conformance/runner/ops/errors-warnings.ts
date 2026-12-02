// Pure operations: errors, Warnings and the strict preference (Base 3.4.4, 3.4.5).
import { CodeRegistry, CrudError, strictPolicy, toProblemDetails, WarningSink } from "@crud-api/core";
import type { StrictPreference, Warning } from "@crud-api/core";
import { assert } from "../../../test-support/harness.ts";
import { matchesJson } from "@crud-api/conformance";
import type { OperationHandler } from "../registry.ts";
import { compareJson, inputOf, isRecord, jsonOp } from "./util.ts";

function preferenceOf(strict: unknown): StrictPreference {
  if (strict === false || strict === undefined) return { strict: false };
  if (strict === true) return { strict: true };
  if (isRecord(strict) && Array.isArray(strict.allow)) return { strict: true, allow: strict.allow as string[] };
  throw new Error("strict must be false, true or { allow: [codes] }");
}

/**
 * `strictPolicy`: input `{ warnings: [{ code, ... }, ...], strict: false | true | { allow: [codes] } }` (`message` is added
 * when missing); expect (JSON) `{ fail, failing }`: whether the operation must fail with `STRICT_WARNINGS`, and the codes of
 * the Warnings that make it fail, in order.
 */
const strictPolicyOp: OperationHandler = jsonOp((input) => {
  const i = inputOf(input, "strictPolicy");
  const warnings = (i.warnings as Record<string, unknown>[]).map((w) => ({ message: "m", ...w }) as Warning);
  const result = strictPolicy(warnings, preferenceOf(i.strict));
  return { fail: result.fail, failing: result.failing.map((w) => w.code) };
});

// Registration conflicts are Server configuration failures: reported as INTERNAL, with the rule of the kind of code.
function registerAll(registry: CodeRegistry, kind: "error" | "warning", registered: unknown): void {
  const rule = kind === "error" ? "ERROR_EXTENSION_CODES" : "WARN_EXTENSION_CODES";
  for (const [owner, codes] of Object.entries(isRecord(registered) ? registered : {})) {
    try {
      if (kind === "error") registry.registerErrorCodes(owner, codes as string[]);
      else registry.registerWarningCodes(owner, codes as string[]);
    } catch (error) {
      if (error instanceof CrudError) throw error;
      throw new CrudError("INTERNAL", (error as Error).message, { rule, cause: error });
    }
  }
}

/**
 * `checkCode`: input `{ kind: "error" | "warning", code, registered?: { "<owner>": [codes] } }` (the codes registered by
 * extensions and Protocols before the check); expect `true` when a Server knows the code (a Base code, a registered
 * code or a namespaced custom code), `false` otherwise. Error: registering a code that reuses a Base code, belongs to
 * another owner or is malformed fails with `INTERNAL` and the rule `ERROR_EXTENSION_CODES` or `WARN_EXTENSION_CODES`.
 */
const checkCodeOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "checkCode");
    if (i.kind !== "error" && i.kind !== "warning") throw new Error('checkCode: kind must be "error" or "warning"');
    const registry = new CodeRegistry();
    registerAll(registry, i.kind, i.registered);
    const code = String(i.code);
    return i.kind === "error" ? registry.isKnownError(code) : registry.isKnownWarning(code);
  },
};

/**
 * `problemDetails`: input `{ code, message, target?, data?, status? }`; expect (JSON) the Problem Details object of the
 * error. `title` and `detail` are human-readable and never compared (the operation checks that `detail` is the message);
 * every other member, `type`, `code`, `target`, `status` and the members of `data`, must be exactly the listed ones.
 */
const problemDetailsOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "problemDetails");
    const error = new CrudError(String(i.code), String(i.message), {
      ...(i.target !== undefined ? { target: String(i.target) } : {}),
      ...(isRecord(i.data) ? { data: i.data } : {}),
    });
    const problem = toProblemDetails(error, i.status !== undefined ? { status: Number(i.status) } : {});
    assert.equal(problem.detail, String(i.message), "detail is the human-readable message (RES_ERROR_DATA)");
    assert.ok(typeof problem.title === "string" && problem.title !== "", "title is a non-empty string");
    const { title: _title, detail: _detail, ...rest } = problem;
    return rest;
  },
  compare(actual, expected) {
    const { title: _title, detail: _detail, ...want } = (isRecord(expected) ? expected : {}) as Record<string, unknown>;
    compareJson(actual, want);
  },
};

/**
 * `warningSink`: input `{ warnings: [<Warning>, ...], registered?: { "<owner>": [codes] } }`: reports each Warning to the
 * collector of a Server that knows the Base codes, the `registered` Warning codes and namespaced codes; expect (JSON) the
 * collected Warnings, with their members (those whose names WARN_MEMBER_NAMES forbids are not collected, D114). Errors (a Warning the Server must never emit, a programming error): `INTERNAL`
 * with the rule `WARN_CUSTOM_CODES` (a code no registry knows), `META_WARN` (no message) or `WARN_STANDARD_CODES` (a member
 * of the Base table missing).
 */
const warningSinkOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "warningSink");
    const registry = new CodeRegistry();
    registerAll(registry, "warning", i.registered);
    const sink = new WarningSink(registry);
    for (const raw of i.warnings as Warning[]) {
      try {
        sink.warn(raw);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        const rule = !registry.isKnownWarning(String(raw.code)) ? "WARN_CUSTOM_CODES" : typeof raw.message !== "string" || raw.message === "" ? "META_WARN" : "WARN_STANDARD_CODES";
        throw new CrudError("INTERNAL", error.message, { rule, cause: error });
      }
    }
    return [...sink.list];
  },
  compare(actual, expected) {
    assert.ok(Array.isArray(actual) && Array.isArray(expected), "expected lists of Warnings");
    // Messages are never compared; the other members must be exactly the listed ones.
    const strip = (w: unknown): unknown => (isRecord(w) ? Object.fromEntries(Object.entries(w).filter(([k]) => k !== "message")) : w);
    assert.ok(
      matchesJson((actual as unknown[]).map(strip), (expected as unknown[]).map(strip)),
      `expected ${JSON.stringify(expected)}\n   got ${JSON.stringify(actual)}`,
    );
  },
};

export const errorWarningOps: Record<string, OperationHandler> = {
  strictPolicy: strictPolicyOp,
  checkCode: checkCodeOp,
  problemDetails: problemDetailsOp,
  warningSink: warningSinkOp,
};
