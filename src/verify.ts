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
import { conditionsFor, type Syntax } from './scan.js';
import { parseSpecifier, SlopguardError, type Parsed } from './specifier.js';

/** Normalise `a/b/../c` without touching the filesystem. */
export function joinPath(from: string, specifier: string): string {
  const base = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '.';
  const segments = `${base}/${specifier}`.split('/');
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else out.push('..');
      continue;
    }
    out.push(segment);
  }
  return out.join('/');
}

export interface PackageManifest {
  name?: string;
  main?: string;
  exports?: ExportsField;
  /** `#`-prefixed internal aliases. */
  imports?: Record<string, ExportsField>;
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
  /** The subpath resolves, and the file it resolves to is not there. */
  | { kind: 'targetMissing'; name: string; subpath: string; target: string }
  /**
   * It resolves on paper and nothing checked the disk.
   *
   * A problem on purpose. Without a file inventory the answer is a
   * reading of two manifests, and a consumer filtering on `problem`
   * would otherwise approve an import whose file may not exist.
   */
  | { kind: 'unchecked'; name: string; subpath: string; target: string }
  | { kind: 'unsupported'; why: string };

export interface CheckResult {
  specifier: string;
  verdict: Verdict;
  /** True when this import would fail, or should not be trusted. */
  problem: boolean;
  /**
   * Whether installing the name is a safe suggestion for automation.
   *
   * Only ever true for a name in {@link CheckOptions.trusted}.
   */
  safeToInstall: boolean;
  /**
   * Whether the answer was actually established.
   *
   * `false` means the inputs did not carry enough to check — no file
   * listing, no registry probe — and the verdict is a best reading rather
   * than a result. A tool that reports unverified as verified is worse
   * than one that reports nothing.
   */
  verified: boolean;
  detail: string;
}

export interface CheckOptions extends ResolveOptions {
  probe?: RegistryProbe;
  /**
   * Names an automated fixer may install without asking.
   *
   * A package.json entry is NOT this. In a project an agent wrote, the
   * same model that invented the import invented the dependency line
   * under it — so "it is declared" establishes that something wrote it
   * down, not that anyone chose it. Trust has to come from outside the
   * file being checked: a lockfile with integrity metadata, an approved
   * allowlist, or a person.
   */
  trusted?: ReadonlySet<string>;
  /**
   * The file doing the importing, so a relative specifier can be resolved.
   *
   * Without it, `./config.js` is tested as a project-root path — so an
   * import in `src/worker.js` verifies against a root `config.js` while
   * `src/config.js` does not exist, and the check reports success for an
   * import that fails at runtime.
   */
  from?: string;
  /** How the import was written. Decides the conditions. See scan.ts. */
  syntax?: Syntax;
  /** @internal — internal aliases already followed, to catch cycles. */
  visited?: ReadonlySet<string>;
}

/**
 * What CommonJS would try for a path, in order.
 *
 * `require("pkg/lib/foo")` resolves `foo.js`, `foo.json`, `foo.node`, and
 * `foo/index.js`. Checking only the literal path calls a working import
 * missing.
 */
export function commonjsCandidates(path: string): string[] {
  return [
    path,
    `${path}.js`,
    `${path}.json`,
    `${path}.node`,
    `${path}.mjs`,
    `${path}.cjs`,
    `${path}/index.js`,
    `${path}/index.json`,
    `${path}/index.node`,
  ];
}

function trusted(options: CheckOptions, name: string): boolean {
  return options.trusted?.has(name) === true;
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
      const path = `${name}/${resolved.target.replace(/^\.\//, '')}`;
      const present = project.files?.has(path);
      if (present === false) {
        // An exports map can point at a file that is not in the tarball.
        // Node raises ERR_MODULE_NOT_FOUND; a resolver that stops at the
        // map says the import is fine.
        return {
          specifier: parsed.specifier,
          verdict: { kind: 'targetMissing', name, subpath, target: resolved.target },
          problem: true,
          safeToInstall: false,
          verified: true,
          detail: `${name} exports ${subpath} as ${resolved.target}, and that file is not there`,
        };
      }
      if (present === undefined) {
        return {
          specifier: parsed.specifier,
          verdict: { kind: 'unchecked', name, subpath, target: resolved.target },
          problem: true,
          safeToInstall: false,
          verified: false,
          detail:
            `${name}${subpath === '.' ? '' : subpath.slice(1)} maps to ${resolved.target}, and ` +
            'nothing here has looked at the disk. Supply `files` to turn this into an answer.',
        };
      }
      return declared
        ? {
            specifier: parsed.specifier,
            verdict: { kind: 'ok', name, subpath, target: resolved.target },
            problem: false,
            safeToInstall: false,
            verified: true,
            detail: `${name}${subpath === '.' ? '' : subpath.slice(1)} resolves to ${resolved.target}`,
          }
        : {
            specifier: parsed.specifier,
            verdict: { kind: 'undeclared', name, subpath, target: resolved.target },
            problem: true,
            safeToInstall: trusted(options, name),
            verified: present === true,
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
      // CommonJS resolves extensions and directory indexes, so
      // `require("pkg/lib/foo")` finds `pkg/lib/foo.js`. Demanding the
      // literal path reports a working import as missing.
      const known =
        project.files === undefined
          ? undefined
          : commonjsCandidates(path).some((candidate) => project.files!.has(candidate));
      if (known === undefined) {
        return {
          specifier: parsed.specifier,
          verdict: { kind: 'unchecked', name, subpath, target: guess },
          problem: true,
          safeToInstall: false,
          verified: false,
          detail: `${name} has no exports map, and nothing here has looked at the disk`,
        };
      }
      if (known === false) {
        return {
          specifier: parsed.specifier,
          verdict: { kind: 'targetMissing', name, subpath, target: guess },
          problem: true,
          safeToInstall: false,
          verified: true,
          detail: `${name} has no exports map and ${path} is not present`,
        };
      }
      return {
        specifier: parsed.specifier,
        verdict: { kind: 'ok', name, subpath, target: guess },
        problem: false,
        safeToInstall: false,
        verified: true,
        detail: `${name} has no exports map; resolution falls back to ${guess}`,
      };
    }
    if (resolved.reason === 'invalidTarget') {
      return {
        specifier: parsed.specifier,
        verdict: { kind: 'notExported', name, subpath, blocked: false },
        problem: true,
        safeToInstall: false,
        verified: true,
        detail:
          `${name} maps ${subpath} to ${resolved.target}, which Node refuses — an exports target ` +
          'has to stay inside the package.',
      };
    }
    return {
      specifier: parsed.specifier,
      verdict: { kind: 'notExported', name, subpath, blocked: resolved.reason === 'blocked' },
      problem: true,
      safeToInstall: false,
      verified: true,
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
      // Being written down is not being chosen. In a project an agent
      // wrote, the same model produced the import and the dependency line
      // under it.
      safeToInstall: trusted(options, name),
      verified: true,
      detail:
        `${name} is declared in package.json and absent from node_modules` +
        (trusted(options, name)
          ? ''
          : '. Declaring it is not evidence that anyone chose it — pass it in `trusted` (from a ' +
            'lockfile with integrity, or an approved list) before automation installs it.'),
    };
  }

  const probed = options.probe ? options.probe(name) : 'none';
  if (probed === 'absent') {
    return {
      specifier: parsed.specifier,
      verdict: { kind: 'hallucinated', name },
      problem: true,
      safeToInstall: false,
      verified: true,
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
    verified: probed !== 'none',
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
  // The conditions follow how the import was WRITTEN. A package whose
  // `require` target is missing and whose `import` target is fine resolves
  // differently for the two, and always assuming `import` calls the broken
  // one healthy.
  const withConditions: CheckOptions = {
    ...options,
    conditions: options.conditions ?? (options.syntax ? conditionsFor(options.syntax) : undefined),
  };
  options = withConditions;

  switch (parsed.kind) {
    case 'builtin':
      return {
        specifier,
        verdict: { kind: 'builtin' },
        problem: false,
        safeToInstall: false,
        verified: true,
        detail: 'Node builtin',
      };
    case 'relative':
    case 'absolute': {
      // Resolved against the importer, when the caller said what it is.
      const resolvedPath =
        parsed.kind === 'relative' && options.from !== undefined
          ? joinPath(options.from, specifier)
          : specifier;
      // When the importer is known, ONLY its resolved path counts. Falling
      // back to the raw specifier lets a root `config.js` vouch for an
      // import in `src/worker.js` that meant `src/config.js`.
      const bases =
        options.from !== undefined && parsed.kind === 'relative'
          ? [resolvedPath, `./${resolvedPath}`]
          : [specifier, resolvedPath, `./${resolvedPath}`];
      // Extension and index fallbacks for `require`; ESM paths must be
      // exact, so only the literal candidates apply there.
      const candidates =
        options.syntax === 'require' ? bases.flatMap((base) => commonjsCandidates(base)) : bases;
      const known =
        project.files === undefined
          ? undefined
          : candidates.some((candidate) => project.files!.has(candidate));
      return {
        specifier,
        verdict:
          known === false
            ? { kind: 'unsupported', why: 'file not found' }
            : { kind: 'relative', resolved: resolvedPath },
        problem: known === false,
        safeToInstall: false,
        verified: known !== undefined,
        detail:
          known === false
            ? `${specifier} from ${options.from ?? '<unknown file>'} resolves to ${resolvedPath}, which is not present`
            : `${specifier} is a path import`,
      };
    }
    case 'internal': {
      // Resolved against the project's own `imports` map. Waving these
      // through means a typo or a blocked alias reads as fine while Node
      // raises ERR_PACKAGE_IMPORT_NOT_DEFINED.
      const map = project.manifest.imports;
      if (map === undefined) {
        return {
          specifier,
          verdict: { kind: 'unsupported', why: 'the project declares no imports map' },
          problem: true,
          safeToInstall: false,
          verified: true,
          detail: `${specifier} is a package-internal import and this package has no imports map`,
        };
      }
      const resolved = resolveExports(map as never, specifier, { ...options, keyPrefix: '#' });
      if (!resolved.ok) {
        return {
          specifier,
          verdict: { kind: 'unsupported', why: `imports map does not define ${specifier}` },
          problem: true,
          safeToInstall: false,
          verified: true,
          detail:
            `${specifier} is not defined by this package's imports map` +
            (resolved.reason === 'blocked' ? ' — it is explicitly blocked' : ''),
        };
      }
      // An internal alias can point at a bare specifier, which then has to
      // resolve like any other — including at another alias. A manifest
      // saying `{"#a": "#a"}` is a cycle, and following it without a
      // record is a RangeError instead of a verdict.
      if (!resolved.target.startsWith('./') && !resolved.target.startsWith('/')) {
        const visited = options.visited ?? new Set<string>();
        if (visited.has(specifier) || visited.size > 16) {
          return {
            specifier,
            verdict: { kind: 'unsupported', why: 'the imports map is cyclic' },
            problem: true,
            safeToInstall: false,
            verified: true,
            detail: `${specifier} resolves back through itself; this imports map has a cycle`,
          };
        }
        return checkSpecifier(resolved.target, project, {
          ...options,
          visited: new Set([...visited, specifier]),
        });
      }
      const present = project.files?.has(resolved.target);
      return {
        specifier,
        verdict:
          present === false
            ? { kind: 'unsupported', why: `${resolved.target} is not present` }
            : { kind: 'relative', resolved: resolved.target },
        problem: present === false,
        safeToInstall: false,
        verified: present !== undefined,
        detail: `${specifier} maps to ${resolved.target}`,
      };
    }
    case 'url':
      return {
        specifier,
        verdict: { kind: 'unsupported', why: 'URL or unknown protocol' },
        problem: true,
        safeToInstall: false,
        verified: true,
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
