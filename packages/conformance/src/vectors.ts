// Types of the vector files (common vector format version 1 and the CRUD additions, conformance README). Loading
// them from disk is the repository runner's business (conformance/runner/vectors.ts); nothing here reads files.

export interface VectorError {
  /** Rule code the failure is attributed to. */
  rule: string;
  /** CRUD error code (INVALID_INPUT, NOT_FOUND, ...). */
  code: string;
  /** NOT_FOUND target. */
  target?: string;
  /** Subset of the extra Problem Details members (warnings, unqueryCode, supported, ...). */
  data?: Record<string, unknown>;
  /** Subset of the meta of the failed operation (engine cases, D84). */
  meta?: Record<string, unknown>;
  /** Compare ordered lists in `state` in order (engine cases). */
  ordered?: boolean;
  /** Collections after the failed case, in the host value description language. */
  state?: Record<string, unknown>;
}

export interface VectorCase {
  name: string;
  rule: string | string[];
  op: string;
  input: unknown;
  expect?: unknown;
  error?: VectorError;
  /** Collections before the case: { "orders": [<description>, ...] }. */
  fixtures?: Record<string, unknown[]>;
  options?: Record<string, unknown>;
  requires?: string[];
  note?: string;
}

export interface VectorFile {
  format: 1;
  spec: string;
  specVersion: string;
  title: string;
  cases: VectorCase[];
}

/** A vector file of the bundle (`vectorFiles`): the file content plus its path relative to `conformance/vectors`. */
export interface BundledVectorFile extends VectorFile {
  /** Path relative to `conformance/vectors`, forward slashes (e.g. `base/engine-create.json`). */
  file: string;
}
