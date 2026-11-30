#!/usr/bin/env sh
# Local development without npm: links the packages of the other LingoData repos from sibling checkouts
# (default ../ecson, ../estype, ../unquery, ../crud; override with ECSON_DIR, ESTYPE_DIR, UNQUERY_DIR, CRUD_DIR) and builds them.
# Nothing versioned changes: package.json and bun.lock are restored. A later `bun install` undoes the links.
set -eu
cd "$(dirname "$0")/.."
exec bun scripts/release.ts link-local "$@"
