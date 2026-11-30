// Writes on several Resources (Base section 4.7, design 6.8).
import { CrudError } from "./errors.ts";
import type { CollectionInfo, Provider, ProviderCapabilities } from "./provider.ts";
import { allows, type StrictPreference } from "./warnings.ts";

/**
 * How the engine can write for one operation.
 * - `transaction`: the provider runs the whole operation in `transaction()` (WRITE_ATOMIC_TRANSACTIONAL); writes can
 *   be undone, also after a late Warning (WRITE_STRICT_LATE_WARNINGS).
 * - `atomic`: writes on several Resources are all-or-nothing, through a transaction or because the Collection is
 *   declared atomic and the operation writes in one primitive call (`create`, `deleteByQuery`; D49).
 */
export interface Atomicity {
  readonly transaction: boolean;
  readonly atomic: boolean;
}

export function atomicity(provider: Provider, caps: ProviderCapabilities, info: CollectionInfo, batch: boolean): Atomicity {
  const transaction = caps.transactions && typeof provider.transaction === "function";
  return { transaction, atomic: transaction || (info.atomic === true && batch) };
}

/**
 * - `atomic`: several Resources, all or nothing.
 * - `partial`: several Resources without atomicity, lenient (WRITE_PARTIAL): each failure becomes `WRITE_FAILED`.
 * - `single`: one Resource; a failure fails the operation.
 */
export type WriteMode = "atomic" | "partial" | "single";

export interface WritePolicyInput {
  readonly strict: StrictPreference;
  /** The write touches several Resources: `create` with more than one, a ByQuery operation that matched more than one. */
  readonly several: boolean;
  readonly atomicity: Atomicity;
  /** The provider may report Warnings only after writing (`capabilities.lateWarnings`). */
  readonly lateWarnings: boolean;
}

/** Decides the write mode before any write, failing with UNSUPPORTED when the strict preference cannot be honoured. */
export function decideWriteMode(input: WritePolicyInput): WriteMode {
  const { strict, several, atomicity, lateWarnings } = input;
  // WRITE_STRICT_LATE_WARNINGS: a Warning known only after writing must be undone; without a transaction the
  // write cannot be undone, so it fails before writing (one or several Resources).
  if (strict.strict && lateWarnings && !atomicity.transaction) {
    throw new CrudError("UNSUPPORTED", "the strict preference cannot be honoured: this Collection reports some Warnings only after writing and cannot undo writes", {
      rule: "WRITE_STRICT_LATE_WARNINGS",
    });
  }
  if (!several) return "single";
  if (atomicity.atomic) return "atomic"; // WRITE_ATOMIC_TRANSACTIONAL
  // WRITE_ATOMIC_STRICT, unless the preference keeps WRITE_FAILED a Warning (META_WARN_PREFERENCE_EXCEPT).
  if (strict.strict && !allows(strict, "WRITE_FAILED")) {
    throw new CrudError("UNSUPPORTED", "the strict preference needs an atomic write, and this Collection cannot write several Resources atomically", {
      rule: "WRITE_ATOMIC_STRICT",
    });
  }
  return "partial"; // WRITE_PARTIAL
}
