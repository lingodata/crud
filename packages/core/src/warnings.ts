// Warnings and the strict preference (Base section 3.4.5).

import { BASE_ERROR_CODES, isNamespacedCode } from "./errors.ts";

/** META_WARN, WARN_DATA: a code, a human-readable message and the optional members of the Warning code. */
export interface Warning {
  code: string;
  message: string;
  parameter?: string;
  field?: string;
  id?: string;
  error?: string;
  [member: string]: unknown;
}

/** The Base Warning codes (table of section 3.4.5). */
export const BASE_WARNING_CODES: ReadonlySet<string> = new Set([
  "PARAM_IGNORED",
  "LIMIT_REDUCED",
  "ORDER_NOT_PRESERVED",
  "ID_IGNORED",
  "FIELD_IGNORED",
  "WRITE_FAILED",
  "TYPE_DOWNGRADED",
  "DEPRECATED",
]);

/** WARN_STANDARD_CODES: members the Base table requires for each code (`id` of WRITE_FAILED only "when known"). */
const REQUIRED_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  PARAM_IGNORED: ["parameter"],
  LIMIT_REDUCED: ["parameter"],
  ID_IGNORED: ["id"],
  FIELD_IGNORED: ["field"],
  WRITE_FAILED: ["error"],
  TYPE_DOWNGRADED: ["field"],
};

/**
 * Error and Warning codes known to a server: the Base codes, the codes registered by extensions and Protocols
 * (ERROR_EXTENSION_CODES, WARN_EXTENSION_CODES, which never reuse Base codes) and namespaced custom codes
 * (ERROR_CUSTOM_CODES, WARN_CUSTOM_CODES).
 */
export class CodeRegistry {
  readonly #errors = new Map<string, string>();
  readonly #warnings = new Map<string, string>();

  registerErrorCodes(owner: string, codes: readonly string[]): void {
    register(this.#errors, BASE_ERROR_CODES, owner, codes, "error");
  }

  registerWarningCodes(owner: string, codes: readonly string[]): void {
    register(this.#warnings, BASE_WARNING_CODES, owner, codes, "Warning");
  }

  isKnownError(code: string): boolean {
    return BASE_ERROR_CODES.has(code) || this.#errors.has(code) || isNamespacedCode(code);
  }

  isKnownWarning(code: string): boolean {
    return BASE_WARNING_CODES.has(code) || this.#warnings.has(code) || isNamespacedCode(code);
  }
}

function register(
  table: Map<string, string>,
  base: ReadonlySet<string>,
  owner: string,
  codes: readonly string[],
  kind: string,
): void {
  for (const code of codes) {
    if (base.has(code)) throw new Error(`${owner}: the ${kind} code ${code} is a Base code and cannot be reused`);
    const previous = table.get(code);
    if (previous !== undefined && previous !== owner) {
      throw new Error(`${owner}: the ${kind} code ${code} is already registered by ${previous}`);
    }
    if (!/^[A-Z][A-Z0-9_]*$/.test(code) && !isNamespacedCode(code)) {
      throw new Error(`${owner}: invalid ${kind} code ${JSON.stringify(code)}`);
    }
    table.set(code, owner);
  }
}

/** META_WARN_PREFERENCE, META_WARN_PREFERENCE_EXCEPT: the strict preference, with the codes that remain Warnings. */
export type StrictPreference = { readonly strict: false } | { readonly strict: true; readonly allow?: readonly string[] };

export const LENIENT: StrictPreference = Object.freeze({ strict: false });

/**
 * The single strict policy (principle 7 of the design): without the strict preference no Warning fails
 * (META_WARN_PREFERENCE); with it, every Warning whose code is not in `allow` fails (META_WARN_PREFERENCE_EXCEPT).
 */
export function strictPolicy(
  warnings: readonly Warning[],
  preference: StrictPreference,
): { fail: boolean; failing: Warning[] } {
  if (!preference.strict) return { fail: false, failing: [] };
  const allow = new Set(preference.allow ?? []);
  const failing = warnings.filter((w) => !allow.has(w.code));
  return { fail: failing.length > 0, failing };
}

/** True when the strict preference keeps `code` a Warning (used by WRITE_ATOMIC_STRICT for `WRITE_FAILED`). */
export function allows(preference: StrictPreference, code: string): boolean {
  return !preference.strict || (preference.allow?.includes(code) ?? false);
}

/**
 * Collects the Warnings of one operation. A code the server does not know, a missing message or a missing member
 * required by the Base table is a programming error of the component that reported it (WARN_STANDARD_CODES,
 * WARN_CUSTOM_CODES), so it throws instead of reaching the Client.
 */
export class WarningSink {
  readonly #registry: CodeRegistry;
  readonly #list: Warning[] = [];

  constructor(registry: CodeRegistry) {
    this.#registry = registry;
  }

  warn(warning: Warning): void {
    if (typeof warning.code !== "string" || !this.#registry.isKnownWarning(warning.code)) {
      throw new TypeError(`unknown Warning code ${JSON.stringify(warning.code)}: use a Base, registered or namespaced code`);
    }
    if (typeof warning.message !== "string" || warning.message === "") {
      throw new TypeError(`Warning ${warning.code} needs a message (META_WARN)`);
    }
    for (const member of REQUIRED_MEMBERS[warning.code] ?? []) {
      if (typeof warning[member] !== "string") throw new TypeError(`Warning ${warning.code} needs the member ${member} (WARN_STANDARD_CODES)`);
    }
    this.#list.push({ ...warning });
  }

  get list(): readonly Warning[] {
    return this.#list;
  }

  /** Number of Warnings collected so far, to undo the Warnings of a rolled back step. */
  get size(): number {
    return this.#list.length;
  }

  truncate(size: number): void {
    this.#list.length = Math.min(size, this.#list.length);
  }
}
