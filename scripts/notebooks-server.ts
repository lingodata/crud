// The reference Server the HTTP notebooks are checked against (D186): `@crud-api/http` over `node:http`, on a
// `@crud-api/memory` provider that creates Collections implicitly (the notebooks seed through POST), with every
// extension (Schema, Views, Relationships, Metadata, Asynchronous Operations) and a separate system storage.
//
//   node --conditions=@crud-api/source scripts/notebooks-server.ts [port]   serves until stopped (0: a free port)
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { asyncOperations } from "@crud-api/async";
import { createCrudServer } from "@crud-api/core";
import { createFetchHandler } from "@crud-api/http";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";

/** Short enough for the clock cases (`clockTests=true`) to wait for an expiry, long enough for every other poll. */
export const RETENTION_MS = 3000;

export interface RunningServer {
  readonly url: string;
  close(): Promise<void>;
}

/** Starts the reference Server on `port` (0: a free one) of 127.0.0.1. */
export async function startReferenceServer(port = 0): Promise<RunningServer> {
  const server = createCrudServer({
    provider: createMemoryProvider({ implicitCollections: true }),
    system: createMemoryProvider({ implicitCollections: true }),
    extensions: [schema(), views(), relationships(), metadata(), asyncOperations({ retention: RETENTION_MS })],
  });
  const handle = createFetchHandler(server);
  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    void answer(handle, req, res);
  };
  const http: Server = createServer(listener);
  // node:http answers an Expect other than 100-continue with 417 unless asked (packages/http/README.md, S96).
  http.on("checkExpectation", listener);
  await new Promise<void>((resolve) => http.listen(port, "127.0.0.1", resolve));
  const address = http.address();
  if (address === null || typeof address === "string") throw new Error("notebooks-server: no TCP address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => http.close((error) => (error ? reject(error) : resolve()))),
  };
}

async function answer(handle: (request: Request) => Promise<Response>, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    const body = chunks.length === 0 || req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks);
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
  const running = await startReferenceServer(Number(process.argv[2] ?? 0));
  console.log(running.url);
}
