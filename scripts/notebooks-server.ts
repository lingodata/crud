// The reference Server the HTTP notebooks are checked against (D188): `@crud-api/http` over `node:http`, on a
// `@crud-api/memory` provider that creates Collections implicitly (the notebooks seed through POST), with every
// extension (Schema, Views, Relationships, Metadata, Asynchronous Operations) and a separate system storage.
//
// With the `mongodb` provider, the same Server stores its Collections in a fresh database of the MongoDB server at
// `CRUD_MONGODB_URL` (dropped, and the client closed, when the Server closes); the provider is its own system storage
// and the codec has the `@ecson/bson` types. The provider comes from packages/mongodb/test/notebooks-provider.ts (the
// driver is a dependency of `@crud-api/mongodb` only), imported only then, so the memory run needs no MongoDB.
//
//   node --conditions=@crud-api/source scripts/notebooks-server.ts [port] [--provider mongodb]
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
export const REFERENCE_PROVIDERS = ["memory", "mongodb"] as const;
export type ReferenceProvider = (typeof REFERENCE_PROVIDERS)[number];

export interface RunningServer {
  readonly url: string;
  close(): Promise<void>;
}

/** The storage of a reference Server: the Server options it sets, and how to release it once the Server closed. */
interface Storage {
  readonly options: Pick<CrudServerOptions, "provider" | "system" | "codec">;
  release(): Promise<void>;
}

/** The URL of the MongoDB server of the `mongodb` provider (`CRUD_MONGODB_URL`); fails with how to set it when missing. */
export function mongoUrl(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const url = env.CRUD_MONGODB_URL;
  if (url === undefined || url === "") throw new Error("notebooks-server: the mongodb provider needs CRUD_MONGODB_URL (for example mongodb://localhost:27017)");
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

/** Starts the reference Server on `port` (0: a free one) of 127.0.0.1, on the `provider` storage (default `memory`). */
export async function startReferenceServer(port = 0, options: { readonly provider?: ReferenceProvider } = {}): Promise<RunningServer> {
  const storage = options.provider === "mongodb" ? await mongoStorage() : memoryStorage();
  try {
    const server = createCrudServer({
      ...storage.options,
      extensions: [schema(), views(), relationships(), metadata(), asyncOperations({ retention: RETENTION_MS })],
    });
    const handle = createFetchHandler(server);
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
  // Stopping drops the MongoDB database of the run.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void running.close().finally(() => process.exit(0)));
}
