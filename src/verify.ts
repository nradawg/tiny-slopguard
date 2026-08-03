/**
 * The distinction the whole module exists to preserve.
 *
 * A tool that checks imports has to answer "this does not resolve" — and
 * there the easy design collapses two completely different situations
 * into one bucket labelled "missing dependency":
 *
 *   REAL PACKAGE, NOT INSTALLED. Somebody wrote `import ky from "ky"`,
 *   `ky` is in package.json, node_modules is stale. `npm install` fixes
 *   it and the name was vetted by a human at some point.
 *
 *   THIS NAME EXISTS NOWHERE. A model produced `react-use-debounce-hook`
 *   because it sounds like a package that ought to exist. Nobody has ever
 *   vetted it. Nothing on the registry claims it — yet.
 *
 * Auto-installing the first is a convenience. Auto-installing the second
 * IS the slopsquatting attack: an attacker registers the plausible name
 * that models keep inventing and waits for a tool exactly like this one
 * to fetch it. So the two never share a verdict, and this module will not
 * tell you to install a name whose existence it has not established.
 *
 * Establishing existence needs the registry, which is a network call this
 * module does not make on its own. Without a probe, an unknown name is
 * `unverified` — never `missing`, and never a suggestion to install.
 */

import { resolveExports, type ExportsField, type ResolveOptions } from './exports.js';
import { parseSpecifier, SlopguardError, type Parsed } from './specifier.js';

export interface PackageManifest {
  name?: string;
  main?: string;
  exports?: ExportsField;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface Project {
  /** The manifest of the project doing the importing. */
  manifest: PackageManifest;
  /** Installed packages by name. Absent means not installed. */
  installed: ReadonlyMap<string, PackageManifest>;
  /** Files present, for relative imports and for `main` fallback. */
  files?: ReadonlySet<string>;
}

/**
 * Whether a package name exists in the wild.
 *
 * Supplied by the caller because it is a network call. `unknown` is a
 * real answer — the registry being unreachable is not evidence that a
 * name is fake, and it is certainly not evidence that it is real.
 */
export type RegistryProbe = (name: string) => 'exists' | 'absent' | 'unknown';

export type Verdict =
  | { kind: 'builtin' }
  | { kind: 'relative'; resolved: string }
  | { kind: 'ok'; name: string; subpath: string; target: string }
  /** Installed, but the package does not expose this subpath. */
  | { kind: 'notExported'; name: string; subpath: string; blocked: boolean }
  /** Declared in package.json and absent from node_modules. Safe to install. */
  | { kind: 'missing'; name: string }
  /** Installed but never declared. Works here, breaks everywhere else. */
  | { kind: 'undeclared'; name: string; subpath: string; target: string }
  /** Not installed, not declared, and the registry says it does not exist. */
  | { kind: 'hallucinated'; name: string }
  /** Not installed, not declared, and nothing has established it exists. */
  | { kind: 'unverified'; name: string; probe: 'absent' | 'unknown' | 'none' }
  | { kind: 'unsupported'; why: string };

export interface CheckResult {
  specifier: string;
  verdict: Verdict;
  /** True when this import would fail, or should not be trusted. */
  problem: boolean;
  /** Whether installing the name is a safe suggestion. */
  safeToInstall: boolean;
  detail: string;
}

export interface CheckOptions extends ResolveOptions {
  probe?: RegistryProbe;
}

function declaredIn(manifest: PackageManifest, name: string): boolean {
  return (
    Object.hasOwn(manifest.dependencies ?? {}, name) ||
    Object.hasOwn(manifest.devDependencies ?? {}, name) ||
    Object.hasOwn(manifest.peerDependencies ?? {}, name) ||
    Object.hasOwn(manifest.optionalDependencies ?? {}, name)
  );
}

function checkBare(parsed: Parsed, project: Project, options: CheckOptions): CheckResult {
  const name = parsed.name!;
  const subpath = parsed.subpath!;
  const declared = declaredIn(project.manifest, name);
  const installed = project.installed.get(name);

  if (installed) {
    const resolved = resolveExports(installed.exports, subpath, options);
    if (resolved.ok) {
      return declared
        ? {
            specifier: parsed.specifier,
            verdict: { kind: 'ok', name, subpath, target: resolved.target },
            problem: false,
            safeToInstall: false,
            detail: `${name}${subpath === '.' ? '' : subpath.slice(1)} resolves to ${resolved.target}`,
          }
        : {
            specifier: parsed.specifier,
            verdict: { kind: 'undeclared', name, subpath, target: resolved.target },
            problem: true,
            safeToInstall: true,
            detail:
              `${name} is in node_modules but not in package.json. It resolves here because ` +
              'something else pulled it in, and it will stop resolving the day that changes.',
          };
    }
    if (resolved.reason === 'noExports') {
      // No map means no declared surface: the filesystem decides, and this
      // module does not have one unless the caller supplied it.
      const guess = subpath === '.' ? (installed.main ?? './index.js') : subpath;
      const path = `${name}/${guess.replace(/^\.\//, '')}`;
      const known = project.files?.has(path);
      if (known === false) {
        return {
          specifier: parsed.specifier,
          verdict: { kind: 'notExported', name, subpath, blocked: false },
          problem: true,
          safeToInstall: false,
          detail: `${name} has no exports map and ${path} is not present`,
        };
      }
      return {
        specifier: parsed.specifier,
        verdict: { kind: 'ok', name, subpath, target: guess },
        problem: false,
        safeToInstall: false,
        detail: `${name} has no exports map; resolution falls back to ${guess}`,
      };
    }
    return {
      specifier: parsed.specifier,
      verdict: { kind: 'notExported', name, subpath, blocked: resolved.reason === 'blocked' },
      problem: true,
      safeToInstall: false,
      detail:
        `${name} is installed, but its exports map does not expose ${subpath}` +
        (resolved.reason === 'blocked' ? ' — it is explicitly blocked' : '') +
        '. The file may well be on disk; Node will refuse it anyway.',
    };
  }

  if (declared) {
    // A human put this name in package.json. Installing it is a
    // convenience, not a decision.
    return {
      specifier: parsed.specifier,
      verdict: { kind: 'missing', name },
      problem: true,
      safeToInstall: true,
      detail: `${name} is declared in package.json and absent from node_modules`,
    };
  }

  const probed = options.probe ? options.probe(name) : 'none';
  if (probed === 'absent') {
    return {
      specifier: parsed.specifier,
      verdict: { kind: 'hallucinated', name },
      problem: true,
      safeToInstall: false,
      detail:
        `${name} is not installed, not declared, and the registry has no such package. This is ` +
        'an invented name. Do not install it — if it appears tomorrow, someone registered it ' +
        'because tools like this one keep asking for it.',
    };
  }
  return {
    specifier: parsed.specifier,
    verdict: { kind: 'unverified', name, probe: probed === 'exists' ? 'unknown' : probed },
    problem: true,
    safeToInstall: false,
    detail:
      probed === 'exists'
        ? `${name} exists on the registry but nobody here has vetted it. Add it to package.json ` +
          'deliberately rather than letting a resolver failure install it.'
        : `${name} is not installed and not declared, and nothing has established that it ` +
          'exists. Installing an unestablished name is exactly the attack this refuses to ' +
          'automate.',
  };
}

/** Check one import specifier against a project. */
export function checkSpecifier(
  specifier: string,
  project: Project,
  options: CheckOptions = {},
): CheckResult {
  if (project === null || typeof project !== 'object' || !(project.installed instanceof Map)) {
    throw new SlopguardError('A project with an `installed` Map is required', 'badArgs');
  }
  const parsed = parseSpecifier(specifier);

  switch (parsed.kind) {
    case 'builtin':
      return { specifier, verdict: { kind: 'builtin' }, problem: false, safeToInstall: false, detail: 'Node builtin' };
    case 'relative':
    case 'absolute': {
      const known = project.files?.has(specifier);
      return {
        specifier,
        verdict: known === false ? { kind: 'unsupported', why: 'file not found' } : { kind: 'relative', resolved: specifier },
        problem: known === false,
        safeToInstall: false,
        detail: known === false ? `${specifier} is not present` : `${specifier} is a path import`,
      };
    }
    case 'internal':
      return {
        specifier,
        verdict: { kind: 'unsupported', why: 'package imports (#) are not resolved here' },
        problem: false,
        safeToInstall: false,
        detail: `${specifier} is a package-internal import`,
      };
    case 'url':
      return {
        specifier,
        verdict: { kind: 'unsupported', why: 'URL or unknown protocol' },
        problem: true,
        safeToInstall: false,
        detail: `${specifier} is not a package specifier and does not resolve as one`,
      };
    default:
      return checkBare(parsed, project, options);
  }
}

/** Check many, keeping the caller's order. */
export function checkAll(
  specifiers: readonly string[],
  project: Project,
  options: CheckOptions = {},
): CheckResult[] {
  return specifiers.map((specifier) => checkSpecifier(specifier, project, options));
}
