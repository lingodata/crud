// Release helper shared by the LingoData monorepos (ECSON, ESType, UnQuery). Same file in each repo.
//
// CRUD additions (proposed back to the shared file): the '@crud-api/' entry of REPOS, and DENIED_VERSIONS, a
// per-package deny list of versions that npm will never accept again (published once, then unpublished), checked
// by plan, publish and set-version (see deniedVersion). main() runs only when this file is the entry point, so a
// test can import deniedVersion.
//
//   bun scripts/release.ts set-version <version>
//       version of every package of this repo; dependencies on the other LingoData repos become ^<version>
//   bun scripts/release.ts link-local [--no-build]
//       local development without npm: installs the registry dependencies and links the packages of the
//       other LingoData repos from sibling checkouts (ECSON_DIR, ESTYPE_DIR, UNQUERY_DIR; default ../<repo>)
//   bun scripts/release.ts plan    [--packages a,b] [--tag vX.Y.Z]   (CI) what to publish and what can be installed
//   bun scripts/release.ts prepare [--packages a,b]                  (CI) limits the workspace to the installable packages
//   bun scripts/release.ts verify  [--packages a,b] [--all]          build, typecheck, tests, conformance (--all: local)
//   bun scripts/release.ts publish [--packages a,b] [--dry-run]      (CI) bun pm pack, checks, npm publish
//       the packed package.json has no source condition (customConditions of tsconfig.base.json): it points at src/
//
// A package can be installed when its dependencies on the other repos are already on npm. Packages that cannot
// (and the ones that depend on them) are left out of the workspace for the run; asking to publish one of them fails.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPOS = { '@crud-api/': 'crud', '@ecson/': 'ecson', '@estype/': 'estype', '@unquery/': 'unquery' } as const;
const DEP_KEYS = ['dependencies', 'peerDependencies', 'devDependencies'] as const;
const LOCAL_SPEC = /^(workspace|file|link|portal):/;

type Manifest = {
  name: string;
  version?: string;
  exports?: Exports;
  types?: string;
  files?: string[];
  main?: string;
  workspaces?: string[];
  scripts?: Record<string, string>;
  release?: { verify?: string[]; verifyPartial?: string[] };
} & Partial<Record<(typeof DEP_KEYS)[number], Record<string, string>>>;
type Exports = string | null | Exports[] | { [key: string]: Exports };
type Pkg = { name: string; dir: string; path: string; manifest: Manifest };

const readJson = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const repoOf = (name: string) => Object.entries(REPOS).find(([scope]) => name.startsWith(scope))?.[1];

// Versions npm will never accept again: they were published once and unpublished (npm never allows reuse).
// Each rule is an exact version or an inclusive range [min, max] of numeric versions.
type DenyRule = string | { min: string; max: string };
const DENIED_VERSIONS: Record<string, readonly DenyRule[]> = {
  // 1.0.0, 1.2.0 to 1.2.3, 1.3.0, 1.3.1, 1.4.0 and 1.5.0 were published in 2024-2025 and unpublished.
  '@crud-api/core': [{ min: '1.0.0', max: '1.5.0' }],
  // 1.0.0 was published once and unpublished: the MongoDB provider starts at 0.1.0 and never takes 1.0.0.
  '@crud-api/mongodb': ['1.0.0'],
};

// Compares the numeric part (major.minor.patch) of two versions; a prerelease suffix is ignored.
function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split('-')[0]!.split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Why `name@version` can never be published (undefined when it is allowed). */
export function deniedVersion(name: string, version: string): string | undefined {
  for (const rule of DENIED_VERSIONS[name] ?? []) {
    const hit = typeof rule === 'string' ? compareVersions(version, rule) === 0 : compareVersions(version, rule.min) >= 0 && compareVersions(version, rule.max) <= 0;
    if (hit) {
      const which = typeof rule === 'string' ? rule : `${rule.min} to ${rule.max}`;
      return `${name}@${version} is denied: versions ${which} were published and unpublished, and npm never allows a version to be published again; use a higher version`;
    }
  }
  return undefined;
}

function assertAllowed(name: string, version: string | undefined) {
  const reason = version === undefined ? undefined : deniedVersion(name, version);
  if (reason !== undefined) fail(reason);
}

class ReleaseError extends Error {}
// Throws instead of exiting so that `finally` blocks (restoring package.json files) still run.
function fail(message: string): never {
  throw new ReleaseError(message);
}

function run(cmd: string, args: string[], cwd = ROOT, env?: Record<string, string>) {
  console.log(`$ ${[cmd, ...args].join(' ')}${cwd === ROOT ? '' : `  (in ${relative(ROOT, cwd) || '.'})`}`);
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
  if (result.status !== 0) fail(`${cmd} ${args.join(' ')} exited with ${result.status ?? result.signal}`);
}

function capture(cmd: string, args: string[], cwd = ROOT) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

function packagesOf(root: string): Pkg[] {
  const base = join(root, 'packages');
  return readdirSync(base)
    .filter((dir) => existsSync(join(base, dir, 'package.json')))
    .map((dir) => {
      const path = join(base, dir, 'package.json');
      const manifest = readJson(path);
      return { name: manifest.name, dir: `packages/${dir}`, path, manifest };
    });
}

function depsOf(manifest: Manifest) {
  return DEP_KEYS.flatMap((key) => Object.entries(manifest[key] ?? {}).map(([name, spec]) => ({ key, name, spec })));
}

// Internal dependency order: a package comes after the packages of this repo it depends on.
function ordered(pkgs: Pkg[]): Pkg[] {
  const byName = new Map(pkgs.map((p) => [p.name, p]));
  const out: Pkg[] = [];
  const seen = new Set<string>();
  const visit = (p: Pkg, stack: string[]) => {
    if (seen.has(p.name)) return;
    if (stack.includes(p.name)) fail(`dependency cycle: ${[...stack, p.name].join(' -> ')}`);
    for (const dep of depsOf(p.manifest)) {
      const local = byName.get(dep.name);
      if (local) visit(local, [...stack, p.name]);
    }
    seen.add(p.name);
    out.push(p);
  };
  for (const p of [...pkgs].sort((a, b) => a.dir.localeCompare(b.dir))) visit(p, []);
  return out;
}

const PKGS = ordered(packagesOf(ROOT));
const LOCAL = new Set(PKGS.map((p) => p.name));
const ROOT_MANIFEST_PATH = join(ROOT, 'package.json');
const isCross = (name: string) => repoOf(name) !== undefined && !LOCAL.has(name);

function args(argv: string[]) {
  const flags = new Set<string>();
  const values: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--packages' || arg === '--tag') values[arg.slice(2)] = argv[++i] ?? '';
    else if (arg.startsWith('--')) flags.add(arg.slice(2));
    else positional.push(arg);
  }
  return { flags, values, positional };
}

function requested(list: string | undefined): Pkg[] {
  const names = (list ?? '').split(/[\s,]+/).filter(Boolean);
  if (names.length === 0) return PKGS;
  const scope = PKGS[0]!.name.split('/')[0];
  const wanted = names.map((n) => (n.startsWith('@') ? n : `${scope}/${n}`));
  for (const n of wanted) if (!LOCAL.has(n)) fail(`unknown package ${n} (packages: ${[...LOCAL].join(', ')})`);
  return PKGS.filter((p) => wanted.includes(p.name));
}

const published = new Map<string, boolean>();
function onNpm(name: string, specOrVersion: string): boolean {
  const key = `${name}@${specOrVersion}`;
  if (!published.has(key)) {
    const result = spawnSync('npm', ['view', key, 'version', '--json'], { cwd: ROOT, encoding: 'utf8' });
    if (result.status === 0) published.set(key, result.stdout.trim() !== '');
    else if (/E404/.test(`${result.stdout}${result.stderr}`)) published.set(key, false);
    else fail(`npm view ${key} failed:\n${result.stderr}`);
  }
  return published.get(key)!;
}

function plan(opts: { packages?: string; tag?: string }) {
  const rootManifest = readJson(ROOT_MANIFEST_PATH);
  const missingRoot = depsOf(rootManifest).filter((d) => isCross(d.name) && !onNpm(d.name, d.spec));
  if (missingRoot.length > 0) {
    fail(`root devDependencies not on npm yet: ${missingRoot.map((d) => `${d.name}@${d.spec}`).join(', ')}; publish them first`);
  }
  const blocked = new Map<string, string>();
  for (const p of PKGS) {
    const missing = depsOf(p.manifest).filter((d) => isCross(d.name) && !onNpm(d.name, d.spec));
    if (missing.length > 0) blocked.set(p.name, `needs ${missing.map((d) => `${d.name}@${d.spec}`).join(', ')} from npm`);
  }
  for (const p of PKGS) {
    const viaLocal = depsOf(p.manifest).find((d) => blocked.has(d.name) && d.name !== p.name);
    if (!blocked.has(p.name) && viaLocal) blocked.set(p.name, `depends on ${viaLocal.name}, which is left out`);
  }
  // An explicit list must be publishable as a whole; without one (tag push), publish what can be installed.
  const explicit = (opts.packages ?? '').trim() !== '';
  const wanted = requested(opts.packages).filter((p) => explicit || !blocked.has(p.name));
  const refused = wanted.filter((p) => blocked.has(p.name));
  if (refused.length > 0) fail(refused.map((p) => `cannot publish ${p.name}: ${blocked.get(p.name)}`).join('\n'));
  if (opts.tag) {
    const version = opts.tag.replace(/^v/, '');
    const wrong = wanted.filter((p) => p.manifest.version !== version);
    if (wrong.length > 0) fail(`tag ${opts.tag} does not match ${wrong.map((p) => `${p.name}@${p.manifest.version}`).join(', ')}`);
  }
  for (const p of wanted) assertAllowed(p.name, p.manifest.version);
  const publish = wanted.filter((p) => !onNpm(p.name, p.manifest.version!));
  const skipped = wanted.filter((p) => !publish.includes(p));
  return {
    full: blocked.size === 0,
    installable: PKGS.filter((p) => !blocked.has(p.name)),
    excluded: [...blocked].map(([name, why]) => ({ name, why })),
    publish,
    skipped,
  };
}

function printPlan(p: ReturnType<typeof plan>) {
  const names = (list: Pkg[]) => list.map((x) => `${x.name}@${x.manifest.version}`).join(' ') || '(none)';
  console.log(`installable: ${p.installable.map((x) => x.name).join(' ')}`);
  for (const e of p.excluded) {
    console.log(`left out:    ${e.name} (${e.why})`);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning::${e.name} left out: ${e.why}; publish it in a later run`);
  }
  console.log(`publish:     ${names(p.publish)}`);
  console.log(`skip:        ${names(p.skipped)} (already on npm)`);
  if (process.env.GITHUB_OUTPUT) {
    const out = [`full=${p.full}`, `publish=${p.publish.map((x) => x.name).join(' ')}`, `skipped=${p.skipped.map((x) => x.name).join(' ')}`];
    writeFileSync(process.env.GITHUB_OUTPUT, out.join('\n') + '\n', { flag: 'a' });
  }
}

function prepare(p: ReturnType<typeof plan>) {
  if (p.full) return console.log('all packages installable; workspace unchanged');
  const manifest = readJson(ROOT_MANIFEST_PATH);
  manifest.workspaces = p.installable.map((x) => x.dir);
  writeJson(ROOT_MANIFEST_PATH, manifest);
  console.log(`workspaces for this run: ${manifest.workspaces.join(' ')}`);
}

function sourceCondition(): string {
  const base = JSON.parse(readFileSync(join(ROOT, 'tsconfig.base.json'), 'utf8'));
  const condition = base.compilerOptions?.customConditions?.[0];
  if (!condition) fail('tsconfig.base.json has no customConditions');
  return condition;
}

function verify(p: ReturnType<typeof plan>) {
  const release = readJson(ROOT_MANIFEST_PATH).release ?? {};
  if (p.full) {
    for (const script of release.verify ?? fail('package.json has no release.verify')) run('bun', ['run', script]);
    return;
  }
  // Part of the workspace is left out: the root scripts may import those packages, so check package by package.
  const condition = sourceCondition();
  for (const pkg of p.installable) {
    const cwd = join(ROOT, pkg.dir);
    if (pkg.manifest.scripts?.build) run('bun', ['run', 'build'], cwd);
    if (pkg.manifest.scripts?.typecheck) run('bun', ['run', 'typecheck'], cwd);
    if (existsSync(join(cwd, 'test'))) {
      run('bun', ['test', `--conditions=${condition}`, pkg.dir]);
      run('node', [`--conditions=${condition}`, '--test', `${pkg.dir}/test/**/*.test.ts`]);
    }
  }
  for (const script of release.verifyPartial ?? []) run('bun', ['run', script]);
}

// Export map without the source condition, at any depth.
function withoutCondition(exports: Exports, condition: string): Exports {
  if (Array.isArray(exports)) return exports.map((e) => withoutCondition(e, condition));
  if (exports === null || typeof exports !== 'object') return exports;
  return Object.fromEntries(Object.entries(exports).filter(([key]) => key !== condition).map(([key, value]) => [key, withoutCondition(value, condition)]));
}

// Every file an export map points at, with the conditions that lead to it.
function exportTargets(exports: Exports | undefined, at = 'exports'): { at: string; target: string }[] {
  if (typeof exports === 'string') return [{ at, target: exports }];
  if (Array.isArray(exports)) return exports.flatMap((e, i) => exportTargets(e, `${at}[${i}]`));
  if (exports === null || exports === undefined) return [];
  return Object.entries(exports).flatMap(([key, value]) => exportTargets(value, `${at}["${key}"]`));
}

function checkTarball(pkg: Pkg, tarball: string, condition: string) {
  const manifest = JSON.parse(capture('tar', ['-xzOf', tarball, 'package/package.json']).out) as Manifest;
  if (exportTargets(manifest.exports).some((e) => e.at.includes(`"${condition}"`))) fail(`${pkg.name}: packed exports still have the ${condition} condition`);
  const local = depsOf(manifest).filter((d) => LOCAL_SPEC.test(d.spec));
  if (local.length > 0) fail(`${pkg.name}: packed package.json still has ${local.map((d) => `${d.name}@${d.spec}`).join(', ')}`);
  if (manifest.version !== pkg.manifest.version) fail(`${pkg.name}: packed version ${manifest.version}`);
  const stale = depsOf(manifest).filter((d) => LOCAL.has(d.name) && d.spec.replace(/^[\^~]/, '') !== PKGS.find((p) => p.name === d.name)!.manifest.version);
  if (stale.length > 0) fail(`${pkg.name}: packed package.json has ${stale.map((d) => `${d.name}@${d.spec}`).join(', ')}, not the versions of this checkout`);
  const files = capture('tar', ['-tzf', tarball]).out.split('\n').map((f) => f.replace(/^package\//, ''));
  // Besides dist/, README and LICENSE, a package may ship the directories its manifest lists in `files` (for example
  // the bin and the HTTP notebooks of @crud-api/conformance).
  const extraDirs = (pkg.manifest.files ?? []).filter((f) => !['dist', 'README.md', 'LICENSE'].includes(f));
  const extra = files.filter(
    (f) => f !== '' && !/^(package\.json|README\.md|LICENSE|dist\/.+)$/.test(f) && !extraDirs.some((d) => f === d || f.startsWith(`${d}/`)),
  );
  if (extra.length > 0) fail(`${pkg.name}: unexpected files in the tarball: ${extra.join(', ')}`);
  for (const required of ['dist/index.js', 'dist/index.d.ts', 'README.md', 'LICENSE']) {
    if (!files.includes(required)) fail(`${pkg.name}: ${required} missing from the tarball`);
  }
  // Every file the manifest points at is in the tarball, and the types are the declarations in dist/.
  const targets = [...exportTargets(manifest.exports), ...(manifest.types ? [{ at: 'types', target: manifest.types }] : []), ...(manifest.main ? [{ at: 'main', target: manifest.main }] : [])];
  for (const { at, target } of targets) {
    const file = target.replace(/^\.\//, '');
    if (!files.includes(file)) fail(`${pkg.name}: ${at} points at ${target}, which is not in the tarball`);
    if ((at === 'types' || at.endsWith('["types"]')) && !/^dist\/.+\.d\.ts$/.test(file)) {
      fail(`${pkg.name}: ${at} points at ${target}, not at a declaration in dist/`);
    }
  }
}

function npmAtLeast(min: string) {
  const version = capture('npm', ['--version']).out;
  const [a, b, c] = version.split('.').map(Number);
  const [x, y, z] = min.split('.').map(Number);
  if (a! * 1e6 + b! * 1e3 + c! < x! * 1e6 + y! * 1e3 + z!) fail(`npm ${version} is older than ${min}`);
}

function publish(p: ReturnType<typeof plan>, dryRun: boolean) {
  npmAtLeast('11.5.1');
  const condition = sourceCondition();
  const out = mkdtempSync(join(tmpdir(), 'release-'));
  for (const pkg of p.publish) {
    assertAllowed(pkg.name, pkg.manifest.version);
    const cwd = join(ROOT, pkg.dir);
    if (!existsSync(join(cwd, 'dist/index.js'))) fail(`${pkg.name}: dist/ not built (run verify first)`);
    // The source condition is only for development (tests, typecheck, link-local): pack a manifest without it.
    const original = readFileSync(pkg.path, 'utf8');
    try {
      const manifest = readJson(pkg.path);
      if (manifest.exports !== undefined) manifest.exports = withoutCondition(manifest.exports, condition);
      // bun pm pack writes the version recorded in bun.lock for workspace: ranges, which may be stale.
      for (const key of DEP_KEYS) {
        for (const [name, spec] of Object.entries(manifest[key] ?? {})) {
          const local = PKGS.find((p) => p.name === name);
          if (local && spec.startsWith('workspace:')) manifest[key]![name] = `${{ '^': '^', '~': '~' }[spec.slice(10)] ?? ''}${local.manifest.version}`;
        }
      }
      writeJson(pkg.path, manifest);
      run('bun', ['pm', 'pack', '--destination', out, '--quiet'], cwd);
    } finally {
      writeFileSync(pkg.path, original);
    }
    const tarball = join(out, `${pkg.name.slice(1).replace('/', '-')}-${pkg.manifest.version}.tgz`);
    if (!existsSync(tarball)) fail(`${pkg.name}: tarball not found at ${tarball}`);
    checkTarball(pkg, tarball, condition);
    const flags = ['--access', 'public'];
    if (process.env.PROVENANCE === 'true') flags.push('--provenance');
    if (dryRun) flags.push('--dry-run');
    run('npm', ['publish', tarball, ...flags]);
  }
  if (p.publish.length === 0) console.log('nothing to publish');
}

function setVersion(version: string) {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(`not a version: ${version}`);
  for (const p of PKGS) assertAllowed(p.name, version);
  for (const path of [ROOT_MANIFEST_PATH, ...PKGS.map((p) => p.path)]) {
    const manifest = readJson(path);
    if (path !== ROOT_MANIFEST_PATH) manifest.version = version;
    for (const key of DEP_KEYS) {
      for (const name of Object.keys(manifest[key] ?? {})) if (isCross(name)) manifest[key]![name] = `^${version}`;
    }
    writeJson(path, manifest);
  }
  console.log(`version ${version}; other LingoData repos at ^${version}. Run bun install to refresh bun.lock.`);
}

function siblingDir(repo: string) {
  return process.env[`${repo.toUpperCase()}_DIR`] ?? join(ROOT, '..', repo);
}

function linkLocal(build: boolean) {
  const manifests = [ROOT_MANIFEST_PATH, ...PKGS.map((p) => p.path)];
  const cross = [...new Set(manifests.flatMap((path) => depsOf(readJson(path)).filter((d) => isCross(d.name)).map((d) => d.name)))];
  const thisRepo = repoOf(PKGS[0]!.name)!;

  // 1. Registry dependencies only: the packages of the other repos may not be on npm yet.
  const backup = new Map(manifests.map((path) => [path, readFileSync(path, 'utf8')]));
  try {
    for (const path of manifests) {
      const manifest = readJson(path);
      for (const key of DEP_KEYS) for (const name of Object.keys(manifest[key] ?? {})) if (isCross(name)) delete manifest[key]![name];
      writeJson(path, manifest);
    }
    run('bun', ['install', '--no-save']);
  } finally {
    for (const [path, text] of backup) writeFileSync(path, text);
  }

  // 2. Symbolic links to the sibling checkouts. Node and TypeScript follow them to the real folder, so a
  // package of another repo resolves its own dependencies from that repo (one copy of each module).
  const siblings = new Map<string, Pkg[]>();
  for (const name of cross) {
    const repo = repoOf(name)!;
    const dir = siblingDir(repo);
    if (!existsSync(join(dir, 'packages'))) fail(`${name}: no checkout of ${repo} at ${dir} (set ${repo.toUpperCase()}_DIR)`);
    if (!siblings.has(repo)) siblings.set(repo, packagesOf(dir));
    const target = siblings.get(repo)!.find((p) => p.name === name);
    if (!target) fail(`${name}: not found in ${dir}/packages`);
    const link = join(ROOT, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    if (existsSync(link) || lstatExists(link)) rmSync(link, { recursive: true, force: true });
    symlinkSync(relative(dirname(link), join(dir, target.dir)), link, 'dir');
    console.log(`linked ${name} -> ${join(dir, target.dir)}`);
  }
  if (!build) return;

  // 3. The linked packages are imported from their dist/: build them (and, first, the packages of this repo
  // that need nothing from other repos, since the siblings may import them).
  const selfContained = PKGS.filter((p) => !closure(p, PKGS).some((q) => depsOf(q.manifest).some((d) => isCross(d.name))));
  for (const p of selfContained) if (p.manifest.scripts?.build) run('bun', ['run', 'build'], join(ROOT, p.dir));
  for (const [repo, pkgs] of siblings) {
    const dir = siblingDir(repo);
    if (!existsSync(join(dir, 'node_modules'))) {
      const env = { [`${thisRepo.toUpperCase()}_DIR`]: ROOT };
      if (existsSync(join(dir, 'scripts/release.ts'))) run('bun', ['scripts/release.ts', 'link-local', '--no-build'], dir, env);
      else run('bun', ['install'], dir);
    }
    const wanted = new Set(cross.filter((n) => repoOf(n) === repo).flatMap((n) => closure(pkgs.find((p) => p.name === n)!, pkgs).map((p) => p.name)));
    for (const p of ordered(pkgs)) if (wanted.has(p.name) && p.manifest.scripts?.build) run('bun', ['run', 'build'], join(dir, p.dir));
  }
}

function lstatExists(path: string) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// The package and the packages of the same repo it depends on, transitively.
function closure(pkg: Pkg, pkgs: Pkg[]): Pkg[] {
  const byName = new Map(pkgs.map((p) => [p.name, p]));
  const out = new Map<string, Pkg>();
  const visit = (p: Pkg) => {
    if (out.has(p.name)) return;
    out.set(p.name, p);
    for (const d of depsOf(p.manifest)) if (byName.has(d.name)) visit(byName.get(d.name)!);
  };
  visit(pkg);
  return [...out.values()];
}

function main() {
  const { flags, values, positional } = args(process.argv.slice(2));
  const [command, ...rest] = positional;
  switch (command) {
    case 'set-version':
      setVersion(rest[0] ?? fail('usage: set-version <version>'));
      break;
    case 'link-local':
      linkLocal(!flags.has('no-build'));
      break;
    case 'plan':
      printPlan(plan({ packages: values.packages, tag: values.tag }));
      break;
    case 'prepare':
      prepare(plan({ packages: values.packages }));
      break;
    case 'verify':
      // --all (bun run verify): every package, no npm lookup, for local development and link-local.
      verify(flags.has('all') ? { full: true, installable: PKGS, excluded: [], publish: [], skipped: [] } : plan({ packages: values.packages }));
      break;
    case 'publish':
      publish(plan({ packages: values.packages }), flags.has('dry-run'));
      break;
    default:
      fail('usage: bun scripts/release.ts <set-version|link-local|plan|prepare|verify|publish> [options]');
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    console.error(`release: ${error.message}`);
    process.exit(1);
  }
}
