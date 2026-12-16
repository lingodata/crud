// The reference Server the HTTP notebooks are checked against (D188): `@crud-api/http` over `node:http`, on a
// `@crud-api/memory` provider that creates Collections implicitly (the notebooks seed through POST), with every
// extension (Schema, Views, Relationships, Metadata, Asynchronous Operations) and a separate system storage.
//
// With the `mongodb` provider, the same Server stores its Collections in a fresh database of the MongoDB server at
// `CRUD_MONGODB_URL` (dropped, and the client closed, when the Server closes); the provider is its own system storage
// and the codec has the `@ecson/bson` types. The provider comes from packages/mongodb/test/notebooks-provider.ts (the
// driver is a dependency of `@crud-api/mongodb` only), imported only then, so the memory run needs no MongoDB.
//
// With the `postgres` provider, it stores them in a fresh schema of the PostgreSQL server at `CRUD_POSTGRES_URL`
// (dropped, and the pools ended, when the Server closes), holding the tables of packages/postgres/test/notebooks.sql:
// implicit creation is off (D237, D245), so the notebooks' Collections exist in advance under fixed names, and the
// Server tells the runner the Collection prefix each notebook must use (`prefixOf`). The helper is
// packages/postgres/test/notebooks-provider.ts, imported only then (the root never imports `pg`).
//
// With the `notion` provider, it stores them in databases under a fresh run page of the shared Notion test database
// (`NOTION_TOKEN`, `NOTION_TEST_DATABASE_ID`, D293), trashed when the Server closes: the first POST into a data
// Collection provisions its database with a typed property per Field of the POSTed Resources (D294), as the user's
// database design would. The helper is packages/notion/test/notebooks-provider.ts, imported only then.
//
//   node --conditions=@crud-api/source scripts/notebooks-server.ts [port] [--provider mongodb|postgres|notion]
//     serves until stopped (0: a free port)
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { asyncOperations } from "@crud-api/async";
import { createCrudServer, type CrudServerOptions } from "@crud-api/core";
import { createFetchHandler } from "@crud-api/http";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";

/** Short enough for the clock cases (`clockTests=true`) to wait for an expiry, long enough for every other poll. */
export const RETENTION_MS = 3000;

/** The providers the reference Server can run on. */
export const REFERENCE_PROVIDERS = ["memory", "mongodb", "postgres", "notion"] as const;
export type ReferenceProvider = (typeof REFERENCE_PROVIDERS)[number];

export interface RunningServer {
  readonly url: string;
  /**
   * The Collection name prefix the notebook runtime must use for `notebook` (its `prefix` variable), when the storage
   * holds tables made in advance under fixed names (PostgreSQL, D245); undefined: any prefix (the runtime's default).
   */
  readonly prefixOf?: (notebook: string) => string;
  /** Notebook variables the storage needs (`name=value`), such as `absentReadsAsNull=true` for PostgreSQL (D231). */
  readonly variables?: readonly string[];
  close(): Promise<void>;
}

/** The storage of a reference Server: the Server options it sets, and how to release it once the Server closed. */
interface Storage {
  readonly options: Pick<CrudServerOptions, "provider" | "system" | "codec">;
  readonly prefixOf?: (notebook: string) => string;
  readonly variables?: readonly string[];
  /** Called with every request before the Server handles it (the `notion` storage provisions databases, D294). */
  readonly beforeRequest?: (request: Request) => Promise<void>;
  release(): Promise<void>;
}

/** The URL of the MongoDB server of the `mongodb` provider (`CRUD_MONGODB_URL`); fails with how to set it when missing. */
export function mongoUrl(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const url = env.CRUD_MONGODB_URL;
  if (url === undefined || url === "") throw new Error("notebooks-server: the mongodb provider needs CRUD_MONGODB_URL (for example mongodb://localhost:27017)");
  return url;
}

/** The URL of the PostgreSQL server of the `postgres` provider (`CRUD_POSTGRES_URL`); fails with how to set it when missing. */
export function postgresUrl(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const url = env.CRUD_POSTGRES_URL;
  if (url === undefined || url === "") throw new Error("notebooks-server: the postgres provider needs CRUD_POSTGRES_URL (for example postgresql://postgres:crud@localhost:25432/crud, from `scripts/test-db.sh postgres up`)");
  return url;
}

function memoryStorage(): Storage {
  return {
    options: { provider: createMemoryProvider({ implicitCollections: true }), system: createMemoryProvider({ implicitCollections: true }) },
    release: async () => {},
  };
}

/** A fresh database (`crud_notebooks_` and 12 hex characters) of the MongoDB server at `CRUD_MONGODB_URL`. */
async function mongoStorage(): Promise<Storage> {
  const url = mongoUrl();
  const [{ startMongoProvider }, { createCodec }, { bson }] = await Promise.all([import("../packages/mongodb/test/notebooks-provider.ts"), import("@ecson/core"), import("@ecson/bson")]);
  const { provider, release } = await startMongoProvider(url);
  // No `system`: the provider keeps the system Collections itself (D6's normal case).
  return { options: { provider, codec: createCodec({ types: [bson] }) }, release };
}

/**
 * A fresh schema (`crud_notebooks_` and 12 hex characters) of the PostgreSQL server at `CRUD_POSTGRES_URL`, holding the
 * tables of packages/postgres/test/notebooks.sql (D245), whose names fix the notebooks' Collection prefix.
 */
async function postgresStorage(): Promise<Storage> {
  const url = postgresUrl();
  const { startPostgresProvider, notebookPrefix } = await import("../packages/postgres/test/notebooks-provider.ts");
  const { provider, release } = await startPostgresProvider(url);
  // No `system`: the provider keeps the system Collections in tables of its own schema (D241, D6's normal case).
  // D231: every Resource read carries every column of its table, a missing value as null; the notebooks compare such a
  // null as absent (absentReadsAsNull, as the kit's option of D248).
  return { options: { provider }, prefixOf: notebookPrefix, variables: ["absentReadsAsNull=true"], release };
}

/**
 * A fresh run page of the shared Notion test database (`NOTION_TOKEN`, `NOTION_TEST_DATABASE_ID`), under which the
 * Collections are created implicitly (D281, D293); trashed at the end. The run pays Notion's rate limit: minutes.
 */
async function notionStorage(): Promise<Storage> {
  const { startNotionProvider } = await import("../packages/notion/test/notebooks-provider.ts");
  const { provider, beforeRequest, release } = await startNotionProvider();
  // No `system`: the provider keeps the system Collections in databases of the run page (D289, D6's normal case).
  // D284: Notion assigns every Resource ID; the notebooks seed the fixtures without theirs and swap the assigned IDs in.
  // D294: the first POST into a data Collection provisions its database with typed properties (the test plays the
  // role of the user's database design).
  return { options: { provider }, variables: ["assignedIds=true"], beforeRequest, release };
}

const STORAGES: Readonly<Record<ReferenceProvider, () => Storage | Promise<Storage>>> = { memory: memoryStorage, mongodb: mongoStorage, postgres: postgresStorage, notion: notionStorage };

/** Starts the reference Server on `port` (0: a free one) of 127.0.0.1, on the `provider` storage (default `memory`). */
export async function startReferenceServer(port = 0, options: { readonly provider?: ReferenceProvider } = {}): Promise<RunningServer> {
  const storage = await STORAGES[options.provider ?? "memory"]();
  try {
    const server = createCrudServer({
      ...storage.options,
      extensions: [schema(), views(), relationships(), metadata(), asyncOperations({ retention: RETENTION_MS })],
    });
    const serve = createFetchHandler(server);
    const { beforeRequest } = storage;
    const handle = beforeRequest === undefined ? serve : async (request: Request): Promise<Response> => (await beforeRequest(request), serve(request));
    const listener = (req: IncomingMessage, res: ServerResponse): void => {
      void answer(handle, req, res);
    };
    const http: Server = createServer(listener);
    // node:http answers an Expect other than 100-continue with 417 unless asked (packages/http/README.md, S96).
    http.on("checkExpectation", listener);
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, "127.0.0.1", () => {
        http.off("error", reject); // a later error is not a listen failure
        resolve();
      });
    });
    const address = http.address();
    if (address === null || typeof address === "string") throw new Error("notebooks-server: no TCP address");
    return {
      url: `http://127.0.0.1:${address.port}`,
      ...(storage.prefixOf === undefined ? {} : { prefixOf: storage.prefixOf }),
      ...(storage.variables === undefined ? {} : { variables: storage.variables }),
      close: async () => {
        try {
          await new Promise<void>((resolve, reject) => http.close((error) => (error ? reject(error) : resolve())));
        } finally {
          await storage.release();
        }
      },
    };
  } catch (error) {
    return releaseAfter(error, storage);
  }
}

/** Releases `storage` after a setup failure, then throws `error`, with the release's error too if it failed as well. */
async function releaseAfter(error: unknown, storage: Storage): Promise<never> {
  try {
    await storage.release();
  } catch (releaseError) {
    throw new AggregateError([error, releaseError], "notebooks-server: the Server could not start, and its storage could not be released");
  }
  throw error;
}

async function answer(handle: (request: Request) => Promise<Response>, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    // A GET or HEAD body is never read (RFC 9110); Deno's node:http never ends the stream of one, so it is not awaited.
    const bodyless = req.method === "GET" || req.method === "HEAD";
    if (!bodyless) for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    const body = chunks.length === 0 ? undefined : Buffer.concat(chunks);
    const request = new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, ...(body === undefined ? {} : { body }) });
    const response = await handle(request);
    const out: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      out[name] = value;
    });
    res.writeHead(response.status, out);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(error));
  }
}

const isEntry = import.meta.main ?? (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isEntry) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--provider");
  const provider = at >= 0 ? args[at + 1] : "memory";
  if (!REFERENCE_PROVIDERS.includes(provider as ReferenceProvider)) throw new Error(`notebooks-server: unknown provider ${provider} (${REFERENCE_PROVIDERS.join(", ")})`);
  const port = args.find((a, i) => at < 0 || (i !== at && i !== at + 1));
  const running = await startReferenceServer(Number(port ?? 0), { provider: provider as ReferenceProvider });
  console.log(running.url);
  if (running.prefixOf !== undefined) console.error(`notebooks-server: run each notebook alone with --var prefix=${running.prefixOf("<notebook>.http")} (for example ${running.prefixOf("base.http")} for base.http)`);
  if (running.variables !== undefined) console.error(`notebooks-server: notebook variables this storage needs: ${running.variables.map((v) => `--var ${v}`).join(" ")}`);
  // Stopping drops the MongoDB database or the PostgreSQL schema of the run.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void running.close().finally(() => process.exit(0)));
}
