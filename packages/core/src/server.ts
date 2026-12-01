// The engine: `createCrudServer` (design 4, 6.10, 7).
import { createCodec, type Codec } from "@ecson/core";
import type { Limits } from "@unquery/core";
import { ExtensionRegistry, type Extension } from "./extensions.ts";
import { createUuidV7 } from "./ids.ts";
import { negotiateRepresentation, negotiateSpecs } from "./negotiation.ts";
import { executeOperation, type MetaDefaults, type OperationRequest, type OperationResult } from "./operation.ts";
import type { ServerState } from "./operations/context.ts";
import type { Provider } from "./provider.ts";
import type { Representation, ResourceId } from "./types.ts";
import { CodeRegistry } from "./warnings.ts";

export interface CrudServerOptions {
  /** The data provider. */
  provider: Provider;
  /** System storage (design 6.10); by default the data provider when it declares `systemCollections`. */
  system?: Provider;
  extensions?: readonly Extension[];
  /** Specifications implemented (META_CRUD_SPECS); default `{ base: ["0.2.0"] }`, plus each extension's. */
  specs?: Readonly<Record<string, readonly string[]>>;
  /** Output Resource Representations; default `["ecson", "json"]`. */
  representations?: readonly Representation[];
  /** Server limits: page sizes (PAGINATION_LIMIT_MAX) and UnQuery resource limits for Search Queries. */
  limits?: { maxLimit?: number; defaultLimit?: number; query?: Limits };
  /** Unix time in milliseconds; default `Date.now`. */
  clock?: () => number;
  /** Fills the given bytes with random values; default `crypto.getRandomValues`. */
  random?: (bytes: Uint8Array) => Uint8Array;
  /** New Resource IDs, overriding the UUIDv7 generator (conformance vectors, `options.ids`; D63). */
  generateId?: () => ResourceId;
  /** Returns false to refuse an operation (ACCESS_DENIED). */
  authorize?: (request: OperationRequest) => boolean | Promise<boolean>;
  /** Custom Parameters the Server recognizes (PARAM_CUSTOM); others are reported (PARAM_CUSTOM_UNKNOWN). */
  customParams?: readonly string[];
  /** Receives the original of every INTERNAL error, which never reaches the Client (design 6.9). */
  onError?: (error: unknown) => void;
  /**
   * The ECSON codec of the Server (design 6.4): the type sets of the enabled extensions (such as `@ecson/references`
   * for `Rel`), used for sorting, composite keys, Search Queries and passed to the provider. Default `createCodec()`,
   * the core type set (D75).
   */
  codec?: Codec;
}

/** What the Server declares: specifications and versions (META_CRUD_SPECS) and enabled extensions. */
export interface ServerDescription {
  readonly specs: Readonly<Record<string, readonly string[]>>;
  readonly extensions: readonly string[];
}

export interface CrudServer {
  readonly description: ServerDescription;
  /** The system storage of design 6.10, or null when there is none. */
  readonly system: Provider | null;
  /** The ECSON codec of the Server (design 6.4). */
  readonly codec: Codec;
  /** Runs one operation; failures are results (`ok: false`), never thrown. */
  execute(request: OperationRequest): Promise<OperationResult>;
}

export const BASE_SPEC: Readonly<Record<string, readonly string[]>> = Object.freeze({ base: Object.freeze(["0.2.0"]) });

/**
 * Builds a server. Throws an `Error` (the server does not start) when the configuration is invalid: an extension
 * enabled twice, a missing required extension (design 7), a reused Base code (ERROR_EXTENSION_CODES,
 * WARN_EXTENSION_CODES), or an extension that needs system storage without one (design 6.10).
 */
export function createCrudServer(options: CrudServerOptions): CrudServer {
  const provider = options.provider;
  const codes = new CodeRegistry();
  const extensions = new ExtensionRegistry(options.extensions ?? [], codes);

  // META_CRUD_SPECS: the Base Specification and the specification of each enabled extension.
  const specs: Record<string, readonly string[]> = { ...(options.specs ?? BASE_SPEC) };
  for (const extension of extensions.list) {
    if (Object.hasOwn(specs, extension.spec)) throw new Error(`extension ${extension.name}: the specification ${extension.spec} is declared twice`);
    specs[extension.spec] = [...extension.versions];
  }

  // Design 6.10 (D6): the system storage is `system`, else the data provider when it accepts system Collections.
  const system = options.system ?? (provider.capabilities().systemCollections ? provider : null);
  const needing = extensions.list.filter((e) => e.needsSystemStorage === true).map((e) => e.name);
  if (needing.length > 0) {
    if (system === null) {
      throw new Error(
        `extension(s) ${needing.join(", ")} need system storage, but the provider ${provider.name} does not declare the systemCollections capability; pass a provider that does as \`system\``,
      );
    }
    // A `system` given explicitly must accept system Collections too (design 6.10).
    if (!system.capabilities().systemCollections) {
      throw new Error(
        `extension(s) ${needing.join(", ")} need system storage, but the system provider ${system.name} does not declare the systemCollections capability`,
      );
    }
  }

  const representations = options.representations ?? ["ecson", "json"];
  const defaults: MetaDefaults = {
    specs: negotiateSpecs(specs), // throws on an invalid version: a configuration error
    representation: negotiateRepresentation(undefined, representations),
  };
  const clock = options.clock ?? (() => Date.now());
  const random =
    options.random ??
    ((bytes: Uint8Array) => {
      crypto.getRandomValues(bytes as Uint8Array<ArrayBuffer>);
      return bytes;
    });
  const newUuid = createUuidV7(clock, random); // ID_UUID
  const codec = options.codec ?? createCodec(); // design 6.4: later phases build it from the enabled extensions
  const state: ServerState = {
    provider,
    extensions,
    codes,
    specs,
    representations,
    limits: options.limits ?? {},
    customParams: new Set(options.customParams ?? []),
    newUuid,
    newId: options.generateId ?? newUuid,
    authorize: options.authorize,
    onError: options.onError,
    codec,
  };
  const description: ServerDescription = Object.freeze({
    specs: Object.freeze(Object.fromEntries(Object.entries(specs).map(([name, versions]) => [name, Object.freeze([...versions])]))),
    extensions: Object.freeze(extensions.names),
  });
  return Object.freeze({
    description,
    system,
    codec,
    execute: (request: OperationRequest) => executeOperation(state, defaults, request),
  });
}
