#!/usr/bin/env node
// crud-api-conformance: runs the HTTP conformance notebooks this package ships (http/*.http) with httpyac against a
// live CRUD API Server (D188). httpyac is an optional peer dependency: install it next to this package
// (`npm install -D httpyac`), or run the notebooks with `npx httpyac` yourself (see README.md).
//
//   crud-api-conformance <baseUrl> --confirm-writes [--clock] [--collection <slug>] [--junit] [notebook ...]
//
// The suite creates, changes and deletes data: run it only against a test Server.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `usage: crud-api-conformance <baseUrl> --confirm-writes [options] [notebook ...]

Runs the HTTP conformance notebooks of @crud-api/conformance against the CRUD API at <baseUrl>.
The suite creates, changes and deletes data: run it only against a test Server.

  --confirm-writes        required: confirms that <baseUrl> is a test Server
  --collection <slug>     one existing Collection, for Servers that do not create Collections implicitly
  --clock                 also run the cases that wait for the Server's clock (clockTests=true)
  --junit                 print a JUnit XML report instead of the text output
  --var <name=value>      any other notebook variable (prefix, settleTimeout, maxClockWait, absentReadsAsNull)
  notebook                base, metadata, relationships, schema, views or async (default: all)

Notebooks: ${join(dirname(fileURLToPath(import.meta.url)), "..", "http")}`;

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "http");
const args = process.argv.slice(2);
if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(args.length === 0 ? 2 : 0);
}

const vars = [];
const notebooks = [];
let baseUrl;
let confirmed = false;
let junit = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--confirm-writes") confirmed = true;
  else if (arg === "--clock") vars.push("clockTests=true");
  else if (arg === "--junit") junit = true;
  else if (arg === "--collection") vars.push(`collection=${args[++i] ?? ""}`);
  else if (arg === "--var") vars.push(args[++i] ?? "");
  else if (arg.startsWith("-")) {
    console.error(`crud-api-conformance: unknown option ${arg}\n\n${USAGE}`);
    process.exit(2);
  } else if (baseUrl === undefined) baseUrl = arg;
  else notebooks.push(arg.endsWith(".http") ? arg : `${arg}.http`);
}
if (baseUrl === undefined || !/^https?:\/\//.test(baseUrl)) {
  console.error(`crud-api-conformance: the first argument must be the base URL of the Server (http or https)\n\n${USAGE}`);
  process.exit(2);
}
if (!confirmed) {
  console.error("crud-api-conformance: the suite creates, changes and deletes data on the Server; run it only against a test Server, with --confirm-writes");
  process.exit(2);
}

const available = readdirSync(dir).filter((f) => f.endsWith(".http")).sort();
const unknown = notebooks.filter((n) => !available.includes(n));
if (unknown.length > 0) {
  console.error(`crud-api-conformance: no notebook ${unknown.join(", ")} (available: ${available.join(", ")})`);
  process.exit(2);
}

let cli;
try {
  // Resolved from the project that installed this package (httpyac is its optional peer dependency).
  const require = createRequire(join(process.cwd(), "noop.js"));
  cli = join(dirname(require.resolve("httpyac/package.json")), "bin", "httpyac.js");
} catch {
  try {
    const require = createRequire(import.meta.url);
    cli = join(dirname(require.resolve("httpyac/package.json")), "bin", "httpyac.js");
  } catch {
    console.error("crud-api-conformance: httpyac is not installed. Install it (npm install -D httpyac@^6.16), or run the notebooks with npx:\n");
    console.error(`  cd ${dir}\n  npx httpyac@6 send "*.http" --all --var baseUrl=${baseUrl} --var confirmWrites=true`);
    process.exit(2);
  }
}

const httpyacArgs = [cli, "send", ...(notebooks.length > 0 ? notebooks : available), "--all", "--var", `baseUrl=${baseUrl}`, "--var", "confirmWrites=true"];
for (const v of vars) httpyacArgs.push("--var", v);
httpyacArgs.push(...(junit ? ["--junit"] : ["-o", "none"]));
// httpyac refuses files outside its working directory, so it runs in the notebooks' directory.
const result = spawnSync(process.execPath, httpyacArgs, { cwd: dir, stdio: "inherit" });
process.exit(result.status ?? 1);
